/// Naira into a Nigerian bank account, through Paycrest. One-off payouts.
///
/// Called by the Next route handler (`/api/naira`) with the sender's JWT; the
/// Paycrest API key never reaches the browser. Ops:
///
///   banks    Nigerian banks Paycrest pays into (cached 6h)
///   verify   the name the bank holds for an account number       (metered)
///   quote    today's rate for an amount, before anything is created
///   create   a Paycrest order, refunds to the sender's wallet     (metered)
///   submit   the sender's deposit transaction, as their wallet reported it
///   status   one payout, refreshed from Paycrest while it is open
///
/// Nothing here moves money. `create` returns a deposit address and an exact
/// amount; the sender's own wallet sends it, and Paycrest pays the bank. The
/// address is the order's alone and lapses at `validUntil`; a deposit that
/// can't be filled, or lands late, is refunded to the sender's wallet.
///
/// Off unless `NAIRA_PAYOUTS_ENABLED=1`, the backend twin of the web app's
/// `NEXT_PUBLIC_ENABLE_NAIRA_PAYOUTS`: hiding a screen is not refusing an
/// order.
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  amountProblem,
  FINAL,
  type Institution,
  isStatus,
  maskAccount,
  orderPatch,
  paycrest,
  PaycrestError,
  type PaycrestOrder,
  PAYCREST_NETWORK,
  payoutToken,
  toUnits,
} from "../_shared/paycrest.ts";

const ENABLED = Deno.env.get("NAIRA_PAYOUTS_ENABLED") === "1";
const API_KEY = Deno.env.get("PAYCREST_API_KEY") ?? "";
/// Remesso's cut, as a percentage of the amount (Paycrest's `senderFeePercent`),
/// paid by Paycrest to `NAIRA_PAYOUT_FEE_ADDRESS` (V5's treasury is the natural
/// one). Zero unless both are set.
const FEE_PERCENT = Number(Deno.env.get("NAIRA_PAYOUT_FEE_PERCENT") ?? 0);
const FEE_ADDRESS = (Deno.env.get("NAIRA_PAYOUT_FEE_ADDRESS") ?? "").trim();

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const CORS = {
  "Access-Control-Allow-Origin": Deno.env.get("WEB_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const COLUMNS =
  "id, paycrest_order_id, token_address, token_symbol, amount, amount_to_transfer, rate, sender_fee, transaction_fee, " +
  "bank_code, bank_name, account_masked, account_name, receive_address, valid_until, status, failure_reason, " +
  "deposit_tx_hash, settle_tx_hash, payment_reference, created_at, updated_at";

let banksCache: { at: number; banks: { code: string; name: string }[] } | null = null;

type Body = {
  op?: string;
  bankCode?: string;
  accountNumber?: string;
  accountName?: string;
  token?: string;
  amount?: string;
  wallet?: string;
  id?: string;
  txHash?: string;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!ENABLED) return json({ error: "Bank payouts aren't available yet." }, 403);
  if (!API_KEY) {
    console.error("naira-payout: PAYCREST_API_KEY is unset");
    return json({ error: "bank payouts are not configured" }, 503);
  }

  // The sender's own client, so the meter's auth.uid() is theirs.
  const asUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: { user }, error: authErr } = await asUser.auth.getUser();
  if (authErr || !user) return json({ error: "unauthenticated" }, 401);

  let body: Body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  try {
    switch (body.op) {
      case "banks":
        return json({ data: await banks() });

      case "verify": {
        const problem = accountProblem(body);
        if (problem) return json({ error: problem }, 400);
        const meter = await asUser.rpc("note_naira_payout_call", { p_kind: "verify" });
        if (meter.error) return meterRefusal(meter.error);
        return json({ data: await verifyAccount(body.bankCode!, body.accountNumber!) });
      }

      case "quote": {
        const token = payoutToken(body.token);
        if (!token) return json({ error: "choose USDT, USDC or cNGN" }, 400);
        const amount = (body.amount ?? "").trim();
        const problem = amountProblem(token, amount);
        if (problem) return json({ error: problem }, 400);
        const r = await paycrest<{ sell?: { rate?: string } }>(
          `/rates/${PAYCREST_NETWORK}/${token.paycrest.toLowerCase()}/${encodeURIComponent(amount)}/ngn?side=sell`,
        );
        const rate = r?.sell?.rate;
        if (!rate || !(Number(rate) > 0)) return json({ error: "No rate right now. Try again in a minute." }, 503);
        return json({ data: { rate, naira: (Number(amount) * Number(rate)).toFixed(2) } });
      }

      case "create":
        return await create(asUser, user.id, body);

      case "submit": {
        if (!/^0x[0-9a-fA-F]{64}$/.test(body.txHash ?? "")) return json({ error: "bad transaction hash" }, 400);
        const sender = await senderOf(user.id);
        if (!sender) return json({ error: "connect a wallet first" }, 400);
        const { data, error } = await db
          .from("naira_payouts")
          .update({ deposit_tx_hash: body.txHash, updated_at: new Date().toISOString() })
          .eq("id", body.id ?? "")
          .eq("sender_id", sender.id)
          .is("deposit_tx_hash", null)
          .select(COLUMNS)
          .maybeSingle();
        if (error) throw new Error(error.message);
        if (!data) return json({ error: "payout not found, or already recorded" }, 404);
        return json({ data });
      }

      case "status": {
        const sender = await senderOf(user.id);
        if (!sender) return json({ error: "connect a wallet first" }, 400);
        const { data: row, error } = await db
          .from("naira_payouts")
          .select(COLUMNS)
          .eq("id", body.id ?? "")
          .eq("sender_id", sender.id)
          .maybeSingle();
        if (error) throw new Error(error.message);
        if (!row) return json({ error: "payout not found" }, 404);
        return json({ data: await refresh(row as unknown as Row) });
      }

      default:
        return json({ error: `unknown op: ${body.op}` }, 400);
    }
  } catch (e) {
    if (e instanceof PaycrestError) {
      // A 403 is our KYB or key, not the sender's doing. Say so in the logs and
      // give the sender something that isn't a raw upstream string.
      if (e.status === 401 || e.status === 403) {
        console.error("naira-payout: Paycrest refused our key", e.status, e.field, e.message);
        return json({ error: "Bank payouts are unavailable right now." }, 503);
      }
      if (e.status === 503) return json({ error: "No payout provider is available right now. Try again shortly." }, 503);
      return json({ error: e.message, field: e.field }, 400);
    }
    console.error("naira-payout failed", e);
    return json({ error: "something went wrong" }, 500);
  }
});

