/// Which request and which invoice a payment event paid, for the events API
/// and webhooks (2026-12-11). Before, a run's payload named its schedule and
/// nothing else, so a receiver had to ask `request-payment` `status` about
/// every request it had made to learn which one a payment answered.
///
/// Read when the payload is built, from the bindings `request-binding.ts`
/// made: never stored on the event. A request can be answered after its
/// payment is indexed, and an event's `seq` moving for a label would re-send
/// webhooks for money that didn't move.
///
/// - A run: the request bound to its schedule (`bound_contract`,
///   `bound_schedule_id`).
/// - A policy payment: the request bound to its transaction (`bound_tx_hash`).
/// - The invoice: the one registered for that request, or, with no request,
///   the one whose reference the policy payment carries as its memo and whose
///   terms it meets (recipient, payer, token, amount).
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

export type Linkable = {
  kind: string;
  contract: string;
  ref_id: string;
  tx_hash: string;
  from_address: string | null;
  to_address: string | null;
  token: string | null;
  amount: string | null;
  memo_text: string | null;
};

export type Links = { requestId: string | null; invoiceId: string | null };

type RequestRow = { id: string; bound_contract: string | null; bound_schedule_id: string | null; bound_tx_hash: string | null };
type InvoiceRow = { id: string; reference: string; request_id: string | null; payer: string; recipient: string; token: string; amount: string };

const lower = (v: string | null | undefined) => (v ?? "").toLowerCase();

/// The matching, given the rows. Pure, so `payment-links.test.ts` pins it.
export function match(events: Linkable[], requests: RequestRow[], invoices: InvoiceRow[]): Links[] {
  return events.map((e) => {
    let request: RequestRow | undefined;
    if (e.kind === "run") {
      request = requests.find((r) => r.bound_schedule_id === String(e.ref_id) && lower(r.bound_contract) === lower(e.contract));
    } else if (e.kind === "policy_payment") {
      request = requests.find((r) => lower(r.bound_tx_hash) === lower(e.tx_hash));
    }
    let invoice = request ? invoices.find((i) => i.request_id === request!.id) : undefined;
    if (!invoice && !request && e.kind === "policy_payment" && e.memo_text) {
      // An invoice with no request is settled only by a policy payment
      // carrying its reference, from its payer, to its recipient, in its
      // token, for its amount: the SDK's `verifyPayment` rule.
      invoice = invoices.find((i) =>
        !i.request_id && i.reference === lower(e.memo_text) &&
        lower(i.recipient) === lower(e.to_address) && lower(i.payer) === lower(e.from_address) &&
        lower(i.token) === lower(e.token) && String(i.amount) === String(e.amount)
      );
    }
    return { requestId: request?.id ?? null, invoiceId: invoice?.id ?? null };
  });
}

/// The links for a batch of events, in the same order. Two or three reads
/// for the batch, whatever its size.
export async function linksFor(db: SupabaseClient, events: Linkable[]): Promise<Links[]> {
  if (!events.length) return [];
  const scheduleIds = [...new Set(events.filter((e) => e.kind === "run").map((e) => String(e.ref_id)))];
  const txs = [...new Set(events.filter((e) => e.kind === "policy_payment").map((e) => lower(e.tx_hash)))];
  const memos = [...new Set(events.filter((e) => e.kind === "policy_payment" && e.memo_text && /^[0-9a-f]{32}$/i.test(e.memo_text))
    .map((e) => lower(e.memo_text)))];

  const cols = "id, bound_contract, bound_schedule_id::text, bound_tx_hash";
  const [bySchedule, byTx] = await Promise.all([
    scheduleIds.length
      ? db.from("payment_requests").select(cols).in("bound_schedule_id", scheduleIds)
      : Promise.resolve({ data: [], error: null }),
    txs.length ? db.from("payment_requests").select(cols).in("bound_tx_hash", txs) : Promise.resolve({ data: [], error: null }),
  ]);
  if (bySchedule.error) throw new Error(`payment_requests: ${bySchedule.error.message}`);
  if (byTx.error) throw new Error(`payment_requests: ${byTx.error.message}`);
  const requests = [...(bySchedule.data ?? []), ...(byTx.data ?? [])] as unknown as RequestRow[];

  const icols = "id, reference, request_id, payer, recipient, token, amount::text";
  const requestIds = [...new Set(requests.map((r) => r.id))];
  const [byRequest, byReference] = await Promise.all([
    requestIds.length ? db.from("payment_invoices").select(icols).in("request_id", requestIds) : Promise.resolve({ data: [], error: null }),
    memos.length ? db.from("payment_invoices").select(icols).in("reference", memos) : Promise.resolve({ data: [], error: null }),
  ]);
  if (byRequest.error) throw new Error(`payment_invoices: ${byRequest.error.message}`);
  if (byReference.error) throw new Error(`payment_invoices: ${byReference.error.message}`);
  const invoices = [...(byRequest.data ?? []), ...(byReference.data ?? [])] as unknown as InvoiceRow[];

  return match(events, requests, invoices);
}
