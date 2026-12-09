// Sign-out core: clears this device's sign-in even when the server cannot be reached.
//
// Pure: no React, no React Native, no Supabase import. supabase.ts wires the real client in;
// tests/signOutCore.test.ts drives it with a real supabase-js client over a mocked fetch.
//
// Why: supabase-js signOut() RETURNS { error } instead of throwing, and on any error other than
// 401/403/404 it returns before removing the stored session, so a failed or stalled sign-out used
// to leave the next person on the phone signed in as the previous user.

/** How long the background server revoke may take; its outcome only sets serverRevoked. */
export const SIGN_OUT_TIMEOUT_MS = 8000;

/** The most the session-needing steps (token read, push-token removal) may delay removing the
 *  local session. Callers may ask for less, never more. */
export const PRE_REMOVAL_BUDGET_MS = 1500;

/** The storage key supabase-js uses by default for a project URL (`sb-<ref>-auth-token`).
 *  supabase.ts passes it to createClient explicitly, so existing stored sessions keep working. */
export function authStorageKeyFor(supabaseUrl: string): string {
  return `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`;
}

/** Every entry supabase-js keeps under a storage key (session, PKCE verifier, user copy). */
export function authStorageEntries(storageKey: string): string[] {
  return [storageKey, `${storageKey}-code-verifier`, `${storageKey}-user`];
}

export interface SignOutDeps {
  /** Clears the app's signed-in UI state. Called first, synchronously. */
  clearLocal?: () => void;
  /** Best-effort work that needs the session (e.g. removing this device's push token). Runs
   *  while the session is still stored, within PRE_REMOVAL_BUDGET_MS; failures are ignored. */
  beforeServerSignOut?: () => Promise<unknown>;
  /** Budget for the token read plus beforeServerSignOut; capped at PRE_REMOVAL_BUDGET_MS. */
  beforeServerSignOutTimeoutMs?: number;
  /** The current access token, e.g. from supabase.auth.getSession(). Read once, before removal. */
  getAccessToken: () => Promise<string | null | undefined>;
  /** Revokes the given token on the server WITHOUT touching local storage, e.g.
   *  (jwt) => supabase.auth.admin.signOut(jwt). Returns { error }. */
  revokeSession: (accessToken: string) => Promise<{ error: unknown }>;
  /** The auth storage adapter the client was created with. */
  storage: { removeItem: (key: string) => Promise<unknown> | unknown };
  storageKey: string;
  /** supabase.auth.stopAutoRefresh, so the refresh ticker stops once the session is gone. */
  stopAutoRefresh: () => Promise<unknown> | unknown;
  /** Re-reads account state (the store's reconcile) once the session is gone. */
  reconcile?: () => unknown;
  timeoutMs?: number;
}

export interface SignOutResult {
  /** True only when the server confirmed the sign-out within the timeout. */
  serverRevoked: boolean;
}

/** What removeDevicePushToken did. Only for tests and callers' control flow: it never logs. */
export type PushTokenRemoval = 'web' | 'no-project' | 'no-permission' | 'no-user' | 'no-token' | 'removed' | 'failed';

export interface RemovePushTokenDeps {
  /** Platform.OS. */
  platform: string;
  /** The EAS project id the token was minted for; push is not wired up without one. */
  projectId: string | null | undefined;
  /** The CURRENT notification permission (getPermissionsAsync). Must never prompt. */
  getPermissionStatus: () => Promise<string>;
  /** The signed-in user's id, read while the session still exists. */
  getUserId: () => Promise<string | null | undefined>;
  /** This device's push token for the project. */
  getToken: (projectId: string) => Promise<string | null | undefined>;
  /** Deletes the (user, token) row; supabase-js answers { error } instead of throwing. */
  deleteToken: (userId: string, token: string) => PromiseLike<{ error?: unknown } | null | undefined>;
}

/**
 * Best-effort removal of this device's push token at sign-out, so the next person on the phone
 * does not receive the previous user's pushes. Returns early on web, without a project id, or
 * when permission is not already granted (sign-out must never show a permission prompt).
 * Never rejects and never logs (the token must not reach a log).
 */
export async function removeDevicePushToken(deps: RemovePushTokenDeps): Promise<PushTokenRemoval> {
  if (deps.platform === 'web') return 'web';
  if (!deps.projectId) return 'no-project';
  try {
    if ((await deps.getPermissionStatus()) !== 'granted') return 'no-permission';
    const userId = await deps.getUserId();
    if (!userId) return 'no-user';
    const token = await deps.getToken(deps.projectId);
    if (!token) return 'no-token';
    const result = await deps.deleteToken(userId, token);
    return result?.error ? 'failed' : 'removed';
  } catch {
    return 'failed';
  }
}

