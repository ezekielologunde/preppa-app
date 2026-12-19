// cancel-experience-session: two cancels at once must not reopen a cancelled session.
// Behaviour against a real database and Stripe sandbox: the preppa-test run, since the function runs on Deno.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync('supabase/functions/cancel-experience-session/index.ts', 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('// BEGIN concurrent-refund');
const end = source.indexOf('// END concurrent-refund');
const block = source.slice(start, end);

test('a refund already running for this session answers 409 and does not reopen the session', () => {
  assert.ok(start >= 0 && end > start, 'the handler is missing');
  const inUse = block.indexOf('idempotency_key_in_use');
  assert.ok(inUse >= 0 && block.includes('StripeIdempotencyError'));
  const nineReturn = block.indexOf("json(409, { error: 'This session is already being cancelled.' })");
  assert.ok(nineReturn > inUse, 'the 409 must be returned for the in-use case');
  assert.ok(block.indexOf('reopen()') > nineReturn, 'reopen may only run after the in-use case has returned');
});

test('an already-refunded charge carries on, and only an unknown error reopens the session', () => {
  assert.match(block, /err\.code !== 'charge_already_refunded'/);
  assert.equal((block.match(/await reopen\(\)/g) ?? []).length, 1);
  assert.equal((block.match(/json\(502/g) ?? []).length, 1);
});

test('the refund still uses a fixed idempotency key per booking', () => {
  assert.match(source, /idempotencyKey: `refund_\$\{b\.id\}`/);
});
