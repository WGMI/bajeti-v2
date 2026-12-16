"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { SortButton } from "@/components/dashboard/sort-button";
import { useBudget } from "@/lib/budget-store";
import { useSettings } from "@/lib/settings-store";
import { useEffectiveCurrency } from "@/lib/use-effective-currency";
import { formatCurrency } from "@/lib/format-currency";
import { formatDateWithPreference } from "@/lib/format-date";
import { getMonthTotals, getCurrentMonthKey } from "@/lib/budget-utils";
import { ledgerTransactionCount } from "@/lib/ledger-types";
import { getBudgetReport } from "@/lib/budget-plans";
import type { Transaction } from "@/lib/budget-types";
import { cn } from "@/lib/utils";
import {
  compareNumber,
  compareText,
  nextSortState,
  type SortState,
  withSortDirection,
} from "@/lib/sort-utils";
import { PieChart, Pie, Cell, ResponsiveContainer } from "recharts";
import { AlertTriangle, LayoutGrid, List } from "lucide-react";
import { TransactionDetailDialog } from "@/components/dashboard/transaction-detail-dialog";
import { TransactionFormDialog } from "@/components/dashboard/transaction-form-dialog";

function formatMonthKey(key: string) {
  const [y, m] = key.split("-");
  return new Date(
    parseInt(y, 10),
    parseInt(m, 10) - 1,
    1
  ).toLocaleDateString("default", { month: "long", year: "numeric" });
}