/** The supabase.auth methods restartAutoRefresh needs (structural, so this file imports no Supabase). */
export interface AutoRefreshAuth {
  startAutoRefresh: () => Promise<unknown>;
  stopAutoRefresh: () => Promise<unknown>;
}

/**
 * Puts background token refresh back the way the client set it up at start-up. auth-js's own
 * start-up path is _handleVisibilityChange: on native it calls startAutoRefresh(); on web it
 * registers the tab-visibility handler (refresh only while the tab is visible). The public
 * startAutoRefresh() would run the ticker on web but leave that handler off, so it is only the
 * fallback when the client does not have _handleVisibilityChange. stopAutoRefresh() first clears
 * any handler and ticker, so the restart can never register the handler twice.
 */
export async function restartAutoRefresh(auth: AutoRefreshAuth): Promise<void> {
  const handleVisibility = (auth as { _handleVisibilityChange?: () => Promise<unknown> })._handleVisibilityChange;
  if (typeof handleVisibility !== 'function') {
    await auth.startAutoRefresh();
    return;
  }
  await auth.stopAutoRefresh();
  await handleVisibility.call(auth);
}

export interface AutoRefreshResume {
  /** Sign-out stopped the refresh ticker (call it where stopAutoRefresh is called). */
  markStopped: () => void;
  /** Feed every auth event. Restarts on the first SIGNED_IN after markStopped, once; returns
   *  true when it restarted. Never rejects and never logs. */
  onAuthEvent: (event: string) => boolean;
}

/** Sign-out stops the ticker and nothing else restarts it, so without this a later sign-in in the
 *  same app run would have no background token refresh. */
export function createAutoRefreshResume(restart: () => unknown): AutoRefreshResume {
  let stoppedBySignOut = false;
  return {
    markStopped: () => { stoppedBySignOut = true; },
    onAuthEvent: (event) => {
      if (event !== 'SIGNED_IN' || !stoppedBySignOut) return false;
      stoppedBySignOut = false;
      try { Promise.resolve(restart()).catch(() => { /* best-effort */ }); } catch { /* best-effort */ }
      return true;
    },
  };
}

const TIMED_OUT = Symbol('timedOut');

function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/**
 * Signs out, local first:
 * 1. clearLocal, synchronously, so callers can fire and forget this from the UI;
 * 2. read the access token once and run beforeServerSignOut while the session is still stored,
 *    both within PRE_REMOVAL_BUDGET_MS;
 * 3. remove the stored session (no network), stop the refresh ticker, then reconcile, so a
 *    reconcile or an app kill from here on sees no session;
 * 4. revoke the SAVED token on the server under the timeout. The revoke never touches local
 *    storage, so a late answer cannot remove a session someone signed in with afterwards (the
 *    client's own signOut() calls _removeSession whenever its request finally completes).
 * Never rejects, and never logs error bodies or tokens.
 */
export async function runSignOut(deps: SignOutDeps): Promise<SignOutResult> {
  try { deps.clearLocal?.(); } catch { /* the session must still be removed */ }

  let tokenRead: string | null = null;
  const budget = Math.min(deps.beforeServerSignOutTimeoutMs ?? PRE_REMOVAL_BUDGET_MS, PRE_REMOVAL_BUDGET_MS);
  try {
    await within((async () => {
      try { tokenRead = (await deps.getAccessToken()) || null; } catch { /* no revoke */ }
      if (deps.beforeServerSignOut) {
        try { await deps.beforeServerSignOut(); } catch { /* best-effort */ }
      }
    })(), budget);
  } catch { /* best-effort */ }
  // Snapshot: a token that arrives after the budget is not used.
  const savedJwt: string | null = tokenRead;

  for (const key of authStorageEntries(deps.storageKey)) {
    try { await deps.storage.removeItem(key); } catch { /* keep removing the rest */ }
  }
  try { await deps.stopAutoRefresh(); } catch { /* ignore */ }
  try { deps.reconcile?.(); } catch { /* ignore */ }

  if (!savedJwt) return { serverRevoked: false };
  let serverRevoked = false;
  try {
    const result = await within(Promise.resolve().then(() => deps.revokeSession(savedJwt)), deps.timeoutMs ?? SIGN_OUT_TIMEOUT_MS);
    serverRevoked = result !== TIMED_OUT && !result?.error;
  } catch { /* treated as not revoked */ }
  return { serverRevoked };
}
