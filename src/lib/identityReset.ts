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

/** Whether cart, favourites and tip must be wiped for this transition. */
export function shouldWipeUserScopedData({ reason, prevUid, nextUid }: IdentityTransition): boolean {
  if (reason === 'logout' || reason === 'deleteAccount') return true;
  if (prevUid && !nextUid) return true; // a signed-in person left (expired or revoked session)
  if (prevUid && nextUid && prevUid !== nextUid) return true; // a different person signed in
  return false; // guest stays guest, same person, or a guest signs in (keeps the guest cart)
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
