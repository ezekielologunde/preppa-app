// deno-lint-ignore-file no-explicit-any
// subscribe-plan: app-controlled meal-plan subscription. Creates the subscription +
// its first cycle; NO charge here — the charge-due-cycles worker bills each cycle at its
// billing_date after the selection window closes. Preppa remains the payment hub.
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
const stripe = new Stripe(requireEnv('STRIPE_SECRET_KEY'), {
  apiVersion: '2024-06-20',
  httpClient: Stripe.createFetchHttpClient(),
});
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
// date-only helpers (UTC)
function today(): Date { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); }
function addDays(d: Date, n: number): Date { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }
function iso(d: Date): string { return d.toISOString().slice(0, 10); }

async function subscriptionResponse(db: any, subscriptionId: string, fallbackDate: string, recovered = false) {
  await db.rpc('advance_cycles');
  const { data: cycle } = await db.from('subscription_cycles')
    .select('id, delivery_date, billing_date, selection_deadline, status')
    .eq('subscription_id', subscriptionId).order('cycle_start', { ascending: true }).limit(1).maybeSingle();
  return {
    subscriptionId, status: 'active', cycleId: cycle?.id ?? null,
    firstDeliveryDate: cycle?.delivery_date ?? fallbackDate,
    firstBillingDate: cycle?.billing_date ?? null,
    selectionDeadline: cycle?.selection_deadline ?? null,
    firstCycleSkipped: cycle?.status === 'skipped', recovered,
  };
}

