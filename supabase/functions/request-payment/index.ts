/// "Please pay me." The one endpoint an agent that wants to RECEIVE needs.
///
/// Everything else here is about paying: an agent pays for a rate, pays to
/// pull a transfer forward, pays another agent. An agent that wants to be paid
/// had no move at all — its operator had to read a 42-character address to a
/// human who typed it into a phone, which is the worst possible way to move
/// the one value where a single wrong character loses the money.
///
/// So: POST an address and the terms you would like, get back a link. The
/// request appears in the payer's app, and the link opens the create form with
/// the fields already filled.
///
/// What this CANNOT do, which is the entire design:
///   - it cannot create a schedule
///   - it cannot approve an allowance or move a token
///   - it cannot tell the payer anything the payer must believe
///
/// It writes a row that prefills a form. The sender reads it, edits whatever
/// they like, and signs in their own wallet — and from that moment the
/// contract is the authority, as it is for every other payment.
///
/// Free, and unauthenticated. A fee here would be a toll on asking to be paid,
/// which is the wrong place to put one: the money is on the paying side.
/// `verify_jwt = false` for the same reason as the other agent endpoints —
/// callers have no Supabase JWT and should need no account.
///
/// The payer can answer too: `action: "decline"` with their own EIP-712
/// signature turns a request down for everyone (see `_shared/request-decline.ts`).
/// Hiding one in the app is per session and changes nothing here.
///
/// Speed (2026-12-11): a schedule that answers a request (`answer`), or that an
/// integrator reports after creating it (`notify`), is mirrored at once and
/// the executor woken, so a payment due now is sent within seconds. Before,
/// it waited for `sync-schedules`, up to five minutes (`_shared/adopt.ts`).
import { createClient } from "npm:@supabase/supabase-js@2";
import { getAddress, parseAbi } from "npm:viem@2";
import { publicClient } from "../_shared/celo.ts";
import { DIRECT_TOKENS } from "../_shared/config.ts";
import { ALLOWANCE, V5 } from "../_shared/deployments.ts";
import { answerWithSchedule } from "../_shared/request-binding.ts";
import { type Adopted, adoptWhenSeen, dueSoon, wakeExecutor } from "../_shared/adopt.ts";
import { CELO } from "../_shared/config.ts";
import { checkInvoice, verifyInvoice } from "../_shared/invoice.ts";
import {
  checkDecline,
  DECLINE_DOMAIN,
  DECLINE_TYPES,
  declineTypedData,
  MAX_DECLINE_TTL_SECS,
} from "../_shared/request-decline.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

/// Where the link points. The app, not this function.
const WEB = (Deno.env.get("WEB_ORIGIN") ?? "https://remesso.crackedstudios.xyz").replace(/\/+$/, "");

/// Cadences the form can actually display. A request for a rhythm the picker
/// does not offer would arrive as a form the sender cannot read or change.
/// How many live requests (pending, under 30 days old) one wallet may be shown
/// before we stop accepting more. Not rate limiting for its own sake: an inbox
/// somebody can fill with 500 rows is an inbox nobody opens, and the requests
/// that matter are lost among them. The cap protects the payer's attention,
/// which is the scarce thing here. `create_payment_request` applies it in the
/// same call as the insert, so requests sent together can't all get past it.
const MAX_PENDING_PER_PAYER = 10;

/// A policy on RemessoAgentAllowance, for checking an agent's decline.
const policyAbi = parseAbi([
  "function policy(uint256) view returns ((address owner, address agent, address token, uint64 expiresAt, bool allowlistOnly, bool revoked, uint128 perPayment, uint128 perDay, uint128 spentInWindow, uint64 windowStart))",
]);

