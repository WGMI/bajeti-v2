import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { previewSms } from "@/lib/sms-preview-service";
import { withDbFallback } from "@/lib/api-response";

async function handlePOST(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return previewSms(userId, request);
}

export const POST = withDbFallback("POST /api/sms/preview", handlePOST);
