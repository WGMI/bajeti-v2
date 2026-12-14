import { createHash } from "crypto";
import { sql } from "./db";
import { decryptText, decryptNumber, decryptOptionalNumber, keyedFingerprint } from "./text-encryption";
import { getUserCurrency } from "./user-currency";
import { getSmsTransactionDateSource } from "./user-sms-settings";
import { ensureDefaultCategoriesForScope } from "./bajeti-scope";
import type { SmsRuleRow } from "./counterparty-helpers";
import { previewSms, type SmsPreviewContext } from "./sms-preview-service";
import { extractSmsCurrencyAmounts } from "./sms-parser";
import type { InboxMessage, InboxPreview } from "./sms-inbox-types";

export type InboxRow = {
  id: string; sender: string; message_encrypted: string; received_at: string;
  fingerprint: string;
  confirmation_key?: string | null;
  account_id: string | null; status: InboxMessage["status"]; transaction_id: string | null;
};

export function smsRequest(message: string, timestamp: number, accountId?: string | null) {
  return new Request("http://bajeti.internal/api/sms", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, timestamp, accountId }),
  });
}

/** Matching data for a saved transaction. Keys are keyed fingerprints, never SMS text. */
type SavedSmsRow = {
  id: string;
  type: string;
  sms_raw_hash: string | null;
  sms_message_fingerprint: string | null;
  sms_confirmation_key: string | null;
  transfer_group_id: string | null;
  transfer_leg: string | null;
};

type InboxMatchRow = Pick<InboxRow, "id" | "fingerprint" | "confirmation_key">;

/** The fingerprint the inbox stores for an SMS; also used for saved transfer messages. */
export function smsMessageFingerprint(message: string) {
  return keyedFingerprint(message.replace(/\s+/g, " ").trim().toLowerCase(), "sms_raw");
}

