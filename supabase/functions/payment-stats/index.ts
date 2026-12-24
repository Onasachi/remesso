/// The public dashboard's data: what has been paid through Remesso, in
/// dollars, over 24 hours, 7 days, 30 days and all time, by token, by kind
/// and by integrator (builder code), and the latest payments with their
/// transactions. remesso.xyz/stats renders it.
///
/// Public and unauthenticated, like `payment-events`: every figure is
/// on-chain. It serves no address: a payment is shown by its amount, token
/// and transaction only. Remesso's own wallets are left out
/// (`payment_stats()` in 20261224000001). Cached for a minute.
import { createClient } from "npm:@supabase/supabase-js@2";
import { type Raw, summarise } from "../_shared/payment-stats.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const { data, error } = await db.rpc("payment_stats", { p_recent: 20 });
  if (error || !data) {
    console.error("payment-stats:", error?.message);
    return json({ error: "could not read the figures" }, 500);
  }
  return json(summarise(data as Raw), 200, { "Cache-Control": "public, max-age=60" });
});

const json = (b: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json", ...extra } });
