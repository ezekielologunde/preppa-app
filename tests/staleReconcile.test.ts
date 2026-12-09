// Stale reconcile (src/lib/identityReset.ts + src/store/store.tsx): a reconcile that started before
// a logout or deleteAccount and finishes after it must not restore the old person's uid or name,
// load their notifications, unread count, orders or addresses, or re-register their push token.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { identityGenerationAfterReset, reconcileIsCurrent, type IdentityResetReason } from '../src/lib/identityReset';

test('the reconcile\'s own reset does not start a new generation', () => {
  assert.equal(identityGenerationAfterReset(0, 'reconcile'), 0);
  assert.equal(identityGenerationAfterReset(7, 'reconcile'), 7);
});

test('logout, deleteAccount and every other reset reason start a new generation', () => {
  const others: IdentityResetReason[] = ['logout', 'deleteAccount'];
  for (const reason of others) {
    assert.equal(identityGenerationAfterReset(0, reason), 1, reason);
    assert.equal(identityGenerationAfterReset(41, reason), 42, reason);
  }
});

test('a reconcile result started at generation N is ignored at N+1 and applied at N', () => {
  assert.equal(reconcileIsCurrent(3, 4), false);
  assert.equal(reconcileIsCurrent(3, 3), true);
});

test('a reconcile in flight across a logout goes stale; one across its own reset does not', () => {
  let gen = 0;
  const startedAt = gen; // reconcile starts while user-a is signed in
  gen = identityGenerationAfterReset(gen, 'reconcile'); // e.g. a person-change reset inside a reconcile
  assert.equal(reconcileIsCurrent(startedAt, gen), true);
  gen = identityGenerationAfterReset(gen, 'logout'); // user-a signs out before the reconcile finishes
  assert.equal(reconcileIsCurrent(startedAt, gen), false);
  const after = gen; // the reconcile that logout triggers starts in the new generation
  assert.equal(reconcileIsCurrent(after, gen), true);
});

function store(): string {
  return readFileSync(join(__dirname, '..', 'src/store/store.tsx'), 'utf8').replace(/\r\n/g, '\n');
}

function reconcileBody(src: string): string {
  const start = src.indexOf('const reconcileAccount = useCallback(');
  assert.ok(start >= 0, 'reconcileAccount not found in the store');
  const end = src.indexOf('}, [refreshAddresses, refreshOrders', start);
  assert.ok(end > start, 'end of reconcileAccount not found in the store');
  return src.slice(start, end);
}

/** Every occurrence of needle in body sits right after `if (current()) ` (or `if (current()) await `). */
function assertAllGuarded(body: string, needle: string): void {
  let at = body.indexOf(needle);
  assert.ok(at >= 0, `${needle} not found in reconcileAccount`);
  while (at >= 0) {
    const lineStart = body.lastIndexOf('\n', at) + 1;
    assert.match(body.slice(lineStart, at), /if \(current\(\)\) (await )?$/, `${needle} is not guarded by current()`);
    at = body.indexOf(needle, at + 1);
  }
}

test('resetIdentity moves the generation through identityGenerationAfterReset', () => {
  const src = store();
  const start = src.indexOf('const resetIdentity = useCallback(');
  assert.ok(start >= 0, 'resetIdentity not found in the store');
  const body = src.slice(start, src.indexOf('}, []);', start));
  assert.match(body, /identityGenRef\.current = identityGenerationAfterReset\(identityGenRef\.current, reason\);/);
});

test('reconcileAccount captures the generation first and drops a stale answer before any write', () => {
  const body = reconcileBody(store());
  const capturedAt = body.indexOf('const startedAt = identityGenRef.current;');
  assert.ok(capturedAt >= 0 && capturedAt < body.indexOf('await fetchAccountState()'), 'generation must be captured before the first await');
  assert.match(body, /const current = \(\) => reconcileIsCurrent\(startedAt, identityGenRef\.current\);/);
  const readAt = body.indexOf('await supabase.auth.getSession();');
  const staleAt = body.indexOf('if (!current()) return;');
  assert.ok(readAt >= 0 && staleAt > readAt, 'stale check must follow the session read');
  for (const write of ['resetIdentity(', 'setIsAdmin(', 'setPrepperStatus(', 'setUid(', 'setName(']) {
    const writeAt = body.indexOf(write, readAt);
    assert.ok(writeAt > staleAt, `${write} runs before the stale check`);
  }
});

test('reconcileAccount checks the generation before push registration and every later setter', () => {
  const body = reconcileBody(store());
  assertAllGuarded(body, 'registerForPushNotifications()');
  assertAllGuarded(body, 'setNotifs(');
  assertAllGuarded(body, 'setNotificationsError(e?.message');
  assertAllGuarded(body, 'setNotificationsLoading(false)');
  assertAllGuarded(body, 'setThreadUnread(');
  assertAllGuarded(body, 'refreshOrders(');
  assertAllGuarded(body, 'refreshAddresses()');
});

test('the failure path keeps the uid a logout already decided', () => {
  const body = reconcileBody(store());
  const tail = body.slice(body.lastIndexOf('    } catch {\n'));
  const guardAt = tail.indexOf('if (current()) {');
  assert.ok(guardAt > tail.indexOf('supabase.auth.getSession()'), 'guard must follow the session read');
  for (const write of ["resetIdentity('reconcile', next.uid)", 'lastUidRef.current = next.uid;', 'setUid(next.uid)']) {
    const at = tail.indexOf(write);
    assert.ok(at > guardAt && at < tail.indexOf('} catch', guardAt), `${write} is outside the current() guard`);
  }
  assertAllGuarded(tail, "setUid(nextUidAfterReconcileError({ getSessionResult: 'threw'");
});
