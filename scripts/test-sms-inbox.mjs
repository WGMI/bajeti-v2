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
  vm.runInNewContext(code, { module: loadedModule, exports: loadedModule.exports, require: name => name in mocks ? mocks[name] : require(name), Request, Response, Headers, URL, Date, Set, Map, console, Buffer, process });
  return loadedModule.exports;
}
const json = (value, init) => Response.json(value, init);
const id = "11111111-1111-4111-8111-111111111111";
const request = body => new Request("http://localhost/api/sms/inbox", { method: "POST", body: JSON.stringify(body) });
const item = (overrides = {}) => ({ id, sender: "MPESA", message: "SMS", timestamp: Date.now(), status: "pending", previewStatus: "ready", preview: { amount: 100, transactionCharges: 5, type: "expense", date: "2026-11-16", categoryId: "cat" }, ...overrides });
const smsParser = load("lib/sms-parser.ts", { "@/lib/currency-codes": load("lib/currency-codes.ts") });

test("preview respects month, fees, transfers, dismissal and duplicate exclusions", () => {
  const { pendingSmsTotal } = load("lib/pending-sms-total.ts");
  const messages = [item(), item({ preview: { amount: 500, type: "income", date: "2026-11-16" } }), item({ preview: { amount: 900, type: "transfer", date: "2026-11-16" } }), item({ previewStatus: "duplicate" }), item({ status: "dismissed" }), item({ preview: { amount: 1000, type: "expense", date: "2026-10-01" } }), item({ preview: null, previewStatus: "ignored" })];
  const total = pendingSmsTotal(messages, "2026-11", null);
  assert.equal(total.balance, 395);
  assert.equal(total.expenses, 105);
  assert.equal(total.count, 3);
  assert.equal(total.needsReview, 1);
});

test("unauthenticated inbox requests never touch the database", async () => {
  const route = load("app/api/sms/inbox/route.ts", {
    "next/server": { NextResponse: { json } }, "@clerk/nextjs/server": { auth: async () => ({ userId: null }) },
    "@/lib/db": { sql: () => { throw new Error("Unexpected DB access"); } }, "@/lib/text-encryption": {}, "@/lib/sms-inbox": {}, "@/lib/pending-sms-total": {},
  });
  assert.equal((await route.GET(new Request("http://localhost/api/sms/inbox"))).status, 401);
  assert.equal((await route.POST(request({}))).status, 401);
});

test("upload validates every account and message before writing any rows", async () => {
  let writes = 0;
  const route = load("app/api/sms/inbox/route.ts", {
    "next/server": { NextResponse: { json } }, "@clerk/nextjs/server": { auth: async () => ({ userId: "alice" }) },
    "@/lib/db": { sql: async (strings, ...values) => { assert.ok(values.includes("alice")); if (strings.join("").includes("INSERT")) writes++; return [{ id: "own" }]; } },
    "@/lib/text-encryption": {}, "@/lib/sms-inbox": {}, "@/lib/pending-sms-total": {},
  });
  const response = await route.POST(request({ deviceId: "phone", messages: [{ sender: "MPESA", message: "ok", timestamp: Date.now(), accountId: "own" }, { sender: "MPESA", message: "bad", timestamp: Date.now(), accountId: "someone-else" }] }));
  assert.equal(response.status, 400); assert.equal(writes, 0);
});

test("inbox ciphertext is bound to its user and detects tampering", () => {
  const previous = process.env.BAJETI_TEXT_ENCRYPTION_KEY;
  process.env.BAJETI_TEXT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  try {
    const { encryptText, decryptText } = load("lib/text-encryption.ts");
    const context = { userId: "alice", field: "sms_message" };
    const encrypted = encryptText("Private SMS", context);
    assert.ok(!encrypted.includes("Private SMS"));
    assert.equal(decryptText(encrypted, context), "Private SMS");
    assert.throws(() => decryptText(encrypted, { ...context, userId: "bob" }));
    assert.throws(() => decryptText(encrypted.replace(/.$/, "!"), context));
  } finally { if (previous == null) delete process.env.BAJETI_TEXT_ENCRYPTION_KEY; else process.env.BAJETI_TEXT_ENCRYPTION_KEY = previous; }
});

function actionRoute(inspect, importer, queries, checkAccounts = () => assert.fail("Unexpected transfer")) {
  return load("app/api/sms/inbox/action/route.ts", {
    "next/server": { NextResponse: { json } }, "@clerk/nextjs/server": { auth: async () => ({ userId: "alice" }) },
    "@/lib/db": { sql: async (strings, ...values) => {
      const query = strings.join("?");
      queries.push({ query, values });
      if (query.includes("SELECT *")) return [{ id, status: "pending" }];
      if (query.includes("SELECT id FROM categories") && values.includes("transfer")) return [{ id: "transfer-cat" }];
      return [];
    } },
    "@/lib/sms-inbox": { inspectInboxMessage: inspect, smsRequest: () => request({}) },
    "@/lib/sms-import-service": { importSms: importer },
    "@/lib/transfers": { assertDistinctAccounts: checkAccounts },
  });
}

