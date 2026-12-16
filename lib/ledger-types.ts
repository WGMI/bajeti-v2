/**
 * Monthly ledger totals shared by the server and the browser. Each line sums the
 * transactions of one month that share an account, category, type and transfer leg.
 * Amounts are absolute principals; charges are kept separately so callers can choose
 * whether fees count (the server summary includes expense fees; web cards do not).
 */
export type LedgerType = "income" | "expense" | "transfer";

export type LedgerLine = {
  accountId: string | null;
  categoryId: string | null;
  type: LedgerType;
  leg: "in" | "out" | null;
  count: number;
  amount: number;
  charges: number;
};

export type LedgerMonth = { month: string; lines: LedgerLine[] };

export type MonthTotals = { income: number; expenses: number; balance: number };

/** Income and expense principal per month, matching the web's former per-transaction sums (no fees, no transfers). */
export function ledgerMonthTotals(months: LedgerMonth[]): Record<string, MonthTotals> {
  const byMonth: Record<string, MonthTotals> = {};
  for (const { month, lines } of months) {
    let income = 0, expenses = 0;
    for (const line of lines) {
      if (line.type === "income") income += line.amount;
      if (line.type === "expense") expenses += line.amount;
    }
    if (lines.length) byMonth[month] = { income, expenses, balance: income - expenses };
  }
  return byMonth;
}

export function ledgerTransactionCount(months: LedgerMonth[], month: string) {
  return months.find((entry) => entry.month === month)?.lines.reduce((sum, line) => sum + line.count, 0) ?? 0;
}

/** Expense principal for a month, optionally for one category. */
export function ledgerExpenseTotal(months: LedgerMonth[], month: string, categoryId?: string) {
  const entry = months.find((item) => item.month === month);
  if (!entry) return 0;
  return entry.lines
    .filter((line) => line.type === "expense" && (categoryId === undefined || line.categoryId === categoryId))
    .reduce((sum, line) => sum + line.amount, 0);
}

/** Expense principal by category id for one month. */
export function ledgerExpenseByCategory(months: LedgerMonth[], month: string) {
  const totals = new Map<string, number>();
  for (const line of months.find((item) => item.month === month)?.lines ?? []) {
    if (line.type !== "expense") continue;
    const key = line.categoryId ?? "";
    totals.set(key, (totals.get(key) ?? 0) + line.amount);
  }
  return totals;
}

/** Number of transactions per category id across all months. */
export function ledgerCategoryCounts(months: LedgerMonth[]) {
  const counts = new Map<string, number>();
  for (const { lines } of months) {
    for (const line of lines) {
      if (!line.categoryId) continue;
      counts.set(line.categoryId, (counts.get(line.categoryId) ?? 0) + line.count);
    }
  }
  return counts;
}

/** All-time income and expense principal (transfers excluded). */
export function ledgerAllTime(months: LedgerMonth[]) {
  let income = 0, expenses = 0;
  for (const { lines } of months) {
    for (const line of lines) {
      if (line.type === "income") income += line.amount;
      if (line.type === "expense") expenses += line.amount;
    }
  }
  return { income, expenses };
}
