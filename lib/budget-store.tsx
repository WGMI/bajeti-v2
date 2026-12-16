"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { Account, BajetiGroupScope, BudgetPlan, Category, Transaction } from "./budget-types";
import type { LedgerMonth } from "./ledger-types";
import {
  ApiError,
  NETWORK_OFFLINE_CODE,
  NETWORK_OFFLINE_MESSAGE,
  isOfflineError,
  noteApiFailure,
  noteApiSuccess,
  onReconnect,
} from "./connectivity";

const API = "/api";
/** The store keeps only the latest transactions; totals come from the monthly ledger. */
const RECENT_LIMIT = 20;

async function fetchJson<T>(
  url: string,
  options?: RequestInit,
  groupId?: string | null
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(groupId ? { "x-bajeti-group-id": groupId } : {}),
        ...options?.headers,
      },
      credentials: "same-origin",
    });
  } catch {
    const offline = new ApiError(NETWORK_OFFLINE_MESSAGE, 0, NETWORK_OFFLINE_CODE);
    noteApiFailure(offline);
    throw offline;
  }
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: res.statusText }))) as {
      error?: string;
      code?: string;
    };
    const apiError = new ApiError(err.error ?? "Request failed", res.status, err.code);
    noteApiFailure(apiError);
    throw apiError;
  }
  noteApiSuccess();
  return res.json();
}

interface BudgetState {
  accounts: Account[];
  groups: BajetiGroupScope[];
  selectedGroupId: string | null;
  dataScope: string | null | undefined;
  categories: Category[];
  /** The latest transactions only (newest first), not the full history. */
  transactions: Transaction[];
  /** Monthly totals for the selected scope, oldest month first. */
  ledger: LedgerMonth[];
  budgetPlans: BudgetPlan[];
  loading: boolean;
  error: string | null;
}

interface BudgetActions {
  addTransaction: (tx: {
    amount: number;
    categoryId: string;
    date: string;
    notes: string;
    smsMessage?: string | null;
    type: Transaction["type"];
    accountId?: string;
    fromAccountId?: string;
    toAccountId?: string;
    idempotencyKey?: string;
    transactionCharges?: number;
  }) => Promise<Transaction>;
  updateTransaction: (
    id: string,
    tx: Partial<Transaction> & { fromAccountId?: string; toAccountId?: string }
  ) => Promise<Transaction>;
  deleteTransaction: (id: string) => Promise<void>;
  addAccount: (name: string) => Promise<Account>;
  updateAccount: (id: string, name: string) => Promise<Account>;
  deleteAccount: (id: string) => Promise<void>;
  getAccountById: (id: string) => Account | undefined;
  getDefaultAccount: () => Account | undefined;
  addCategory: (cat: Omit<Category, "id">) => Promise<void>;
  updateCategory: (id: string, cat: Partial<Pick<Category, "name" | "type">>) => Promise<void>;
  deleteCategory: (
    id: string,
    options?: { reassignToCategoryId?: string; deleteTransactions?: boolean }
  ) => Promise<void>;
  getCategoryById: (id: string) => Category | undefined;
  upsertBudgetPlan: (plan: Omit<BudgetPlan, "id">) => Promise<BudgetPlan>;
  deleteBudgetPlan: (id: string) => Promise<void>;
  refetch: () => Promise<void>;
  /** Reloads monthly totals and account balances after a change. */
  refreshTotals: () => Promise<void>;
  /** Transactions matching the filters for the selected scope; without `limit`, every match. */
  loadTransactions: (filters: Record<string, string>) => Promise<Transaction[]>;
  setSelectedGroupId: (groupId: string | null) => void;
}

type BudgetContextValue = BudgetState & BudgetActions;

const BudgetContext = createContext<BudgetContextValue | null>(null);

