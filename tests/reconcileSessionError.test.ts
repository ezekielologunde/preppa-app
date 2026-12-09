// Reconcile on a getSession error (src/lib/identityReset.ts, fetchAccountState, reconcileAccount):
// after an offline token refresh auth-js answers {session: null, error} but keeps the stored
// session. That is not "signed out": the uid and the cart must survive until the network returns.
// Only a clean {session: null, error: null} signs the store out.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  identityAfterAccountFetch, nextUidAfterReconcileError, resetIdentityState, sessionUidOrThrow,
  shouldWipeUserScopedData, type SessionRead, type UidAfterReconcileError,
} from '../src/lib/identityReset';

const OFFLINE: SessionRead = { data: { session: null }, error: new Error('Failed to fetch') };
const SIGNED_OUT: SessionRead = { data: { session: null }, error: null };
const signedIn = (id: string): SessionRead => ({ data: { session: { user: { id } } }, error: null });

test('sessionUidOrThrow: an error throws, a clean null is signed out, a session gives its uid', () => {
  assert.throws(() => sessionUidOrThrow(OFFLINE));
  assert.throws(() => sessionUidOrThrow({ data: { session: signedIn('user-a').data.session }, error: new Error('x') }));
  assert.throws(() => sessionUidOrThrow({ data: { session: { user: null } }, error: null }), 'a session without a user is not clean');
  assert.equal(sessionUidOrThrow(SIGNED_OUT), null);
  assert.equal(sessionUidOrThrow(signedIn('user-a')), 'user-a');
});

test('the thrown error carries no session or token text', () => {
  const read: SessionRead = { data: { session: null }, error: new Error('refresh_token=secret-token') };
  assert.throws(() => sessionUidOrThrow(read), (e: Error) => !e.message.includes('secret-token'));
});

test('identityAfterAccountFetch: an error on the reconcile\'s own read throws', () => {
  assert.throws(() => identityAfterAccountFetch({ signedIn: true, sessionRead: OFFLINE, lastUid: 'user-a' }));
  assert.throws(() => identityAfterAccountFetch({ signedIn: false, sessionRead: OFFLINE, lastUid: 'user-a' }));
});

test('identityAfterAccountFetch: clean answers sign out, keep the same person, or reset for a new one', () => {
  assert.deepEqual(identityAfterAccountFetch({ signedIn: false, sessionRead: SIGNED_OUT, lastUid: 'user-a' }), { uid: null, reset: true });
  assert.deepEqual(identityAfterAccountFetch({ signedIn: true, sessionRead: SIGNED_OUT, lastUid: 'user-a' }), { uid: null, reset: true });
  assert.deepEqual(identityAfterAccountFetch({ signedIn: true, sessionRead: signedIn('user-a'), lastUid: 'user-a' }), { uid: 'user-a', reset: false });
  assert.deepEqual(identityAfterAccountFetch({ signedIn: true, sessionRead: signedIn('user-b'), lastUid: 'user-a' }), { uid: 'user-b', reset: true });
  assert.deepEqual(identityAfterAccountFetch({ signedIn: true, sessionRead: signedIn('user-b'), lastUid: null }), { uid: 'user-b', reset: false });
});

/**
 * The identity half of reconcileAccount, run against an injected getSession with the store's own
 * rules: fetchAccountState reads the session first, the reconcile reads it again, and any throw
 * takes the failure path, which reads it once more in its own try/catch.
 */
async function reconcileIdentity(getSession: () => Promise<SessionRead>, start: { uid: string | null }) {
  const state: Record<string, unknown> = { uid: start.uid, cart: [{ key: 'meal-1', qty: 2 }], fav: new Set(['meal-1']), tip: 5 };
  const setters = new Proxy({} as any, {
    get: (_t, prop: string) => (v: unknown) => { state[prop.slice(3, 4).toLowerCase() + prop.slice(4)] = v; },
  });
  const lastUid = start.uid;
  const apply = (next: UidAfterReconcileError) => {
    if (next.reset) {
      const wipeUserScoped = shouldWipeUserScopedData({ reason: 'reconcile', prevUid: lastUid, nextUid: next.uid });
      resetIdentityState(setters, { wipeUserScoped });
    }
    state.uid = next.uid;
  };
  try {
    const accountUid = sessionUidOrThrow(await getSession()); // fetchAccountState
    apply(identityAfterAccountFetch({ signedIn: accountUid !== null, sessionRead: await getSession(), lastUid }));
  } catch {
    try {
      const read = await getSession();
      apply(nextUidAfterReconcileError({ getSessionResult: { error: read.error, session: read.data.session }, lastUid }));
    } catch {
      apply(nextUidAfterReconcileError({ getSessionResult: 'threw', lastUid }));
    }
  }
  return state;
}

test('offline refresh error: the uid is kept and the cart, favourites and tip are NOT wiped', async () => {
  const state = await reconcileIdentity(async () => OFFLINE, { uid: 'user-a' });
  assert.equal(state.uid, 'user-a');
  assert.deepEqual(state.cart, [{ key: 'meal-1', qty: 2 }]);
  assert.deepEqual([...(state.fav as Set<string>)], ['meal-1']);
  assert.equal(state.tip, 5);
});

test('an error on the second read only (fetchAccountState read fine) still keeps uid and cart', async () => {
  const reads = [signedIn('user-a'), OFFLINE, OFFLINE];
  const state = await reconcileIdentity(async () => reads.shift()!, { uid: 'user-a' });
  assert.equal(state.uid, 'user-a');
  assert.deepEqual(state.cart, [{ key: 'meal-1', qty: 2 }]);
});

test('getSession throwing keeps the uid and the cart', async () => {
  const state = await reconcileIdentity(async () => { throw new Error('SecureStore locked'); }, { uid: 'user-a' });
  assert.equal(state.uid, 'user-a');
  assert.deepEqual(state.cart, [{ key: 'meal-1', qty: 2 }]);
});

test('a clean no-session answer signs the store out and wipes the signed-in person\'s cart', async () => {
  const state = await reconcileIdentity(async () => SIGNED_OUT, { uid: 'user-a' });
  assert.equal(state.uid, null);
  assert.deepEqual(state.cart, []);
  assert.equal((state.fav as Set<string>).size, 0);
});

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8').replace(/\r\n/g, '\n');

test('wiring (secondary): fetchAccountState and reconcileAccount read the session through the rules', () => {
  const supa = read('src/lib/supabase.ts');
  const fetchAt = supa.indexOf('export async function fetchAccountState()');
  const body = supa.slice(fetchAt, supa.indexOf('\n}\n', fetchAt));
  assert.match(body, /const uid = sessionUidOrThrow\(await supabase\.auth\.getSession\(\)\);/);
  assert.doesNotMatch(body, /const \{ data: sess \} = await supabase\.auth\.getSession\(\)/);
  const store = read('src/store/store.tsx');
  const start = store.indexOf('const reconcileAccount = useCallback(');
  const recon = store.slice(start, store.indexOf('}, [refreshAddresses, refreshOrders', start));
  assert.match(recon, /identityAfterAccountFetch\(\{ signedIn: s\.signedIn, sessionRead, lastUid: lastUidRef\.current \}\)/);
  assert.match(recon, /if \(reset\) resetIdentity\('reconcile', nextUid\);/);
});
