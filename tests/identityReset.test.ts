// Identity reset (src/lib/identityReset.ts): sign-out and person changes must not leave the
// previous person's name, cart or favourites on a shared phone, while a guest's own cart must
// survive the reconcile that runs on every foreground.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_TIP, namesFromAccount, resetIdentityState, shouldWipeUserScopedData } from '../src/lib/identityReset';

/** Records every setter call, starting from a signed-in person's state. */
function recorder() {
  const state: Record<string, unknown> = {
    uid: 'user-a', name: 'Alice Ade', firstName: 'Alice', avatarUrl: 'https://x/a.png', notifs: [{ id: 'n1' }],
    threadUnread: 3, payoutsEnabled: true, approvalNoticePending: true, prepperStatus: 'approved',
    ownKitchenId: 'k1', isAdmin: true, isPrepPlus: true, prepplusUntil: '2027-01-01',
    orders: [{ id: 'o1' }], addresses: [{ id: 'a1' }], addressId: 'a1',
    cart: [{ key: 'meal-1', qty: 2 }], fav: new Set(['meal-1']), tip: 5,
  };
  const setters = new Proxy({} as any, {
    get: (_t, prop: string) => (v: unknown) => {
      const field = prop.slice(3, 4).toLowerCase() + prop.slice(4);
      state[field] = v;
    },
  });
  return { state, setters };
}

function assertIdentityCleared(state: Record<string, unknown>) {
  assert.equal(state.uid, null);
  assert.equal(state.name, '');
  assert.equal(state.firstName, '');
  assert.equal(state.avatarUrl, null);
  assert.deepEqual(state.notifs, []);
  assert.equal(state.threadUnread, 0);
  assert.equal(state.payoutsEnabled, false);
  assert.equal(state.approvalNoticePending, false);
  assert.equal(state.prepperStatus, 'none');
  assert.equal(state.ownKitchenId, null);
  assert.equal(state.isAdmin, false);
  assert.equal(state.isPrepPlus, false);
  assert.equal(state.prepplusUntil, null);
  assert.deepEqual(state.orders, []);
  assert.deepEqual(state.addresses, []);
  assert.equal(state.addressId, '');
}

function reconcileSignedOut(prevUid: string | null) {
  const { state, setters } = recorder();
  resetIdentityState(setters, { wipeUserScoped: shouldWipeUserScopedData({ reason: 'reconcile', prevUid, nextUid: null }) });
  return state;
}

test("a guest's cart survives a foreground reconcile while already signed out", () => {
  const state = reconcileSignedOut(null);
  assertIdentityCleared(state);
  assert.deepEqual(state.cart, [{ key: 'meal-1', qty: 2 }]);
  assert.deepEqual([...(state.fav as Set<string>)], ['meal-1']);
  assert.equal(state.tip, 5);
});

test('signed-in to signed-out wipes cart, favourites and tip (expired or revoked session)', () => {
  const state = reconcileSignedOut('user-a');
  assertIdentityCleared(state);
  assert.deepEqual(state.cart, []);
  assert.equal((state.fav as Set<string>).size, 0);
  assert.equal(state.tip, DEFAULT_TIP);
});

test('a different person signing in (uid A to uid B) wipes user-scoped data first', () => {
  assert.equal(shouldWipeUserScopedData({ reason: 'reconcile', prevUid: 'user-a', nextUid: 'user-b' }), true);
});

test('the same person, or a guest signing in, keeps the cart', () => {
  assert.equal(shouldWipeUserScopedData({ reason: 'reconcile', prevUid: 'user-a', nextUid: 'user-a' }), false);
  assert.equal(shouldWipeUserScopedData({ reason: 'reconcile', prevUid: null, nextUid: 'user-a' }), false);
  assert.equal(shouldWipeUserScopedData({ reason: 'reconcile', prevUid: null, nextUid: null }), false);
});

test('logout and deleteAccount always wipe, whatever the uids', () => {
  for (const reason of ['logout', 'deleteAccount'] as const) {
    assert.equal(shouldWipeUserScopedData({ reason, prevUid: null, nextUid: null }), true);
    const { state, setters } = recorder();
    resetIdentityState(setters, { wipeUserScoped: shouldWipeUserScopedData({ reason, prevUid: 'user-a', nextUid: null }) });
    assertIdentityCleared(state);
    assert.deepEqual(state.cart, []);
  }
});

test('a null display_name does not inherit the previous name', () => {
  const state: { name: string; firstName: string } = { name: 'Alice Ade', firstName: 'Alice' };
  Object.assign(state, namesFromAccount({ displayName: null, firstName: null }));
  assert.deepEqual(state, { name: '', firstName: '' });
  assert.deepEqual(namesFromAccount({ displayName: 'Bola Bee', firstName: 'Bola' }), { name: 'Bola Bee', firstName: 'Bola' });
});
