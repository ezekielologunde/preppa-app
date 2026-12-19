// deno-lint-ignore-file no-explicit-any
// decline-order: cook cancels a paid order (confirmed/preparing/ready -> cancelled). If it was
// paid, refund it on Stripe and reverse the cook's ledger credit (append-only: a new negative
// `refund` entry) -- mirrors cancel-booking/finalize_booking_cancel exactly. JWT-scoped.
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

const input = z.object({ orderId: z.string().uuid(), reason: z.string().max(500).optional() });
const CANCELLABLE = new Set(['confirmed', 'preparing', 'ready']);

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

    const { error: rlErr } = await db.rpc('check_rate_limit', {
      p_action: 'decline_order', p_max_count: 20, p_window: '10 minutes', p_subject: uid,
    });
    if (rlErr) return json(429, { error: 'Too many attempts. Please wait a few minutes and try again.' });

    const parsed = input.safeParse(await req.json());
    if (!parsed.success) return json(400, { error: 'invalid input' });
    const { orderId, reason } = parsed.data;

    const { data: order } = await db.from('orders')
      .select('id, status, pay_status, kitchen_id, box_order_id, subtotal_cents, tip_cents, total_cents, kitchens!inner(owner_id)')
      .eq('id', orderId).maybeSingle();
    if (!order) return json(404, { error: 'Order not found.' });
    const ownerId = (order as any).kitchens.owner_id;
    if (ownerId !== uid) return json(403, { error: 'Not your order.' });
    if (!CANCELLABLE.has((order as any).status)) return json(409, { error: 'This order can no longer be cancelled.' });

    let refunded = false;
    if ((order as any).pay_status === 'paid') {
      let piId: string | null = null;
      let refundAmount: number | undefined; // undefined = full refund of the PI
      if ((order as any).box_order_id) {
        // A box order's single PaymentIntent pays for EVERY kitchen's slice at once -- a full
        // refund here would over-refund the customer for kitchens that are still fulfilling
        // their part. Look up the shared PI via box_orders and refund only this kitchen's slice.
        const { data: box } = await db.from('box_orders').select('stripe_payment_intent_id').eq('id', (order as any).box_order_id).maybeSingle();
        piId = box?.stripe_payment_intent_id ?? null;
        // Each child order snapshots its complete share of the combined charge. Refund the
        // customer-facing total, including this kitchen's allocated service fee and tax.
        refundAmount = Number((order as any).total_cents) || 0;
      } else {
        const { data: pi } = await db.from('payment_intents')
          .select('stripe_payment_intent_id').eq('order_id', orderId).eq('status', 'succeeded')
          .order('created_at', { ascending: false }).limit(1).maybeSingle();
        piId = pi?.stripe_payment_intent_id ?? null;
        // BEGIN cycle-order-payment
        // A meal-plan cycle order is paid by the cycle's own PaymentIntent, which is stored on the cycle and never in
        // payment_intents. Without this the cook's decline answered 409 and the customer could not be refunded.
        if (!piId) {
          const { data: cyc } = await db.from('subscription_cycles')
            .select('stripe_payment_intent_id').eq('order_id', orderId).eq('payment_status', 'paid')
            .limit(1).maybeSingle();
          piId = cyc?.stripe_payment_intent_id ?? null;
        }
        // END cycle-order-payment
      }
      if (!piId) return json(409, { error: 'The payment record could not be found. Contact support before cancelling this order.' });
      if (refundAmount !== undefined && refundAmount <= 0) {
        return json(409, { error: 'The refund amount is invalid. Contact support before cancelling this order.' });
      }
      try {
        // Idempotency key: dedupes a double-submit/retry on Stripe's side.
        await stripe.refunds.create(
          { payment_intent: piId, ...(refundAmount != null ? { amount: refundAmount } : {}) },
          { idempotencyKey: `refund_order_${orderId}` },
        );
        refunded = true;
      } catch (_e) {
        // Do not tell either party that a paid order is cancelled while the customer's money
        // is still captured. A retry is safe because the Stripe request is idempotent.
        return json(502, { error: 'The refund could not be processed. The order remains active. Try again or contact support.' });
      }
    }

    // finalize_order_cancel does the ledger reversal + status update under an advisory lock,
    // re-checking status before writing -- see finalize_booking_cancel for the identical race
    // this closes (two concurrent cancel calls must not each insert a reversal ledger row).
    const { error: finErr } = await db.rpc('finalize_order_cancel', {
      p_order_id: orderId,
      p_refunded: refunded,
      p_reason: reason?.trim() || null,
    });
    if (finErr) return json(500, { error: 'Could not finalize the cancellation.' });

    return json(200, { status: 'cancelled', refunded });
  } catch (_e) {
    return json(500, { error: 'Could not cancel the order.' });
  }
});
