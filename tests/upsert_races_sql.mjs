// Prints SQL that runs the upsert each mirror bundle really builds against throwaway tables.
// CI pipes it into psql; it rolls back. Usage: node tests/upsert_races_sql.mjs stripe-webhook
import { readFileSync } from 'node:fs';

const fn = process.argv[2];
const source = readFileSync(new URL(`../supabase/functions/${fn}/index.ts`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const from = source.indexOf('var QueryUtils = class _QueryUtils {');
const to = source.indexOf('\n};\n', from) + 4;
const QueryUtils = new Function(`${source.slice(from, to)}; return QueryUtils;`)();

const quote = (v) => `'${String(v).replace(/'/g, "''")}'`;
const upsert = (table, id, status, second) => {
  const columns = [
    { column: '_raw_data', pgType: 'jsonb', value: JSON.stringify({ id, status }) },
    { column: '_last_synced_at', pgType: 'timestamptz', value: `2026-01-01T00:00:0${second}Z` },
    { column: '_account_id', pgType: 'text', value: 'acct_test' },
  ];
  const { sql, params } = QueryUtils.buildRawJsonUpsertQuery('pg_temp', table, columns, ['id']);
  return sql.replace(/\$(\d+)/g, (_, n) => quote(params[n - 1])) + ';';
};
const expect = (table, id, status, label) => `do $$ begin
  if (select _raw_data->>'status' from pg_temp.${table} where id = ${quote(id)}) is distinct from ${quote(status)} then
    raise exception 'REGRESSION: ${label}'; end if; end $$;`;

const cases = [
  // table, id, [status, second] in arrival order, status that must remain, label
  ['payment_intents', 'a', [['requires_payment_method', 1], ['succeeded', 1]], 'succeeded', 'same-second success'],
  ['payment_intents', 'b', [['succeeded', 1], ['requires_payment_method', 1]], 'succeeded', 'same-second late created'],
  ['payment_intents', 'c', [['succeeded', 1], ['requires_action', 5]], 'succeeded', 'later non-final'],
  ['payment_intents', 'd', [['processing', 5], ['succeeded', 1]], 'succeeded', 'older success'],
  ['payment_intents', 'e', [['succeeded', 1], ['canceled', 5]], 'succeeded', 'final to other final'],
  ['payment_intents', 'f', [['requires_payment_method', 1], ['processing', 5]], 'processing', 'normal progress'],
  ['payment_intents', 'g', [['processing', 5], ['requires_action', 1]], 'processing', 'stale non-final'],
  ['invoices', 'h', [['open', 1], ['paid', 1]], 'paid', 'same-second invoice paid'],
  ['charges', 'i', [['pending', 1], ['succeeded', 1]], 'pending', 'other tables unchanged'],
];

let out = 'begin;\n';
for (const table of ['payment_intents', 'invoices', 'charges']) {
  out += `create temp table ${table} (_raw_data jsonb, _last_synced_at timestamptz, _account_id text,
  id text generated always as (_raw_data->>'id') stored primary key) on commit drop;\n`;
}
for (const [table, id, events, want, label] of cases) {
  out += events.map(([status, second]) => upsert(table, id, status, second)).join('\n');
  out += `\n${expect(table, id, want, label)}\n`;
}
out += 'rollback;\n';
process.stdout.write(out);