test("already-saved SMS is linked without creating another transaction", async () => {
  const queries = [];
  const route = actionRoute(async () => item({ previewStatus: "duplicate", transactionId: "existing" }), () => { throw new Error("Must not import duplicate"); }, queries);
  const result = await (await route.POST(request({ ids: [id], action: "sync" }))).json();
  assert.equal(result.results[0].status, "synced");
  assert.ok(queries.some(q => q.query.includes("UPDATE") && q.values.includes("existing") && q.values.includes("alice")));
});

test("failed imports remain pending and can be retried", async () => {
  const queries = [];
  const route = actionRoute(async () => item(), async () => json({ error: "Network failure" }, { status: 500 }), queries);
  const result = await (await route.POST(request({ ids: [id], action: "sync" }))).json();
  assert.equal(result.results[0].status, "failed");
  assert.equal(queries.filter(q => q.query.includes("UPDATE")).length, 0);
});

test("a reviewed SMS can change type and save notes and both transfer accounts", async () => {
  const queries = [];
  const fromAccountId = "22222222-2222-4222-8222-222222222222";
  const toAccountId = "33333333-3333-4333-8333-333333333333";
  let saved;
  const route = actionRoute(async () => item(), async (_user, _request, edits) => {
    saved = edits;
    return json({ status: "created", transaction: { id: "saved" } });
  }, queries, async (...args) => assert.deepEqual(args, ["alice", null, fromAccountId, toAccountId]));
  const edits = { type: "transfer", amount: 101, transactionCharges: 0, date: "2026-11-17", categoryId: "transfer-cat", notes: "Move funds", fromAccountId, toAccountId };
  const result = await (await route.POST(request({ ids: [id], action: "sync", edits }))).json();
  assert.equal(result.results[0].status, "synced");
  assert.deepEqual({ ...saved }, edits);
  assert.ok(queries.some(q => q.query.includes("UPDATE") && q.values.includes("saved")));
});

test("a dismissal only updates the signed-in user's inbox", async () => {
  const queries = [];
  const route = actionRoute(() => { throw new Error("Dismiss must not parse"); }, () => { throw new Error("Dismiss must not import"); }, queries);
  const result = await (await route.POST(request({ ids: [id], action: "dismiss" }))).json();
  assert.equal(result.results[0].status, "dismissed");
  assert.ok(queries.every(q => q.query.includes("user_id") && q.values.includes("alice")));
});

// Tagged-template fake for the Neon client: nested sql`` fragments are inlined into the outer query text.
function fakeSql(handler) {
  const sql = (strings, ...values) => {
    let text = strings[0];
    const flat = [];
    values.forEach((value, index) => {
      if (value && value.isFragment) { text += value.text; flat.push(...value.values); } else { text += "?"; flat.push(value); }
      text += strings[index + 1];
    });
    return { isFragment: true, text, values: flat, then: (resolve, reject) => Promise.resolve().then(() => handler(text, flat)).then(resolve, reject) };
  };
  return sql;
}

function inboxModule(sql, extra = {}) {
  return load("lib/sms-inbox.ts", {
    "./db": { sql },
    "./text-encryption": { decryptText: x => x, decryptNumber: x => Number(x), decryptOptionalNumber: (_cipher, plain) => plain, keyedFingerprint: (text, purpose) => `${purpose}:${text}` },
    "./user-currency": { getUserCurrency: async () => "KES" },
    "./user-sms-settings": { getSmsTransactionDateSource: async () => "received_at" },
    "./bajeti-scope": { ensureDefaultCategoriesForScope: async () => {} },
    "./sms-parser": smsParser,
    "./sms-preview-service": { previewSms: async () => json({ status: "ready", preview: item().preview, smsIdempotencyKey: "key" }) },
    ...extra,
  });
}

const jsonValue = values => JSON.parse(values.find(v => typeof v === "string" && v.startsWith("[")));

