import { sql } from "@/lib/db";
import { getGroupMembership } from "@/lib/groups";
import { readLedgerMonths } from "@/lib/ledger";

export const DEFAULT_ACCOUNT_NAME = "Wallet";

export type AccountRow = {
  id: string;
  name: string;
  is_default: boolean;
};

export function rowToAccount(row: AccountRow) {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.is_default,
  };
}

/** Ensures the user has a default Wallet account; returns its id. */
export async function ensureDefaultAccount(
  userId: string,
  groupId: string | null = null
): Promise<string> {
  if (groupId) {
    const membership = await getGroupMembership(userId, groupId);
    if (!membership) throw new Error("Forbidden");
  }
  const existing = await sql`
    SELECT id FROM accounts
    WHERE ${
      groupId
        ? sql`group_id = ${groupId}`
        : sql`user_id = ${userId} AND group_id IS NULL AND is_default = true`
    }
    LIMIT 1
  `;
  const row = existing[0] as { id: string } | undefined;
  if (row) return row.id;

  const inserted = await sql`
    INSERT INTO accounts (user_id, group_id, name, is_default)
    VALUES (${userId}, ${groupId}, ${DEFAULT_ACCOUNT_NAME}, true)
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
  const insertedRow = inserted[0] as { id: string } | undefined;
  if (insertedRow) return insertedRow.id;

  const fallback = await sql`
    SELECT id FROM accounts
    WHERE ${
      groupId
        ? sql`group_id = ${groupId}`
        : sql`user_id = ${userId} AND group_id IS NULL AND is_default = true`
    }
    LIMIT 1
  `;
  const fallbackRow = fallback[0] as { id: string } | undefined;
  if (!fallbackRow) {
    throw new Error("Failed to ensure default account");
  }
  return fallbackRow.id;
}

export async function resolveAccountId(
  userId: string,
  accountId: string | null | undefined,
  groupId: string | null = null
): Promise<string> {
  if (accountId) {
    const rows = await sql`
      SELECT id FROM accounts
      WHERE id = ${accountId} AND ${
        groupId
          ? sql`group_id = ${groupId}`
          : sql`user_id = ${userId} AND group_id IS NULL`
      }
      LIMIT 1
    `;
    if (rows[0]) return accountId;
  }
  return ensureDefaultAccount(userId, groupId);
}

export async function listAccountsForUser(userId: string, groupId: string | null = null) {
  await ensureDefaultAccount(userId, groupId);
  const accounts = (await sql`
    SELECT id, name, is_default
    FROM accounts
    WHERE ${
      groupId
        ? sql`group_id = ${groupId}`
        : sql`user_id = ${userId} AND group_id IS NULL`
    }
    ORDER BY is_default DESC, name ASC
  `) as AccountRow[];
  // Balances come from the monthly ledger instead of reading every transaction.
  const totals = new Map<string, { balance: number; totalIn: number; totalOut: number }>();
  for (const { lines } of await readLedgerMonths(userId, groupId)) {
    for (const line of lines) {
      if (!line.accountId) continue;
      const total = totals.get(line.accountId) ?? { balance: 0, totalIn: 0, totalOut: 0 };
      if (line.type === "income" || (line.type === "transfer" && line.leg === "in")) {
        total.balance += line.amount;
        total.totalIn += line.amount;
      } else if (line.type === "expense") {
        total.balance -= line.amount + line.charges;
        total.totalOut += line.amount + line.charges;
      } else if (line.type === "transfer" && line.leg === "out") {
        total.balance -= line.amount;
        total.totalOut += line.amount;
      }
      totals.set(line.accountId, total);
    }
  }

  return accounts.map((account) => {
    const total = totals.get(account.id) ?? { balance: 0, totalIn: 0, totalOut: 0 };
    return {
      ...account,
      balance: String(total.balance),
      total_in: String(total.totalIn),
      total_out: String(total.totalOut),
    };
  });
}
