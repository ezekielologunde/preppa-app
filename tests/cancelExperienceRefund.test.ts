// cancel-experience-booking: a second cancel while the first is refunding must not alarm the guest.
// Behaviour against a real database and Stripe sandbox: the preppa-test run, since the function runs on Deno.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync('supabase/functions/cancel-experience-booking/index.ts', 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('// BEGIN concurrent-refund');
const end = source.indexOf('// END concurrent-refund');
const block = source.slice(start, end);

test('a refund already in progress answers 409, not the support-contact 502', () => {
  assert.ok(start >= 0 && end > start, 'the handler is missing');
  assert.match(block, /idempotency_key_in_use/);
  assert.match(block, /StripeIdempotencyError/);
  assert.match(block, /json\(409, \{ error: 'This booking is already being cancelled\.' \}\)/);
});

test('an already-refunded charge finishes the cancellation instead of failing', () => {
  assert.match(block, /err\.code !== 'charge_already_refunded'/);
  // only an unknown error may reach the 502
  assert.equal((block.match(/json\(502/g) ?? []).length, 1);
});

test('the refund still uses a fixed idempotency key per booking', () => {
  assert.match(source, /idempotencyKey: `refund_\$\{b\.id\}`/);
});