test("saved and pending balance use one snapshot and exclude the same saved SMS", async () => {
  const snapshotQueries = [];
  const updates = [];
  const row = { id, sender: "MPESA", message_encrypted: "source", fingerprint: "raw:other", received_at: "2026-11-16T09:00:00Z", status: "pending", account_id: null, transaction_id: null };
  const savedId = "44444444-4444-4444-8444-444444444444";
  const saved = { id: savedId, type: "expense", sms_raw_hash: "raw:saved", sms_message_fingerprint: null, sms_confirmation_key: null, transfer_group_id: null, transfer_leg: null };
  const { inspectPendingMessages } = inboxModule(fakeSql((query, values) => {
    assert.ok(values.includes("alice"));
    if (query.includes("AS inbox")) {
      snapshotQueries.push({ query, values });
      return [{ inbox: [row, { ...row, id: "55555555-5555-4555-8555-555555555555", fingerprint: saved.sms_raw_hash, message_encrypted: "already saved" }], saved: [saved], month_rows: [{ type: "expense", amount_encrypted: "100", transaction_charges: 5 }] }];
    }
    if (query.includes("UPDATE")) updates.push({ query, values });
    if (query.includes("SELECT id, sms_idempotency_key")) return [{ id: savedId, sms_idempotency_key: "sms_idempotency:key" }];
    return [];
  }), {
    "./sms-preview-service": { previewSms: async (_user, request) => {
      assert.equal((await request.json()).message, "source");
      return json({ status: "ready", preview: item().preview, smsIdempotencyKey: "key" });
    } },
  });
  const result = await inspectPendingMessages("alice", "2026-11");
  assert.equal(snapshotQueries.length, 1);
  const { query, values } = snapshotQueries[0];
  assert.ok(query.includes("sms_inbox") && query.includes("FROM transactions"));
  assert.ok(values.includes("2026-11-01") && values.includes("2026-12-01"), "Saved balance reads only the requested month");
  assert.ok(!/\bsms_message\b/.test(query), "Saved SMS text is never read");
  assert.equal(result.savedBalance, -105);
  assert.equal(result.messages.length, 0, "A message whose idempotency key is saved is not double-counted");
  const { pendingSmsTotal } = load("lib/pending-sms-total.ts");
  assert.equal(result.savedBalance + pendingSmsTotal(result.messages, "2026-11", null).balance, -105);
  assert.ok(updates.some(u => u.query.includes("UPDATE sms_inbox") && u.query.includes("'synced'") && jsonValue(u.values).some(m => m.tid === savedId)), "Matched messages are persisted as synced");
});

test("the inbox recognizes old transfers and both confirmations for a saved transfer", async () => {
  const bank = "KES 100 sent to M-PESA. MPESA Ref. UF1L66EON5";
  const confirmation = "UF1L66EON5 Confirmed. Ksh100.00 received.";
  const wrongAmount = "UF1L66EON5 Confirmed. Ksh200.00 received.";
  const unrelated = "Ksh100.00 received from 0712345678.";
  const legacy = "Ksh50.00 sent to Savings.";
  const fingerprint = (text, purpose) => `${purpose}:${text}`;
  const inbox = [bank, confirmation, wrongAmount, unrelated, legacy].map((message, index) => ({
    ...item(), id: String(index), message_encrypted: message, received_at: "2026-11-16T09:00:00Z", status: "pending",
    fingerprint: fingerprint(message.toLowerCase(), "sms_raw"), transaction_id: null, confirmation_key: null, keys_indexed: false,
  }));
  const transfer = { type: "transfer", sms_raw_hash: null, sms_keys_indexed: false, sms_message_fingerprint: null, sms_confirmation_key: null, transfer_group_id: "pair" };
  const saved = [
    { ...transfer, id: "out", transfer_leg: "out", sms_message: bank },
    { ...transfer, id: "in", transfer_leg: "in", sms_message: null },
    { ...transfer, id: "legacy", transfer_group_id: null, transfer_leg: null, sms_message: legacy },
  ];
  const savedColumns = row => ({ id: row.id, type: row.type, sms_raw_hash: row.sms_raw_hash, sms_message_fingerprint: row.sms_message_fingerprint, sms_confirmation_key: row.sms_confirmation_key, transfer_group_id: row.transfer_group_id, transfer_leg: row.transfer_leg });
  const queries = [];
  const sql = fakeSql((query, values) => {
    queries.push(query);
    assert.ok(values.includes("alice"));
    assert.ok(!query.includes("FROM transactions") || query.includes("group_id IS NULL"));
    if (query.includes("FROM transactions") && query.includes("NOT sms_keys_indexed")) return saved.filter(row => !row.sms_keys_indexed).map(row => ({ id: row.id, sms_message: row.sms_message }));
    if (query.includes("UPDATE transactions")) {
      for (const key of jsonValue(values)) Object.assign(saved.find(row => row.id === key.id), { sms_message_fingerprint: key.fp, sms_confirmation_key: key.ck, sms_keys_indexed: true });
      return [];
    }
    if (query.includes("FROM sms_inbox") && query.includes("NOT keys_indexed")) return inbox.filter(row => row.status === "pending" && !row.keys_indexed);
    if (query.includes("UPDATE sms_inbox i SET confirmation_key")) {
      for (const key of jsonValue(values)) Object.assign(inbox.find(row => row.id === key.id), { confirmation_key: key.ck, keys_indexed: true });
      return [];
    }
    if (query.includes("UPDATE sms_inbox i SET status = 'synced'")) {
      for (const match of jsonValue(values)) Object.assign(inbox.find(row => row.id === match.id), { status: "synced", transaction_id: match.tid, updated: true });
      return [];
    }
    if (query.includes("AS inbox")) return [{ inbox: inbox.filter(row => row.status === "pending").map(row => ({ ...row })), saved: saved.map(savedColumns), month_rows: [] }];
    if (query.includes("WITH candidates")) return saved.map(savedColumns);
    if (query.includes("SELECT id, status FROM sms_inbox")) return inbox.filter(row => !query.includes("updated_at >") || row.updated).map(row => ({ id: row.id, status: row.status }));
    return [];
  });
  const { inspectPendingMessages, inspectInboxStates, inspectInboxMessage } = inboxModule(sql, {
    "./sms-preview-service": { previewSms: async () => json({ status: "ready", preview: { ...item().preview, type: "transfer" } }) },
  });
  const result = await inspectPendingMessages("alice", "2026-11");
  assert.deepEqual(Array.from(result.messages, message => message.id), ["2", "3"]);
  assert.ok(saved.every(row => row.sms_keys_indexed), "Saved transfers are indexed once");
  assert.ok(saved.find(row => row.id === "out").sms_confirmation_key.startsWith("sms_confirmation:"), "Confirmation keys are stored keyed");
  const { pendingSmsTotal } = load("lib/pending-sms-total.ts");
  assert.equal(pendingSmsTotal(result.messages, "2026-11", null).count, 2);

  queries.length = 0;
  const states = await inspectInboxStates("alice");
  assert.equal(queries.filter(q => q.includes("UPDATE transactions")).length, 0, "Nothing left to re-index");
  assert.deepEqual(Array.from(states.messages, state => state.status), ["synced", "synced", "pending", "pending", "synced"]);
  assert.ok(Number.isFinite(Date.parse(states.cursor)));
  const delta = await inspectInboxStates("alice", states.cursor);
  assert.deepEqual(Array.from(delta.messages, state => state.id), ["0", "1", "4"], "A delta sync returns only changed rows");

  const duplicate = await inspectInboxMessage("alice", { ...inbox[1], status: "pending" });
  assert.equal(duplicate.previewStatus, "duplicate");
  assert.equal(duplicate.transactionId, "out");
});

