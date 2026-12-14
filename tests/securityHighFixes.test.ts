// The Edge Functions run on Deno with live Stripe and cannot be executed here, so these pin
// the order of the guards in their source. The database side is supabase/tests/security_high_fixes.sql.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = (name: string) => readFileSync(`supabase/functions/${name}/index.ts`, 'utf8');

/** `guard` must exist and come before `action`. */
function before(text: string, guard: string, action: string) {
  const g = text.indexOf(guard);
  const a = text.indexOf(action);
  assert.ok(g >= 0, `missing: ${guard}`);
  assert.ok(a >= 0, `missing: ${action}`);
  assert.ok(g < a, `${guard} must come before ${action}`);
}

test('cancel-booking turns away experience bookings and pending balances before refunding', () => {
  const s = source('cancel-booking');
  before(s, "booking_kind !== 'rfq'", 'stripe.refunds.create');
  before(s, "['charging', 'ambiguous', 'paid']", 'stripe.refunds.create');
});

test('delete-account stops on a failed check and ends plans before removing the sign-in', () => {
  const s = source('delete-account');
  before(s, 'if (kitchensErr) throw', 'deleteUser(');
  before(s, 'if (blockersErr || !blockers) throw', 'deleteUser(');
  before(s, 'if (bookingsErr) throw', "rpc('end_subscriptions_for_account'");
  before(s, 'if (openBookings?.length)', "rpc('end_subscriptions_for_account'");
  before(s, 'if (memErr) throw', 'deleteUser(');
  before(s, 'if (cmemErr) throw', 'deleteUser(');
  before(s, "current.status !== 'canceled') throw", 'deleteUser(');
  before(s, 'if (endErr) throw', 'deleteUser(');
});

test('complete-booking does not complete early or when the balance cannot be reserved', () => {
  const s = source('complete-booking');
  before(s, 'event_date > todayUs', "rpc('reserve_balance_charge'");
  before(s, 'return json(502', "update({ status: 'completed'");
  assert.match(s, /if \(finErr\)[\s\S]{0,200}mark_balance_charge_ambiguous/);
});

test('subscribe-plan caps a flat-price trial before saving a card', () => {
  before(source('subscribe-plan'), 'A trial delivery holds up to', 'await getOrCreateCustomer(');
});
