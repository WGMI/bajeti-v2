import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { sql } from "@/lib/db";
import { getBajetiScope } from "@/lib/bajeti-scope";
import { readLedgerMonths } from "@/lib/ledger";
import type { LedgerLine } from "@/lib/ledger-types";
import { apiDbUnavailable } from "@/lib/api-response";
import { isDbUnavailableError } from "@/lib/db-availability";

type Summary = {
  income: number;
  expensePrincipal: number;
  transactionCharges: number;
  expenses: number;
  transactionsCount: number;
};

function isValidMonth(month: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
}

function monthBounds(month: string): { startDate: string; endDateExclusive: string } {
  const [year, monthPart] = month.split("-").map((value) => Number(value));
  const start = new Date(Date.UTC(year, monthPart - 1, 1));
  const end = new Date(Date.UTC(year, monthPart, 1));
  return {
    startDate: start.toISOString().slice(0, 10),
    endDateExclusive: end.toISOString().slice(0, 10),
  };
}

function getCurrentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function emptySummary(): Summary {
  return {
    income: 0,
    expensePrincipal: 0,
    transactionCharges: 0,
    expenses: 0,
    transactionsCount: 0,
  };
}

function addLine(summary: Summary, line: LedgerLine) {
  summary.transactionsCount += line.count;
  if (line.type === "income") {
    summary.income += line.amount;
  } else if (line.type === "expense") {
    summary.expensePrincipal += line.amount;
    summary.transactionCharges += line.charges;
    summary.expenses += line.amount + line.charges;
  }
}

export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const scope = await getBajetiScope(userId, request);
    const month = searchParams.get("month") ?? getCurrentMonth();
    if (!isValidMonth(month)) {
      return NextResponse.json({ error: "Invalid month. Use YYYY-MM." }, { status: 400 });
    }

    const trendMonthsRaw = Number.parseInt(searchParams.get("trendMonths") ?? "6", 10);
    const trendMonths = Number.isFinite(trendMonthsRaw)
      ? Math.max(1, Math.min(trendMonthsRaw, 24))
      : 6;
    const { startDate, endDateExclusive } = monthBounds(month);
    const [year, monthPart] = month.split("-").map(Number);
    const trendMonthsList = Array.from({ length: trendMonths }, (_, index) => {
      const date = new Date(Date.UTC(year, monthPart - trendMonths + index, 1));
      return date.toISOString().slice(0, 7);
    });
    // Totals come from the monthly ledger, so no transaction rows are read here.
    const months = await readLedgerMonths(userId, scope.groupId);
    const current = emptySummary();
    const allTime = emptySummary();
    const trend = new Map(trendMonthsList.map((trendMonth) => [trendMonth, emptySummary()]));
    const expenseByCategory = new Map<
      string,
      {
        categoryId: string;
        categoryName: string;
        principal: number;
        transactionCharges: number;
        amount: number;
      }
    >();

    for (const { month: lineMonth, lines } of months) {
      for (const line of lines) {
        addLine(allTime, line);
        const trendSummary = trend.get(lineMonth);
        if (trendSummary) addLine(trendSummary, line);
        if (lineMonth !== month) continue;
        addLine(current, line);
        if (line.type === "expense") {
          const categoryId = line.categoryId ?? "";
          const category = expenseByCategory.get(categoryId) ?? {
            categoryId,
            categoryName: "Unknown",
            principal: 0,
            transactionCharges: 0,
            amount: 0,
          };
          category.principal += line.amount;
          category.transactionCharges += line.charges;
          category.amount += line.amount + line.charges;
          expenseByCategory.set(categoryId, category);
        }
      }
    }
    if (expenseByCategory.size) {
      const names = (await sql`SELECT id, name FROM categories
        WHERE id::text IN (SELECT jsonb_array_elements_text(${JSON.stringify([...expenseByCategory.keys()])}::jsonb))`) as { id: string; name: string }[];
      for (const { id, name } of names) {
        const category = expenseByCategory.get(id);
        if (category) category.categoryName = name ?? "Unknown";
      }
    }

    const withBalance = (summary: Summary) => ({
      ...summary,
      balance: summary.income - summary.expenses,
    });

    return NextResponse.json({
      period: { month, startDate, endDateExclusive },
      currentMonth: withBalance(current),
      allTime: withBalance(allTime),
      trend: trendMonthsList.map((trendMonth) => ({
        month: trendMonth,
        ...withBalance(trend.get(trendMonth) ?? emptySummary()),
      })),
      expenseByCategory: [...expenseByCategory.values()].sort(
        (a, b) => b.amount - a.amount || a.categoryName.localeCompare(b.categoryName)
      ),
    });
  } catch (error) {
    if (isDbUnavailableError(error)) return apiDbUnavailable("GET /api/summary");
    console.error(error);
    if (error instanceof Error && error.message === "Forbidden") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    return NextResponse.json({ error: "Failed to fetch summary" }, { status: 500 });
  }
}
