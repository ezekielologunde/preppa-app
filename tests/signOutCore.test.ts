// Sign-out core (src/lib/signOutCore.ts): a failed or stalled server sign-out must still leave
// this device signed out. Driven with a real supabase-js client over an in-memory storage and a
// mocked fetch, so getSession() is the client's own answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { authStorageEntries, authStorageKeyFor, runSignOut } from '../src/lib/signOutCore';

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

function fakeSession() {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: 'test-access', refresh_token: 'test-refresh', token_type: 'bearer',
    expires_in: 3600, expires_at: now + 3600,
    user: { id: '00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
  };
}

type LogoutMode = 'ok' | '500' | 'hang';

function setup(mode: LogoutMode) {
  const storage = memoryStorage();
  storage.m.set(KEY, JSON.stringify(fakeSession()));
  storage.m.set(`${KEY}-code-verifier`, 'verifier');
  storage.m.set(`${KEY}-user`, JSON.stringify({ user: fakeSession().user }));
  const fetchMock = async (input: any) => {
    const url = String(input?.url ?? input);
    if (url.includes('/logout')) {
      if (mode === 'ok') return new Response(null, { status: 204 });
      if (mode === '500') return new Response(JSON.stringify({ msg: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } });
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
    serverSignOut: () => client.auth.signOut(),
    storage,
    storageKey: KEY,
    stopAutoRefresh: () => { stopped += 1; return client.auth.stopAutoRefresh(); },
    reconcile: () => { reconciled += 1; },
    timeoutMs: 50,
  };
  return { client, storage, deps, counts: () => ({ stopped, reconciled }) };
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

test('server success: signed out, revoked, no fallback needed', async () => {
  const { client, deps, counts } = setup('ok');
  const r = await runSignOut(deps);
  assert.equal(r.serverRevoked, true);
  const { data } = await client.auth.getSession();
  assert.equal(data.session, null);
  assert.deepEqual(counts(), { stopped: 0, reconciled: 0 });
});

test("clearLocal runs synchronously, before any await", async () => {
  const { deps } = setup('hang');
  let cleared = false;
  const p = runSignOut({ ...deps, clearLocal: () => { cleared = true; } });
  assert.equal(cleared, true);
  await p;
});

test('a throwing signOut is treated as not revoked and still removes the session', async () => {
  const { client, deps } = setup('ok');
  const r = await runSignOut({ ...deps, serverSignOut: () => Promise.reject(new Error('network')) });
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
