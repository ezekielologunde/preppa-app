// Sign-out stops supabase-js background token refresh (stopAutoRefresh) and nothing else starts it
// again, so a later sign-in in the same app run had no refresh. createAutoRefreshResume restarts it
// on the first SIGNED_IN after a sign-out; restartAutoRefresh restores what the client set up at
// start-up (on web: the tab-visibility handler too). Driven with a real supabase-js client over a
// mocked fetch, plus source checks of the wiring in supabase.ts and the store.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { authStorageKeyFor, createAutoRefreshResume, restartAutoRefresh, runSignOut } from '../src/lib/signOutCore';

const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const URL_ = 'https://abcdefghijklmnopqrst.supabase.co';
const KEY = authStorageKeyFor(URL_);

function fakeSession(n: number) {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: `test-access-${n}`, refresh_token: `test-refresh-${n}`, token_type: 'bearer',
    expires_in: 3600, expires_at: now + 3600,
    user: { id: `00000000-0000-0000-0000-00000000000${n}`, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
  };
}

/** A real client with autoRefreshToken on (as in supabase.ts), signed in as user 1. */
function liveClient() {
  const m = new Map<string, string>();
  const storage = {
    getItem: async (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: async (k: string, v: string) => { m.set(k, v); },
    removeItem: async (k: string) => { m.delete(k); },
  };
  m.set(KEY, JSON.stringify(fakeSession(1)));
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchMock = async (input: any) => {
    const url = String(input?.url ?? input);
    if (url.includes('/logout')) return new Response(null, { status: 204 });
    if (url.includes('/token')) return json(fakeSession(2));
    return json({});
  };
  const client = createClient(URL_, 'anon-test-key', {
    auth: { storage, storageKey: KEY, autoRefreshToken: true, persistSession: true, detectSessionInUrl: false },
    global: { fetch: fetchMock as any },
  });
  const auth = client.auth as any;
  let starts = 0;
  const realStart = auth.startAutoRefresh.bind(auth);
  auth.startAutoRefresh = () => { starts += 1; return realStart(); };
  const signOutDeps = {
    getAccessToken: async () => (await client.auth.getSession()).data.session?.access_token ?? null,
    revokeSession: (jwt: string) => client.auth.admin.signOut(jwt),
    storage,
    storageKey: KEY,
    timeoutMs: 50,
  };
  return { client, auth, signOutDeps, starts: () => starts };
}

const running = (auth: any) => auth.autoRefreshTicker != null;
const tick = () => new Promise((r) => setTimeout(r, 0));
async function waitFor(cond: () => boolean, ms = 1000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  return cond();
}

// ---- the tracker ------------------------------------------------------------------------------

test('restarts exactly once, on the first SIGNED_IN after a sign-out stopped refresh', () => {
  let restarts = 0;
  const r = createAutoRefreshResume(() => { restarts += 1; });
  r.markStopped();
  assert.equal(r.onAuthEvent('SIGNED_IN'), true);
  assert.equal(restarts, 1);
  assert.equal(r.onAuthEvent('SIGNED_IN'), false);
  assert.equal(restarts, 1);
});

test('never restarts when no sign-out stopped refresh', () => {
  let restarts = 0;
  const r = createAutoRefreshResume(() => { restarts += 1; });
  for (const e of ['INITIAL_SESSION', 'SIGNED_IN', 'TOKEN_REFRESHED', 'SIGNED_IN']) assert.equal(r.onAuthEvent(e), false);
  assert.equal(restarts, 0);
});

test('other events neither restart nor use up the pending restart', () => {
  let restarts = 0;
  const r = createAutoRefreshResume(() => { restarts += 1; });
  r.markStopped();
  for (const e of ['TOKEN_REFRESHED', 'INITIAL_SESSION', 'SIGNED_OUT', 'USER_UPDATED', 'PASSWORD_RECOVERY', 'MFA_CHALLENGE_VERIFIED']) {
    assert.equal(r.onAuthEvent(e), false, e);
  }
  assert.equal(restarts, 0);
  assert.equal(r.onAuthEvent('SIGNED_IN'), true);
  assert.equal(restarts, 1);
});

test('each sign-out arms one restart', () => {
  let restarts = 0;
  const r = createAutoRefreshResume(() => { restarts += 1; });
  r.markStopped();
  r.onAuthEvent('SIGNED_IN');
  r.markStopped();
  r.onAuthEvent('SIGNED_IN');
  r.onAuthEvent('SIGNED_IN');
  assert.equal(restarts, 2);
});

test('a throwing or rejecting restart never escapes and is not retried', async () => {
  let calls = 0;
  const throws = createAutoRefreshResume(() => { calls += 1; throw new Error('boom'); });
  throws.markStopped();
  assert.equal(throws.onAuthEvent('SIGNED_IN'), true);
  assert.equal(throws.onAuthEvent('SIGNED_IN'), false);
  const rejects = createAutoRefreshResume(() => { calls += 1; return Promise.reject(new Error('boom')); });
  rejects.markStopped();
  assert.equal(rejects.onAuthEvent('SIGNED_IN'), true);
  await tick();
  assert.equal(calls, 2);
});

// ---- a real supabase-js client (native path: no window) ---------------------------------------

test('real client: sign-out stops refresh, a fresh sign-in starts it again, once', async () => {
  const { client, auth, signOutDeps, starts } = liveClient();
  try {
    await client.auth.getSession(); // initialize has run
    assert.equal(running(auth), true, 'autoRefreshToken: true starts refresh at start-up');
    const startsAtBoot = starts();
    const resume = createAutoRefreshResume(() => restartAutoRefresh(client.auth));
    const { data: sub } = client.auth.onAuthStateChange((event) => { setTimeout(() => { resume.onAuthEvent(event); }, 0); });

    await runSignOut({ ...signOutDeps, stopAutoRefresh: () => { resume.markStopped(); return client.auth.stopAutoRefresh(); } });
    assert.equal(running(auth), false, 'sign-out stopped refresh');
    assert.equal((await client.auth.getSession()).data.session, null);

    const { error } = await client.auth.signInWithPassword({ email: 'b@example.test', password: 'test-password' });
    assert.equal(error, null);
    assert.equal(await waitFor(() => running(auth)), true, 'refresh runs again after the new sign-in');
    assert.equal(starts() - startsAtBoot, 1);

    await client.auth.signInWithPassword({ email: 'b@example.test', password: 'test-password' });
    await tick(); await tick();
    assert.equal(starts() - startsAtBoot, 1, 'a later SIGNED_IN does not start it again');
    sub.subscription.unsubscribe();
  } finally {
    await client.auth.stopAutoRefresh();
  }
});

test('real client, without the resume: a sign-in after sign-out leaves refresh stopped (the bug)', async () => {
  const { client, auth, signOutDeps } = liveClient();
  try {
    await client.auth.getSession();
    await runSignOut({ ...signOutDeps, stopAutoRefresh: () => client.auth.stopAutoRefresh() });
    await client.auth.signInWithPassword({ email: 'b@example.test', password: 'test-password' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(running(auth), false);
  } finally {
    await client.auth.stopAutoRefresh();
  }
});

// ---- web path: the tab-visibility handler comes back ------------------------------------------

function withFakeBrowser<T>(fn: (listeners: Map<string, Set<unknown>>) => Promise<T>): Promise<T> {
  const g = globalThis as any;
  const listeners = new Map<string, Set<unknown>>();
  g.window = {
    addEventListener: (t: string, cb: unknown) => { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t)!.add(cb); },
    removeEventListener: (t: string, cb: unknown) => { listeners.get(t)?.delete(cb); },
  };
  g.document = { visibilityState: 'visible' };
  return fn(listeners).finally(() => { delete g.window; delete g.document; });
}

test('web: the restart re-registers the tab-visibility handler, once, and refresh runs', async () => {
  const { client, auth } = liveClient();
  try {
    await client.auth.getSession();
    await client.auth.stopAutoRefresh(); // what sign-out does
    await withFakeBrowser(async (listeners) => {
      await restartAutoRefresh(client.auth);
      await restartAutoRefresh(client.auth);
      assert.equal(listeners.get('visibilitychange')?.size, 1, 'exactly one visibilitychange handler');
      assert.ok(auth.visibilityChangedCallback, 'the client holds its visibility handler again');
      assert.equal(await waitFor(() => running(auth)), true, 'a visible tab refreshes');
      await client.auth.stopAutoRefresh();
    });
  } finally {
    await client.auth.stopAutoRefresh();
  }
});

test('web: the public startAutoRefresh alone would leave the visibility handler off (why it is only the fallback)', async () => {
  const { client, auth } = liveClient();
  try {
    await client.auth.getSession();
    await client.auth.stopAutoRefresh();
    await withFakeBrowser(async (listeners) => {
      await client.auth.startAutoRefresh();
      assert.equal(listeners.get('visibilitychange')?.size ?? 0, 0);
      assert.equal(auth.visibilityChangedCallback, null);
      await client.auth.stopAutoRefresh();
    });
  } finally {
    await client.auth.stopAutoRefresh();
  }
});

test('restartAutoRefresh falls back to startAutoRefresh when the client has no visibility hook', async () => {
  const calls: string[] = [];
  await restartAutoRefresh({ startAutoRefresh: async () => { calls.push('start'); }, stopAutoRefresh: async () => { calls.push('stop'); } });
  assert.deepEqual(calls, ['start']);
});

// ---- wiring -----------------------------------------------------------------------------------

test('supabase.ts: the sign-out stop marks the tracker, which restarts through restartAutoRefresh', () => {
  const src = read('src/lib/supabase.ts');
  assert.match(src, /const autoRefreshAfterSignOut = createAutoRefreshResume\(\(\) => restartAutoRefresh\(supabase\.auth\)\);/);
  const signOut = src.slice(src.indexOf('export function signOutUser('), src.indexOf('export async function deleteAccountServerSide('));
  assert.match(signOut, /stopAutoRefresh: \(\) => \{ autoRefreshAfterSignOut\.markStopped\(\); return supabase\.auth\.stopAutoRefresh\(\); \},/);
  const resume = src.slice(src.indexOf('export function resumeAutoRefreshOnSignIn('), src.indexOf('export function signOutUser('));
  assert.match(resume, /autoRefreshAfterSignOut\.onAuthEvent\(event\);/);
});

test('store: the onAuthStateChange handler feeds each event to the resume, inside its deferred setTimeout', () => {
  const store = read('src/store/store.tsx');
  const start = store.indexOf('supabase.auth.onAuthStateChange((event) => {');
  assert.ok(start > 0, 'onAuthStateChange handler not found');
  const handler = store.slice(start, store.indexOf('return () => sub.subscription.unsubscribe();', start));
  assert.match(handler, /setTimeout\(\(\) => \{ resumeAutoRefreshOnSignIn\(event\); reconcileAccount\(\); \}, 0\);/);
});