// A bank confirmation and an M-PESA confirmation can describe the same
// transfer. Require the provider's transaction code and the original amount.
function mpesaConfirmationKey(message: string): string | null {
  const code = message.match(/^\s*([a-z0-9]{8,16})\s+confirmed\b/i)?.[1]
    ?? message.match(/\bm[- ]?pesa\s+ref(?:erence)?\.?\s*[:#-]?\s*([a-z0-9]{8,16})\b/i)?.[1];
  if (!code || !/[a-z]/i.test(code) || !/\d/.test(code)) return null;
  const [amount] = extractSmsCurrencyAmounts(message);
  return amount?.amount > 0 ? `${code.toUpperCase()}|${amount.currency}|${amount.amount}` : null;
}

/** Keyed so the stored value reveals neither the M-PESA code nor the amount. */
export function smsConfirmationKey(message: string): string | null {
  const key = mpesaConfirmationKey(message);
  return key ? keyedFingerprint(key, "sms_confirmation") : null;
}

function indexSavedSms(rows: SavedSmsRow[]) {
  const fingerprints = new Map<string, string>();
  const confirmations = new Map<string, string | null>();
  const outLegs = new Map<string, string>();
  const inLegs = new Set<string>();
  for (const row of rows) {
    if (row.sms_raw_hash) fingerprints.set(row.sms_raw_hash, row.id);
    if (row.type !== "transfer" || !row.transfer_group_id) continue;
    if (row.transfer_leg === "out") outLegs.set(row.transfer_group_id, row.id);
    if (row.transfer_leg === "in") inLegs.add(row.transfer_group_id);
  }
  for (const row of rows) {
    if (row.type !== "transfer" || !row.sms_message_fingerprint) continue;
    const outLeg = row.transfer_group_id ? outLegs.get(row.transfer_group_id) : undefined;
    if (!fingerprints.has(row.sms_message_fingerprint)) fingerprints.set(row.sms_message_fingerprint, outLeg ?? row.id);

    if (!outLeg || !row.transfer_group_id || !inLegs.has(row.transfer_group_id)) continue;
    const key = row.sms_confirmation_key;
    if (!key) continue;
    // Leave an ambiguous confirmation pending if it matches multiple transfers.
    if (!confirmations.has(key)) confirmations.set(key, outLeg);
    else if (confirmations.get(key) !== outLeg) confirmations.set(key, null);
  }
  return { fingerprints, confirmations };
}

function matchSavedMessage(saved: ReturnType<typeof indexSavedSms>, row: InboxMatchRow) {
  return saved.fingerprints.get(row.fingerprint)
    ?? (row.confirmation_key ? saved.confirmations.get(row.confirmation_key) ?? undefined : undefined);
}

const INDEX_BATCH = 500;

/**
 * Fills in match keys for saved transfers and pending inbox rows that do not have them yet.
 * After the first run this only touches rows created or edited since the last request.
 */
async function indexSmsKeys(userId: string) {
  for (let round = 0; round < 200; round++) {
    const rows = await sql`SELECT id, sms_message FROM transactions
      WHERE user_id = ${userId} AND group_id IS NULL AND type = 'transfer' AND NOT sms_keys_indexed
      LIMIT ${INDEX_BATCH}` as { id: string; sms_message: string | null }[];
    if (!rows.length) break;
    const keys = rows.map(row => {
      const message = row.sms_message ? decryptText(row.sms_message, { userId, field: "sms_message" }) : null;
      return { id: row.id, fp: message ? smsMessageFingerprint(message) : null, ck: message ? smsConfirmationKey(message) : null };
    });
    await sql`UPDATE transactions t SET sms_message_fingerprint = v.fp, sms_confirmation_key = v.ck, sms_keys_indexed = true
      FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS v(id uuid, fp text, ck text)
      WHERE t.user_id = ${userId} AND t.id = v.id`;
    if (rows.length < INDEX_BATCH) break;
  }
  for (let round = 0; round < 200; round++) {
    const rows = await sql`SELECT id, message_encrypted FROM sms_inbox
      WHERE user_id = ${userId} AND status = 'pending' AND NOT keys_indexed
      LIMIT ${INDEX_BATCH}` as { id: string; message_encrypted: string }[];
    if (!rows.length) break;
    const keys = rows.map(row => ({ id: row.id, ck: smsConfirmationKey(decryptText(row.message_encrypted, { userId, field: "sms_message" })) }));
    await sql`UPDATE sms_inbox i SET confirmation_key = v.ck, keys_indexed = true
      FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS v(id uuid, ck text)
      WHERE i.user_id = ${userId} AND i.id = v.id`;
    if (rows.length < INDEX_BATCH) break;
  }
}

/** Saved transactions that match any of the given keys, plus the other legs of their transfers. */
async function findSavedCandidates(userId: string, fingerprints: string[], confirmationKeys: string[]) {
  if (!fingerprints.length && !confirmationKeys.length) return [];
  return await sql`WITH candidates AS (
      SELECT id, transfer_group_id FROM transactions
      WHERE user_id = ${userId} AND group_id IS NULL AND (
        sms_raw_hash IN (SELECT jsonb_array_elements_text(${JSON.stringify(fingerprints)}::jsonb))
        OR sms_message_fingerprint IN (SELECT jsonb_array_elements_text(${JSON.stringify(fingerprints)}::jsonb))
        OR sms_confirmation_key IN (SELECT jsonb_array_elements_text(${JSON.stringify(confirmationKeys)}::jsonb)))
    )
    SELECT id, type::text AS type, sms_raw_hash, sms_message_fingerprint, sms_confirmation_key, transfer_group_id, transfer_leg::text AS transfer_leg
    FROM transactions
    WHERE user_id = ${userId} AND group_id IS NULL
      AND (id IN (SELECT id FROM candidates)
        OR transfer_group_id IN (SELECT transfer_group_id FROM candidates WHERE transfer_group_id IS NOT NULL))` as SavedSmsRow[];
}

/** Persist matches so later reads (and phones syncing deltas) see them as synced. */
async function markSynced(userId: string, matches: { id: string; transactionId: string }[]) {
  if (!matches.length) return;
  await sql`UPDATE sms_inbox i SET status = 'synced', transaction_id = v.tid, updated_at = now()
    FROM jsonb_to_recordset(${JSON.stringify(matches.map(m => ({ id: m.id, tid: m.transactionId })))}::jsonb) AS v(id uuid, tid uuid)
    WHERE i.user_id = ${userId} AND i.id = v.id AND i.status = 'pending'`;
}

function idempotencyCandidates(rawKey: string | undefined) {
  if (!rawKey) return [];
  const legacy = createHash("sha256").update(rawKey).digest("hex");
  return [rawKey, legacy, keyedFingerprint(rawKey, "sms_idempotency"), keyedFingerprint(legacy, "sms_idempotency")];
}

async function findByIdempotencyKeys(userId: string, keys: string[]) {
  const found = new Map<string, string>();
  if (!keys.length) return found;
  const rows = await sql`SELECT id, sms_idempotency_key FROM transactions
    WHERE user_id = ${userId} AND group_id IS NULL
      AND sms_idempotency_key IN (SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))` as { id: string; sms_idempotency_key: string }[];
  for (const row of rows) found.set(row.sms_idempotency_key, row.id);
  return found;
}

type PreviewedMessage = InboxMessage & { smsIdempotencyKey: string | null; idempotencyKeys: string[] };

async function previewInboxMessage(userId: string, row: InboxRow, context?: SmsPreviewContext): Promise<PreviewedMessage> {
  const message = decryptText(row.message_encrypted, { userId, field: "sms_message" });
  const timestamp = new Date(row.received_at).getTime();
  const response = await previewSms(userId, smsRequest(message, timestamp), context);
  if (!response.ok) throw new Error("Could not preview inbox message");
  const result = await response.json() as { preview: InboxPreview | null; status: string; reason?: string; smsIdempotencyKey?: string };
  return {
    id: row.id, sender: row.sender, message, timestamp, accountId: row.account_id,
    status: row.status, transactionId: row.transaction_id, preview: result.preview,
    previewStatus: result.status, reason: result.status === "duplicate" ? "Already saved" : result.reason ?? null,
    smsIdempotencyKey: result.smsIdempotencyKey ?? null,
    idempotencyKeys: idempotencyCandidates(result.smsIdempotencyKey),
  };
}

function markDuplicate<T extends InboxMessage>(item: T, transactionId: string): T {
  return { ...item, previewStatus: "duplicate", transactionId, reason: "Already saved" };
}

/** Previews one inbox message and links it to a saved transaction if one already exists. */
export async function inspectInboxMessage(userId: string, row: InboxRow): Promise<InboxMessage & { smsIdempotencyKey: string | null }> {
  const { idempotencyKeys, ...item } = await previewInboxMessage(userId, row);
  let existingId = (await sql`SELECT id FROM transactions WHERE user_id = ${userId} AND group_id IS NULL
      AND (sms_idempotency_key IN (SELECT jsonb_array_elements_text(${JSON.stringify(idempotencyKeys)}::jsonb)) OR sms_raw_hash = ${row.fingerprint}) LIMIT 1`)[0]?.id as string | undefined;
  if (!existingId) {
    await indexSmsKeys(userId);
    const confirmationKey = smsConfirmationKey(item.message);
    const saved = indexSavedSms(await findSavedCandidates(userId, [row.fingerprint], confirmationKey ? [confirmationKey] : []));
    existingId = matchSavedMessage(saved, { id: row.id, fingerprint: row.fingerprint, confirmation_key: confirmationKey });
  }
  return existingId ? markDuplicate(item, existingId) : item;
}

function monthRange(month: string) {
  const [year, monthPart] = month.split("-").map(Number);
  return {
    start: new Date(Date.UTC(year, monthPart - 1, 1)).toISOString().slice(0, 10),
    end: new Date(Date.UTC(year, monthPart, 1)).toISOString().slice(0, 10),
  };
}

type MonthRow = { type: string; amount_encrypted: string; transaction_charges: number | null; transaction_charges_encrypted: string | null };

/**
 * One SQL statement reads pending rows, the saved transactions they match, and the month's
 * income and expenses, so a concurrent import is either pending or saved here, never both.
 * Only rows that matter are read: no full transaction history and no saved SMS text.
 */
async function readInboxSnapshot(userId: string, month: string | null) {
  const range = month ? monthRange(month) : null;
  const snapshot = await sql`WITH inbox AS (
      SELECT * FROM sms_inbox WHERE user_id = ${userId} AND status = 'pending'
    ), candidates AS (
      SELECT id, transfer_group_id FROM transactions
      WHERE user_id = ${userId} AND group_id IS NULL AND (
        sms_raw_hash IN (SELECT fingerprint FROM inbox)
        OR sms_message_fingerprint IN (SELECT fingerprint FROM inbox)
        OR sms_confirmation_key IN (SELECT confirmation_key FROM inbox WHERE confirmation_key IS NOT NULL))
    )
    SELECT
      COALESCE((SELECT jsonb_agg(
        ${month ? sql`to_jsonb(i)` : sql`jsonb_build_object('id', i.id, 'fingerprint', i.fingerprint, 'confirmation_key', i.confirmation_key)`}
        ORDER BY i.received_at DESC, i.id
      ) FROM inbox i), '[]'::jsonb) AS inbox,
      COALESCE((SELECT jsonb_agg(s) FROM (
        SELECT id, type::text AS type, sms_raw_hash, sms_message_fingerprint, sms_confirmation_key, transfer_group_id, transfer_leg::text AS transfer_leg
        FROM transactions
        WHERE user_id = ${userId} AND group_id IS NULL
          AND (id IN (SELECT id FROM candidates)
            OR transfer_group_id IN (SELECT transfer_group_id FROM candidates WHERE transfer_group_id IS NOT NULL))
      ) s), '[]'::jsonb) AS saved,
      ${range ? sql`COALESCE((SELECT jsonb_agg(m) FROM (
        SELECT type::text AS type, amount_encrypted, transaction_charges, transaction_charges_encrypted
        FROM transactions
        WHERE user_id = ${userId} AND group_id IS NULL AND type IN ('income', 'expense')
          AND date >= ${range.start}::date AND date < ${range.end}::date
      ) m), '[]'::jsonb)` : sql`'[]'::jsonb`} AS month_rows`;
  return snapshot[0] as { inbox: InboxRow[]; saved: SavedSmsRow[]; month_rows: MonthRow[] };
}

/** Splits pending rows into those already saved (persisted as synced) and those still pending. */
async function reconcilePending<T extends InboxMatchRow>(userId: string, inbox: T[], savedRows: SavedSmsRow[]) {
  if (!inbox.length) return [];
  const saved = indexSavedSms(savedRows);
  const matches: { id: string; transactionId: string }[] = [];
  const pending: T[] = [];
  for (const row of inbox) {
    const transactionId = matchSavedMessage(saved, row);
    if (transactionId) matches.push({ id: row.id, transactionId });
    else pending.push(row);
  }
  await markSynced(userId, matches);
  return pending;
}

/** Overlap so a write that commits just after a sync is still picked up by the next one. */
const SINCE_OVERLAP_MS = 5 * 60 * 1000;

/**
 * Inbox statuses for phones. With `since`, only rows changed after that time are returned;
 * pass the returned `cursor` as the next `since`.
 */
export async function inspectInboxStates(userId: string, since?: string | null) {
  const cursor = new Date(Date.now() - SINCE_OVERLAP_MS).toISOString();
  await indexSmsKeys(userId);
  const { inbox, saved } = await readInboxSnapshot(userId, null);
  await reconcilePending(userId, inbox, saved);
  const rows = since
    ? await sql`SELECT id, status FROM sms_inbox WHERE user_id = ${userId} AND updated_at > ${since}::timestamptz ORDER BY received_at DESC, id`
    : await sql`SELECT id, status FROM sms_inbox WHERE user_id = ${userId} ORDER BY received_at DESC, id`;
  return { messages: rows as { id: string; status: string }[], cursor };
}

export async function inspectPendingMessages(userId: string, month: string) {
  await indexSmsKeys(userId);
  const { inbox, saved: savedRows, month_rows: monthRows } = await readInboxSnapshot(userId, month);
  let savedBalance = 0;
  for (const row of monthRows) {
    const amount = Math.abs(decryptNumber(row.amount_encrypted, null, { userId, field: "amount" }));
    if (row.type === "income") savedBalance += amount;
    if (row.type === "expense") savedBalance -= amount + Math.max(0, decryptOptionalNumber(row.transaction_charges_encrypted, row.transaction_charges, { userId, field: "transaction_charges" }) ?? 0);
  }
  const rows = await reconcilePending(userId, inbox, savedRows);
  if (!rows.length) return { messages: [], savedBalance };
  await ensureDefaultCategoriesForScope(userId, null);
  const [categories, rules, currency, dateSource] = await Promise.all([
    sql`SELECT id, name, type::text AS type FROM categories WHERE user_id = ${userId} AND group_id IS NULL ORDER BY type, name`,
    sql`SELECT counterparty_key, transaction_type::text, category_id, transfer_to_account_id FROM counterparty_category_rules WHERE user_id = ${userId}`,
    getUserCurrency(userId), getSmsTransactionDateSource(userId),
  ]);
  const context: SmsPreviewContext = { categories: categories as { id: string; name: string; type: string }[], rules: rules as SmsRuleRow[], currency, dateSource };
  const previewed: PreviewedMessage[] = [];
  // Bound concurrency while preserving deterministic duplicate selection.
  for (let index = 0; index < rows.length; index += 5) {
    previewed.push(...await Promise.all(rows.slice(index, index + 5).map(row => previewInboxMessage(userId, row, context))));
  }
  const savedByKey = await findByIdempotencyKeys(userId, [...new Set(previewed.flatMap(item => item.idempotencyKeys))]);
  const messages: InboxMessage[] = [];
  const seen = new Set<string>();
  for (const { idempotencyKeys, ...item } of previewed) {
    const { smsIdempotencyKey } = item;
    const existingId = idempotencyKeys.map(key => savedByKey.get(key)).find(Boolean);
    if (existingId) continue;
    if (smsIdempotencyKey && seen.has(smsIdempotencyKey)) {
      item.previewStatus = "duplicate";
      item.reason = "Another pending message represents this transaction";
    }
    if (smsIdempotencyKey) seen.add(smsIdempotencyKey);
    messages.push(item);
  }
  return { messages, savedBalance };
}