const isAddress = (v: unknown): v is string => typeof v === "string" && /^0x[a-fA-F0-9]{40}$/.test(v);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  // Free description, like every other service here: an agent should be able
  // to learn how to ask without asking.
  if (req.method === "GET") {
    return json({
      name: "request-payment",
      description:
        "Ask to be paid once, or send an invoice. It appears in the payer's Remesso inbox (when named) and has a page " +
        "anyone with the link can pay from. Advisory: only the payer can pay it, in their own wallet.",
      method: "POST",
      input: {
        payer: "the wallet address you are asking (optional: without it, anyone with the link can pay)",
        to: "the address you want paid (required)",
        amount: "decimal, e.g. \"5\" (optional)",
        token: `one of ${DIRECT_TOKENS.map((t) => t.symbol).join(", ")} (optional)`,
        from: "who is asking, max 40 chars (optional)",
        note: "why, max 120 chars (optional)",
        kind: "request | invoice (optional, default request)",
        invoice: "with kind invoice (all optional): number (max 40), items [{ description, quantity, amount }] (max 20; " +
          "amount per unit, decimal), dueDate (YYYY-MM-DD), payerName (max 60). With items, `amount` must equal their total.",
      },
      returns: { id: "uuid", link: "the request's page, where anyone with it can pay", prefill: "the pay form, filled in" },
      oneOff: "Each request asks for one payment. Remesso makes no automated or recurring payments: the payer pays it themselves.",
      payment: { protocol: "none", note: "free — the money is on the paying side" },
      decline: {
        description:
          "The payer turns a request down for everyone by signing EIP-712 typed data " +
          "with the wallet the request was addressed to.",
        method: "POST",
        input: {
          action: "decline",
          id: "the request id",
          expiry: `unix seconds, in the future and at most ${MAX_DECLINE_TTL_SECS / 3600} hours ahead`,
          signature: "the payer's EIP-712 signature (ERC-1271 for a smart account)",
          agent: "optional: an agent signing for the payer, with a live RemessoAgentAllowance policy from them",
          policy_id: "optional, with agent: that policy's id",
        },
        typedData: {
          domain: DECLINE_DOMAIN,
          types: DECLINE_TYPES,
          primaryType: "PaymentRequestAction",
          message: { request: "<the request id>", action: "decline", expiry: "<unix seconds>" },
        },
      },
      list: {
        description: "With payer: the live requests addressed to a wallet (pending, under 30 days old). With to: the requests a " +
          "wallet made, paid or not (180 days). Each has a `reference` to put in a policy payment's memo.",
        method: "POST",
        input: { action: "list", payer: "the paying wallet", to: "or: the requesting wallet" },
      },
      status: {
        description:
          "Where a request stands (pending, accepted, accepted_with_changes, declined, expired) and its payments. " +
          "Accepted is not paid: only a payment with a transaction is, and that is what to check before releasing anything.",
        method: "POST",
        input: { action: "status", id: "the request id" },
      },
      answer: {
        description:
          "Report the V5 schedule that answers a request. It binds only if it is from the wallet asked, pays the address " +
          "that asked, was created after the request, and answers no other request. Changed terms read as accepted_with_changes. " +
          "A policy payment answers by carrying the request's reference in its memo instead.",
        method: "POST",
        input: { action: "answer", id: "the request id", schedule: "the on-chain schedule id", contract: `optional, default ${V5.address}` },
        returns: {
          payment: "sending (due now: the executor was woken and pays within seconds) | scheduled (due later) | not_runnable (with reason)",
        },
      },
      invoice: {
        description:
          "Register a signed remesso-sdk invoice, so the payment that settles it carries its id (invoiceId) in " +
          "payment events and webhooks. Only the recipient's signature is needed; registering twice is the same answer.",
        method: "POST",
        input: { action: "invoice", invoice: "the signed invoice: { version, domain, message, signature }" },
        returns: { invoiceId: "the invoice's EIP-712 hash", reference: "what a policy payment carries as its memo", requestId: "or null" },
      },
      notify: {
        description:
          "Report a V5 schedule you just created, so a payment due now is sent within seconds instead of at the next " +
          "five-minute scan. Call it right after createSchedule lands. Free, and safe to repeat: it reads the schedule " +
          "from the chain and can't change what the sender signed.",
        method: "POST",
        input: { action: "notify", schedule: "the on-chain schedule id" },
        returns: {
          payment: "sending | scheduled | completed | not_runnable (with reason)",
          note: "404 means this node hasn't seen the schedule yet: retry in a few seconds",
        },
      },
    });
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  if (body.action === "decline") return await decline(body);
  if (body.action === "list") return await list(body);
  if (body.action === "status") return await status(body);
  if (body.action === "answer") return await answer(body);
  if (body.action === "notify") return await notify(body);
  if (body.action === "invoice") return await registerInvoice(body);
  if (body.action != null && body.action !== "request") {
    return json({ error: "action must be list, status, answer, notify, invoice or decline, or left out to make a request" }, 400);
  }

  // The payer is optional since 2026-12-11: an invoice shared by link alone
  // can be paid from any wallet. Named, it reaches that wallet's inbox.
  const payer = body.payer == null || body.payer === "" ? null : String(body.payer);
  const to = String(body.to ?? "");
  // Both at once. Answering only about the first means a caller with two
  // typos learns about them one round trip at a time.
  const bad = [
    payer === null || isAddress(payer) ? null : "payer",
    isAddress(to) ? null : "to",
  ].filter(Boolean);
  if (bad.length) {
    return json({ error: `${bad.join(" and ")} must be a wallet address`, invalid: bad }, 400);
  }
  if (payer && payer.toLowerCase() === to.toLowerCase()) {
    return json({ error: "a request can't ask the same wallet to pay itself" }, 400);
  }

  // Remesso makes no automated payments (2026-12-11): a request asks for one
  // payment, which the payer makes themselves.
  if (body.every != null || (body.runs != null && Number(body.runs) !== 1)) {
    return json({ error: "requests are for one payment: Remesso no longer makes recurring payments" }, 400);
  }

  const amount = body.amount == null ? null : String(body.amount).trim();
  if (amount !== null && !/^\d{1,12}(\.\d{1,18})?$/.test(amount)) {
    return json({ error: "amount must be a positive decimal" }, 400);
  }

  const symbol = body.token == null ? null : String(body.token).trim().toUpperCase();
  const token = symbol ? DIRECT_TOKENS.find((t) => t.symbol.toUpperCase() === symbol) : undefined;
  if (symbol && !token) {
    return json({ error: `token must be one of ${DIRECT_TOKENS.map((t) => t.symbol).join(", ")}` }, 400);
  }

  const fromName = body.from == null ? null : String(body.from).trim().slice(0, 40) || null;
  const note = body.note == null ? null : String(body.note).trim().slice(0, 120) || null;

  // An invoice: a request with an invoice's details. Unsigned, so MiniPay
  // (which can't sign messages) can make one; its payment is what's on-chain.
  const kind = body.kind == null ? "request" : String(body.kind);
  if (kind !== "request" && kind !== "invoice") return json({ error: "kind must be request or invoice" }, 400);
  const inv = invoiceFields(body, kind === "invoice", token?.decimals ?? 18, amount);
  if ("error" in inv) return json({ error: inv.error }, 400);

  const { data, error } = await db
    .rpc("create_payment_request", {
      p_payer: payer,
      p_to: to,
      p_amount: amount,
      p_token_symbol: token?.symbol ?? null,
      p_from_name: fromName,
      p_note: note,
      p_max_live: MAX_PENDING_PER_PAYER,
      p_kind: kind,
      p_invoice_number: inv.number,
      p_items: inv.items,
      p_due_date: inv.dueDate,
      p_payer_name: inv.payerName,
    })
    .single<{ request_id: string | null; live: number }>();

  if (error || !data) {
    console.error("request-payment: insert failed", error?.message);
    return json({ error: "could not record the request" }, 500);
  }

  if (!data.request_id) {
    // 429, not 403: nothing is wrong with the request, there are simply too
    // many already waiting. Say which, so a caller can tell the difference
    // between "never" and "not yet".
    return json({
      error: "this wallet already has the maximum pending requests",
      pending: data.live,
      detail: "a request counts until the payer declines it or it is 30 days old",
    }, 429);
  }

  // The same link the app builds, returned so a caller can also send it
  // directly — by email, in a chat, however they already reach their payer.
  // A request that only exists inside our app is a request that waits for
  // somebody to open our app.
  const q = new URLSearchParams({ to });
  if (fromName) q.set("from", fromName);
  if (amount) q.set("amount", amount);
  if (token) q.set("token", token.symbol);
  if (note) q.set("note", note);
  // The request itself, as the app's inbox links it: the form reports the
  // schedule it creates against it, and `confirm-schedule` decides from the
  // chain whether it really answers it. Without it, a payer who pays from a
  // shared link leaves the request unanswered.
  q.set("req", data.request_id);

  return json({
    ok: true,
    id: data.request_id,
    // The request's own page: what it asks for, and a Pay button for whoever
    // opens it. `prefill` is the older pay form, filled in from the same terms.
    link: `${WEB}/r/${data.request_id}`,
    prefill: `${WEB}/pay?${q.toString()}`,
    status: "pending",
    detail: "the payer decides. Nothing is authorised until they sign.",
  }, 201);
});

