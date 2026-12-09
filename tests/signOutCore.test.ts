// Sign-out core (src/lib/signOutCore.ts): a failed or stalled server sign-out must still leave
// this device signed out. Driven with a real supabase-js client over an in-memory storage and a
// mocked fetch, so getSession() is the client's own answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { authStorageEntries, authStorageKeyFor, PRE_REMOVAL_BUDGET_MS, runSignOut } from '../src/lib/signOutCore';

const URL_ = 'https://abcdefghijklmnopqrst.supabase.co';
const KEY = authStorageKeyFor(URL_);

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: async (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: async (k: string, v: string) => { m.set(k, v); },
    removeItem: async (k: string) => { m.delete(k); },
  };
}

function fakeSession(n = 1) {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: `test-access-${n}`, refresh_token: `test-refresh-${n}`, token_type: 'bearer',
    expires_in: 3600, expires_at: now + 3600,
    user: { id: `00000000-0000-0000-0000-00000000000${n}`, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
  };
}

// 'held': /logout waits until release(status) is called.
type LogoutMode = 'ok' | '500' | 'hang' | 'held';

function setup(mode: LogoutMode) {
  const logoutCalls: { url: string; authorization: string | null }[] = [];
  let release: (status: number) => void = () => {};
  let logoutStarted: () => void = () => {};
  const started = new Promise<void>((r) => { logoutStarted = r; });
  const storage = memoryStorage();
  storage.m.set(KEY, JSON.stringify(fakeSession()));
  storage.m.set(`${KEY}-code-verifier`, 'verifier');
  storage.m.set(`${KEY}-user`, JSON.stringify({ user: fakeSession().user }));
  const fetchMock = async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.includes('/logout')) {
      logoutCalls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
      logoutStarted();
      if (mode === 'ok') return new Response(null, { status: 204 });
      if (mode === '500') return new Response(JSON.stringify({ msg: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } });
      if (mode === 'held') {
        return new Promise<Response>((resolve) => {
          release = (status) => resolve(status === 204
            ? new Response(null, { status })
            : new Response(JSON.stringify({ msg: 'no' }), { status, headers: { 'content-type': 'application/json' } }));
        });
      }
      return new Promise<Response>(() => { /* never settles */ });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = createClient(URL_, 'anon-test-key', {
    auth: { storage, storageKey: KEY, autoRefreshToken: false, persistSession: true, detectSessionInUrl: false },
    global: { fetch: fetchMock as any },
  });
  let stopped = 0;
  let reconciled = 0;
  const deps = {
    getAccessToken: async () => (await client.auth.getSession()).data.session?.access_token ?? null,
    revokeSession: (jwt: string) => client.auth.admin.signOut(jwt),
    storage,
    storageKey: KEY,
    stopAutoRefresh: () => { stopped += 1; return client.auth.stopAutoRefresh(); },
    reconcile: () => { reconciled += 1; },
    timeoutMs: 50,
  };
  return { client, storage, deps, counts: () => ({ stopped, reconciled }), logoutCalls, started, release: (s: number) => release(s) };
}

test('authStorageKeyFor matches the supabase-js default key, so stored sessions survive', () => {
  const c = createClient(URL_, 'anon-test-key', { auth: { persistSession: false } });
  assert.equal(KEY, (c as any).storageKey);
  assert.equal(KEY, 'sb-abcdefghijklmnopqrst-auth-token');
  assert.deepEqual(authStorageEntries('k'), ['k', 'k-code-verifier', 'k-user']);
});

test('the seeded session is visible before sign-out', async () => {
  const { client } = setup('ok');
  const { data } = await client.auth.getSession();
  assert.ok(data.session);
});

test('server 500: the stored session is still removed and reconcile runs', async () => {
  const { client, storage, deps, counts } = setup('500');
  const r = await runSignOut(deps);
  assert.equal(r.serverRevoked, false);
  const { data } = await client.auth.getSession();
  assert.equal(data.session, null);
  assert.equal(storage.m.size, 0);
  assert.deepEqual(counts(), { stopped: 1, reconciled: 1 });
});

test('server stall: after the timeout the stored session is removed and reconcile runs', async () => {
  const { client, storage, deps, counts } = setup('hang');
  const r = await runSignOut(deps);
  assert.equal(r.serverRevoked, false);
  const { data } = await client.auth.getSession();
  assert.equal(data.session, null);
  assert.equal(storage.m.size, 0);
  assert.deepEqual(counts(), { stopped: 1, reconciled: 1 });
});

