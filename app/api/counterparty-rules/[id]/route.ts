import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { sql } from "@/lib/db";
import { effectiveCounterpartyFromTransaction } from "@/lib/counterparty-helpers";
import { decryptOptionalText, decryptText } from "@/lib/text-encryption";
import {
  candidateCounterpartyRuleKeys,
  normalizeSmsCounterpartyKey,
  splitScopedCounterpartyKey,
} from "@/lib/sms-parser";
import type { CategoryType } from "@/lib/budget-types";
import {
  applyTransferDestinationToTransactionIds,
  parseTransferToAccountIdFromBody,
  validateTransferToAccountId,
} from "@/lib/counterparty-transfer-accounts";
import { apiDbUnavailable } from "@/lib/api-response";
import { isDbUnavailableError } from "@/lib/db-availability";

type TxRow = {
  id: string;
  notes: string | null;
  sms_message: string | null;
  type: string;
  sms_counterparty: string | null;
  sms_counterparty_key: string | null;
};

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  try {
    const rows = await sql`
      DELETE FROM counterparty_category_rules
      WHERE id = ${id} AND user_id = ${userId}
      RETURNING id
    `;
    if (!rows?.length) {
      return NextResponse.json({ error: "Rule not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (isDbUnavailableError(e)) return apiDbUnavailable("DELETE /api/counterparty-rules/[id]");
    console.error("[DELETE /api/counterparty-rules/[id]]", e);
    return NextResponse.json({ error: "Failed to delete rule" }, { status: 500 });
  }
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
    const body = await request.json();
    const counterpartyKeyRaw = body.counterpartyKey;
    const categoryId = body.categoryId;
    const transactionType = body.transactionType as CategoryType;
    const transferToAccountIdParsed = parseTransferToAccountIdFromBody(
      body as Record<string, unknown>,
      transactionType,
      { missingFieldMeans: "unchanged" }
    );
    const counterpartyLabel =
      typeof body.counterpartyLabel === "string" ? body.counterpartyLabel.trim() : "";

    if (
      typeof counterpartyKeyRaw !== "string" ||
      typeof categoryId !== "string" ||
      !categoryId ||
      (transactionType !== "income" &&
        transactionType !== "expense" &&
        transactionType !== "transfer")
    ) {
      return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
    }

    const requestedKey = counterpartyKeyRaw.trim();
    const keyParts = splitScopedCounterpartyKey(requestedKey);
    const baseKey = normalizeSmsCounterpartyKey(keyParts.baseKey);
    if (!baseKey) {
      return NextResponse.json({ error: "Invalid counterparty key" }, { status: 400 });
    }
    const counterpartyKey = keyParts.accountReference
      ? `${baseKey}|account:${keyParts.accountReference}`
      : baseKey;

    const existingRows = await sql`
      SELECT id, transfer_to_account_id
      FROM counterparty_category_rules
      WHERE id = ${id} AND user_id = ${userId}
      LIMIT 1
    `;
    const existing = existingRows[0] as
      | { id: string; transfer_to_account_id: string | null }
      | undefined;
    if (!existing) {
      return NextResponse.json({ error: "Rule not found" }, { status: 404 });
    }

    const catRows = await sql`
      SELECT id, type::text AS type
      FROM categories
      WHERE id = ${categoryId} AND user_id = ${userId}
      LIMIT 1
    `;
    const cat = catRows[0] as { id: string; type: string } | undefined;
    if (!cat || cat.type !== transactionType) {
      return NextResponse.json(
        { error: "Category not found or type does not match transaction type" },
        { status: 400 }
      );
    }

    let transferToAccountId: string | null = existing.transfer_to_account_id;
    if (transactionType !== "transfer") {
      transferToAccountId = null;
    } else if (transferToAccountIdParsed !== undefined) {
      try {
        transferToAccountId = await validateTransferToAccountId(
          userId,
          transferToAccountIdParsed
        );
      } catch (error) {
        if (isDbUnavailableError(error)) throw error;
        return NextResponse.json(
          { error: "Transfer destination account not found" },
          { status: 400 }
        );
      }
    }

    await sql`
      UPDATE counterparty_category_rules
      SET
        counterparty_key = ${counterpartyKey},
        transaction_type = ${transactionType}::category_type,
        category_id = ${categoryId},
        transfer_to_account_id = ${transferToAccountId}
      WHERE id = ${id} AND user_id = ${userId}
    `;

    const allRows = (await sql`
      SELECT id, notes, sms_message, type::text AS type, sms_counterparty, sms_counterparty_key
      FROM transactions
      WHERE user_id = ${userId} AND type = ${transactionType}::category_type
    `) as TxRow[];

    const labelForRow =
      counterpartyLabel || baseKey.replace(/\b\w/g, (c: string) => c.toUpperCase());
    const matchingIds: string[] = [];
    for (const row of allRows) {
      const body =
        decryptOptionalText(row.sms_message, { userId, field: "sms_message" }) ??
        decryptText(row.notes, { userId, field: "notes" });
      const eff = effectiveCounterpartyFromTransaction(
        body,
        row.type as CategoryType,
        row.sms_counterparty_key,
        row.sms_counterparty
      );
      const candidateKeys = eff
        ? candidateCounterpartyRuleKeys(eff.key, body)
        : candidateCounterpartyRuleKeys(baseKey, body);
      if (candidateKeys.includes(counterpartyKey)) matchingIds.push(row.id);
    }

    if (matchingIds.length > 0) {
      await sql`
        UPDATE transactions
        SET
          category_id = ${categoryId},
          sms_counterparty = COALESCE(sms_counterparty, ${labelForRow}),
          sms_counterparty_key = COALESCE(sms_counterparty_key, ${counterpartyKey})
        WHERE user_id = ${userId}
          AND id IN (
            SELECT (jsonb_array_elements_text(${JSON.stringify(matchingIds)}::jsonb))::uuid
          )
      `;
      if (transactionType === "transfer") {
        await applyTransferDestinationToTransactionIds({
          userId,
          transactionIds: matchingIds,
          transferToAccountId,
          categoryId,
        });
      }
    }

    return NextResponse.json({ updatedCount: matchingIds.length });
  } catch (e) {
    if (isDbUnavailableError(e)) return apiDbUnavailable("PATCH /api/counterparty-rules/[id]");
    console.error("[PATCH /api/counterparty-rules/[id]]", e);
    return NextResponse.json({ error: "Failed to update rule" }, { status: 500 });
  }
}
