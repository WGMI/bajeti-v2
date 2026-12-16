import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { importSms } from "@/lib/sms-import-service";
import { withDbFallback } from "@/lib/api-response";

async function handlePOST(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return importSms(userId, request);
}

export const POST = withDbFallback("POST /api/sms", handlePOST);
