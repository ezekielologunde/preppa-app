// deno-lint-ignore-file no-explicit-any
// subscribe-box: a customer builds their OWN cross-kitchen weekly box (≥2 meals across any
// cooks). Creates a plan-less box subscription + its standing selection; each cycle is charged
// once and the reconcile splits the credit to each cook (Model B). No charge at signup.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import Stripe from 'https://esm.sh/stripe@16.12.0?target=deno';
import { z } from 'https://esm.sh/zod@3.23.8';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'content-type': 'application/json' } });
}
// BEGIN stripe-key-mode-guard-callers (docs/web-launch/DESIGN.md task 1.7)
// Keep this block identical in every function that calls requireEnv('STRIPE_SECRET_KEY'):
// tests/stripeKeyModeCallers.test.ts evaluates it from each file. Same rule as the 1.1g guard in the vendored
// stripe-setup, stripe-webhook and stripe-worker wrappers: the key's mode must match the project and
// GET /v1/account must return STRIPE_EXPECTED_ACCOUNT; the key and the account id are trimmed first.
// Which mode: only SUPABASE_URL https://fwidhpzwldneeaphrxgg.supabase.co (the production project, compared
// after URL normalisation, so a trailing slash is allowed but a path, port, query or credentials are not)
// unlocks a live key (sk_live_/rk_live_). Every other well-formed http(s) URL is non-production and needs a
// test key (sk_test_/rk_test_), local stacks included. A missing or unparseable SUPABASE_URL fails closed.
// requireEnv('STRIPE_SECRET_KEY') runs the synchronous mode check at module load; the handler awaits
// stripeKeyModeGuard() before any other work except the CORS preflight. Refusals log one fixed reason and
// return a fixed 500 body; neither names a key, ref or account id.
// Caching (per isolate): a pass is kept. Concurrent callers share one in-flight check. After a failed check
// every call refuses without contacting Stripe for STRIPE_GUARD_RETRY_MS, then the next call runs one fresh
// check. The clock is injectable for tests; the handlers use Date.now.
const STRIPE_GUARD_PRODUCTION_URL = 'https://fwidhpzwldneeaphrxgg.supabase.co/';
const STRIPE_GUARD_FAILURE_MESSAGE = 'Stripe configuration check failed';
const STRIPE_GUARD_RETRY_MS = 30_000;
let stripeGuardPassed = false;
let stripeGuardInFlight: Promise<boolean> | null = null;
let stripeGuardRetryAt = 0;
function stripeGuardFailureResponse(headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: STRIPE_GUARD_FAILURE_MESSAGE }), {
    status: 500,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}
