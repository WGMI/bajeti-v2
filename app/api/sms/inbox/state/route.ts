import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { inspectInboxStates } from "@/lib/sms-inbox";
import { apiDbUnavailable, withDbFallback } from "@/lib/api-response";
import { isDbUnavailableError } from "@/lib/db-availability";

async function handleGET(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const since = new URL(request.url).searchParams.get("since");
  if (since != null && !Number.isFinite(Date.parse(since))) return NextResponse.json({ error: "Invalid since" }, { status: 400 });
  try {
    const { messages, cursor } = await inspectInboxStates(userId, since);
    return NextResponse.json({ messages, cursor }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isDbUnavailableError(error)) return apiDbUnavailable("GET /api/sms/inbox/state");
    return NextResponse.json({ error: "Could not refresh message status" }, { status: 500 });
  }
}

export const GET = withDbFallback("GET /api/sms/inbox/state", handleGET);