/// The payer turns a request down, with a signature from the wallet it was
/// addressed to. The only way a request's status changes for everyone: the
/// app can't sign for a MiniPay payer, so its dismissal hides a request for
/// that session alone.
///
/// Checked in order of cost: the message's shape and expiry, then the row,
/// then the signature, which may need an `eth_call` for a smart account.
async function decline(body: Record<string, unknown>) {
  const c = checkDecline(body, Math.floor(Date.now() / 1000));
  if (!c.ok) return json({ error: c.error }, 400);
  const { id, expiry, signature } = c.decline;

  const { data: row, error } = await db
    .from("payment_requests")
    .select("id, payer_address, status")
    .eq("id", id.toLowerCase())
    .maybeSingle();
  if (error) return json({ error: "could not read the request" }, 500);
  if (!row) return json({ error: "no such request" }, 404);
  if (!row.payer_address) return json({ error: "this request names no payer, so there is nobody to decline it" }, 409);

  // The payer signs, or an agent the payer gave a live spending policy. An
  // agent holds a key where the person may not (MiniPay can't sign), and
  // declining is less than paying, which the payer already lets it do.
  let signer = getAddress(String(row.payer_address).toLowerCase());
  if (body.agent != null || body.policy_id != null) {
    const agent = String(body.agent ?? "");
    const policyId = String(body.policy_id ?? "");
    if (!isAddress(agent) || !/^\d{1,78}$/.test(policyId)) {
      return json({ error: "agent must be an address and policy_id a policy number" }, 400);
    }
    let p;
    try {
      p = await publicClient.readContract({ address: ALLOWANCE.address, abi: policyAbi, functionName: "policy", args: [BigInt(policyId)] });
    } catch (e) {
      console.error("request-payment: policy read failed", (e as Error).message);
      return json({ error: "could not read the policy" }, 502);
    }
    const live = !p.revoked && BigInt(Math.floor(Date.now() / 1000)) < p.expiresAt;
    if (!live || p.owner.toLowerCase() !== String(row.payer_address).toLowerCase() || p.agent.toLowerCase() !== agent.toLowerCase()) {
      return json({ error: "that policy doesn't let this agent act for the wallet the request was sent to" }, 401);
    }
    signer = getAddress(agent);
  }

  let valid: boolean;
  try {
    valid = await publicClient.verifyTypedData({ address: signer, ...declineTypedData(id, expiry), signature });
  } catch (e) {
    console.error("request-payment: decline signature check failed", (e as Error).message);
    return json({ error: "could not check the signature" }, 502);
  }
  if (!valid) return json({ error: "the signature is not from the wallet this request was sent to, or its agent" }, 401);

  // Declining twice is the same answer, not an error.
  if (row.status === "declined") return json({ ok: true, id: row.id, status: "declined" });
  if (row.status !== "pending") return json({ error: `this request is already ${row.status}` }, 409);

  const { error: upErr } = await db
    .from("payment_requests")
    .update({ status: "declined", responded_at: new Date().toISOString() })
    .eq("id", row.id)
    .eq("status", "pending");
  if (upErr) {
    console.error("request-payment: decline failed", upErr.message);
    return json({ error: "could not record the decline" }, 500);
  }
  return json({ ok: true, id: row.id, status: "declined" });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE_MS = 30 * 86_400_000;

/// The live requests addressed to a wallet: pending and under 30 days old,
/// the same definition the inbox and the cap use. Public, like the inbox:
/// they are invoices addressed to that wallet.
async function list(body: Record<string, unknown>) {
  const payer = body.payer == null ? null : String(body.payer);
  const to = body.to == null ? null : String(body.to);
  if (payer !== null ? !isAddress(payer) : !(to !== null && isAddress(to))) {
    return json({ error: "payer (requests to pay) or to (requests made) must be a 0x address" }, 400);
  }
  const cols = "id, reference, payer_address, to_address, amount, token_symbol, interval_seconds, max_runs, from_name, note, status, " +
    "created_at, kind, invoice_number, due_date, payer_name, bound_schedule_id::text, bound_tx_hash";
  // A payer sees what is still open; a requester sees everything they asked
  // for in the last 180 days, paid or not.
  const q = payer !== null
    ? db.from("payment_requests").select(cols).ilike("payer_address", payer).eq("status", "pending")
      .gt("created_at", new Date(Date.now() - LIVE_MS).toISOString())
    : db.from("payment_requests").select(cols).ilike("to_address", to!)
      .gt("created_at", new Date(Date.now() - 180 * 86_400_000).toISOString());
  const { data, error } = await q.order("created_at", { ascending: false }).limit(payer !== null ? 20 : 50);
  if (error) return json({ error: "could not read requests" }, 500);
  return json({
    requests: ((data ?? []) as unknown as Record<string, string | number | null>[]).map((r) => ({
      id: r.id,
      reference: r.reference,
      kind: r.kind,
      payer: r.payer_address,
      to: r.to_address,
      amount: r.amount,
      token: r.token_symbol,
      intervalSeconds: r.interval_seconds,
      runs: r.max_runs,
      from: r.from_name,
      note: r.note,
      status: r.status,
      // Answered by a payment (or a schedule that will be paid): `status` says how.
      answered: Boolean(r.bound_schedule_id || r.bound_tx_hash),
      invoiceNumber: r.invoice_number,
      dueDate: r.due_date,
      payerName: r.payer_name,
      createdAt: r.created_at,
    })),
  });
}

/// Where a request stands, and its payments: accepted is not paid. A
/// payment is `paid` only with a transaction from `payment_events`, which the
/// requester can check on-chain before releasing anything.
async function status(body: Record<string, unknown>) {
  const id = String(body.id ?? "");
  if (!UUID.test(id)) return json({ error: "id must be a payment request id" }, 400);
  const { data: r, error } = await db
    .from("payment_requests")
    .select(
      "id, reference, payer_address, to_address, amount, token_symbol, interval_seconds, max_runs, status, created_at, " +
        "bound_contract, bound_schedule_id::text, bound_tx_hash, signed_terms, " +
        "from_name, note, kind, invoice_number, items, due_date, payer_name",
    )
    .eq("id", id.toLowerCase())
    .maybeSingle();
  if (error) return json({ error: "could not read the request" }, 500);
  if (!r) return json({ error: "no such request" }, 404);
  const row = r as unknown as Record<string, string | number | null | Record<string, unknown>>;

  const expired = row.status === "pending" && Date.parse(String(row.created_at)) < Date.now() - LIVE_MS;
  let payment = null;
  if (row.bound_schedule_id) {
    const { data: runs } = await db
      .from("payment_events")
      .select("tx_hash, amount::text, final, block_time")
      .eq("kind", "run")
      .eq("contract", row.bound_contract)
      .eq("ref_id", row.bound_schedule_id)
      .eq("removed", false)
      .order("seq");
    const txs = ((runs ?? []) as unknown as Record<string, unknown>[]).map((e) => ({
      txHash: e.tx_hash,
      amount: e.amount,
      final: e.final,
      blockTime: e.block_time,
    }));
    let state = txs.length ? "paid" : "scheduled";
    let reason: string | null = null;
    if (!txs.length) {
      // Nothing paid yet: the backend's own last attempt says whether it is
      // waiting for its date or failing. "Not due" is waiting.
      const attempt = await lastAttempt(String(row.bound_contract), String(row.bound_schedule_id));
      if (attempt && (attempt.status === "failed" || attempt.status === "skipped") && !/not due/i.test(attempt.failure_reason ?? "")) {
        state = "failed";
        reason = attempt.failure_reason;
      }
    }
    payment = { state, schedule: { contract: row.bound_contract, id: row.bound_schedule_id }, txs, reason };
  } else if (row.bound_tx_hash) {
    const { data: ev } = await db
      .from("payment_events")
      .select("tx_hash, amount::text, final, block_time")
      .eq("kind", "policy_payment")
      .eq("tx_hash", row.bound_tx_hash)
      .eq("removed", false)
      .maybeSingle();
    const e = ev as unknown as Record<string, unknown> | null;
    payment = {
      state: e ? "paid" : "scheduled",
      schedule: null,
      txs: e ? [{ txHash: e.tx_hash, amount: e.amount, final: e.final, blockTime: e.block_time }] : [],
      reason: null,
    };
  }

  const { data: inv } = await db.from("payment_invoices").select("id").eq("request_id", String(row.id)).maybeSingle();

  return json({
    id: row.id,
    reference: row.reference,
    invoiceId: inv?.id ?? null,
    status: expired ? "expired" : row.status,
    kind: row.kind ?? "request",
    // Who was asked: a paying agent checks this is its own human's wallet.
    // Null for a request shared by link, which any wallet may pay.
    payer: row.payer_address ? String(row.payer_address).toLowerCase() : null,
    from: row.from_name ?? null,
    note: row.note ?? null,
    createdAt: row.created_at,
    invoice: row.kind === "invoice"
      ? { number: row.invoice_number ?? null, items: row.items ?? null, dueDate: row.due_date ?? null, payerName: row.payer_name ?? null }
      : null,
    requested: {
      to: row.to_address,
      amount: row.amount,
      token: row.token_symbol,
      intervalSeconds: row.interval_seconds,
      runs: row.max_runs,
    },
    signed: row.signed_terms ?? null,
    payment,
  });
}

/// The latest attempt the executor made at a schedule, from the `runs` table.
async function lastAttempt(contract: string, onchainId: string) {
  const { data: s } = await db
    .from("schedules")
    .select("id")
    .eq("onchain_id", onchainId)
    .ilike("executor_address", contract)
    .maybeSingle();
  if (!s) return null;
  const { data } = await db
    .from("runs")
    .select("status, failure_reason")
    .eq("schedule_id", s.id)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data as { status: string; failure_reason: string | null } | null;
}

/// Bind a V5 schedule to a request: the payer's app or agent reporting what
/// answered it. The evidence rules are in `_shared/request-binding.ts`.
async function answer(body: Record<string, unknown>) {
  const id = String(body.id ?? "");
  if (!UUID.test(id)) return json({ error: "id must be a payment request id" }, 400);
  const schedule = String(body.schedule ?? "");
  if (!/^\d{1,78}$/.test(schedule)) return json({ error: "schedule must be an on-chain schedule id" }, 400);
  const contract = body.contract == null ? V5.address : String(body.contract).toLowerCase();
  if (!isAddress(contract)) return json({ error: "contract must be a 0x address" }, 400);
  try {
    const r = await answerWithSchedule(db, id, contract, schedule);
    if (!r.ok) return json({ error: r.reason }, r.code);
    // The schedule answering is the one to pay, so mirror it and wake the
    // executor now. Only the executor's own contract can be run from here.
    const payment = contract.toLowerCase() === CELO.executor.toLowerCase()
      ? await sendSoon(BigInt(schedule), `answer ${id}`)
      : null;
    return json({ ok: true, id, status: r.status, signed: r.terms, ...(payment ?? {}) });
  } catch (e) {
    console.error("request-payment: answer failed", (e as Error).message);
    return json({ error: "could not record the answer" }, 500);
  }
}

/// Record a signed invoice, so payments that settle it can name it. The
/// recipient's signature is the authority: nobody else can attach an invoice
/// to their request or their payments. With a request, the request must be
/// the recipient's and ask for exactly the invoice's terms, once.
async function registerInvoice(body: Record<string, unknown>) {
  const c = checkInvoice(body.invoice);
  if (!c.ok) return json({ error: c.error }, 400);
  const inv = c.invoice;
  if (!(await verifyInvoice(c))) return json({ error: "the invoice signature does not belong to its recipient" }, 401);

  if (inv.requestId) {
    const { data: r, error } = await db
      .from("payment_requests")
      .select("id, payer_address, to_address, amount, token_symbol, interval_seconds, max_runs")
      .eq("id", inv.requestId)
      .maybeSingle();
    if (error) return json({ error: "could not read the request" }, 500);
    if (!r) return json({ error: "the invoice names a request that doesn't exist" }, 404);
    const token = DIRECT_TOKENS.find((t) => t.symbol === r.token_symbol);
    const units = token && r.amount ? decimalUnits(String(r.amount), token.decimals) : null;
    const same = r.to_address.toLowerCase() === inv.recipient && r.payer_address.toLowerCase() === inv.payer &&
      token?.address.toLowerCase() === inv.token && units === inv.amount &&
      r.interval_seconds == null && (r.max_runs == null || r.max_runs === 1);
    if (!same) return json({ error: "the request differs from the invoice's payer, recipient, token, amount or one-off terms" }, 409);
  }

  const row = {
    id: inv.id,
    request_id: inv.requestId,
    issuer: inv.issuer,
    payer: inv.payer,
    recipient: inv.recipient,
    token: inv.token,
    amount: inv.amount,
    issued_at: new Date(inv.issuedAt * 1000).toISOString(),
    expires_at: new Date(inv.expiresAt * 1000).toISOString(),
  };
  const { error } = await db.from("payment_invoices").insert(row);
  if (error && error.code !== "23505") {
    console.error("request-payment: invoice insert failed", error.message);
    return json({ error: "could not record the invoice" }, 500);
  }
  if (error) {
    // Already there: the same invoice is the same answer; another invoice
    // for the same request is a conflict.
    const { data: existing } = await db.from("payment_invoices").select("id").eq("id", inv.id).maybeSingle();
    if (!existing) return json({ error: "another invoice is already registered for this request" }, 409);
  }
  return json({ ok: true, invoiceId: inv.id, reference: inv.reference, requestId: inv.requestId }, error ? 200 : 201);
}

/// "1.5" in base units of a token with `decimals`, or null if it has more.
function decimalUnits(amount: string, decimals: number): string | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) return null;
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > decimals) return null;
  return (BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
}

