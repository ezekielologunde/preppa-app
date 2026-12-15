// deno-lint-ignore-file no-explicit-any
// book-experience: instant booking for a published Experience. Atomically reserves seats + creates
// a bookings row (kind='experience', deposit=full) via create_experience_booking (FOR UPDATE lock),
// then mints a Stripe PaymentIntent with metadata.booking_id. reconcile_paid_pi confirms the booking
// + credits the cook (85% − Stripe fee) on payment — zero new money code. The client confirms the PI
// in CardPaymentSheet. Full payment upfront.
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

const input = z.object({
  experienceId: z.string().uuid(),
  sessionId: z.string().uuid(),
  guests: z.number().int().min(1).max(200),
});

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (!(await stripeKeyModeGuard())) return stripeGuardFailureResponse(corsHeaders);
  if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    // user-scoped client so create_experience_booking sees auth.uid() = the customer
    const userClient = createClient(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_ANON_KEY'),
      { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } },
    );
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData.user) return json(401, { error: 'unauthorized' });

    // signed-in users may not run check_rate_limit (20260715221056), so the server runs it for them
    const admin = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
    const { error: rlErr } = await admin.rpc('check_rate_limit', {
      p_action: 'book_experience', p_max_count: 15, p_window: '10 minutes', p_subject: userData.user.id,
    });
    if (rlErr) return json(429, { error: 'Too many attempts. Please wait a few minutes and try again.' });

    const parsed = input.safeParse(await req.json());
    if (!parsed.success) return json(400, { error: 'invalid input', issues: parsed.error.issues });
    const p = parsed.data;

    // atomic seat claim + booking (FOR UPDATE session lock)
    const { data: res, error: rpcErr } = await userClient.rpc('create_experience_booking', {
      p_experience: p.experienceId, p_session: p.sessionId, p_guests: p.guests,
    });
    if (rpcErr) {
      const msg = rpcErr.message || '';
      if (/guests out of range/.test(msg)) return json(400, { error: 'Choose a valid number of guests.' });
      if (/session (not open|already started|not found)/.test(msg)) return json(409, { error: 'That session is no longer bookable.', code: 'unavailable' });
      if (/experience not available/.test(msg)) return json(409, { error: 'This experience is no longer available.', code: 'unavailable' });
      return json(400, { error: 'Could not book this session. Please try again.' });
    }
    if (res?.full) return json(409, { error: 'That session just filled — pick another.', code: 'full' });
    const bookingId = res?.bookingId as string;
    const amountCents = res?.amountCents as number;
    if (!bookingId || !amountCents) return json(500, { error: 'Could not start your booking.' });

    if (res?.alreadyPaid === true) return json(200, { bookingId, clientSecret: null, amountCents, alreadyPaid: true, reused: true });
    const { data: existing, error: existingError } = await admin.from('bookings').select('deposit_pi_id').eq('id', bookingId).maybeSingle();
    if (existingError) throw existingError;
    if (existing?.deposit_pi_id) {
      const prior = await stripe.paymentIntents.retrieve(existing.deposit_pi_id);
      if (prior.status === 'succeeded') return json(200, { bookingId, clientSecret: null, amountCents, alreadyPaid: true, reused: true });
      if (!prior.client_secret) throw new Error('payment_intent_missing_client_secret');
      return json(200, { bookingId, clientSecret: prior.client_secret, amountCents, alreadyPaid: false, reused: true });
    }

    // mint the PaymentIntent (customer confirms with their card in CardPaymentSheet)
    const pi = await stripe.paymentIntents.create(
      {
        amount: amountCents,
        currency: 'usd',
        payment_method_types: ['card'],
        description: 'Preppa experience booking',
        metadata: { booking_id: bookingId },
      },
      { idempotencyKey: 'expbk_' + bookingId },
    );

    const { data: stored, error: saveError } = await admin.from('bookings').update({ deposit_pi_id: pi.id })
      .eq('id', bookingId).eq('status', 'pending_deposit').select('id');
    if (saveError) throw saveError;
    if (!stored?.length) {
      // cancelled while the intent was being created: it must never be charged
      try { await stripe.paymentIntents.cancel(pi.id); } catch (_e) { /* already final */ }
      return json(409, { error: 'This booking is no longer payable.' });
    }

    return json(200, { bookingId, clientSecret: pi.client_secret, amountCents, alreadyPaid: pi.status === 'succeeded', reused: !!res?.deduped });
  } catch (_e) {
    return json(500, { error: 'Could not start your booking. Please try again.' });
  }
});
