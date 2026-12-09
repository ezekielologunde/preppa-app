// Stripe API 2025-03-31 moved subscription.current_period_end onto the subscription items. The
// stripe.subscriptions mirror column reads the old place, so each membership sync function must fall
// back to the item and must not overwrite a stored date with null.
//
// No Postgres runs here, so these are static checks over the newest definition of each function.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const MIGRATIONS_DIR = join(__dirname, '..', 'supabase', 'migrations');

function latestBody(fn: string): string {
  const define = new RegExp(
    `create or replace function public\\.${fn}\\(\\)[\\s\\S]*?(\\$\\w*\\$)([\\s\\S]*?)\\1`,
    'gi',
  );
  let body = '';
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    for (const match of readFileSync(join(MIGRATIONS_DIR, file), 'utf8').matchAll(define)) body = match[2];
  }
  assert.ok(body, `no definition of ${fn} found`);
  return body.toLowerCase().replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
}

for (const fn of ['sync_prepplus_membership', 'sync_cook_pro_membership']) {
  test(`${fn} reads the period end from the old column or the subscription item`, () => {
    assert.match(
      latestBody(fn),
      /coalesce\(new\.current_period_end, nullif\(new\.items->'data'->0->>'current_period_end', ''\)::bigint\)/,
    );
  });

  test(`${fn} keeps a stored period end when the event has none`, () => {
    assert.match(
      latestBody(fn),
      /current_period_end = coalesce\(excluded\.current_period_end, m\.current_period_end\)/,
    );
  });
}
