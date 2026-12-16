import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
function load(path, mocks = {}) {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const loadedModule = { exports: {} };
  vm.runInNewContext(code, { module: loadedModule, exports: loadedModule.exports, require: name => name in mocks ? mocks[name] : require(name), JSON, Map, Set, Math, Number, String, Buffer, process, console });
  return loadedModule.exports;
}

process.env.BAJETI_TEXT_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
const encryption = load("lib/text-encryption.ts");
const types = load("lib/ledger-types.ts");

/** A fake `sql` tag: fragments inline, and each top-level call is answered by `handler`. */
function fakeSql(handler) {
  const fragment = (strings, values) => ({ fragment: true, strings, values });
  const sql = (strings, ...values) => {
    const flat = { text: "", values: [] };
    const walk = (s, v) => s.forEach((part, i) => {
      flat.text += part;
      if (i >= v.length) return;
      if (v[i]?.fragment) walk(v[i].strings, v[i].values); else { flat.text += "$"; flat.values.push(v[i]); }
    });
    walk(strings, values);
    const result = Promise.resolve().then(() => handler(flat));
    return Object.assign(result, fragment(strings, values));
  };
  return sql;
}

const enc = (userId, value) => encryption.encryptNumber(value, { userId, field: "amount" });
const row = (m, t, amount, extra = {}) => ({ m, a: "acc", c: "food", t, l: null, x: enc("alice", amount), f: null, fx: null, ...extra });

test("month lines sum principal and fees separately, by account, category, type and leg", () => {
  const { summariseRows } = load("lib/ledger.ts", { "./db": { sql: () => {} }, "./text-encryption": encryption });
  const lines = summariseRows([
    row("2026-11", "expense", -100, { fx: encryption.encryptNumber(5, { userId: "alice", field: "transaction_charges" }) }),
    row("2026-11", "expense", 50, { f: "2" }),
    row("2026-11", "income", 1000, { c: "salary" }),
    row("2026-11", "transfer", 300, { l: "out", c: null }),
    row("2026-11", "transfer", 300, { l: "in", c: null, a: "savings" }),
  ], "alice");
  const food = lines.find(l => l.type === "expense");
  assert.deepEqual({ count: food.count, amount: food.amount, charges: food.charges }, { count: 2, amount: 150, charges: 7 });
  assert.equal(lines.length, 4);
  const months = [{ month: "2026-11", lines }];
  assert.deepEqual({ ...types.ledgerMonthTotals(months)["2026-11"] }, { income: 1000, expenses: 150, balance: 850 });
  assert.deepEqual({ ...types.ledgerAllTime(months) }, { income: 1000, expenses: 150 });
  assert.equal(types.ledgerExpenseTotal(months, "2026-11", "food"), 150);
  assert.equal(types.ledgerTransactionCount(months, "2026-11"), 5);
  assert.equal(types.ledgerCategoryCounts(months).get("food"), 2);
});

test("amounts encrypted for another user cannot be summed into this scope", () => {
  const { summariseRows } = load("lib/ledger.ts", { "./db": { sql: () => {} }, "./text-encryption": encryption });
  assert.throws(() => summariseRows([{ ...row("2026-11", "expense", 10), x: enc("mallory", 10) }], "alice"));
});

test("only stale months are read, and totals are saved only if the month's version is unchanged", async () => {
  const calls = [];
  let saved;
  const sql = fakeSql(({ text, values }) => {
    calls.push(text);
    if (text.includes("WITH stale")) {
      assert.ok(values.includes("u:alice"));
      return [{ stale: [{ m: "2026-11", v: 4 }, { m: "2026-10", v: 1 }], rows: [row("2026-11", "expense", 40)] }];
    }
    if (text.includes("UPDATE ledger_months")) {
      assert.match(text, /l\.version = u\.version/);
      saved = JSON.parse(values.find(v => typeof v === "string" && v.startsWith("[")));
      return [];
    }
    if (text.includes("SELECT to_char(month")) {
      return saved.map(u => ({ month: u.month.slice(0, 7), totals_encrypted: u.totals }));
    }
    return []; // inline fragments such as the scope condition
  });
  const ledger = load("lib/ledger.ts", { "./db": { sql }, "./text-encryption": encryption });
  const months = await ledger.readLedgerMonths("alice", null);
  assert.equal(calls.filter(text => /^\s*(WITH|UPDATE|SELECT)/.test(text)).length, 3);
  assert.deepEqual(saved.map(u => [u.month, u.version]), [["2026-11-01", 4], ["2026-10-01", 1]]);
  assert.ok(!saved[0].totals.includes("40"), "totals are stored encrypted");
  // October has no transactions left, so it is not returned.
  assert.deepEqual(months.map(m => m.month), ["2026-11"]);
  assert.equal(months[0].lines[0].amount, 40);
});

test("group scopes read the group's rows and use the group's encryption subject", async () => {
  const sql = fakeSql(({ text, values }) => {
    if (text.includes("WITH stale")) {
      assert.match(text, /t\.group_id = \$/);
      assert.ok(values.includes("g:team") && values.includes("team"));
      return [{ stale: [], rows: [] }];
    }
    return [];
  });
  const ledger = load("lib/ledger.ts", { "./db": { sql }, "./text-encryption": encryption });
  assert.deepEqual([...await ledger.readLedgerMonths("alice", "team")], []);
});
