import { NextResponse } from "next/server";
import { callFunction } from "@/lib/cngn-proxy";

export const dynamic = "force-dynamic";

const OPS = new Set(["banks", "verify", "quote", "create", "submit", "status"]);

/// Naira bank payouts: forwards to the `naira-payout` Edge Function with the
/// sender's JWT. The Paycrest key lives there and nowhere else; this route
/// holds no credential and only refuses what is plainly malformed.
export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }
  if (typeof body.op !== "string" || !OPS.has(body.op)) {
    return NextResponse.json({ error: "unknown op" }, { status: 400 });
  }
  const result = await callFunction<unknown>(
    "naira-payout",
    "payout provider",
    req.headers.get("authorization"),
    body,
  );
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ data: result.data });
}
