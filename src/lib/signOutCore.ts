// Sign-out core: clears this device's sign-in even when the server cannot be reached.
//
// Pure: no React, no React Native, no Supabase import. supabase.ts wires the real client in;
// tests/signOutCore.test.ts drives it with a real supabase-js client over a mocked fetch.
//
// Why: supabase-js signOut() RETURNS { error } instead of throwing, and on any error other than
// 401/403/404 it returns before removing the stored session, so a failed or stalled sign-out used
// to leave the next person on the phone signed in as the previous user.

/** How long the server sign-out may take before the local session is removed without it. */
export const SIGN_OUT_TIMEOUT_MS = 8000;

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
   *  before the server sign-out; its failures and timeouts are ignored. */
  beforeServerSignOut?: () => Promise<unknown>;
  beforeServerSignOutTimeoutMs?: number;
  /** The client's signOut, e.g. () => supabase.auth.signOut(). Returns { error }. */
  serverSignOut: () => Promise<{ error: unknown }>;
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
 * Signs out. clearLocal runs synchronously before this returns its promise, so callers can fire
 * and forget it from the UI. Never rejects, and never logs error bodies or tokens.
 */
export async function runSignOut(deps: SignOutDeps): Promise<SignOutResult> {
  try { deps.clearLocal?.(); } catch { /* the session must still be removed */ }

  if (deps.beforeServerSignOut) {
    try {
      await within(Promise.resolve().then(deps.beforeServerSignOut), deps.beforeServerSignOutTimeoutMs ?? 3000);
    } catch { /* best-effort */ }
  }

  let serverRevoked = false;
  try {
    const result = await within(Promise.resolve().then(deps.serverSignOut), deps.timeoutMs ?? SIGN_OUT_TIMEOUT_MS);
    serverRevoked = result !== TIMED_OUT && !result?.error;
  } catch { /* treated as not revoked */ }

  if (!serverRevoked) {
    // The client kept its stored session (error) or may still be waiting (timeout): remove it
    // here without the network, so this device is signed out either way.
    for (const key of authStorageEntries(deps.storageKey)) {
      try { await deps.storage.removeItem(key); } catch { /* keep removing the rest */ }
    }
    try { await deps.stopAutoRefresh(); } catch { /* ignore */ }
    try { deps.reconcile?.(); } catch { /* ignore */ }
  }
  return { serverRevoked };
}