function getMonthDateRange(key: string): { dateFrom: string; dateTo: string } {
  const [y, m] = key.split("-");
  const year = parseInt(y, 10);
  const month = parseInt(m, 10);
  const dateFrom = `${y}-${m.padStart(2, "0")}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const dateTo = `${y}-${m.padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  return { dateFrom, dateTo };
}

type ViewMode = "list" | "grid";
type MonthSortColumn = "month" | "income" | "expenses" | "balance";

export default function MonthlyPage() {
  const [viewMode, setViewMode] = useState<ViewMode>("list");
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailTx, setDetailTx] = useState<Transaction | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [sort, setSort] = useState<SortState<MonthSortColumn>>({
    column: "month",
    direction: "desc",
  });
  const {
    ledger,
    categories,
    budgetPlans,
    getCategoryById,
    loadTransactions,
    loading,
    error,
    refetch,
  } = useBudget();
  const { dateFormat } = useSettings();
  const currency = useEffectiveCurrency();
  const byMonth = useMemo(() => getMonthTotals(ledger), [ledger]);
  const currentMonth = getCurrentMonthKey();
  const budgetReport = useMemo(
    () => getBudgetReport(budgetPlans, ledger, categories, currentMonth),
    [budgetPlans, categories, currentMonth, ledger]
  );

  const sortedMonths = useMemo(() => {
    return Object.keys(byMonth).sort((a, b) => {
      const aTotals = byMonth[a];
      const bTotals = byMonth[b];
      const comparison =
        sort.column === "month"
          ? compareText(a, b)
          : sort.column === "income"
            ? compareNumber(aTotals.income, bTotals.income)
            : sort.column === "expenses"
              ? compareNumber(aTotals.expenses, bTotals.expenses)
              : compareNumber(aTotals.balance, bTotals.balance);

      return withSortDirection(comparison, sort.direction);
    });
  }, [byMonth, sort]);

  const handleSort = (column: MonthSortColumn) => {
    setSort((current) => nextSortState(current, column));
  };

  // The list view previews the latest three transactions of each month; counts come from the totals.
  const [previews, setPreviews] = useState<Record<string, Transaction[]>>({});
  useEffect(() => {
    if (viewMode !== "list") return;
    let cancelled = false;
    loadTransactions({ perMonth: "3" })
      .then((list) => {
        if (cancelled) return;
        const grouped: Record<string, Transaction[]> = {};
        for (const tx of list) (grouped[tx.date.slice(0, 7)] ??= []).push(tx);
        setPreviews(grouped);
      })
      .catch(() => {
        // Previews are optional; month totals still show.
      });
    return () => {
      cancelled = true;
    };
  }, [byMonth, loadTransactions, viewMode]);

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[200px]">
        <p className="text-muted-foreground">Loading…</p>
      </div>
    );
  }
  if (error) {
    return (
      <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4">
        <p className="text-destructive font-medium">{error}</p>
        <Button variant="outline" size="sm" className="mt-2" onClick={() => refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Monthly view</h1>
          <p className="text-muted-foreground">
            Income, expenses, and net balance by month.
          </p>
        </div>
        {sortedMonths.length > 0 && (
          <div className="flex flex-col gap-2 sm:items-end">
            <div className="flex rounded-lg border border-border p-1 bg-muted/30">
              <Button
                variant={viewMode === "list" ? "secondary" : "ghost"}
                size="sm"
                className="gap-1.5"
                onClick={() => setViewMode("list")}
              >
                <List className="h-4 w-4" />
                List
              </Button>
              <Button
                variant={viewMode === "grid" ? "secondary" : "ghost"}
                size="sm"
                className="gap-1.5"
                onClick={() => setViewMode("grid")}
              >
                <LayoutGrid className="h-4 w-4" />
                Grid
              </Button>
            </div>
            <div className="flex flex-wrap gap-1">
              <SortButton
                column="month"
                label="Month"
                activeColumn={sort.column}
                direction={sort.direction}
                onSort={handleSort}
              />
              <SortButton
                column="income"
                label="Income"
                activeColumn={sort.column}
                direction={sort.direction}
                onSort={handleSort}
              />
              <SortButton
                column="expenses"
                label="Expenses"
                activeColumn={sort.column}
                direction={sort.direction}
                onSort={handleSort}
              />
              <SortButton
                column="balance"
                label="Net"
                activeColumn={sort.column}
                direction={sort.direction}
                onSort={handleSort}
              />
            </div>
          </div>
        )}
      </div>

      <Card className="shadow-sm">
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-medium">
            Budget vs actual report: {formatMonthKey(currentMonth)}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {budgetReport.totalBudget <= 0 ? (
            <div className="flex flex-col gap-3 rounded-lg border bg-muted/30 p-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm text-muted-foreground">
                Add an overall or category budget to see monthly budget vs actual results.
              </p>
              <Button asChild variant="outline" size="sm">
                <Link href="/dashboard/budgets">Set budgets</Link>
              </Button>
            </div>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-lg border bg-muted/30 p-3">
                  <p className="text-xs uppercase text-muted-foreground">Total budget</p>
                  <p className="font-semibold tabular-nums">
                    {formatCurrency(budgetReport.totalBudget, currency)}
                  </p>
                </div>
                <div className="rounded-lg border bg-muted/30 p-3">
                  <p className="text-xs uppercase text-muted-foreground">Total spent</p>
                  <p className="font-semibold tabular-nums">
                    {formatCurrency(budgetReport.totalSpent, currency)}
                  </p>
                </div>
                <div className="rounded-lg border bg-muted/30 p-3">
                  <p className="text-xs uppercase text-muted-foreground">
                    {budgetReport.variance >= 0 ? "Under budget" : "Overspent"}
                  </p>
                  <p
                    className={cn(
                      "font-semibold tabular-nums",
                      budgetReport.variance >= 0 ? "text-success" : "text-destructive"
                    )}
                  >
                    {formatCurrency(Math.abs(budgetReport.variance), currency)}
                  </p>
                </div>
              </div>

              {budgetReport.categoryLines.length > 0 && (
                <div className="divide-y rounded-lg border">
                  {budgetReport.categoryLines.map((line) => (
                    <div
                      key={line.plan.id}
                      className="grid gap-3 p-3 sm:grid-cols-[1fr_auto_auto_auto] sm:items-center"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {line.overspent > 0 && (
                          <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
                        )}
                        <p className="truncate font-medium uppercase">{line.label}</p>
                      </div>
                      <p className="text-sm tabular-nums">
                        <span className="text-muted-foreground">Budget: </span>
                        {formatCurrency(line.budget, currency)}
                      </p>
                      <p className="text-sm tabular-nums">
                        <span className="text-muted-foreground">Actual: </span>
                        {formatCurrency(line.spent, currency)}
                      </p>
                      <p
                        className={cn(
                          "text-sm font-medium tabular-nums",
                          line.overspent > 0 ? "text-destructive" : "text-success"
                        )}
                      >
                        {line.overspent > 0 ? "Overspent: " : "Saved: "}
                        {formatCurrency(line.overspent > 0 ? line.overspent : line.saved, currency)}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {sortedMonths.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-muted-foreground">
            No transactions yet. Add transactions from the dashboard.
          </CardContent>
        </Card>
      ) : viewMode === "grid" ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {sortedMonths.map((key) => {
            const totals = byMonth[key];
            const isCurrent = key === getCurrentMonthKey();
            const { dateFrom, dateTo } = getMonthDateRange(key);
            const href = `/dashboard/transactions?dateFrom=${dateFrom}&dateTo=${dateTo}`;
            const pieData = [
              { name: "Expense", value: totals.expenses || 0.01 },
              { name: "Income", value: totals.income || 0.01 },
            ];
            const totalPie = totals.income + totals.expenses;
            return (
              <Link key={key} href={href} className="block">
                <Card className="overflow-hidden transition-colors hover:bg-muted/30 cursor-pointer h-full flex flex-col">
                  <CardHeader className="pb-1 pt-4">
                    <CardTitle className="text-sm font-medium">
                      {formatMonthKey(key)}
                      {isCurrent && (
                        <span className="text-xs font-normal text-muted-foreground ml-1">
                          (current)
                        </span>
                      )}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col flex-1 pt-0 pb-4">
                    <div className="flex-1 min-h-[100px] w-full my-2">
                      <ResponsiveContainer width="100%" height={100} minHeight={100}>
                        <PieChart margin={{ top: 2, right: 2, bottom: 2, left: 2 }}>
                          <Pie
                            data={pieData}
                            dataKey="value"
                            stroke="none"
                            innerRadius="25%"
                            outerRadius="95%"
                            paddingAngle={totalPie > 0 ? 2 : 0}
                            isAnimationActive={false}
                          >
                            <Cell fill="var(--destructive)" />
                            <Cell fill="var(--success)" />
                          </Pie>
                        </PieChart>
                      </ResponsiveContainer>
                    </div>
                    <div className="flex flex-col gap-1 text-sm">
                      <div className="flex justify-between items-center">
                        <span className="text-muted-foreground">Income</span>
                        <span className="font-medium text-success">
                          {formatCurrency(totals.income, currency)}
                        </span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-muted-foreground">Expenses</span>
                        <span className="font-medium">
                          {formatCurrency(totals.expenses, currency)}
                        </span>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </Link>
            );
          })}
        </div>
      ) : (
        <div className="space-y-6">
          {sortedMonths.map((key) => {
            const totals = byMonth[key];
            const isCurrent = key === getCurrentMonthKey();
            const { dateFrom, dateTo } = getMonthDateRange(key);
            const href = `/dashboard/transactions?dateFrom=${dateFrom}&dateTo=${dateTo}`;
            const pieData = [
              { name: "Expense", value: totals.expenses || 0.01 },
              { name: "Income", value: totals.income || 0.01 },
            ];
            const totalPie = totals.income + totals.expenses;
            return (
              <Link key={key} href={href} className="block">
                <Card className="overflow-hidden transition-colors hover:bg-muted/30 cursor-pointer">
                  <div className="flex min-h-[140px] flex-col sm:flex-row">
                    <div
                      className="h-28 w-full flex-shrink-0 overflow-hidden bg-muted/20 flex items-center justify-center rounded-t-lg sm:h-auto sm:w-24 sm:self-stretch sm:rounded-l-lg sm:rounded-t-none"
                      style={{ minHeight: 112 }}
                    >
                      <div className="h-full w-full" style={{ minHeight: 112 }}>
                        <ResponsiveContainer width="100%" height="100%" minHeight={112}>
                          <PieChart margin={{ top: 4, right: 4, bottom: 4, left: 4 }}>
                            <Pie
                              data={pieData}
                              dataKey="value"
                              stroke="none"
                              innerRadius="25%"
                              outerRadius="95%"
                              paddingAngle={totalPie > 0 ? 2 : 0}
                              isAnimationActive={false}
                            >
                              <Cell fill="var(--destructive)" />
                              <Cell fill="var(--success)" />
                            </Pie>
                          </PieChart>
                        </ResponsiveContainer>
                      </div>
                    </div>
                    <div className="flex-1 min-w-0">
                      <CardHeader className="pb-2">
                        <CardTitle className="flex flex-col gap-1 text-base font-medium sm:flex-row sm:items-center sm:justify-between">
                          <span>{formatMonthKey(key)}</span>
                          {isCurrent && (
                            <span className="text-xs font-normal text-muted-foreground">
                              Current month
                            </span>
                          )}
                        </CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-4 pt-0">
                        <div className="grid grid-cols-1 gap-3 rounded-lg border bg-muted/30 p-4 sm:grid-cols-3 sm:gap-4">
                          <div>
                            <p className="text-xs text-muted-foreground">Income</p>
                            <p className="font-semibold text-success">
                              {formatCurrency(totals.income, currency)}
                            </p>
                          </div>
                          <div>
                            <p className="text-xs text-muted-foreground">Expenses</p>
                            <p className="font-semibold">
                              {formatCurrency(totals.expenses, currency)}
                            </p>
                          </div>
                          <div>
                            <p className="text-xs text-muted-foreground">Net balance</p>
                            <p
                              className={`font-semibold ${
                                totals.balance >= 0 ? "text-success" : "text-destructive"
                              }`}
                            >
                              {formatCurrency(totals.balance, currency)}
                            </p>
                          </div>
                        </div>
                        {ledgerTransactionCount(ledger, key) > 0 && (
                          <div>
                            <p className="text-sm font-medium text-muted-foreground mb-2">
                              Transactions ({ledgerTransactionCount(ledger, key)})
                            </p>
                            <ul className="min-w-0 space-y-2">
                              {(previews[key] ?? []).map((tx) => {
                                const cat = getCategoryById(tx.categoryId);
                                const isIncome = tx.type === "income";
                                const isTransfer = tx.type === "transfer";
                                return (
                                  <li
                                    key={tx.id}
                                    role="button"
                                    tabIndex={0}
                                    className="flex min-w-0 flex-col items-start gap-1 text-sm border-b border-border/50 pb-2 last:border-0 cursor-pointer rounded px-1 -mx-1 transition-colors hover:bg-muted/50 sm:flex-row sm:items-center sm:justify-between sm:gap-2"
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setDetailTx(tx);
                                      setDetailOpen(true);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setDetailTx(tx);
                                        setDetailOpen(true);
                                      }
                                    }}
                                  >
                                    <span className="shrink-0 text-muted-foreground tabular-nums">
                                      {formatDateWithPreference(tx.date, dateFormat)}
                                    </span>
                                    <span className="min-w-0 w-full flex-1 [overflow-wrap:anywhere] sm:truncate">
                                      {cat?.name ?? "—"} {tx.notes ? `· ${tx.notes}` : ""}
                                    </span>
                                    <span
                                      className={cn(
                                        "min-w-0 w-full text-left tabular-nums [overflow-wrap:anywhere] sm:max-w-[45%] sm:shrink sm:text-right",
                                        isIncome
                                          ? "font-medium text-success"
                                          : isTransfer
                                            ? "font-medium text-blue-700"
                                            : ""
                                      )}
                                    >
                                      {isIncome ? "+" : isTransfer ? "↔" : "−"}{" "}
                                      {formatCurrency(Math.abs(tx.amount), currency)}
                                    </span>
                                  </li>
                                );
                              })}
                            </ul>
                            {ledgerTransactionCount(ledger, key) > 3 && (
                              <p className="text-xs text-muted-foreground mt-2">
                                + {ledgerTransactionCount(ledger, key) - 3} more — click to view all
                              </p>
                            )}
                          </div>
                        )}
                      </CardContent>
                    </div>
                  </div>
                </Card>
              </Link>
            );
          })}
        </div>
      )}

      <TransactionDetailDialog
        open={detailOpen}
        onOpenChange={setDetailOpen}
        transaction={detailTx}
        onEdit={(tx) => {
          setDetailOpen(false);
          setDetailTx(null);
          setEditingTx(tx);
          setEditOpen(true);
        }}
      />
      <TransactionFormDialog
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open);
          if (!open) setEditingTx(null);
        }}
        editingTransaction={editingTx}
      />
    </div>
  );
}
