// decline-order refunds a plan cycle order through the cycle's PaymentIntent. Behaviour against a real
// database and Stripe sandbox: the preppa-test run (plan case), since the function runs on Deno.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync('supabase/functions/decline-order/index.ts', 'utf8').replace(/\r\n/g, '\n');

test('a plan cycle order falls back to the cycle PaymentIntent before refusing', () => {
  const start = source.indexOf('// BEGIN cycle-order-payment');
  const end = source.indexOf('// END cycle-order-payment');
  assert.ok(start >= 0 && end > start, 'the fallback is missing');
  const block = source.slice(start, end);
  assert.match(block, /from\('subscription_cycles'\)/);
  assert.match(block, /\.eq\('order_id', orderId\)/);
  assert.match(block, /\.eq\('payment_status', 'paid'\)/, 'only a paid cycle may be refunded');
  assert.ok(source.indexOf("from('payment_intents')") < start, 'the order lookup comes first');
  assert.ok(end < source.indexOf('The payment record could not be found'), 'the fallback must run before the refusal');
});

test('the refund still uses a fixed idempotency key per order', () => {
  assert.match(source, /idempotencyKey: `refund_order_\$\{orderId\}`/);
});
