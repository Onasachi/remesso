/// One payment, made by its payer, now. Every payment in the app since
/// 2026-12-11, when MiniPay declined the listing over automated payments.
///
/// Nothing runs on a timer. The payer signs, in their own wallet:
///   1. an approval, only when the allowance is short. It is set to their
///      balance (at least this payment), so the next payments need none: the
///      contract can only move it for a schedule the payer signed, and each
///      schedule here pays once;
///   2. `createSchedule` for exactly one payment, expiring in a day, naming
///      themselves as its trigger with one early send;
///   3. `runNow`, which pays it at once.
/// The contract keeps doing what it did for schedules: the fee, the receipt
/// (`RunExecuted`) and the request binding. The SDK's wallet-funded payments
/// (`remesso-sdk` `remittances.send`) are made the same way.
import { parseEventLogs, type Hex } from "viem";
import { readContract, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { erc20Abi, executorAbi, PayoutType } from "./abi";
import { EXECUTOR_ADDRESS, type TokenInfo } from "./config";
import { ensureSender, functionError, supabase } from "./supabase";
import { ensureCelo, txOverrides } from "./tx";
import { wagmiConfig } from "./wagmi";
import { markJustPaid } from "./hooks";

const ZERO = "0x0000000000000000000000000000000000000000" as const;
/// The schedule's interval: unused for one payment, but V5 wants one. An
/// hour, as the SDK uses, so `firstRunAt` an interval out makes `runNow` the
/// early send the payer granted themselves.
const INTERVAL = 3600n;
/// How long the payment may wait to be run: a day. Never run, it lapses.
const LIFETIME = 86_400n;

export type PayPhase = "Preparing" | "Approve" | "Sign" | "Send" | "Confirming";

export type PayOnceInput = {
  payer: `0x${string}`;
  to: `0x${string}`;
  /// What leaves the payer, fee included (base units).
  amountIn: bigint;
  token: TokenInfo;
  /// Shown in the payer's history.
  label: string;
  /// The recipient's masked phone number, when it came from one (MiniPay).
  phoneMasked?: string | null;
  /// A payment request or invoice this pays.
  requestId?: string | null;
  onPhase?: (p: PayPhase) => void;
};

export type PayOnceResult = {
  /// The app's row for it, for its page.
  rowId: string;
  scheduleId: bigint;
  runTx: Hex;
  /// How the request it paid was answered, if one was named.
  request?: { status?: string; error?: string };
};

export async function payOnce(i: PayOnceInput): Promise<PayOnceResult> {
  const phase = (p: PayPhase) => i.onPhase?.(p);
  phase("Preparing");
  // Before any row is written: a wallet on another chain would otherwise
  // leave a pending row behind when its first signature fails.
  await ensureCelo();
  const senderId = await ensureSender(i.payer);
  const sb = supabase();

  // The app's rows, written before the transaction and inert until
  // `confirm-schedule` binds them to the chain (it writes `onchain_id` and
  // the status, never the app). They give the payment its name in history.
  const { data: recipientRow, error: rErr } = await sb
    .from("recipients")
    .insert({
      sender_id: senderId,
      display_name: i.label.trim() || "Payment",
      payout_type: "direct",
      wallet_address: i.to.toLowerCase(),
      phone_masked: i.phoneMasked || null,
    })
    .select("id")
    .single();
  if (rErr) throw new Error(rErr.message);
  const { data: row, error: sErr } = await sb
    .from("schedules")
    .insert({
      sender_id: senderId,
      recipient_id: recipientRow.id,
      token_address: i.token.address,
      amount_in: i.amountIn.toString(),
      interval_seconds: Number(INTERVAL),
      min_rate_e6: "0",
      max_runs: 1,
      expires_at: new Date(Date.now() + Number(LIFETIME) * 1000).toISOString(),
      label: i.label.trim() || "Payment",
    })
    .select("id")
    .single();
  if (sErr) throw new Error(sErr.message);

  // 1. The approval, only when short.
  const allowance = await readContract(wagmiConfig, {
    address: i.token.address, abi: erc20Abi, functionName: "allowance", args: [i.payer, EXECUTOR_ADDRESS],
  }) as bigint;
  if (allowance < i.amountIn) {
    const balance = await readContract(wagmiConfig, {
      address: i.token.address, abi: erc20Abi, functionName: "balanceOf", args: [i.payer],
    }) as bigint;
    phase("Approve");
    const approveHash = await writeContract(wagmiConfig, {
      address: i.token.address,
      abi: erc20Abi,
      functionName: "approve",
      args: [EXECUTOR_ADDRESS, balance > i.amountIn ? balance : i.amountIn],
      ...txOverrides(),
    });
    await waitForTransactionReceipt(wagmiConfig, { hash: approveHash });
  }

  // 2. One payment, which only the payer runs.
  phase("Sign");
  const now = BigInt(Math.floor(Date.now() / 1000));
  const createHash = await writeContract(wagmiConfig, {
    address: EXECUTOR_ADDRESS,
    abi: executorAbi,
    functionName: "createSchedule",
    args: [
      i.to, i.amountIn, INTERVAL, 0n, 1, now + LIFETIME, now + INTERVAL,
      PayoutType.Direct, i.token.address, ZERO,
      // The payer as their own trigger, with one early send: `runNow` below.
      i.payer, 1,
    ],
    ...txOverrides(),
  });
  phase("Confirming");
  const created = await waitForTransactionReceipt(wagmiConfig, { hash: createHash, confirmations: 1 });
  const [event] = parseEventLogs({ abi: executorAbi, eventName: "ScheduleCreated", logs: created.logs });
  if (!event) throw new Error("Transaction confirmed but no ScheduleCreated event was found");
  const scheduleId = event.args.id as bigint;

  // Mirrored now; bound to its request only once it has paid (below). Bound
  // first, a payer who stopped here would leave the request tied to a payment
  // that never ran, and nobody else could pay it. Events and webhooks read the
  // binding when they are built, which is after the run is indexed.
  await confirm(rowFor(row.id, createHash));

  // 3. Pay it. A node a block behind can still refuse the run right after the
  // creation lands, so it is simulated until it would pass (a few seconds).
  phase("Send");
  for (let attempt = 0; ; attempt++) {
    try {
      await simulateContract(wagmiConfig, {
        address: EXECUTOR_ADDRESS, abi: executorAbi, functionName: "runNow", args: [scheduleId, 0n], account: i.payer,
      });
      break;
    } catch (e) {
      if (attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  const runTx = await writeContract(wagmiConfig, {
    address: EXECUTOR_ADDRESS,
    abi: executorAbi,
    functionName: "runNow",
    args: [scheduleId, 0n],
    ...txOverrides(),
  });
  phase("Confirming");
  const ran = await waitForTransactionReceipt(wagmiConfig, { hash: runTx, confirmations: 1 });
  if (ran.status !== "success") throw new Error("The payment reverted. Nothing was sent; the schedule lapses in a day.");
  markJustPaid(i.payer);

  // The row now says what the chain says (paid, finished), and the request
  // it answers is bound. Best effort: the payment stands without it.
  const request = await confirm(rowFor(row.id, runTx, i.requestId));
  return { rowId: row.id, scheduleId, runTx, ...(request ? { request } : {}) };
}

function rowFor(schedule: string, txHash: Hex, request?: string | null) {
  return { schedule, txHash, ...(request ? { request } : {}) };
}

/// `confirm-schedule`, retried when the phone drops the request (seen in
/// MiniPay, 2026-11-11). It never fails a payment that already happened.
async function confirm(body: Record<string, unknown>): Promise<{ status?: string; error?: string } | undefined> {
  const sb = supabase();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000 * attempt));
    const { data, error } = await sb.functions.invoke("confirm-schedule", { body });
    if (!error) return (data as { request?: { status?: string; error?: string } } | null)?.request;
    if (error.name !== "FunctionsFetchError") {
      console.warn("confirm-schedule:", await functionError(error));
      return undefined;
    }
  }
  return undefined;
}
