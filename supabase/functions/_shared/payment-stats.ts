/// The public dashboard's figures, from `payment_stats()`'s per-token sums.
///
/// Pure, so `payment-stats.test.ts` pins it. Amounts arrive as base units in
/// text (an 18dp sum overflows a double) and leave as dollars. The dollar
/// stablecoins count at face value; Ripio's wFIAT and cNGN at the backend's
/// own rough rate (`unitsPerUsd`, rounded down), so they're marked estimated.
/// A token we don't know is counted as a payment and left out of the dollars.
import { directToken } from "./config.ts";

export const WINDOWS = ["24h", "7d", "30d", "all"] as const;
export type Window = (typeof WINDOWS)[number];

export type Group = { window: Window; kind: string; token: string | null; payments: number; amount: string | null; fees: string | null };
export type Raw = {
  groups: Group[];
  payers: Partial<Record<Window, number>>;
  builderCodes: { code: string; token: string | null; payments: number; amount: string | null }[];
  recent: { kind: string; token: string | null; amount: string | null; txHash: string; blockTime: string; final: boolean; builderCodes: string[] }[];
  asOf: string;
};

/// Base units of `token` in dollars, or null for a token we don't know.
export function usd(token: string | null, units: string | null): number | null {
  const t = directToken(token);
  if (!t || units === null) return null;
  const n = BigInt(units);
  // Cents exactly, then a number: dividing a bigint keeps an 18dp sum whole.
  const cents = (n * 100n) / (10n ** BigInt(t.decimals) * BigInt(t.unitsPerUsd));
  return Number(cents) / 100;
}

export function symbolOf(token: string | null): string {
  return directToken(token)?.symbol ?? "unknown token";
}

const estimated = (token: string | null) => (directToken(token)?.unitsPerUsd ?? 1) !== 1;
const round = (n: number) => Math.round(n * 100) / 100;

export function summarise(raw: Raw) {
  const windows = Object.fromEntries(WINDOWS.map((w) => {
    const gs = raw.groups.filter((g) => g.window === w);
    return [w, {
      payments: gs.reduce((s, g) => s + Number(g.payments), 0),
      paidUsd: round(gs.reduce((s, g) => s + (usd(g.token, g.amount) ?? 0), 0)),
      feesUsd: round(gs.reduce((s, g) => s + (usd(g.token, g.fees) ?? 0), 0)),
      payers: Number(raw.payers[w] ?? 0),
    }];
  })) as Record<Window, { payments: number; paidUsd: number; feesUsd: number; payers: number }>;

  const all = raw.groups.filter((g) => g.window === "all");
  const byToken = new Map<string, { token: string; payments: number; paidUsd: number; estimated: boolean }>();
  for (const g of all) {
    const k = symbolOf(g.token);
    const row = byToken.get(k) ?? { token: k, payments: 0, paidUsd: 0, estimated: estimated(g.token) };
    row.payments += Number(g.payments);
    row.paidUsd = round(row.paidUsd + (usd(g.token, g.amount) ?? 0));
    byToken.set(k, row);
  }
  const byKind = ["run", "policy_payment"].map((kind) => {
    const gs = all.filter((g) => g.kind === kind);
    return {
      kind: kind === "run" ? "Wallet payments" : "Agent policy payments",
      payments: gs.reduce((s, g) => s + Number(g.payments), 0),
      paidUsd: round(gs.reduce((s, g) => s + (usd(g.token, g.amount) ?? 0), 0)),
    };
  });
  const codes = new Map<string, { code: string; payments: number; paidUsd: number }>();
  for (const b of raw.builderCodes) {
    const row = codes.get(b.code) ?? { code: b.code, payments: 0, paidUsd: 0 };
    row.payments += Number(b.payments);
    row.paidUsd = round(row.paidUsd + (usd(b.token, b.amount) ?? 0));
    codes.set(b.code, row);
  }
  const recent = raw.recent.map((r) => ({
    kind: r.kind === "run" ? "wallet" : "agent",
    token: symbolOf(r.token),
    amountUsd: usd(r.token, r.amount),
    estimated: estimated(r.token),
    txHash: r.txHash,
    at: r.blockTime,
    final: r.final,
    builderCodes: r.builderCodes ?? [],
  }));
  return {
    windows,
    byToken: [...byToken.values()].sort((a, b) => b.paidUsd - a.paidUsd),
    byKind,
    builderCodes: [...codes.values()].sort((a, b) => b.paidUsd - a.paidUsd),
    recent,
    asOf: raw.asOf,
    note: "Payments through Remesso's contracts on Celo: wallet payments (schedule runs) and agent policy payments, " +
      "after Remesso's fee. Remesso's own wallets are left out. Local currencies are converted at a rough rate.",
  };
}
