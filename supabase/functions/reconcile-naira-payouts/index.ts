/// Asks Paycrest about every open naira payout, every two minutes.
///
/// The webhook is the fast path, and optional: without `PAYCREST_API_SECRET`
/// it refuses every delivery, and Paycrest's own retries end after 24 hours.
/// `GET /sender/orders/{id}` is the record, so a payout reaches `validated`
/// or `refunded` here whether or not a delivery ever arrived, and whether or
/// not the sender kept the screen open.
import { createClient } from "npm:@supabase/supabase-js@2";
import { orderPatch, paycrest, type PaycrestOrder } from "../_shared/paycrest.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const API_KEY = Deno.env.get("PAYCREST_API_KEY") ?? "";

/// Open orders younger than this are asked about. Paycrest refunds a late
/// deposit to an expired order, so an order stays interesting for a while
/// after its address lapses; past a week it's a person's job.
const LOOK_BACK = 7 * 24 * 3600_000;
const PER_PASS = 25;

Deno.serve(async () => {
  if (!API_KEY) return json({ error: "PAYCREST_API_KEY not configured" }, 500);

  const { data: open, error } = await db
    .from("naira_payouts")
    .select("id, paycrest_order_id, status")
    .not("paycrest_order_id", "is", null)
    .not("status", "in", "(create_failed,settled,refunded,expired,cancelled)")
    .gte("created_at", new Date(Date.now() - LOOK_BACK).toISOString())
    // Least recently checked first, so one slow order can't hold the queue.
    .order("checked_at", { ascending: true, nullsFirst: true })
    .limit(PER_PASS);
  if (error) return json({ error: error.message }, 500);

  const results: Record<string, string> = {};
  for (const row of open ?? []) {
    try {
      const order = await paycrest<PaycrestOrder>(`/sender/orders/${row.paycrest_order_id}`, { apiKey: API_KEY });
      const patch = orderPatch(row.status, order);
      const { error: upErr } = await db.from("naira_payouts").update(patch).eq("id", row.id).eq("status", row.status);
      results[row.id] = upErr ? `db: ${upErr.message}` : String(patch.status);
    } catch (e) {
      results[row.id] = `error: ${(e as Error).message}`;
      await db.from("naira_payouts").update({ checked_at: new Date().toISOString() }).eq("id", row.id);
    }
  }
  return json({ checked: Object.keys(results).length, results });
});

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