test("state sync rejects a malformed since cursor", async () => {
  const route = load("app/api/sms/inbox/state/route.ts", {
    "next/server": { NextResponse: { json } }, "@clerk/nextjs/server": { auth: async () => ({ userId: "alice" }) },
    "@/lib/sms-inbox": { inspectInboxStates: () => assert.fail("Must validate first") },
  });
  assert.equal((await route.GET(new Request("http://localhost/api/sms/inbox/state?since=nope"))).status, 400);
});

test("direct SMS saves use the same canonical key as automatic imports, with legacy lookup", async () => {
  const key = "sms|expense|100.00|KES|2026-11-16|ABC";
  let candidates;
  const noop = () => {};
  const route = load("app/api/transactions/route.ts", { "@/lib/ledger": {},
    "next/server": { NextResponse: { json } }, "@clerk/nextjs/server": { auth: async () => ({ userId: "alice" }) },
    "@/lib/db": { sql: async (_strings, ...values) => { candidates = values.find(v => typeof v === "string" && v.startsWith("[")); return [{ id: "already-saved" }]; } },
    "@/lib/transaction-api": { transactionCreateResponse: (row, status) => ({ id: row.id, status }) },
    "@/lib/group-member-profiles": {}, "@/lib/transaction-amount": {},
    "@/lib/bajeti-scope": { requireBajetiPermission: async () => ({ groupId: null }) },
    "@/lib/accounts": {}, "@/lib/transfers": {},
    "@/lib/transaction-attachments": { parseAttachmentInputs: noop },
    "@/lib/text-encryption": { keyedFingerprint: (input, purpose) => `${purpose}:${input}` },
  });
  const result = await (await route.POST(request({ amount: 100, date: "2026-11-16", categoryId: "cat", type: "expense", idempotencyKey: key, smsMessage: "source" }))).json();
  assert.equal(result.status, "duplicate");
  const keys = JSON.parse(candidates);
  assert.ok(keys.includes(`sms_idempotency:${key}`));
  assert.ok(keys.some(k => /^[a-f0-9]{64}$/.test(k)), "Legacy SHA-256 keys remain readable");
});
