import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { sql } from "@/lib/db";

/** A few bytes that change whenever the inbox does, so pages can skip reloading it. */
export async function GET() {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const rows = await sql`SELECT concat_ws('|',
        (SELECT max(updated_at)::text FROM sms_inbox WHERE user_id = ${userId}),
        (SELECT max(uploaded_at)::text FROM sms_inbox WHERE user_id = ${userId}),
        (SELECT count(*)::text FROM sms_inbox WHERE user_id = ${userId} AND status = 'pending'),
        (SELECT max(last_uploaded_at)::text FROM sms_inbox_devices WHERE user_id = ${userId})
      ) AS version`;
    return NextResponse.json({ version: rows[0]?.version ?? "" }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not check messages" }, { status: 500 });
  }
}