type Item = { description: string; quantity: number; amount: string };

/// An invoice's details, checked. With items, the request's amount must be
/// their total, so the invoice a payer reads is the amount they're asked for.
function invoiceFields(
  body: Record<string, unknown>,
  isInvoice: boolean,
  decimals: number,
  amount: string | null,
): { number: string | null; items: Item[] | null; dueDate: string | null; payerName: string | null } | { error: string } {
  const raw = (body.invoice ?? {}) as Record<string, unknown>;
  if (!isInvoice) {
    if (body.invoice != null) return { error: "invoice details need kind: invoice" };
    return { number: null, items: null, dueDate: null, payerName: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "invoice must be an object" };
  const number = raw.number == null ? null : String(raw.number).trim().slice(0, 40) || null;
  const payerName = raw.payerName == null ? null : String(raw.payerName).trim().slice(0, 60) || null;
  let dueDate: string | null = null;
  if (raw.dueDate != null && raw.dueDate !== "") {
    dueDate = String(raw.dueDate);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(dueDate))) return { error: "invoice dueDate must be YYYY-MM-DD" };
  }
  let items: Item[] | null = null;
  if (raw.items != null) {
    if (!Array.isArray(raw.items) || raw.items.length > 20) return { error: "invoice items must be a list of at most 20" };
    items = [];
    let total = 0n;
    for (const it of raw.items as Record<string, unknown>[]) {
      const description = String(it?.description ?? "").trim().slice(0, 80);
      const quantity = Number(it?.quantity ?? 1);
      const each = String(it?.amount ?? "").trim();
      if (!description) return { error: "each invoice item needs a description" };
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) return { error: "an item's quantity must be a whole number from 1" };
      const units = decimalUnits(each, decimals);
      if (units === null || BigInt(units) === 0n) return { error: `an item's amount must be a positive decimal with at most ${decimals} places` };
      total += BigInt(units) * BigInt(quantity);
      items.push({ description, quantity, amount: each });
    }
    if (items.length) {
      const asked = amount ? decimalUnits(amount, decimals) : null;
      if (asked === null || BigInt(asked) !== total) return { error: "amount must equal the total of the invoice items" };
    } else {
      items = null;
    }
  }
  return { number, items, dueDate, payerName };
}

