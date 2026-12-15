// The mirror's upsert is vendored bundle code with a local patch. These fail if an upgrade drops it.
// Behaviour against a real database: supabase/tests/payment_races.sql and the preppa-test run.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

for (const fn of ['stripe-webhook', 'stripe-worker']) {
  test(`${fn} lets a final payment status win a same-second tie`, () => {
    const s = readFileSync(`supabase/functions/${fn}/index.ts`, 'utf8');
    const start = s.indexOf('// BEGIN preppa-final-status');
    const end = s.indexOf('// END preppa-final-status');
    assert.ok(start >= 0 && end > start, 'the patch is missing');
    const patch = s.slice(start, end);
    assert.match(patch, /payment_intents: "'succeeded','canceled'"/);
    assert.match(patch, /invoices: "'paid','void'"/);
    assert.ok(s.slice(end).includes('WHERE ${where}'), 'the query must use the patched condition');
  });
}

const cancels = ['cancel-booking', 'cancel-experience-booking', 'cancel-experience-session'];
const closeBlock = (fn: string) => {
  const s = readFileSync(`supabase/functions/${fn}/index.ts`, 'utf8').replace(/\r\n/g, '\n');
  return s.slice(s.indexOf('// BEGIN close-unpaid-intent'), s.indexOf('// END close-unpaid-intent'));
};

test('the three cancel functions close an unpaid intent the same way', () => {
  for (const fn of cancels) {
    assert.equal(closeBlock(fn), closeBlock('cancel-booking'), fn);
    const s = readFileSync(`supabase/functions/${fn}/index.ts`, 'utf8');
    const call = s.indexOf('await closeUnpaidIntent(');
    const finalize = s.search(/rpc\('finalize_(booking|experience)_cancel'/);
    assert.ok(call >= 0 && call < finalize, `${fn} must close the intent before finalising`);
  }
});

test('an unpaid intent is voided, refunded or left alone according to its status', () => {
  const block = closeBlock('cancel-booking');
  const source = block.slice(block.indexOf('function unpaidCancelStep'), block.indexOf('// Returns true'));
  const step = new Function(`${source.replace('(status: string): UnpaidStep', '(status)')}; return unpaidCancelStep;`)();
  for (const s of ['requires_payment_method', 'requires_confirmation', 'requires_action', 'requires_capture']) {
    assert.equal(step(s), 'void', s);
  }
  assert.equal(step('succeeded'), 'refund');
  assert.equal(step('canceled'), 'done');
  assert.equal(step('processing'), 'wait');
  assert.equal(step('a_status_from_the_future'), 'wait');
});

// Runs the real closeUnpaidIntent against a scripted Stripe.
function load(stripe: unknown) {
  const js = ts.transpileModule(closeBlock('cancel-booking'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function('stripe', `${js}\nreturn closeUnpaidIntent;`)(stripe) as (pi: string, booking: string) => Promise<boolean>;
}
function fakeStripe(statuses: string[], o: { cancelFails?: boolean; refundError?: string } = {}) {
  const calls: string[] = [];
  return {
    calls,
    paymentIntents: {
      retrieve: async () => { calls.push('retrieve'); return { status: statuses.shift() }; },
      cancel: async () => { calls.push('cancel'); if (o.cancelFails) throw new Error('cancel failed'); },
    },
    refunds: {
      create: async () => { calls.push('refund'); if (o.refundError) throw Object.assign(new Error('no'), { code: o.refundError }); },
    },
  };
}

test('an intent paid between the look and the cancel is refunded', async () => {
  const stripe = fakeStripe(['requires_action', 'succeeded'], { cancelFails: true });
  assert.equal(await load(stripe)('pi', 'b'), true);
  assert.deepEqual(stripe.calls, ['retrieve', 'cancel', 'retrieve', 'refund']);
});

test('an unknown money state leaves the booking alone', async () => {
  await assert.rejects(load(fakeStripe(['processing']))('pi', 'b'));
  await assert.rejects(load(fakeStripe(['requires_action', 'requires_action'], { cancelFails: true }))('pi', 'b'));
  await assert.rejects(load(fakeStripe(['succeeded'], { refundError: 'api_error' }))('pi', 'b'));
});

test('a voided, already voided or already refunded intent lets the cancel finish', async () => {
  assert.equal(await load(fakeStripe(['requires_payment_method']))('pi', 'b'), false);
  assert.equal(await load(fakeStripe(['canceled']))('pi', 'b'), false);
  assert.equal(await load(fakeStripe(['succeeded'], { refundError: 'charge_already_refunded' }))('pi', 'b'), true);
});

test('an intent is only handed out while the booking still waits for payment', () => {
  for (const fn of ['accept-quote-and-deposit', 'book-experience']) {
    const s = readFileSync(`supabase/functions/${fn}/index.ts`, 'utf8');
    const save = s.indexOf(".eq('status', 'pending_deposit').select('id')");
    const voided = s.indexOf('stripe.paymentIntents.cancel(pi.id)');
    const handOut = s.lastIndexOf('clientSecret: pi.client_secret');
    assert.ok(save >= 0 && save < voided && voided < handOut, fn);
  }
});

// Signed-in users lost execute on check_rate_limit (20260715221056): a call through a user's own
// client fails every time, which book-experience reported as "Too many attempts".
test('no function runs the rate limit as the signed-in user', () => {
  for (const fn of readdirSync('supabase/functions', { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const s = readFileSync(`supabase/functions/${fn.name}/index.ts`, 'utf8');
    assert.ok(!/(userClient|dbAsUser)\s*\.rpc\('check_rate_limit'/.test(s), fn.name);
  }
});