async function senderOf(authUserId: string) {
  const { data } = await db
    .from("senders")
    .select("id, wallet_address")
    .eq("auth_user_id", authUserId)
    .maybeSingle();
  return data as { id: string; wallet_address: string } | null;
}

async function banks() {
  if (banksCache && Date.now() - banksCache.at < 6 * 3600_000) return banksCache.banks;
  const list = await paycrest<Institution[]>("/institutions/NGN");
  const out = (list ?? [])
    .filter((b) => b.available !== false && b.code && b.name)
    .map((b) => ({ code: b.code, name: b.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  banksCache = { at: Date.now(), banks: out };
  return out;
}

function accountProblem(b: Body): string | null {
  if (!b.bankCode || !/^[A-Z0-9]{4,16}$/.test(b.bankCode)) return "choose a bank";
  if (!/^[0-9]{10}$/.test(b.accountNumber ?? "")) return "Nigerian account numbers are exactly 10 digits";
  return null;
}

/// The bank's name for the account, or `null` when the provider confirms the
/// account exists but can't say whose it is (Paycrest answers "OK"). Then the
/// sender types the name, and the screen says it wasn't confirmed.
async function verifyAccount(bankCode: string, accountNumber: string): Promise<{ accountName: string | null }> {
  const name = await paycrest<string>("/verify-account", {
    apiKey: API_KEY,
    method: "POST",
    body: { institution: bankCode, accountIdentifier: accountNumber },
  });
  const s = typeof name === "string" ? name.trim() : "";
  return { accountName: s && s.toUpperCase() !== "OK" ? s : null };
}

// deno-lint-ignore no-explicit-any
async function create(asUser: any, authUserId: string, b: Body) {
  const token = payoutToken(b.token);
  if (!token) return json({ error: "choose USDT, USDC or cNGN" }, 400);
  const amount = (b.amount ?? "").trim();
  const amountErr = amountProblem(token, amount);
  if (amountErr) return json({ error: amountErr }, 400);
  const accountErr = accountProblem(b);
  if (accountErr) return json({ error: accountErr }, 400);

  // Refunds go to the wallet on the sender row, which must be the wallet about
  // to pay: an order refunding somewhere else would strand a failed payout.
  const sender = await senderOf(authUserId);
  if (!sender) return json({ error: "connect a wallet first" }, 400);
  const wallet = (b.wallet ?? "").toLowerCase();
  if (wallet !== sender.wallet_address.toLowerCase()) {
    return json({ error: "Reconnect your wallet and try again." }, 409);
  }

  const meter = await asUser.rpc("note_naira_payout_call", { p_kind: "order" });
  if (meter.error) return meterRefusal(meter.error);

  // The name is checked again here, never taken from the browser when the
  // bank can give it: the name is what the sender approves the payout by.
  const verified = await verifyAccount(b.bankCode!, b.accountNumber!);
  const typed = (b.accountName ?? "").trim().replace(/\s+/g, " ");
  const accountName = verified.accountName ?? typed;
  if (!accountName || accountName.length > 100) {
    return json({ error: "Enter the account holder's name.", field: "accountName" }, 400);
  }
  const bank = (await banks()).find((x) => x.code === b.bankCode);
  if (!bank) return json({ error: "choose a bank" }, 400);

  // Our row first: an order we asked for is never one we have no record of.
  const { data: row, error: insErr } = await db
    .from("naira_payouts")
    .insert({
      sender_id: sender.id,
      token_address: token.address,
      token_symbol: token.symbol,
      amount,
      bank_code: bank.code,
      bank_name: bank.name,
      account_masked: maskAccount(b.accountNumber!),
      account_name: accountName,
      refund_address: wallet,
    })
    .select("id")
    .single();
  if (insErr) throw new Error(insErr.message);

  let order: PaycrestOrder;
  try {
    order = await paycrest<PaycrestOrder>("/sender/orders", {
      apiKey: API_KEY,
      method: "POST",
      body: {
        amount,
        reference: row.id,
        ...(FEE_PERCENT > 0 && /^0x[a-fA-F0-9]{40}$/.test(FEE_ADDRESS)
          ? { senderFeePercent: FEE_PERCENT, senderFeeAddress: FEE_ADDRESS }
          : {}),
        source: { type: "crypto", currency: token.paycrest, network: PAYCREST_NETWORK, refundAddress: wallet },
        destination: {
          type: "fiat",
          currency: "NGN",
          recipient: {
            institution: bank.code,
            accountIdentifier: b.accountNumber,
            accountName,
            memo: "Remesso",
          },
        },
      },
    });
  } catch (e) {
    await db.from("naira_payouts").update({
      status: "create_failed",
      failure_reason: (e as Error).message.slice(0, 500),
      updated_at: new Date().toISOString(),
    }).eq("id", row.id);
    throw e;
  }

  // What Paycrest asks the wallet to send is checked before it is shown. A
  // deposit address on another chain or token, or a total far above the
  // amount, is a bug somewhere, and the sender would sign it.
  const pa = order.providerAccount;
  const problem = !pa
    ? "no deposit address"
    : pa.network?.toLowerCase() !== PAYCREST_NETWORK
    ? `deposit network ${pa.network}`
    : !/^0x[a-fA-F0-9]{40}$/.test(pa.receiveAddress ?? "")
    ? "deposit address is not a Celo address"
    : !(Number(order.rate) > 0)
    ? "no rate"
    : sendTooHigh(amount, pa.amountToTransfer, token.decimals, token.unitsPerUsd)
    ? `deposit ${pa.amountToTransfer} for ${amount}`
    : null;
  if (problem) {
    console.error("naira-payout: refusing Paycrest order", order.id, problem);
    await db.from("naira_payouts").update({
      paycrest_order_id: order.id,
      status: "create_failed",
      failure_reason: `refused: ${problem}`,
      updated_at: new Date().toISOString(),
    }).eq("id", row.id);
    return json({ error: "The payout provider sent back an order we couldn't check. Nothing was sent." }, 502);
  }

  const { data: saved, error: upErr } = await db
    .from("naira_payouts")
    .update({
      paycrest_order_id: order.id,
      amount_to_transfer: pa!.amountToTransfer,
      rate: order.rate,
      sender_fee: order.senderFee ?? null,
      transaction_fee: order.transactionFee ?? null,
      receive_address: pa!.receiveAddress,
      valid_until: pa!.validUntil,
      status: isStatus(order.status) ? order.status : "initiated",
      updated_at: new Date().toISOString(),
    })
    .eq("id", row.id)
    .select(COLUMNS)
    .single();
  if (upErr) throw new Error(upErr.message);

  return json({ data: { ...(saved as unknown as Row), units: toUnits(pa!.amountToTransfer, token.decimals).toString() } });
}

/// Fees on top of the amount: Paycrest's network fee (0.02 USDT, 28 cNGN when
/// checked) plus any sender fee. More than 5% and a dollar's worth over is not
/// a fee.
function sendTooHigh(amount: string, toSend: string, decimals: number, unitsPerUsd: number): boolean {
  try {
    const a = toUnits(amount, decimals);
    const s = toUnits(toSend, decimals);
    return s < a || s > (a * 105n) / 100n + BigInt(unitsPerUsd) * 10n ** BigInt(decimals);
  } catch {
    return true;
  }
}

type Row = { id: string; paycrest_order_id: string | null; status: string; [k: string]: unknown };

/// Ask Paycrest about an open order. A final row is answered from the table.
async function refresh(row: Row): Promise<Row> {
  if (!row.paycrest_order_id || !isStatus(row.status) || FINAL.has(row.status)) return row;
  let order: PaycrestOrder;
  try {
    order = await paycrest<PaycrestOrder>(`/sender/orders/${row.paycrest_order_id}`, { apiKey: API_KEY });
  } catch (e) {
    console.warn("naira-payout: status check failed", row.paycrest_order_id, (e as Error).message);
    return row;
  }
  const { data } = await db
    .from("naira_payouts")
    .update(orderPatch(row.status, order))
    .eq("id", row.id)
    .select(COLUMNS)
    .single();
  return (data as Row | null) ?? row;
}

function meterRefusal(e: { message?: string; code?: string }) {
  if (e.code === "P0001") return json({ error: "You've reached today's limit. Try again tomorrow." }, 429);
  console.error("naira-payout: meter failed", e);
  return json({ error: "something went wrong" }, 500);
}

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