export function BudgetProvider({ children }: { children: React.ReactNode }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [groups, setGroups] = useState<BajetiGroupScope[]>([]);
  const [selectedGroupId, setSelectedGroupIdState] = useState<string | null>(null);
  const [dataScope, setDataScope] = useState<string | null | undefined>(undefined);
  const requestVersion = useRef(0);
  /** Scope whose data is currently loaded (undefined when nothing is). */
  const loadedScope = useRef<string | null | undefined>(undefined);
  const selectedGroup = useRef<string | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [ledger, setLedger] = useState<LedgerMonth[]>([]);
  const [budgetPlans, setBudgetPlans] = useState<BudgetPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const stored = window.localStorage.getItem("bajeti:selected-group-id");
    selectedGroup.current = stored && stored !== "personal" ? stored : null;
    setSelectedGroupIdState(selectedGroup.current);
  }, []);

  const setSelectedGroupId = useCallback((groupId: string | null) => {
    if (groupId === selectedGroup.current) return;
    selectedGroup.current = groupId;
    requestVersion.current += 1;
    setDataScope(undefined);
    setLoading(true);
    setError(null);
    setSelectedGroupIdState(groupId);
    window.localStorage.setItem("bajeti:selected-group-id", groupId ?? "personal");
  }, []);

  const fetchData = useCallback(async () => {
    if (selectedGroupId !== selectedGroup.current) return;
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);
    try {
      const [groupRes, accts, cats, txRes, budgets, ledgerRes] = await Promise.all([
        fetchJson<{ groups: BajetiGroupScope[] }>(`${API}/groups`),
        fetchJson<Account[]>(`${API}/accounts`, undefined, selectedGroupId),
        fetchJson<Category[]>(`${API}/categories`, undefined, selectedGroupId),
        fetchJson<{ transactions: Transaction[]; nextCursor: string | null }>(
          `${API}/transactions?limit=${RECENT_LIMIT}`,
          undefined,
          selectedGroupId
        ),
        fetchJson<BudgetPlan[]>(`${API}/budgets`, undefined, selectedGroupId),
        fetchJson<{ months: LedgerMonth[] }>(`${API}/ledger`, undefined, selectedGroupId),
      ]);
      if (version !== requestVersion.current) return;
      setGroups(groupRes.groups);
      if (selectedGroupId && !groupRes.groups.some((group) => group.id === selectedGroupId)) {
        setSelectedGroupId(null);
        return;
      }
      setAccounts(accts);
      setCategories(cats);
      setTransactions(txRes.transactions);
      setLedger(ledgerRes.months);
      setBudgetPlans(budgets);
      setDataScope(selectedGroupId);
      loadedScope.current = selectedGroupId;
    } catch (e) {
      if (version !== requestVersion.current) return;
      // During an outage keep what's already on screen for this scope; the offline banner
      // explains it, and the data reloads when the database is back.
      if (isOfflineError(e) && loadedScope.current === selectedGroupId) return;
      setError(e instanceof Error ? e.message : "Failed to load data");
      loadedScope.current = undefined;
      setAccounts([]);
      setCategories([]);
      setTransactions([]);
      setLedger([]);
      setBudgetPlans([]);
      setDataScope(undefined);
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [selectedGroupId, setSelectedGroupId]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Reload everything once the database is reachable again.
  useEffect(() => onReconnect(() => void fetchData()), [fetchData]);

  const refreshTotals = useCallback(async () => {
    const scope = selectedGroupId;
    try {
      const [ledgerRes, accts] = await Promise.all([
        fetchJson<{ months: LedgerMonth[] }>(`${API}/ledger`, undefined, scope),
        fetchJson<Account[]>(`${API}/accounts`, undefined, scope),
      ]);
      if (selectedGroup.current !== scope) return;
      setLedger(ledgerRes.months);
      setAccounts(accts);
    } catch {
      // Totals refresh again on the next change or page load.
    }
  }, [selectedGroupId]);

  const loadTransactions = useCallback(async (filters: Record<string, string>) => {
    const query = new URLSearchParams(filters).toString();
    const res = await fetchJson<{ transactions: Transaction[] }>(
      `${API}/transactions${query ? `?${query}` : ""}`,
      undefined,
      selectedGroupId
    );
    return res.transactions;
  }, [selectedGroupId]);

  const addTransaction = useCallback(
    async (tx: Parameters<BudgetActions["addTransaction"]>[0]) => {
      const created = await fetchJson<Transaction>(
        `${API}/transactions`,
        {
          method: "POST",
          body: JSON.stringify(tx),
        },
        selectedGroupId
      );
      if (created.transferGroupId) {
        const txRes = await fetchJson<{ transactions: Transaction[] }>(
          `${API}/transactions?limit=${RECENT_LIMIT}`,
          undefined,
          selectedGroupId
        );
        if (selectedGroup.current === selectedGroupId) setTransactions(txRes.transactions);
      } else if (selectedGroup.current === selectedGroupId) {
        setTransactions((prev) =>
          prev.some((t) => t.id === created.id) ? prev : [created, ...prev]
        );
      }
      void refreshTotals();
      return created;
    },
    [refreshTotals, selectedGroupId]
  );

  const updateTransaction = useCallback(
    async (id: string, patch: Partial<Transaction>) => {
      const updated = await fetchJson<Transaction>(
        `${API}/transactions/${id}`,
        {
          method: "PATCH",
          body: JSON.stringify(patch),
        },
        selectedGroupId
      );
      setTransactions((prev) =>
        prev.map((t) => (t.id === id ? updated : t))
      );
      void refreshTotals();
      return updated;
    },
    [refreshTotals, selectedGroupId]
  );

  const deleteTransaction = useCallback(async (id: string) => {
    const res = await fetchJson<{ ok: boolean; deletedIds?: string[] }>(
      `${API}/transactions/${id}`,
      { method: "DELETE" },
      selectedGroupId
    );
    const ids = new Set(res.deletedIds ?? [id]);
    setTransactions((prev) => prev.filter((t) => !ids.has(t.id)));
    void refreshTotals();
  }, [refreshTotals, selectedGroupId]);

  const addAccount = useCallback(async (name: string) => {
    const created = await fetchJson<Account>(
      `${API}/accounts`,
      {
        method: "POST",
        body: JSON.stringify({ name }),
      },
      selectedGroupId
    );
    setAccounts((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
    return created;
  }, [selectedGroupId]);

  const updateAccount = useCallback(async (id: string, name: string) => {
    const updated = await fetchJson<Account>(
      `${API}/accounts/${id}`,
      {
        method: "PATCH",
        body: JSON.stringify({ name }),
      },
      selectedGroupId
    );
    setAccounts((prev) =>
      prev.map((a) => (a.id === id ? { ...a, ...updated } : a))
    );
    return updated;
  }, [selectedGroupId]);

  const deleteAccount = useCallback(async (id: string) => {
    await fetchJson(`${API}/accounts/${id}`, { method: "DELETE" }, selectedGroupId);
    setAccounts((prev) => prev.filter((a) => a.id !== id));
    await fetchData();
  }, [fetchData, selectedGroupId]);

  const addCategory = useCallback(
    async (cat: Omit<Category, "id">) => {
      const created = await fetchJson<Category>(
        `${API}/categories`,
        {
          method: "POST",
          body: JSON.stringify({ ...cat, isDefault: false }),
        },
        selectedGroupId
      );
      setCategories((prev) => [...prev, created]);
    },
    [selectedGroupId]
  );

  const updateCategory = useCallback(
    async (id: string, patch: Partial<Pick<Category, "name" | "type">>) => {
      const updated = await fetchJson<Category>(
        `${API}/categories/${id}`,
        {
          method: "PATCH",
          body: JSON.stringify(patch),
        },
        selectedGroupId
      );
      setCategories((prev) =>
        prev.map((c) => (c.id === id ? updated : c))
      );
    },
    [selectedGroupId]
  );

  const deleteCategory = useCallback(
    async (
      id: string,
      options?: { reassignToCategoryId?: string; deleteTransactions?: boolean }
    ) => {
      const init: RequestInit = { method: "DELETE" };
      if (options && (options.reassignToCategoryId || options.deleteTransactions)) {
        init.body = JSON.stringify(options);
      }
      await fetchJson(`${API}/categories/${id}`, init, selectedGroupId);
      setCategories((prev) => prev.filter((c) => c.id !== id));
      if (options) {
        await fetchData();
      } else {
        setTransactions((prev) => prev.filter((t) => t.categoryId !== id));
        setBudgetPlans((prev) => prev.filter((plan) => plan.categoryId !== id));
        void refreshTotals();
      }
    },
    [fetchData, refreshTotals, selectedGroupId]
  );

  const getCategoryById = useCallback(
    (id: string) => categories.find((c) => c.id === id),
    [categories]
  );

  const upsertBudgetPlan = useCallback(async (plan: Omit<BudgetPlan, "id">) => {
    const saved = await fetchJson<BudgetPlan>(
      `${API}/budgets`,
      {
        method: "POST",
        body: JSON.stringify(plan),
      },
      selectedGroupId
    );
    setBudgetPlans((prev) => {
      const next = prev.filter((existing) => existing.id !== saved.id);
      return [...next, saved].sort((a, b) => {
        if (a.month !== b.month) return b.month.localeCompare(a.month);
        if (a.type !== b.type) return a.type === "overall" ? -1 : 1;
        return (a.categoryId ?? "").localeCompare(b.categoryId ?? "");
      });
    });
    return saved;
  }, [selectedGroupId]);

  const deleteBudgetPlan = useCallback(async (id: string) => {
    await fetchJson(`${API}/budgets/${id}`, { method: "DELETE" }, selectedGroupId);
    setBudgetPlans((prev) => prev.filter((plan) => plan.id !== id));
  }, [selectedGroupId]);

  const getAccountById = useCallback(
    (id: string) => accounts.find((a) => a.id === id),
    [accounts]
  );

  const getDefaultAccount = useCallback(
    () => accounts.find((a) => a.isDefault) ?? accounts[0],
    [accounts]
  );

  const value = useMemo<BudgetContextValue>(
    () => ({
      accounts,
      groups,
      selectedGroupId,
      dataScope,
      categories,
      transactions,
      ledger,
      budgetPlans,
      loading,
      error,
      addTransaction,
      updateTransaction,
      deleteTransaction,
      addAccount,
      updateAccount,
      deleteAccount,
      addCategory,
      updateCategory,
      deleteCategory,
      getCategoryById,
      upsertBudgetPlan,
      deleteBudgetPlan,
      getAccountById,
      getDefaultAccount,
      refetch: fetchData,
      refreshTotals,
      loadTransactions,
      setSelectedGroupId,
    }),
    [
      accounts,
      groups,
      selectedGroupId,
      dataScope,
      categories,
      transactions,
      ledger,
      budgetPlans,
      loading,
      error,
      addTransaction,
      updateTransaction,
      deleteTransaction,
      addAccount,
      updateAccount,
      deleteAccount,
      addCategory,
      updateCategory,
      deleteCategory,
      getCategoryById,
      upsertBudgetPlan,
      deleteBudgetPlan,
      getAccountById,
      getDefaultAccount,
      fetchData,
      refreshTotals,
      loadTransactions,
      setSelectedGroupId,
    ]
  );

  return (
    <BudgetContext.Provider value={value}>{children}</BudgetContext.Provider>
  );
}

export function useBudget() {
  const ctx = useContext(BudgetContext);
  if (!ctx) throw new Error("useBudget must be used within BudgetProvider");
  return ctx;
}