function stripeGuardRefuse(reason: string): false {
  console.error(`Stripe key-mode guard refused: ${reason}`);
  return false;
}
function stripeGuardKeyModeMatches(stripeKey: string): boolean {
  let supabaseUrl: URL;
  try {
    supabaseUrl = new URL(Deno.env.get('SUPABASE_URL') ?? '');
  } catch {
    return stripeGuardRefuse('SUPABASE_URL is missing or not a URL');
  }
  if (supabaseUrl.protocol !== 'https:' && supabaseUrl.protocol !== 'http:') {
    return stripeGuardRefuse('SUPABASE_URL is missing or not a URL');
  }
  const allowedPrefixes = supabaseUrl.href === STRIPE_GUARD_PRODUCTION_URL ? ['sk_live_', 'rk_live_'] : ['sk_test_', 'rk_test_'];
  if (!allowedPrefixes.some((prefix) => stripeKey.trim().startsWith(prefix))) {
    return stripeGuardRefuse('STRIPE_SECRET_KEY mode does not match this project');
  }
  return true;
}
async function stripeGuardCheck(): Promise<boolean> {
  const stripeKey = (Deno.env.get('STRIPE_SECRET_KEY') ?? '').trim();
  if (!stripeGuardKeyModeMatches(stripeKey)) return false;
  const expectedAccount = (Deno.env.get('STRIPE_EXPECTED_ACCOUNT') ?? '').trim();
  if (!expectedAccount) return stripeGuardRefuse('STRIPE_EXPECTED_ACCOUNT is not set');
  let account: { id?: unknown } | null;
  try {
    const response = await fetch('https://api.stripe.com/v1/account', {
      method: 'GET',
      headers: { Authorization: `Bearer ${stripeKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return stripeGuardRefuse('Stripe account lookup failed');
    account = await response.json();
  } catch {
    return stripeGuardRefuse('Stripe account lookup failed');
  }
  if (!account || account.id !== expectedAccount) {
    return stripeGuardRefuse('Stripe account does not match STRIPE_EXPECTED_ACCOUNT');
  }
  return true;
}
async function stripeKeyModeGuard(clock: () => number = Date.now): Promise<boolean> {
  if (stripeGuardPassed) return true;
  if (!stripeGuardInFlight) {
    if (clock() < stripeGuardRetryAt) return false;
    stripeGuardInFlight = (async () => {
      let passed = false;
      try {
        passed = await stripeGuardCheck();
      } finally {
        stripeGuardInFlight = null;
        if (passed) stripeGuardPassed = true;
        else stripeGuardRetryAt = clock() + STRIPE_GUARD_RETRY_MS;
      }
      return passed;
    })();
  }
  return stripeGuardInFlight;
}
// END stripe-key-mode-guard-callers

function requireEnv(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing required secret: ${name}`);
  if (name === 'STRIPE_SECRET_KEY' && !stripeGuardKeyModeMatches(v)) throw new Error(STRIPE_GUARD_FAILURE_MESSAGE);
  return v;
}
const stripe = new Stripe(requireEnv('STRIPE_SECRET_KEY'), { apiVersion: '2024-06-20', httpClient: Stripe.createFetchHttpClient() });
function admin() {
  return createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
}
// The orderable test without the Cook Agreement (verified, open, payouts enabled). Before
// 20261209020000_cook_agreement_gate.sql is applied the rpc does not exist (PostgREST PGRST202) and
// is_kitchen_orderable is that same test, so fall back to it rather than refuse every signup.
async function isOrderableIgnoringAgreement(db: any, kid: string): Promise<boolean> {
  const { data, error } = await db.rpc('is_kitchen_orderable_ignoring_agreement', { kid });
  if ((error as any)?.code === 'PGRST202') {
    const { data: before } = await db.rpc('is_kitchen_orderable', { kid });
    return before === true;
  }
  return data === true;
}

async function getOrCreateCustomer(db: any, uid: string, email: string | null): Promise<string> {
  const { data: prof } = await db.from('profiles').select('stripe_customer_id').eq('id', uid).maybeSingle();
  if (prof?.stripe_customer_id) return prof.stripe_customer_id as string;
  const customer = await stripe.customers.create({ email: email ?? undefined, metadata: { user_id: uid } });
  await db.from('profiles').update({ stripe_customer_id: customer.id }).eq('id', uid);
  return customer.id;
}
function today(): Date { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); }
function addDays(d: Date, n: number): Date { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }
function iso(d: Date): string { return d.toISOString().slice(0, 10); }

async function existingBoxResponse(db: any, subscriptionId: string, fallbackDate: string) {
  const { count, error: itemError } = await db.from('subscription_box_items')
    .select('meal_id', { count: 'exact', head: true }).eq('subscription_id', subscriptionId);
  if (itemError) throw itemError;
  if (!count) throw new Error('existing_box_has_no_items');
  await db.rpc('advance_cycles');
  const { data: cycle } = await db.from('subscription_cycles')
    .select('id, delivery_date, billing_date, selection_deadline, status')
    .eq('subscription_id', subscriptionId).order('cycle_start', { ascending: true }).limit(1).maybeSingle();
  return {
    subscriptionId, status: 'active', cycleId: cycle?.id ?? null,
    firstDeliveryDate: cycle?.delivery_date ?? fallbackDate,
    firstBillingDate: cycle?.billing_date ?? null,
    selectionDeadline: cycle?.selection_deadline ?? null,
    firstCycleSkipped: cycle?.status === 'skipped', recovered: true,
  };
}

const input = z.object({
  items: z.array(z.object({ mealId: z.string().uuid(), qty: z.number().int().min(1).max(20) })).min(2).max(30),
  paymentMethodId: z.string().min(3).max(120).optional(),
  kind: z.enum(['weekly', 'biweekly']).default('weekly'),
  fulfillment: z.enum(['pickup', 'delivery']).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  preferredDay: z.string().max(12).optional(),
  addressId: z.string().uuid().optional(),
});

const DISCOUNT_BPS = 1000; // 10% bundle discount, funded by Preppa's margin
const BOX_FEE_BPS = 1500;  // box service fee (vs 10% single-plan)

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (!(await stripeKeyModeGuard())) return stripeGuardFailureResponse(corsHeaders);
  if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
  try {
    const db = admin();
    const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
    const { data: userData, error: userErr } = await db.auth.getUser(jwt);
    if (userErr || !userData.user) return json(401, { error: 'unauthorized' });
    const uid = userData.user.id;
    const email = userData.user.email ?? null;

    const { error: rlErr } = await db.rpc('check_rate_limit', {
      p_action: 'subscribe_box', p_max_count: 10, p_window: '10 minutes', p_subject: uid,
    });
    if (rlErr) return json(429, { error: 'Too many attempts. Please wait a few minutes and try again.' });

    const parsed = input.safeParse(await req.json());
    if (!parsed.success) return json(400, { error: 'invalid input', issues: parsed.error.issues });
    const inp = parsed.data;

    const fulfillment = inp.fulfillment ?? 'delivery';
    let deliveryAddressText: string | null = null;
    if (fulfillment === 'delivery') {
      if (!inp.addressId) return json(400, { error: 'Choose a complete delivery address before subscribing.' });
      const { data: address } = await db.from('addresses')
        .select('line1, line2, city, region, postal_code, country, kind')
        .eq('id', inp.addressId).eq('owner_id', uid).maybeSingle();
      if (!address || address.kind !== 'customer_delivery' || !address.line1?.trim() || !address.city?.trim() || !address.region?.trim() || !address.postal_code?.trim() || !/^[A-Z]{2}$/.test(address.country ?? '')) {
        return json(400, { error: 'Choose a complete delivery address before subscribing.' });
      }
      deliveryAddressText = [address.line1, address.line2, `${address.city}, ${address.region} ${address.postal_code}`, address.country].filter(Boolean).join(', ');
    }

    // validate meals: live + collect distinct kitchens (a real box spans ≥1 kitchen)
    const mealIds = [...new Set(inp.items.map((i) => i.mealId))];
    const { data: meals } = await db.from('meals').select('id, kitchen_id, status, price_cents').in('id', mealIds);
    if (!meals || meals.length !== mealIds.length) return json(400, { error: 'Some meals are unavailable.' });
    for (const m of meals as any[]) if (m.status !== 'live') return json(409, { error: 'A meal in your box is no longer available.' });
    // Vacation mode (audit High finding): meal.status='live' doesn't imply the kitchen is
    // currently orderable -- a paused kitchen's meals can stay flagged 'live'. Check each
    // distinct kitchen in the box explicitly (single-order checkout already does this).
    // The Cook Agreement part of is_kitchen_orderable (20261209020000) is checked after the existing-box
    // lookup below, so a retry still gets back the box it already created.
    const kitchenIds = [...new Set((meals as any[]).map((m) => m.kitchen_id))];
    for (const kid of kitchenIds) {
      if (!(await isOrderableIgnoringAgreement(db, kid))) return json(409, { error: 'A kitchen in your box is not taking orders right now.' });
    }
    // can't include your own kitchen's meals (you'd be paying yourself)
    const { data: myKitchen } = await db.from('kitchens').select('id').eq('owner_id', uid);
    const mine = new Set((myKitchen ?? []).map((k: any) => k.id));
    if ((meals as any[]).some((m) => mine.has(m.kitchen_id))) return json(400, { error: "You can't add your own meals to a box." });

    // One box per customer (audit Medium finding): a double-submit used to create two
    // independently-billed box subscriptions. This pre-check gives a clean message in the common
    // case; the actual race is closed by a DB-level partial unique index (caught below on insert).
    const { data: existingBox } = await db.from('subscriptions').select('id, lifecycle, billing_anchor')
      .eq('customer_id', uid).eq('kind', 'box').not('lifecycle', 'in', '(cancelled,completed)').maybeSingle();
    if (existingBox?.lifecycle === 'active') return json(200, await existingBoxResponse(db, existingBox.id, existingBox.billing_anchor));
    if (existingBox) return json(409, { error: 'You already have a box that needs attention. Manage it from My Plans.' });

    // A new box needs the full test for every kitchen in it, including the cook's current Cook
    // Agreement acceptance, before any Stripe call.
    for (const kid of kitchenIds) {
      const { data: orderable } = await db.rpc('is_kitchen_orderable', { kid });
      if (!orderable) return json(409, { error: 'A kitchen in your box is not taking orders right now.' });
    }

    const stripeCustomerId = await getOrCreateCustomer(db, uid, email);
    let pmId = inp.paymentMethodId;
    if (!pmId) { const list = await stripe.paymentMethods.list({ customer: stripeCustomerId, type: 'card', limit: 1 }); pmId = list.data[0]?.id; }
    if (!pmId) return json(400, { error: 'Add a card first, then subscribe.', code: 'no_card' });
    try { await stripe.paymentMethods.attach(pmId, { customer: stripeCustomerId }); } catch (_e) { /* already attached */ }
    try { await stripe.customers.update(stripeCustomerId, { invoice_settings: { default_payment_method: pmId } }); } catch (_e) { /* non-fatal */ }

    const minStart = addDays(today(), 2);
    let start = inp.startDate ? new Date(inp.startDate + 'T00:00:00Z') : minStart;
    if (start < minStart) start = minStart;
    const cadenceWeeks = inp.kind === 'biweekly' ? 2 : 1;

    const { data: sub, error: sErr } = await db.from('subscriptions').insert({
      customer_id: uid, kitchen_id: null, plan_id: null,
      lifecycle: 'active', status: 'active', kind: 'box', cadence_weeks: cadenceWeeks,
      fulfillment, billing_anchor: iso(start), next_cycle_date: iso(start),
      stripe_payment_method_id: pmId, preferred_day: inp.preferredDay ?? null,
      delivery_address_id: inp.addressId ?? null, delivery_address_text: deliveryAddressText,
      discount_bps: DISCOUNT_BPS, service_fee_bps: BOX_FEE_BPS,
    }).select('id').single();
    if (sErr) {
      // 23505 = unique_violation -- the partial index caught a genuine race (two near-simultaneous
      // submits both passed the pre-check above before either committed).
      if ((sErr as any).code === '23505') {
        const { data: raced } = await db.from('subscriptions').select('id, lifecycle, billing_anchor')
          .eq('customer_id', uid).eq('kind', 'box').not('lifecycle', 'in', '(cancelled,completed)').maybeSingle();
        if (raced?.lifecycle === 'active') return json(200, await existingBoxResponse(db, raced.id, raced.billing_anchor));
        return json(409, { error: 'You already have a box that needs attention. Manage it from My Plans.' });
      }
      throw sErr;
    }
    const subId = sub.id as string;

    // standing box selection (trigger freezes kitchen_id + unit price from the meal)
    const priceById = new Map((meals as any[]).map((m) => [m.id, m.price_cents as number]));
    const rows = inp.items.map((i) => ({ subscription_id: subId, meal_id: i.mealId, qty: i.qty, unit_price_cents: priceById.get(i.mealId) ?? 0 }));
    const { error: iErr } = await db.from('subscription_box_items').insert(rows);
    if (iErr) throw iErr;

    await db.rpc('advance_cycles'); // materialize the first cycle now
    const { data: cycle } = await db.from('subscription_cycles')
      .select('id, delivery_date, billing_date, selection_deadline').eq('subscription_id', subId)
      .order('cycle_start', { ascending: true }).limit(1).maybeSingle();

    return json(200, {
      subscriptionId: subId, status: 'active', cycleId: cycle?.id ?? null,
      firstDeliveryDate: cycle?.delivery_date ?? iso(start), firstBillingDate: cycle?.billing_date ?? null,
      selectionDeadline: cycle?.selection_deadline ?? null,
    });
  } catch (_e) {
    return json(500, { error: 'Could not create your box. Please try again.' });
  }
});
