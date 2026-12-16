import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getBajetiScope } from "@/lib/bajeti-scope";
import { readLedgerMonths } from "@/lib/ledger";

/** Monthly totals for the personal or group scope; recomputes only months that changed. */
export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const scope = await getBajetiScope(userId, request);
    const months = await readLedgerMonths(userId, scope.groupId);
    return NextResponse.json({ months }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "Forbidden") return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    console.error(error);
    return NextResponse.json({ error: "Failed to load totals" }, { status: 500 });
  }
}
