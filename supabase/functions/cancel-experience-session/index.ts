// deno-lint-ignore-file no-explicit-any
// cancel-experience-session: a cook cancels one of their sessions. Cook-initiated → EVERY live booking
// gets a full refund (confirmed → Stripe refund + ledger clawback via finalize_experience_cancel;
// pending → just cancelled + seat released), each customer is notified, and the session is marked
// cancelled. Kitchen-ownership enforced.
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
function admin() {
  return createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
}
const stripe = new Stripe(requireEnv('STRIPE_SECRET_KEY'), { apiVersion: '2024-06-20', httpClient: Stripe.createFetchHttpClient() });

const input = z.object({ sessionId: z.string().uuid() });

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
      p_action: 'cancel_experience_session', p_max_count: 10, p_window: '10 minutes', p_subject: uid,
    });
    if (rlErr) return json(429, { error: 'Too many attempts. Please wait a few minutes and try again.' });

    const parsed = input.safeParse(await req.json());
    if (!parsed.success) return json(400, { error: 'invalid input' });

    const { data: s } = await db.from('experience_sessions')
      .select('id, kitchen_id, status, starts_at, experiences(title)')
      .eq('id', parsed.data.sessionId).maybeSingle();
    if (!s) return json(404, { error: 'Session not found.' });
    const { data: k } = await db.from('kitchens').select('id').eq('id', s.kitchen_id).eq('owner_id', uid).maybeSingle();
    if (!k) return json(403, { error: 'Not your session.' });

    // No new bookings while the existing ones are cancelled; put back if one of them fails.
    const { error: closeErr } = await db.from('experience_sessions').update({ status: 'cancelled' }).eq('id', s.id);
    if (closeErr) throw closeErr;
    const reopen = () => db.from('experience_sessions').update({ status: s.status }).eq('id', s.id);

    // live bookings on this session
    const { data: bookings } = await db.from('bookings')
      .select('id, customer_id, status, deposit_cents, deposit_pi_id')
      .eq('session_id', s.id).in('status', ['confirmed', 'pending_deposit']);

    let refunded = 0;
    const title = (s as any).experiences?.title ?? 'your experience';
    for (const b of (bookings ?? [])) {
      let refundCents = 0;
      if (b.status === 'confirmed') {
        refundCents = b.deposit_cents ?? 0;
        // Idempotency key (audit High finding): dedupes a double-submit/retry on Stripe's side.
        if (refundCents > 0 && b.deposit_pi_id) {
          try {
            await stripe.refunds.create({ payment_intent: b.deposit_pi_id }, { idempotencyKey: `refund_${b.id}` });
          // BEGIN concurrent-refund
          } catch (e) {
            const err = e as { code?: string; type?: string };
            // Another cancellation of this session is refunding this guest right now: it owns the
            // session, so leave it cancelled (reopening would let guests book a cancelled session).
            if (err.code === 'idempotency_key_in_use' || err.type === 'StripeIdempotencyError') {
              return json(409, { error: 'This session is already being cancelled.' });
            }
            // Refunded by an earlier attempt that failed afterwards: carry on with the cancellation.
            if (err.code !== 'charge_already_refunded') {
              // Stop before ledger reversal, cancellation, or a false customer notification. A
              // retry replays successful earlier refunds under the same keys and resumes safely.
              await reopen();
              return json(502, { error: 'A guest refund could not be confirmed. The session remains active; retry cancellation or contact support.' });
            }
          }
          // END concurrent-refund
        }
      } else {
        // Close the intent first; see close-unpaid-intent below.
        if (b.deposit_pi_id) {
          try { if (await closeUnpaidIntent(b.deposit_pi_id, b.id)) refundCents = b.deposit_cents ?? 0; }
          catch (_e) { await reopen(); return json(502, { error: 'A guest payment could not be stopped. The session remains active; retry cancellation or contact support.' }); }
        }
        await db.rpc('release_experience_seats', { p_booking: b.id });
      }
      await db.rpc('finalize_experience_cancel', { p_booking: b.id, p_refunded_cents: refundCents });
      if (b.status === 'pending_deposit' && !b.deposit_pi_id) await closeLateIntent(db, b.id);
      if (refundCents > 0) refunded++;
      try { await db.rpc('notify', { p_user: b.customer_id, p_kind: 'booking', p_title: 'Session cancelled', p_body: `The host cancelled “${title}”. ${refundCents > 0 ? 'You’ve been fully refunded.' : 'Your booking was cancelled.'}` }); } catch (_e) { /* non-fatal */ }
    }

    return json(200, { cancelledBookings: (bookings ?? []).length, refunded });
  } catch (_e) {
    return json(500, { error: 'Could not cancel the session. Please try again.' });
  }
});

// BEGIN close-unpaid-intent
type UnpaidStep = 'void' | 'refund' | 'done' | 'wait';

// What to do with the PaymentIntent of a booking our database still shows as unpaid.
//   'void'   cancel the intent at Stripe, so it can never be charged
//   'refund' the money was already taken: give it back
//   'done'   nothing can be charged any more
//   'wait'   refuse the cancellation for now
function unpaidCancelStep(status: string): UnpaidStep {
  switch (status) {
    case 'requires_payment_method':
    case 'requires_confirmation':
    case 'requires_action':
    case 'requires_capture': // only an authorisation: cancelling releases the hold
      return 'void';
    case 'succeeded':
      return 'refund';
    case 'canceled':
      return 'done';
    default: // 'processing', and any status Stripe adds later
      return 'wait';
  }
}

// Returns true when money had already been taken and was refunded. Throws while the money state
// is unknown, so the caller leaves the booking as it is.
async function closeUnpaidIntent(piId: string, bookingId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const step = unpaidCancelStep((await stripe.paymentIntents.retrieve(piId)).status);
    if (step === 'done') return false;
    if (step === 'refund') {
      try {
        await stripe.refunds.create({ payment_intent: piId }, { idempotencyKey: `refund_${bookingId}` });
      } catch (e) {
        // an earlier attempt refunded it and failed afterwards
        if ((e as { code?: string }).code !== 'charge_already_refunded') throw e;
      }
      return true;
    }
    if (step === 'wait') break;
    try {
      await stripe.paymentIntents.cancel(piId);
      return false;
    } catch (e) {
      if (attempt === 1) throw e; // it may have been paid between the two calls: look once more
    }
  }
  throw new Error('payment_state_unknown');
}
// A booking can be cancelled before its intent has been saved on it. Whoever saves it after the
// cancellation sees that and voids it; this covers one saved in between. Best effort: a payment on
// it is never credited, and the stuck-payment sweep alerts an admin.
async function closeLateIntent(db: any, bookingId: string): Promise<void> {
  const { data } = await db.from('bookings').select('deposit_pi_id').eq('id', bookingId).maybeSingle();
  if (!data?.deposit_pi_id) return;
  try {
    await closeUnpaidIntent(data.deposit_pi_id, bookingId);
  } catch (e) {
    console.error('late intent left open', bookingId, (e as Error).message);
  }
}
// END close-unpaid-intent
