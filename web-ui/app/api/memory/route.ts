import { NextResponse } from "next/server";
import { parseJsonBody } from "@/lib/apiJson";
import { deleteFact, loadFacts, upsertFact } from "@/lib/memory/facts";

/** GET /api/memory — list standing facts. */
export async function GET() {
  const facts = loadFacts();
  return NextResponse.json({ facts });
}

/**
 * POST /api/memory — upsert a fact. Body: { key: string, value: string, delete?: boolean }.
 * Without `delete`, upserts key/value (400 on missing key or oversized value).
 * With `delete: true`, removes the fact with that key.
 */
export async function POST(req: Request) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const key = typeof body.key === "string" ? body.key.trim() : "";
  try {
    if (body.delete === true) {
      const facts = deleteFact(key);
      return NextResponse.json({ facts });
    }
    const facts = upsertFact(key, body.value);
    return NextResponse.json({ facts });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid fact" },
      { status: 400 }
    );
  }
}
