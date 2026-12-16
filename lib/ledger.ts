import { sql } from "./db";
import { decryptNumber, decryptOptionalNumber, decryptText, encryptText } from "./text-encryption";
import type { LedgerLine, LedgerMonth, LedgerType } from "./ledger-types";

export function ledgerScopeKey(userId: string, groupId: string | null) {
  return groupId ? `g:${groupId}` : `u:${userId}`;
}

type SourceRow = {
  m: string; a: string | null; c: string | null; t: LedgerType; l: "in" | "out" | null;
  x: string | null; f: string | number | null; fx: string | null;
};

const MONTHS_PER_ROUND = 12;

/** Sums one month's transactions into ledger lines. Exported for tests. */
export function summariseRows(rows: SourceRow[], subjectId: string): LedgerLine[] {
  const lines = new Map<string, LedgerLine>();
  for (const row of rows) {
    const amount = Math.abs(decryptNumber(row.x, null, { userId: subjectId, field: "amount" }));
    const charges = Math.max(0, decryptOptionalNumber(row.fx, row.f, { userId: subjectId, field: "transaction_charges" }) ?? 0);
    const key = [row.a, row.c, row.t, row.l].join("|");
    const line = lines.get(key) ?? { accountId: row.a, categoryId: row.c, type: row.t, leg: row.l, count: 0, amount: 0, charges: 0 };
    line.count += 1;
    line.amount += amount;
    line.charges += charges;
    lines.set(key, line);
  }
  return [...lines.values()];
}

/**
 * Recomputes the scope's stale months. Each month's source rows and its version are
 * read in one statement; the result is saved only if the version is unchanged, so a
 * transaction written meanwhile leaves the month stale for the next request.
 */
export async function refreshStaleLedgerMonths(userId: string, groupId: string | null) {
  const scopeKey = ledgerScopeKey(userId, groupId);
  const subjectId = groupId ?? userId;
  for (let round = 0; round < 100; round++) {
    const [snapshot] = await sql`WITH stale AS (
        SELECT month, version FROM ledger_months
        WHERE scope_key = ${scopeKey} AND stale
        ORDER BY month DESC LIMIT ${MONTHS_PER_ROUND}
      )
      SELECT
        COALESCE((SELECT jsonb_agg(jsonb_build_object('m', to_char(month, 'YYYY-MM'), 'v', version)) FROM stale), '[]'::jsonb) AS stale,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'm', to_char(t.date, 'YYYY-MM'), 'a', t.account_id, 'c', t.category_id, 't', t.type::text,
            'l', t.transfer_leg::text, 'x', t.amount_encrypted, 'f', t.transaction_charges, 'fx', t.transaction_charges_encrypted))
          FROM transactions t
          WHERE ${groupId ? sql`t.group_id = ${groupId}` : sql`t.user_id = ${userId} AND t.group_id IS NULL`}
            AND EXISTS (SELECT 1 FROM stale s WHERE t.date >= s.month AND t.date < (s.month + interval '1 month'))
        ), '[]'::jsonb) AS rows` as { stale: { m: string; v: number }[]; rows: SourceRow[] }[];
    if (!snapshot.stale.length) return;
    const byMonth = new Map<string, SourceRow[]>(snapshot.stale.map((entry) => [entry.m, []]));
    for (const row of snapshot.rows) byMonth.get(row.m)?.push(row);
    const updates = snapshot.stale.map((entry) => ({
      month: `${entry.m}-01`,
      version: entry.v,
      totals: encryptText(JSON.stringify(summariseRows(byMonth.get(entry.m) ?? [], subjectId)), { userId: subjectId, field: "ledger_month" }),
    }));
    await sql`UPDATE ledger_months l SET totals_encrypted = u.totals, stale = false, computed_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS u(month date, version bigint, totals text)
      WHERE l.scope_key = ${scopeKey} AND l.month = u.month AND l.version = u.version`;
    if (snapshot.stale.length < MONTHS_PER_ROUND) return;
  }
}

/** Every month of the scope that has transactions, oldest first, with fresh totals. */
export async function readLedgerMonths(userId: string, groupId: string | null): Promise<LedgerMonth[]> {
  await refreshStaleLedgerMonths(userId, groupId);
  const subjectId = groupId ?? userId;
  const rows = await sql`SELECT to_char(month, 'YYYY-MM') AS month, totals_encrypted FROM ledger_months
    WHERE scope_key = ${ledgerScopeKey(userId, groupId)} AND totals_encrypted IS NOT NULL
    ORDER BY month` as { month: string; totals_encrypted: string }[];
  return rows
    .map((row) => ({ month: row.month, lines: JSON.parse(decryptText(row.totals_encrypted, { userId: subjectId, field: "ledger_month" })) as LedgerLine[] }))
    .filter((entry) => entry.lines.length > 0);
}

function lastDayOfMonth(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  return `${month}-${String(new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()).padStart(2, "0")}`;
}

/**
 * Income principal and expense principal plus fees for a filtered date range. Months the
 * range covers completely come from the ledger; only the rows of partly covered edge
 * months are read.
 */
export async function ledgerRangeTotals(
  userId: string,
  groupId: string | null,
  filters: { type: LedgerType | null; accountId: string | null; dateFrom: string | null; dateTo: string | null }
) {
  const { type, accountId, dateFrom, dateTo } = filters;
  const subjectId = groupId ?? userId;
  const months = await readLedgerMonths(userId, groupId);
  const fullMonths = months
    .map((entry) => entry.month)
    .filter((month) => (!dateFrom || dateFrom <= `${month}-01`) && (!dateTo || dateTo >= lastDayOfMonth(month)));
  const full = new Set(fullMonths);
  let totalIncome = 0, totalExpense = 0;
  for (const { month, lines } of months) {
    if (!full.has(month)) continue;
    for (const line of lines) {
      if ((type && line.type !== type) || (accountId && line.accountId !== accountId)) continue;
      if (line.type === "income") totalIncome += line.amount;
      if (line.type === "expense") totalExpense += line.amount + line.charges;
    }
  }
  if (type !== "transfer") {
    const edgeRows = (await sql`SELECT t.type::text AS t, t.amount_encrypted AS x, t.transaction_charges AS f, t.transaction_charges_encrypted AS fx
      FROM transactions t
      WHERE ${groupId ? sql`t.group_id = ${groupId}` : sql`t.user_id = ${userId} AND t.group_id IS NULL`}
        AND t.type::text IN ('income', 'expense')
        AND ${type ? sql`t.type::text = ${type}` : sql`true`}
        AND ${accountId ? sql`t.account_id = ${accountId}::uuid` : sql`true`}
        AND ${dateFrom ? sql`t.date >= ${dateFrom}::date` : sql`true`}
        AND ${dateTo ? sql`t.date <= ${dateTo}::date` : sql`true`}
        AND to_char(t.date, 'YYYY-MM') NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(fullMonths)}::jsonb))`) as { t: LedgerType; x: string | null; f: string | number | null; fx: string | null }[];
    for (const row of edgeRows) {
      const amount = Math.abs(decryptNumber(row.x, null, { userId: subjectId, field: "amount" }));
      if (row.t === "income") totalIncome += amount;
      else totalExpense += amount + Math.max(0, decryptOptionalNumber(row.fx, row.f, { userId: subjectId, field: "transaction_charges" }) ?? 0);
    }
  }
  return { totalIncome, totalExpense };
}
