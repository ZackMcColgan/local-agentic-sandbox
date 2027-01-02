import { NextResponse } from "next/server";
import { verifyOperatorAuth } from "@/lib/operatorAuth";
import { publishPushEvent } from "@/lib/pushNotifications";

export async function POST(req: Request) {
  const auth = verifyOperatorAuth(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const result = await publishPushEvent({
    type: "test",
    title: "Sandy Push Test",
    body: "Local-first UnifiedPush is connected!",
  });

  return NextResponse.json({
    ok: true,
    ...result,
  });
}
