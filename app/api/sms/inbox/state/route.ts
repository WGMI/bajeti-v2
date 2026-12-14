import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { inspectInboxStates } from "@/lib/sms-inbox";

export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const since = new URL(request.url).searchParams.get("since");
  if (since != null && !Number.isFinite(Date.parse(since))) return NextResponse.json({ error: "Invalid since" }, { status: 400 });
  try {
    const { messages, cursor } = await inspectInboxStates(userId, since);
    return NextResponse.json({ messages, cursor }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not refresh message status" }, { status: 500 });
  }
}
