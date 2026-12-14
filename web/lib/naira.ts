"use client";

import { useQuery } from "@tanstack/react-query";
import { authedFetch } from "./api";
import { supabase } from "./supabase";
import { useSenderId } from "./hooks";

/// Naira into a Nigerian bank account, through Paycrest. Every call goes to
/// our own `/api/naira`, which forwards to the `naira-payout` Edge Function:
/// the Paycrest key never reaches the browser.

export type NairaPayout = {
  id: string;
  paycrest_order_id: string | null;
  token_address: string;
  token_symbol: string;
  amount: string;
  amount_to_transfer: string | null;
  rate: string | null;
  sender_fee: string | null;
  transaction_fee: string | null;
  bank_code: string;
  bank_name: string | null;
  account_masked: string;
  account_name: string;
  receive_address: string | null;
  valid_until: string | null;
  status: string;
  failure_reason: string | null;
  deposit_tx_hash: string | null;
  settle_tx_hash: string | null;
  payment_reference: string | null;
  created_at: string;
  updated_at: string;
};

const call = async <T>(body: Record<string, unknown>): Promise<T> =>
  (await authedFetch("/api/naira", { method: "POST", body: JSON.stringify({ ...body }) })).data as T;

export const nairaBanks = () => call<{ code: string; name: string }[]>({ op: "banks" });
export const nairaVerify = (bankCode: string, accountNumber: string) =>
  call<{ accountName: string | null }>({ op: "verify", bankCode, accountNumber });
export const nairaQuote = (token: string, amount: string) =>
  call<{ rate: string; naira: string }>({ op: "quote", token, amount });
export const nairaCreate = (p: {
  token: string;
  amount: string;
  bankCode: string;
  accountNumber: string;
  accountName?: string;
  wallet: string;
}) => call<NairaPayout & { units: string }>({ op: "create", ...p });
export const nairaSubmit = (id: string, txHash: string) => call<NairaPayout>({ op: "submit", id, txHash });
export const nairaStatus = (id: string) => call<NairaPayout>({ op: "status", id });

export const FINAL = new Set(["create_failed", "settled", "refunded", "expired", "cancelled"]);

/// One payout, polled from Paycrest through our function while it is open.
export function useNairaPayout(id: string) {
  return useQuery({
    queryKey: ["naira-payout", id],
    queryFn: () => nairaStatus(id),
    refetchInterval: (q) => (q.state.data && FINAL.has(q.state.data.status) ? false : 10_000),
  });
}

/// The sender's recent payouts, read straight from the table (RLS: own rows).
export function useNairaPayouts() {
  const { data: senderId } = useSenderId();
  return useQuery({
    queryKey: ["naira-payouts", senderId],
    enabled: Boolean(senderId),
    queryFn: async () => {
      const { data, error } = await supabase()
        .from("naira_payouts")
        .select("*")
        .eq("sender_id", senderId!)
        .neq("status", "create_failed")
        .order("created_at", { ascending: false })
        .limit(20);
      if (error) throw new Error(error.message);
      return (data ?? []) as NairaPayout[];
    },
  });
}

export type Stage = "waiting" | "sent" | "paying" | "paid" | "returning" | "returned" | "lapsed" | "failed";

/// Where a payout stands, in the sender's terms. Paycrest has a dozen
/// statuses; a sender needs to know one thing: has the money arrived, or come
/// back, or is it still on its way.
export function stageOf(p: Pick<NairaPayout, "status" | "deposit_tx_hash">): Stage {
  switch (p.status) {
    case "creating":
    case "create_failed":
    case "cancelled":
      return "failed";
    case "initiated":
      return p.deposit_tx_hash ? "sent" : "waiting";
    case "validated":
    case "settling":
    case "settled":
      return "paid";
    case "refunding":
      return "returning";
    case "refunded":
      return "returned";
    case "expired":
      return "lapsed";
    default:
      return "paying";
  }
}

export const STAGE_COPY: Record<Stage, { label: string; detail: string; tone: "good" | "info" | "warn" | "danger" }> = {
  waiting: {
    label: "Waiting for your payment",
    detail: "Nothing has left your wallet yet.",
    tone: "info",
  },
  sent: {
    label: "Sent",
    detail: "Your payment is on its way to Paycrest. This usually takes under a minute.",
    tone: "info",
  },
  paying: {
    label: "Paying the bank",
    detail: "Paycrest has your payment and is sending the naira. Most transfers land within a few minutes.",
    tone: "info",
  },
  paid: {
    label: "Paid",
    detail: "The naira has been sent to the account.",
    tone: "good",
  },
  returning: {
    label: "Returning your money",
    detail: "The bank transfer couldn't be made, so Paycrest is sending your payment back to your wallet.",
    tone: "warn",
  },
  returned: {
    label: "Returned to your wallet",
    detail: "The bank transfer couldn't be made. Your payment came back to the wallet you paid from, less the network fee.",
    tone: "warn",
  },
  lapsed: {
    label: "Expired",
    detail: "This payout wasn't paid in time, so nothing was sent to the bank. If your payment left your wallet late, Paycrest returns it there.",
    tone: "warn",
  },
  failed: {
    label: "Not sent",
    detail: "This payout couldn't be set up. Nothing left your wallet.",
    tone: "danger",
  },
};

/// "1481.76" → "₦1,481.76".
export function naira(v: string | number | null | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
