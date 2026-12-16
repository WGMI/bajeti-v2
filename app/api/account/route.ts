import { auth, clerkClient } from "@clerk/nextjs/server";
import { sql } from "@/lib/db";
import { apiJson, apiDbUnavailable } from "@/lib/api-response";
import { isDbUnavailableError } from "@/lib/db-availability";

export async function DELETE() {
  const { userId } = await auth();
  if (!userId) {
    return apiJson({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    await sql.transaction((tx) => [
      tx`DELETE FROM sms_inbox WHERE user_id = ${userId}`,
      tx`DELETE FROM sms_inbox_devices WHERE user_id = ${userId}`,
      tx`DELETE FROM transaction_comments WHERE user_id = ${userId}`,
      tx`DELETE FROM transaction_attachments WHERE uploaded_by_user_id = ${userId}`,
      tx`DELETE FROM counterparty_category_rules WHERE user_id = ${userId}`,
      tx`DELETE FROM budget_plans WHERE user_id = ${userId}`,
      tx`DELETE FROM transactions WHERE user_id = ${userId}`,
      tx`DELETE FROM categories WHERE user_id = ${userId}`,
      tx`DELETE FROM accounts WHERE user_id = ${userId}`,
      tx`DELETE FROM group_invites WHERE invited_by_user_id = ${userId}`,
      tx`DELETE FROM group_audit_events WHERE actor_user_id = ${userId}`,
      tx`DELETE FROM group_members WHERE user_id = ${userId}`,
      tx`DELETE FROM groups WHERE owner_user_id = ${userId}`,
      tx`DELETE FROM user_mobile_settings WHERE user_id = ${userId}`,
      tx`DELETE FROM user_settings WHERE user_id = ${userId}`,
      // Totals for this user and for groups that no longer exist (deleting transactions above re-marks them).
      tx`DELETE FROM ledger_months WHERE scope_key = ${`u:${userId}`}
        OR (scope_key LIKE 'g:%' AND NOT EXISTS (SELECT 1 FROM groups g WHERE 'g:' || g.id::text = ledger_months.scope_key))`,
    ]);

    const client = await clerkClient();
    await client.users.deleteUser(userId);

    return apiJson({ ok: true });
  } catch (error) {
    if (isDbUnavailableError(error)) return apiDbUnavailable("DELETE /api/account");
    console.error("[account deletion]", error);
    return apiJson(
      {
        error:
          "We could not finish deleting your account. Your Bajeti financial data may already be deleted; please try again.",
      },
      { status: 500 }
    );
  }
}