const input = z.object({
  planId: z.string().uuid(),
  paymentMethodId: z.string().min(3).max(120).optional(),
  kind: z.enum(['weekly', 'biweekly', 'trial']).default('weekly'),
  fulfillment: z.enum(['pickup', 'delivery']).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  preferredDay: z.string().max(12).optional(),
  addressId: z.string().uuid().optional(),
  selection: z.array(z.object({ mealId: z.string().uuid(), qty: z.number().int().min(1).max(20) })).max(50).optional(),
  preferences: z.object({
    dietary: z.array(z.string()).max(30).optional(),
    allergies: z.array(z.string()).max(30).optional(),
    dislikes: z.array(z.string()).max(30).optional(),
    servingSize: z.number().int().min(1).max(20).optional(),
    spiceLevel: z.number().int().min(0).max(5).optional(),
    householdSize: z.number().int().min(1).max(30).optional(),
    notes: z.string().max(500).optional(),
  }).optional(),
});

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
      p_action: 'subscribe_plan', p_max_count: 10, p_window: '10 minutes', p_subject: uid,
    });
    if (rlErr) return json(429, { error: 'Too many attempts. Please wait a few minutes and try again.' });

    const parsed = input.safeParse(await req.json());
    if (!parsed.success) return json(400, { error: 'invalid input', issues: parsed.error.issues });
    const inp = parsed.data;

    const { data: plan } = await db.from('plans')
      .select('id, kitchen_id, price_cents, status, selection_model, fulfillment, lead_time_hours, cutoff_hours, delivery_days, trial_cycles, meals_per_delivery, servings, trial_price_cents')
      .eq('id', inp.planId).maybeSingle();
    if (!plan || plan.status !== 'active') return json(404, { error: 'This plan is not available.' });

    const requestedFulfillment = inp.fulfillment ?? plan.fulfillment ?? 'delivery';
    let deliveryAddressText: string | null = null;
    if (requestedFulfillment === 'delivery') {
      if (!inp.addressId) return json(400, { error: 'Choose a complete delivery address before subscribing.' });
      const { data: address } = await db.from('addresses')
        .select('line1, line2, city, region, postal_code, country, kind')
        .eq('id', inp.addressId).eq('owner_id', uid).maybeSingle();
      if (!address || address.kind !== 'customer_delivery' || !address.line1?.trim() || !address.city?.trim() || !address.region?.trim() || !address.postal_code?.trim() || !/^[A-Z]{2}$/.test(address.country ?? '')) {
        return json(400, { error: 'Choose a complete delivery address before subscribing.' });
      }
      deliveryAddressText = [address.line1, address.line2, `${address.city}, ${address.region} ${address.postal_code}`, address.country].filter(Boolean).join(', ');
    }

    const { data: kitchen } = await db.from('kitchens').select('owner_id').eq('id', plan.kitchen_id).maybeSingle();
    if (kitchen?.owner_id === uid) return json(400, { error: "You can't subscribe to your own plan." });

    // Defense-in-depth (plan-upsert already blocks creating a new plan without this) --
    // a plan created before that gate shipped, or one whose kitchen's payouts lapsed since
    // publishing, must still not be subscribable.
    const { data: acct } = await db.from('stripe_accounts').select('payouts_enabled').eq('kitchen_id', plan.kitchen_id).maybeSingle();
    if (!acct?.payouts_enabled) return json(409, { error: 'This plan is not accepting subscribers right now.' });

    // Vacation mode (audit High finding): only single-order checkout respected this before.
    // Scope note: this blocks NEW signups only -- whether an in-progress subscriber's cycles
    // should also pause when their kitchen goes on vacation mid-subscription is a separate
    // product decision, not changed here.
    // The Cook Agreement part of is_kitchen_orderable (20261209020000) is checked after the duplicate
    // lookup below, so a retry still gets back the subscription it already created.
    if (!(await isOrderableIgnoringAgreement(db, plan.kitchen_id))) return json(409, { error: 'This kitchen is not taking new plan subscribers right now.' });

    // one active subscription per plan
    const { data: dupe } = await db.from('subscriptions').select('id, lifecycle, billing_anchor')
      .eq('customer_id', uid).eq('plan_id', plan.id)
      .in('lifecycle', ['draft', 'pending_confirmation', 'active', 'paused', 'payment_failed']).maybeSingle();
    if (dupe?.lifecycle === 'active') {
      return json(200, await subscriptionResponse(db, dupe.id, dupe.billing_anchor, true));
    }
    if (dupe) return json(409, { error: "You're already subscribed to this plan. Manage it from My Plans.", code: 'already_subscribed' });

    // A new subscription needs the full test, including the cook's current Cook Agreement acceptance.
    const { data: orderable } = await db.rpc('is_kitchen_orderable', { kid: plan.kitchen_id });
    if (!orderable) return json(409, { error: 'This kitchen is not taking new plan subscribers right now.' });

    // A flat-price trial cannot hold more portions than the plan includes.
    if (inp.kind === 'trial' && plan.trial_price_cents != null && inp.selection) {
      const portions = (plan.meals_per_delivery ?? 1) * (plan.servings ?? 1);
      if (inp.selection.reduce((n, i) => n + i.qty, 0) > portions) {
        return json(400, { error: `A trial delivery holds up to ${portions} portions.` });
      }
    }

    // require a saved card (charged later, per cycle)
    const stripeCustomerId = await getOrCreateCustomer(db, uid, email);
    let pmId = inp.paymentMethodId;
    if (!pmId) {
      const list = await stripe.paymentMethods.list({ customer: stripeCustomerId, type: 'card', limit: 1 });
      pmId = list.data[0]?.id;
    }
    if (!pmId) return json(400, { error: 'Add a card first, then subscribe.', code: 'no_card' });
    try { await stripe.paymentMethods.attach(pmId, { customer: stripeCustomerId }); } catch (_e) { /* already attached */ }
    try { await stripe.customers.update(stripeCustomerId, { invoice_settings: { default_payment_method: pmId } }); } catch (_e) { /* non-fatal */ }

    // first delivery date: clamp to today + lead time (min tomorrow)
    const leadDays = Math.max(1, Math.ceil((plan.lead_time_hours ?? 48) / 24));
    const minStart = addDays(today(), leadDays);
    let start = inp.startDate ? new Date(inp.startDate + 'T00:00:00Z') : minStart;
    if (start < minStart) start = minStart;
    const cadenceWeeks = inp.kind === 'biweekly' ? 2 : 1;
    const trialCycles = inp.kind === 'trial' ? (plan.trial_cycles ?? 1) : 0;

    const { data: sub, error: sErr } = await db.from('subscriptions').insert({
      customer_id: uid, kitchen_id: plan.kitchen_id, plan_id: plan.id,
      lifecycle: 'active', status: 'active', kind: inp.kind, cadence_weeks: cadenceWeeks,
      fulfillment: requestedFulfillment,
      billing_anchor: iso(start), next_cycle_date: iso(start),
      stripe_payment_method_id: pmId, preferred_day: inp.preferredDay ?? null,
      delivery_address_id: inp.addressId ?? null, delivery_address_text: deliveryAddressText,
      trial_cycles_remaining: trialCycles,
    }).select('id').single();
    if (sErr) {
      if ((sErr as any).code === '23505') {
        const { data: raced } = await db.from('subscriptions').select('id, lifecycle, billing_anchor')
          .eq('customer_id', uid).eq('plan_id', plan.id).not('lifecycle', 'in', '(cancelled,completed)').maybeSingle();
        if (raced?.lifecycle === 'active') return json(200, await subscriptionResponse(db, raced.id, raced.billing_anchor, true));
        return json(409, { error: "You're already subscribed to this plan. Manage it from My Plans.", code: 'already_subscribed' });
      }
      throw sErr;
    }
    const subId = sub.id as string;

    // preferences (customer-provided, not medical)
    if (inp.preferences) {
      const p = inp.preferences;
      await db.from('subscription_preferences').upsert({
        subscription_id: subId,
        dietary_tags: p.dietary ?? [], allergies: p.allergies ?? [], dislikes: p.dislikes ?? [],
        serving_size: p.servingSize ?? null, spice_level: p.spiceLevel ?? null,
        household_size: p.householdSize ?? null, notes: p.notes ?? null, updated_at: new Date().toISOString(),
      });
    }

    // materialize the first cycle now (don't wait up to 5 min for the cron)
    await db.rpc('advance_cycles');
    const { data: cycle } = await db.from('subscription_cycles')
      .select('id, delivery_date, billing_date, selection_deadline, status')
      .eq('subscription_id', subId).order('cycle_start', { ascending: true }).limit(1).maybeSingle();

    // customer_choice: seed the first cycle's selection (service role bypasses the window trigger)
    if (cycle && plan.selection_model === 'customer_choice' && inp.selection && inp.selection.length) {
      const mealIds = [...new Set(inp.selection.map((i) => i.mealId))];
      const { data: valid } = await db.from('meals').select('id, price_cents').eq('kitchen_id', plan.kitchen_id).eq('status', 'live').in('id', mealIds);
      const price = new Map((valid ?? []).map((m: any) => [m.id, m.price_cents]));
      const rows = inp.selection.filter((i) => price.has(i.mealId)).map((i) => ({
        cycle_id: cycle.id, meal_id: i.mealId, qty: i.qty, kitchen_id: plan.kitchen_id, unit_price_cents: price.get(i.mealId),
      }));
      if (rows.length && cycle.status === 'selection_open') {
        await db.from('subscription_cycle_items').delete().eq('cycle_id', cycle.id);
        await db.from('subscription_cycle_items').insert(rows);
      }
    }

    return json(200, await subscriptionResponse(db, subId, iso(start)));
  } catch (_e) {
    return json(500, { error: 'Could not start your plan. Please try again.' });
  }
});
