// Identity reset: what the store clears when nobody is signed in, or when the person changes.
//
// Pure: no React, no React Native. src/store/store.tsx passes its state setters in, so logout(),
// deleteAccount() and the account reconcile all clear the same fields through one function and
// cannot drift apart. Tested in tests/identityReset.test.ts.
//
// Two groups:
// - identity and account data (uid, names, avatar, notifications, roles, orders, addresses):
//   cleared every time nobody is signed in, and before a different person's data loads;
// - user-scoped data a guest can also build (cart, favourites, tip): cleared only when a
//   signed-in person leaves (logout, deleteAccount, signed-in to signed-out) or a DIFFERENT
//   person signs in, so a guest's cart survives the reconcile that runs on every foreground.

/** The tip the store starts with (and resets to after an order). */
export const DEFAULT_TIP = 2;

export type IdentityResetReason = 'logout' | 'deleteAccount' | 'reconcile';

export interface IdentityTransition {
  reason: IdentityResetReason;
  /** The uid the store last loaded data for (null: a guest, or nothing loaded yet). */
  prevUid: string | null;
  /** The uid the session now holds (null: signed out). */
  nextUid: string | null;
}

/**
 * The identity generation after a reset. logout(), deleteAccount() and any reset that changes the
 * uid (a reconcile that signs the store out or swaps the person included) start a new generation,
 * so a reconcile that started before it knows its answer is about the old person. A reconcile
 * reset that keeps the uid keeps the generation: it must not mark its own result stale. The
 * reconcile that changed the uid adopts the new generation itself (store.tsx reconcileAccount).
 */
export function identityGenerationAfterReset(gen: number, { reason, prevUid, nextUid }: IdentityTransition): number {
  if (reason === 'reconcile' && prevUid === nextUid) return gen;
  return gen + 1;
}

/** Whether a reconcile that started at generation startedAt may still write to the store. */
export function reconcileIsCurrent(startedAt: number, current: number): boolean {
  return startedAt === current;
}

/** A load's result, or 'stale' when an identity reset happened while it ran. */
export type IdentityLoad<T> = { status: 'ok'; value: T } | { status: 'failed' } | { status: 'stale' };

/**
 * Runs load and reports its result only if the identity generation did not move while it ran.
 * A logout or deleteAccount meanwhile makes the result the old person's, success or failure:
 * 'stale', so the caller writes nothing into the signed-out (or next person's) store.
 */
export async function loadForCurrentIdentity<T>(generation: () => number, load: () => Promise<T>): Promise<IdentityLoad<T>> {
  const startedAt = generation();
  try {
    const value = await load();
    return reconcileIsCurrent(startedAt, generation()) ? { status: 'ok', value } : { status: 'stale' };
  } catch {
    return reconcileIsCurrent(startedAt, generation()) ? { status: 'failed' } : { status: 'stale' };
  }
}

/** Whether cart, favourites and tip must be wiped for this transition. */
export function shouldWipeUserScopedData({ reason, prevUid, nextUid }: IdentityTransition): boolean {
  if (reason === 'logout' || reason === 'deleteAccount') return true;
  if (prevUid && !nextUid) return true; // a signed-in person left (expired or revoked session)
  if (prevUid && nextUid && prevUid !== nextUid) return true; // a different person signed in
  return false; // guest stays guest, same person, or a guest signs in (keeps the guest cart)
}

/** What the reconcile's failure path read from the stored session: getSession's own answer, or
 *  'threw' when getSession itself threw (e.g. a locked SecureStore). */
export type ReconcileSessionRead =
  | 'threw'
  | { error: unknown; session: { user?: { id?: string | null } | null } | null };

export interface UidAfterReconcileError {
  /** The uid the store should hold. */
  uid: string | null;
  /** True: apply it through resetIdentity('reconcile', uid) so names and account data clear too. */
  reset: boolean;
}

/**
 * The uid after a reconcile whose account fetch failed. Only a clean answer of "no session"
 * (getSession succeeded, no error, session null) signs the store out; an error or a throw keeps
 * the last uid, so a storage hiccup never logs a real user out. A different uid in the session
 * gets the same different-person reset as a successful reconcile.
 */
export function nextUidAfterReconcileError({ getSessionResult, lastUid }: {
  getSessionResult: ReconcileSessionRead;
  lastUid: string | null;
}): UidAfterReconcileError {
  if (getSessionResult === 'threw' || getSessionResult.error) return { uid: lastUid, reset: false };
  if (getSessionResult.session === null) return { uid: null, reset: true };
  const sessionUid = getSessionResult.session.user?.id;
  if (!sessionUid) return { uid: lastUid, reset: false }; // a session without a user is not a clean "signed out"
  return { uid: sessionUid, reset: shouldWipeUserScopedData({ reason: 'reconcile', prevUid: lastUid, nextUid: sessionUid }) };
}