/// An integrator reporting a schedule it just created. Nothing here is taken
/// on trust: the schedule is read from the chain, and a row only lets the
/// executor find what the contract will run anyway. Unauthenticated, and needs
/// no limit beyond that: each newly adopted schedule took an on-chain
/// `createSchedule` to make, and a known one costs one indexed read.
async function notify(body: Record<string, unknown>) {
  const schedule = String(body.schedule ?? "");
  if (!/^\d{1,78}$/.test(schedule) || BigInt(schedule) === 0n) return json({ error: "schedule must be an on-chain schedule id" }, 400);
  if (body.contract != null && String(body.contract).toLowerCase() !== CELO.executor.toLowerCase()) {
    return json({ error: `only schedules on ${CELO.executor} are run by Remesso's executor` }, 400);
  }
  const r = await sendSoon(BigInt(schedule), `notify #${schedule}`);
  if (r.payment === "unseen") {
    return json({ error: "this node hasn't seen that schedule yet: retry in a few seconds", schedule }, 404);
  }
  if (r.payment === "error") return json({ error: "could not read the schedule", schedule }, 502);
  return json({ ok: true, schedule, ...r });
}

/// Mirror a schedule now and, if it is due, wake the executor so it is paid
/// within seconds. What the caller is told: `sending` (due now), `scheduled`
/// (mirrored, due later, or already known and waiting), `completed` (every
/// payment made), or `not_runnable`.
async function sendSoon(id: bigint, why: string): Promise<{ payment: string; reason?: string; nextRunAt?: string }> {
  const a: Adopted = await adoptWhenSeen(db, id);
  if (a.unseen) return { payment: "unseen" };
  if (a.error) return { payment: "error" };
  if (a.skipped) return { payment: "not_runnable", reason: a.skipped };
  if (a.known) {
    // Mirrored already (the app's confirm, an earlier notify, index-events).
    // Wake anyway when it is due and unpaid: an answer that arrives first is
    // the moment the payer is waiting for it.
    const { data } = await db
      .from("schedules")
      .select("next_run_at, status")
      .ilike("executor_address", CELO.executor)
      .eq("onchain_id", String(id))
      .maybeSingle();
    const due = data?.status === "active" && data.next_run_at && Date.parse(data.next_run_at) <= Date.now() + 60_000;
    if (due) {
      await wakeExecutor(db, why);
      return { payment: "sending" };
    }
    if (data?.status === "active") return { payment: "scheduled" };
    if (data?.status === "completed") return { payment: "completed" };
    return { payment: "not_runnable", reason: `schedule is ${data?.status ?? "unknown"}` };
  }
  if (dueSoon(a)) {
    await wakeExecutor(db, why);
    return { payment: "sending" };
  }
  return { payment: "scheduled", nextRunAt: a.nextRunAt };
}

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b, null, 2), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
