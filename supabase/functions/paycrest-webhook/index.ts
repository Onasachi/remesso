/// Paycrest's order webhooks: the fast path to "paid", never the only one.
///
/// Signed with HMAC-SHA256 over the raw body, keyed by our API secret, in
/// `X-Paycrest-Signature`. Paycrest retries any non-2xx for 24 hours, so the
/// work is done before answering and a database failure answers 500 to be
/// delivered again. `reconcile-naira-payouts` covers every delivery that
/// never comes.
///
/// `verify_jwt = false` (supabase/config.toml): Paycrest has no Supabase JWT.
/// The signature is the authentication.
import { createClient } from "npm:@supabase/supabase-js@2";
import { orderPatch, verifySignature } from "../_shared/paycrest.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SECRET = Deno.env.get("PAYCREST_API_SECRET") ?? "";

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  // Unconfigured is a 503, not a 200: Paycrest keeps the delivery and retries,
  // and the cron still settles the order meanwhile.
  if (!SECRET) return json({ error: "webhook secret not configured" }, 503);

  const raw = await req.text();
  if (!(await verifySignature(raw, req.headers.get("X-Paycrest-Signature"), SECRET))) {
    return json({ error: "bad signature" }, 401);
  }

  let event: { event?: string; data?: { id?: string; status?: string; txHash?: string; paymentReference?: string } };
  try {
    event = JSON.parse(raw);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  const id = event.data?.id;
  if (!id) return json({ ok: true, ignored: "no order id" });

  // `compliance_hold` carries no status change; refunded can arrive on an
  // expired order. The event name is the status for every other event.
  const name = (event.event ?? "").replace(/^payment_order\./, "");
  const status = name === "refunded" ? "refunded" : event.data?.status ?? name;

  const { data: row, error } = await db
    .from("naira_payouts")
    .select("id, status")
    .eq("paycrest_order_id", id)
    .maybeSingle();
  if (error) return json({ error: error.message }, 500);
  // An order of ours we have no row for (created outside the app) is not
  // worth a retry storm.
  if (!row) return json({ ok: true, ignored: "unknown order" });

  const patch = orderPatch(row.status, { ...event.data, status });
  const { error: upErr } = await db.from("naira_payouts").update(patch).eq("id", row.id);
  if (upErr) return json({ error: upErr.message }, 500);
  return json({ ok: true, status: patch.status });
});

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
