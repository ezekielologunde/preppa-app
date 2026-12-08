// Cook Agreement gate (20261209020000) in the edge functions that start new money.
//
// * subscribe-plan returns a customer's existing active subscription before it checks the agreement,
//   so a retry is never refused; the verified/open/payouts test still runs before that return.
// * accept-quote-and-deposit and create-order turn the gate's refusal (SQLSTATE P0016) into a 409 with
//   code cook_agreement_required and a plain message, not the generic 500 "try again".
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const FUNCTIONS = join(__dirname, '..', 'supabase', 'functions');

function source(slug: string): string {
  return readFileSync(join(FUNCTIONS, slug, 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
}

function indexOfOnce(text: string, needle: string): number {
  const first = text.indexOf(needle);
  assert.notEqual(first, -1, `missing: ${needle}`);
  assert.equal(text.indexOf(needle, first + 1), -1, `found more than once: ${needle}`);
  return first;
}

test('subscribe-plan checks the agreement only after returning an existing subscription', () => {
  const src = source('subscribe-plan');
  const basics = indexOfOnce(src, "db.rpc('is_kitchen_orderable_ignoring_agreement', { kid: plan.kitchen_id })");
  const reuse = indexOfOnce(src, 'return json(200, await subscriptionResponse(db, dupe.id, dupe.billing_anchor, true));');
  const full = indexOfOnce(src, "db.rpc('is_kitchen_orderable', { kid: plan.kitchen_id })");
  const insert = indexOfOnce(src, "db.from('subscriptions').insert(");
  assert.ok(basics < reuse, 'the verified/open/payouts check must stay before the existing-subscription return');
  assert.ok(reuse < full, 'the agreement check must come after the existing-subscription return');
  assert.ok(full < insert, 'the agreement check must come before a new subscription is inserted');
});

const PLAIN_REFUSAL = `json(409, { error: "This kitchen can't take new orders right now.", code: 'cook_agreement_required' })`;

test('accept-quote-and-deposit maps the agreement refusal to a 409', () => {
  const src = source('accept-quote-and-deposit');
  const mapped = indexOfOnce(src, `if (code === 'P0016') return ${PLAIN_REFUSAL};`);
  const fallback = indexOfOnce(src, "return json(500, { error: 'Could not start your booking. Please try again.' });\n    }\n    const bk");
  assert.ok(mapped < fallback, 'the P0016 refusal must be handled before the generic 500');
});

test('create-order maps the agreement refusal to a 409', () => {
  const src = source('create-order');
  const mapped = indexOfOnce(src, `if ((oErr as any).code === 'P0016') return ${PLAIN_REFUSAL};`);
  const rethrow = indexOfOnce(src, '      throw oErr;');
  assert.ok(mapped < rethrow, 'the P0016 refusal must be handled before the order error is rethrown');
});
