// Usage: node scripts/verify-ledger.mjs
// Computes every scope's monthly ledger (filling stale months) and checks it against a
// direct sum of that scope's transactions. Prints counts only, never amounts.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import { neon } from "@neondatabase/serverless";

for (const name of [".env.local", ".env"]) {
  const path = resolve(process.cwd(), name);
  if (existsSync(path)) process.loadEnvFile(path);
}
const require = createRequire(import.meta.url);
function load(path, mocks = {}) {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require: n => n in mocks ? mocks[n] : require(n), JSON, Map, Set, Math, Number, String, Buffer, process, console });
  return mod.exports;
}
const sql = neon(process.env.DATABASE_URL);
const encryption = load("lib/text-encryption.ts");
const ledger = load("lib/ledger.ts", { "./db": { sql }, "./text-encryption": encryption });

const scopes = await sql`SELECT DISTINCT scope_key FROM ledger_months`;
let checked = 0, mismatches = 0;
const near = (a, b) => Math.abs(a - b) < 0.005;
for (const { scope_key } of scopes) {
  const [kind, id] = [scope_key.slice(0, 1), scope_key.slice(2)];
  const userId = kind === "u" ? id : null, groupId = kind === "g" ? id : null;
  const subject = groupId ?? userId;
  const months = await ledger.readLedgerMonths(userId ?? "", groupId);
  const rows = await (groupId
    ? sql`SELECT to_char(date,'YYYY-MM') m, account_id a, category_id c, type::text t, transfer_leg::text l, amount_encrypted x, transaction_charges f, transaction_charges_encrypted fx FROM transactions WHERE group_id = ${groupId}`
    : sql`SELECT to_char(date,'YYYY-MM') m, account_id a, category_id c, type::text t, transfer_leg::text l, amount_encrypted x, transaction_charges f, transaction_charges_encrypted fx FROM transactions WHERE user_id = ${userId} AND group_id IS NULL`);
  const expected = new Map();
  const balances = new Map();
  for (const r of rows) {
    const amount = Math.abs(encryption.decryptNumber(r.x, null, { userId: subject, field: "amount" }));
    const fee = Math.max(0, encryption.decryptOptionalNumber(r.fx, r.f, { userId: subject, field: "transaction_charges" }) ?? 0);
    const e = expected.get(r.m) ?? { income: 0, expenses: 0, fees: 0, count: 0 };
    e.count++;
    if (r.t === "income") e.income += amount;
    if (r.t === "expense") { e.expenses += amount; e.fees += fee; }
    expected.set(r.m, e);
    if (r.a) {
      const delta = r.t === "income" || (r.t === "transfer" && r.l === "in") ? amount
        : r.t === "expense" ? -(amount + fee) : r.t === "transfer" && r.l === "out" ? -amount : 0;
      balances.set(r.a, (balances.get(r.a) ?? 0) + delta);
    }
  }
  const actualBalances = new Map();
  for (const { month, lines } of months) {
    const got = { income: 0, expenses: 0, fees: 0, count: 0 };
    for (const l of lines) {
      got.count += l.count;
      if (l.type === "income") got.income += l.amount;
      if (l.type === "expense") { got.expenses += l.amount; got.fees += l.charges; }
      if (l.accountId) {
        const delta = l.type === "income" || (l.type === "transfer" && l.leg === "in") ? l.amount
          : l.type === "expense" ? -(l.amount + l.charges) : l.type === "transfer" && l.leg === "out" ? -l.amount : 0;
        actualBalances.set(l.accountId, (actualBalances.get(l.accountId) ?? 0) + delta);
      }
    }
    const want = expected.get(month);
    checked++;
    if (!want || want.count !== got.count || !near(want.income, got.income) || !near(want.expenses, got.expenses) || !near(want.fees, got.fees)) {
      mismatches++; console.log(`mismatch ${scope_key.slice(0, 8)}… ${month}`);
    }
    expected.delete(month);
  }
  for (const month of expected.keys()) { mismatches++; console.log(`missing ${scope_key.slice(0, 8)}… ${month}`); }
  for (const [account, value] of balances) {
    if (!near(value, actualBalances.get(account) ?? 0)) { mismatches++; console.log(`balance mismatch ${scope_key.slice(0, 8)}… account ${account.slice(0, 8)}…`); }
  }
  console.log(`${scope_key.slice(0, 8)}…: ${months.length} months, ${rows.length} transactions`);
}
const [state] = await sql`SELECT count(*)::int total, count(*) FILTER (WHERE stale)::int stale FROM ledger_months`;
console.log(`checked ${checked} months across ${scopes.length} scopes; ${mismatches} mismatches; ${state.stale}/${state.total} still stale`);
