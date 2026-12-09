// Stale address load (src/lib/identityReset.ts loadForCurrentIdentity, store refreshAddresses): a
// load that is waiting on fetchSavedAddresses() when the person logs out must not write that
// person's addresses (or an error about them) into the signed-out store.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { identityGenerationAfterReset, loadForCurrentIdentity } from '../src/lib/identityReset';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('rows that arrive after a logout are stale', async () => {
  let gen = 0;
  const fetch = deferred<string[]>();
  const pending = loadForCurrentIdentity(() => gen, () => fetch.promise);
  gen = identityGenerationAfterReset(gen, { reason: 'logout', prevUid: 'user-a', nextUid: null });
  fetch.resolve(['user-a home']);
  assert.deepEqual(await pending, { status: 'stale' });
});

test('a failure that arrives after a deleteAccount is stale too', async () => {
  let gen = 4;
  const fetch = deferred<string[]>();
  const pending = loadForCurrentIdentity(() => gen, () => fetch.promise);
  gen = identityGenerationAfterReset(gen, { reason: 'deleteAccount', prevUid: 'user-a', nextUid: null });
  fetch.reject(new Error('offline'));
  assert.deepEqual(await pending, { status: 'stale' });
});

test('with no reset in between, the rows or the failure are reported', async () => {
  let gen = 2;
  assert.deepEqual(await loadForCurrentIdentity(() => gen, async () => ['home']), { status: 'ok', value: ['home'] });
  assert.deepEqual(await loadForCurrentIdentity(() => gen, async () => { throw new Error('offline'); }), { status: 'failed' });
  // The reconcile's own reset keeps the generation, so its own address load still applies.
  const fetch = deferred<string[]>();
  const pending = loadForCurrentIdentity(() => gen, () => fetch.promise);
  gen = identityGenerationAfterReset(gen, { reason: 'reconcile', prevUid: 'user-a', nextUid: 'user-a' });
  fetch.resolve(['home']);
  assert.deepEqual(await pending, { status: 'ok', value: ['home'] });
});

test('wiring (secondary): refreshAddresses loads through the generation guard and drops stale rows', () => {
  const store = readFileSync(join(__dirname, '..', 'src/store/store.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const start = store.indexOf('const refreshAddresses = useCallback(');
  const body = store.slice(start, store.indexOf('}, []);', start));
  assert.match(body, /await loadForCurrentIdentity\(\(\) => identityGenRef\.current, fetchSavedAddresses\);/);
  const staleAt = body.indexOf("if (result.status === 'stale') return;");
  assert.ok(staleAt > 0 && staleAt < body.indexOf('setAddresses('), 'stale rows must be dropped before setAddresses');
  assert.ok(staleAt < body.indexOf("setAddressesError('Check"), 'stale failures must be dropped before setAddressesError');
  assert.doesNotMatch(body, /await fetchSavedAddresses\(\)/);
});