// Spec change (D4): the local session is now always removed first, so the success path also stops
// the ticker and reconciles (was { stopped: 0, reconciled: 0 }).
test('server success: signed out, revoked, local removal and reconcile still run', async () => {
  const { client, storage, deps, counts } = setup('ok');
  const r = await runSignOut(deps);
  assert.equal(r.serverRevoked, true);
  const { data } = await client.auth.getSession();
  assert.equal(data.session, null);
  assert.equal(storage.m.size, 0);
  assert.deepEqual(counts(), { stopped: 1, reconciled: 1 });
});

test('the stored session is gone and reconcile has run BEFORE the server call resolves', async () => {
  const { client, storage, deps, counts, started, release } = setup('held');
  let settled = false;
  const p = runSignOut({ ...deps, timeoutMs: 5000 }).then((r) => { settled = true; return r; });
  await started;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settled, false);
  assert.equal(storage.m.size, 0);
  assert.equal((await client.auth.getSession()).data.session, null);
  assert.deepEqual(counts(), { stopped: 1, reconciled: 1 });
  release(204);
  assert.equal((await p).serverRevoked, true);
});

test('a /logout that completes after user B signed in leaves B signed in, with no SIGNED_OUT', async () => {
  const { client, storage, deps, started, release } = setup('held');
  const p = runSignOut({ ...deps, timeoutMs: 5000 });
  await started;
  // User B signs in on the same device while A's revoke is still in flight.
  storage.m.set(KEY, JSON.stringify(fakeSession(2)));
  const events: string[] = [];
  const { data: sub } = client.auth.onAuthStateChange((e) => { events.push(e); });
  // 401 is one of the answers on which the client's own signOut() removes the stored session.
  release(401);
  const r = await p;
  await new Promise((res) => setTimeout(res, 10));
  sub.subscription.unsubscribe();
  assert.equal(r.serverRevoked, false);
  assert.equal(JSON.parse(storage.m.get(KEY)!).user.id, fakeSession(2).user.id);
  assert.equal((await client.auth.getSession()).data.session?.user.id, fakeSession(2).user.id);
  assert.ok(!events.includes('SIGNED_OUT'), `events: ${events.join(',')}`);
});

test('the revoke sends the token saved before removal, global scope', async () => {
  const { deps, logoutCalls } = setup('ok');
  await runSignOut(deps);
  assert.equal(logoutCalls.length, 1);
  assert.equal(logoutCalls[0].authorization, `Bearer ${fakeSession(1).access_token}`);
  assert.match(logoutCalls[0].url, /\/logout\?scope=global$/);
});

test('no stored session: nothing is revoked and nothing is sent', async () => {
  const { storage, deps, logoutCalls, counts } = setup('ok');
  storage.m.clear();
  const r = await runSignOut(deps);
  assert.equal(r.serverRevoked, false);
  assert.equal(logoutCalls.length, 0);
  assert.deepEqual(counts(), { stopped: 1, reconciled: 1 });
});

test("clearLocal runs synchronously, before any await", async () => {
  const { deps } = setup('hang');
  let cleared = false;
  const p = runSignOut({ ...deps, clearLocal: () => { cleared = true; } });
  assert.equal(cleared, true);
  await p;
});

test('a throwing revoke is treated as not revoked and still removes the session', async () => {
  const { client, deps } = setup('ok');
  const r = await runSignOut({ ...deps, revokeSession: () => Promise.reject(new Error('network')) });
  assert.equal(r.serverRevoked, false);
  assert.equal((await client.auth.getSession()).data.session, null);
});

test('beforeServerSignOut runs while the session still exists; its failure is ignored', async () => {
  const { client, deps } = setup('ok');
  let sawSession = false;
  const r = await runSignOut({
    ...deps,
    beforeServerSignOut: async () => {
      sawSession = !!(await client.auth.getSession()).data.session;
      throw new Error('push delete failed');
    },
  });
  assert.equal(sawSession, true);
  assert.equal(r.serverRevoked, true);
});

test('a stalled beforeServerSignOut does not block the sign-out', async () => {
  const { client, deps } = setup('ok');
  const r = await runSignOut({ ...deps, beforeServerSignOut: () => new Promise(() => {}), beforeServerSignOutTimeoutMs: 20 });
  assert.equal(r.serverRevoked, true);
  assert.equal((await client.auth.getSession()).data.session, null);
});

test('a stalled beforeServerSignOut delays local removal by at most PRE_REMOVAL_BUDGET_MS, even if asked for more', async () => {
  const { storage, deps, started } = setup('held');
  const t0 = Date.now();
  void runSignOut({ ...deps, beforeServerSignOut: () => new Promise(() => {}), beforeServerSignOutTimeoutMs: 60000, timeoutMs: 20 });
  await started;
  const waited = Date.now() - t0;
  assert.equal(storage.m.size, 0);
  assert.ok(waited < PRE_REMOVAL_BUDGET_MS + 400, `waited ${waited}ms`);
  assert.ok(PRE_REMOVAL_BUDGET_MS <= 1500);
});
