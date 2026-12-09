// Push-token removal at sign-out (removeDevicePushToken in src/lib/signOutCore.ts): the next
// person on a shared phone must not get the previous user's pushes, and sign-out must never
// prompt for permission or fail because the removal did.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeDevicePushToken, type RemovePushTokenDeps } from '../src/lib/signOutCore';

const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const TOKEN = 'ExponentPushToken[test-token-0001]';

function deps(over: Partial<RemovePushTokenDeps> = {}) {
  const calls: string[] = [];
  const deletes: Array<[string, string]> = [];
  const d: RemovePushTokenDeps = {
    platform: 'ios',
    projectId: 'proj-1',
    getPermissionStatus: async () => { calls.push('permission'); return 'granted'; },
    getUserId: async () => { calls.push('user'); return 'user-a'; },
    getToken: async (projectId) => { calls.push(`token:${projectId}`); return TOKEN; },
    deleteToken: async (userId, token) => { calls.push('delete'); deletes.push([userId, token]); return { error: null }; },
    ...over,
  };
  return { d, calls, deletes };
}

test('web returns before touching permissions, the session or the token', async () => {
  const { d, calls } = deps({ platform: 'web' });
  assert.equal(await removeDevicePushToken(d), 'web');
  assert.deepEqual(calls, []);
});

test('no EAS project id: nothing to remove, nothing called', async () => {
  for (const projectId of [undefined, null, '']) {
    const { d, calls } = deps({ projectId });
    assert.equal(await removeDevicePushToken(d), 'no-project');
    assert.deepEqual(calls, []);
  }
});

test('permission not already granted: no token is minted and nothing is deleted', async () => {
  for (const status of ['undetermined', 'denied']) {
    const { d, calls, deletes } = deps({ getPermissionStatus: async () => status });
    assert.equal(await removeDevicePushToken(d), 'no-permission');
    assert.deepEqual(calls, []);
    assert.deepEqual(deletes, []);
  }
});

test('granted: deletes exactly this user\'s row for this device\'s token', async () => {
  const { d, calls, deletes } = deps();
  assert.equal(await removeDevicePushToken(d), 'removed');
  assert.deepEqual(calls, ['permission', 'user', 'token:proj-1', 'delete']);
  assert.deepEqual(deletes, [['user-a', TOKEN]]);
});

test('no signed-in user: no token is minted and nothing is deleted', async () => {
  const { d, deletes } = deps({ getUserId: async () => null });
  assert.equal(await removeDevicePushToken(d), 'no-user');
  assert.deepEqual(deletes, []);
});

test('a throwing delete is swallowed and nothing is logged', async () => {
  const logged: unknown[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  console.log = console.warn = console.error = console.info = (...a: unknown[]) => { logged.push(a); };
  try {
    const { d } = deps({ deleteToken: async () => { throw new Error(`network down ${TOKEN}`); } });
    assert.equal(await removeDevicePushToken(d), 'failed');
    const { d: d2 } = deps({ deleteToken: async () => ({ error: { message: 'rls' } }) });
    assert.equal(await removeDevicePushToken(d2), 'failed');
  } finally {
    Object.assign(console, orig);
  }
  assert.deepEqual(logged, []);
});

test('logout wires the removal in before the server sign-out, reading permission without asking', () => {
  const push = read('src/lib/push.ts');
  const start = push.indexOf('export function removePushTokenForSignOut(');
  assert.ok(start >= 0, 'removePushTokenForSignOut not found in push.ts');
  const body = push.slice(start, push.indexOf('\n}\n', start));
  assert.match(body, /Notifications\.getPermissionsAsync\(\)/);
  assert.doesNotMatch(body, /requestPermissionsAsync/);
  assert.match(body, /getExpoPushTokenAsync\(\{ projectId \}\)/);
  assert.match(body, /supabase\.from\('push_tokens'\)\.delete\(\)\.eq\('user_id', userId\)\.eq\('token', token\)/);
  assert.doesNotMatch(body, /console\./);

  assert.match(read('src/lib/supabase.ts'), /beforeServerSignOut: opts\.beforeServerSignOut,/);
  assert.match(read('src/store/store.tsx'), /signOutUser\(\{ clearLocal: clearSignedInState, beforeServerSignOut: removePushTokenForSignOut,/);
});
