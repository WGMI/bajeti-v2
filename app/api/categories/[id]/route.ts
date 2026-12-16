import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { sql } from "@/lib/db";
import { requireBajetiPermission } from "@/lib/bajeti-scope";
import type { CategoryType } from "@/lib/budget-types";
import { apiDbUnavailable } from "@/lib/api-response";
import { isDbUnavailableError } from "@/lib/db-availability";

type CategoryRow = { id: string; name: string; type: string; is_default: boolean };

function rowToCategory(row: CategoryRow) {
  return {
    id: row.id,
    name: row.name,
    type: row.type as CategoryType,
    isDefault: row.is_default,
  };
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  try {
    const scope = await requireBajetiPermission(userId, request, "manage_categories");
    const body = await request.json();
    const { name, type } = body;
    if (!name || !type || !["income", "expense", "transfer"].includes(type)) {
      return NextResponse.json({ error: "Invalid name or type" }, { status: 400 });
    }
    const rows = await sql`
      UPDATE categories
      SET name = ${name.trim()}, type = (${type})::category_type
      WHERE id = ${id} AND ${
        scope.groupId
          ? sql`group_id = ${scope.groupId}`
          : sql`user_id = ${userId} AND group_id IS NULL`
      }
      RETURNING id, name, type, is_default
    `;
    const row = rows[0] as CategoryRow | undefined;
    if (!row) {
      return NextResponse.json({ error: "Category not found" }, { status: 404 });
    }
    return NextResponse.json(rowToCategory(row));
  } catch (e) {
    if (isDbUnavailableError(e)) return apiDbUnavailable("PATCH /api/categories/[id]");
    console.error(e);
    if (e instanceof Error && e.message === "Forbidden") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    return NextResponse.json({ error: "Failed to update category" }, { status: 500 });
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  try {
    const scope = await requireBajetiPermission(userId, request, "manage_categories");
    const categoryRows = await sql`
      SELECT id, type FROM categories
      WHERE id = ${id} AND ${
        scope.groupId
          ? sql`group_id = ${scope.groupId}`
          : sql`user_id = ${userId} AND group_id IS NULL`
      }
    `;
    const category = categoryRows[0];
    if (!category) {
      return NextResponse.json({ error: "Category not found" }, { status: 404 });
    }

    const transactionCountRows = await sql`
      SELECT COUNT(*)::int AS count FROM transactions
      WHERE category_id = ${id} AND ${
        scope.groupId
          ? sql`group_id = ${scope.groupId}`
          : sql`user_id = ${userId} AND group_id IS NULL`
      }
    `;
    const transactionCount = transactionCountRows[0]?.count ?? 0;

    let body: { reassignToCategoryId?: string; deleteTransactions?: boolean } = {};
    try {
      const raw = await request.text();
      if (raw?.trim()) body = JSON.parse(raw);
    } catch {
      // no body or invalid JSON
    }

    const { reassignToCategoryId, deleteTransactions } = body;

    if (transactionCount > 0) {
      if (deleteTransactions === true) {
        await sql`
          DELETE FROM transactions
          WHERE category_id = ${id} AND ${
            scope.groupId
              ? sql`group_id = ${scope.groupId}`
              : sql`user_id = ${userId} AND group_id IS NULL`
          }
        `;
      } else if (reassignToCategoryId) {
        const targetRows = await sql`
          SELECT id FROM categories
          WHERE id = ${reassignToCategoryId}
            AND ${
              scope.groupId
                ? sql`group_id = ${scope.groupId}`
                : sql`user_id = ${userId} AND group_id IS NULL`
            }
            AND type = (${category.type})::category_type
            AND id <> ${id}
        `;
        if (!targetRows.length) {
          return NextResponse.json(
            { error: "Invalid category to reassign to" },
            { status: 400 }
          );
        }
        await sql`
          UPDATE transactions
          SET category_id = ${reassignToCategoryId}
          WHERE category_id = ${id} AND ${
            scope.groupId
              ? sql`group_id = ${scope.groupId}`
              : sql`user_id = ${userId} AND group_id IS NULL`
          }
        `;
      } else {
        return NextResponse.json(
          { error: "Category has transactions", transactionCount },
          { status: 409 }
        );
      }
    }

    await sql`
      DELETE FROM categories
      WHERE id = ${id} AND ${
        scope.groupId
          ? sql`group_id = ${scope.groupId}`
          : sql`user_id = ${userId} AND group_id IS NULL`
      }
    `;
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (isDbUnavailableError(e)) return apiDbUnavailable("DELETE /api/categories/[id]");
    console.error(e);
    if (e instanceof Error && e.message === "Forbidden") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    return NextResponse.json({ error: "Failed to delete category" }, { status: 500 });
  }
}