/** One getSession answer, in the shape auth-js returns it. */
export interface SessionRead {
  data: { session: { user?: { id?: string | null } | null } | null };
  error: unknown;
}

/**
 * The uid in a getSession answer; null only for a clean "no session" (no error, session null).
 * Throws when getSession reported an error: after a refresh that failed retryably (offline, app
 * foregrounded after the token expired) auth-js answers {session: null, error} but keeps the stored
 * session, so reading that as "signed out" would wipe a signed-in person's cart. A session without a
 * user is not a clean answer either. The throw sends the reconcile down its failure path, where
 * nextUidAfterReconcileError keeps the last uid. Never puts the session or its tokens in the error.
 */
export function sessionUidOrThrow(read: SessionRead): string | null {
  if (read.error) throw new Error('The session could not be read.');
  if (read.data.session === null) return null;
  const uid = read.data.session.user?.id;
  if (!uid) throw new Error('The session has no user.');
  return uid;
}

/**
 * The uid after a successful account fetch, from the reconcile's own session read. reset: apply it
 * through resetIdentity('reconcile', uid), always when signed out (account data clears) and for a
 * different person. Throws like sessionUidOrThrow when that read reported an error.
 */
export function identityAfterAccountFetch({ signedIn, sessionRead, lastUid }: {
  signedIn: boolean;
  sessionRead: SessionRead;
  lastUid: string | null;
}): UidAfterReconcileError {
  const sessionUid = sessionUidOrThrow(sessionRead);
  const uid = signedIn ? sessionUid : null;
  if (!uid) return { uid: null, reset: true };
  return { uid, reset: shouldWipeUserScopedData({ reason: 'reconcile', prevUid: lastUid, nextUid: uid }) };
}

/** The names the store shows for a signed-in account: the server's values, empty when unset,
 *  so a new person with no display name never inherits the previous person's name. */
export function namesFromAccount(s: { displayName: string | null; firstName: string | null }): { name: string; firstName: string } {
  return { name: s.displayName ?? '', firstName: s.firstName ?? '' };
}

export interface IdentitySetters {
  setUid: (v: null) => void;
  setName: (v: string) => void;
  setFirstName: (v: string) => void;
  setAvatarUrl: (v: null) => void;
  setNotifs: (v: never[]) => void;
  setNotificationsLoading: (v: boolean) => void;
  setNotificationsError: (v: string) => void;
  setThreadUnread: (v: number) => void;
  setPayoutsEnabled: (v: boolean) => void;
  setApprovalNoticePending: (v: boolean) => void;
  setPrepperStatus: (v: 'none') => void;
  setOwnKitchenId: (v: null) => void;
  setIsAdmin: (v: boolean) => void;
  setIsPrepPlus: (v: boolean) => void;
  setPrepplusUntil: (v: null) => void;
  setOrders: (v: never[]) => void;
  setOrdersError: (v: string) => void;
  setOrdersLoading: (v: boolean) => void;
  setAddresses: (v: never[]) => void;
  setAddressId: (v: string) => void;
  setAddressesError: (v: string) => void;
  setAddressesLoading: (v: boolean) => void;
}

export interface UserScopedSetters {
  setCart: (v: never[]) => void;
  setFav: (v: Set<string>) => void;
  setTip: (v: number) => void;
}

/** Clears identity and account data; clears cart, favourites and tip only when wipeUserScoped. */
export function resetIdentityState(set: IdentitySetters & UserScopedSetters, opts: { wipeUserScoped: boolean }): void {
  set.setUid(null);
  set.setName('');
  set.setFirstName('');
  set.setAvatarUrl(null);
  set.setNotifs([]);
  set.setNotificationsLoading(false);
  set.setNotificationsError('');
  set.setThreadUnread(0);
  set.setPayoutsEnabled(false);
  set.setApprovalNoticePending(false);
  set.setPrepperStatus('none');
  set.setOwnKitchenId(null);
  set.setIsAdmin(false);
  set.setIsPrepPlus(false);
  set.setPrepplusUntil(null);
  set.setOrders([]);
  set.setOrdersError('');
  set.setOrdersLoading(false);
  set.setAddresses([]);
  set.setAddressId('');
  set.setAddressesError('');
  set.setAddressesLoading(false);
  if (opts.wipeUserScoped) {
    set.setCart([]);
    set.setFav(new Set());
    set.setTip(DEFAULT_TIP);
  }
}
