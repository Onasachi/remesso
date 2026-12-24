import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/Icon";

export const metadata: Metadata = {
  title: "Payments through Remesso · Remesso",
  description: "What has been paid through Remesso's contracts on Celo: over 24 hours, 7 days, 30 days and all time, with every payment's transaction.",
};

/// The public dashboard. Every figure comes from the `payment-stats` Edge
/// Function, which reads `payment_events` (what `index-events` recorded from
/// the chain) and leaves out Remesso's own wallets. No address is shown: a
/// payment is its amount, token and transaction, which keeps the page within
/// MiniPay's rules if it is ever opened there.
export const revalidate = 60;

type Window = "24h" | "7d" | "30d" | "all";
type Stats = {
  windows: Record<Window, { payments: number; paidUsd: number; feesUsd: number; payers: number }>;
  byToken: { token: string; payments: number; paidUsd: number; estimated: boolean }[];
  byKind: { kind: string; payments: number; paidUsd: number }[];
  builderCodes: { code: string; payments: number; paidUsd: number }[];
  recent: { kind: string; token: string; amountUsd: number | null; estimated: boolean; txHash: string; at: string; final: boolean; builderCodes: string[] }[];
  asOf: string;
  note: string;
};

const WINDOWS: { w: Window; label: string }[] = [
  { w: "24h", label: "24 hours" },
  { w: "7d", label: "7 days" },
  { w: "30d", label: "30 days" },
  { w: "all", label: "All time" },
];

async function load(): Promise<Stats | null> {
  const base = (process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/$/, "");
  if (!base) return null;
  try {
    const res = await fetch(`${base}/functions/v1/payment-stats`, { next: { revalidate: 60 } });
    return res.ok ? ((await res.json()) as Stats) : null;
  } catch {
    return null;
  }
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
};

export default async function StatsPage() {
  const s = await load();
  return (
    <div className="stagger mt-6">
      <p className="eyebrow">Live on Celo</p>
      <h1 className="mt-2 font-display text-[36px] leading-[1.04] text-ink">
        Payments through
        <br />
        <span className="text-clay">Remesso.</span>
      </h1>

      {!s ? (
        <div className="notice-warn mt-6 text-[14px]">The figures couldn&apos;t be read just now. Try again in a minute.</div>
      ) : (
        <>
          <p className="mt-4 font-display text-[56px] leading-none text-ink">{usd(s.windows.all.paidUsd)}</p>
          <p className="mt-2 text-[15px] text-ink-2">
            paid to recipients, in {s.windows.all.payments} payments from {s.windows.all.payers} wallets.
          </p>

          <section className="card mt-6 overflow-hidden p-0">
            <table className="w-full text-[14px]">
              <thead>
                <tr className="text-ink-3">
                  <th className="px-4 py-3 text-left font-medium"></th>
                  {WINDOWS.map(({ label }) => <th key={label} className="px-2 py-3 text-right font-medium">{label}</th>)}
                </tr>
              </thead>
              <tbody className="font-mono text-ink">
                {([
                  ["Payments", (w: Window) => String(s.windows[w].payments)],
                  ["Paid", (w: Window) => usd(s.windows[w].paidUsd)],
                  ["Fees", (w: Window) => usd(s.windows[w].feesUsd)],
                  ["Wallets paying", (w: Window) => String(s.windows[w].payers)],
                ] as const).map(([label, f]) => (
                  <tr key={label} className="border-t border-line/70">
                    <td className="px-4 py-3 font-sans text-ink-2">{label}</td>
                    {WINDOWS.map(({ w }) => <td key={w} className="px-2 py-3 text-right">{f(w)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="card mt-3">
            <h2 className="text-[17px] font-semibold text-ink">By kind and token, all time</h2>
            <ul className="mt-3 divide-y divide-line/70 text-[14px]">
              {[...s.byKind.filter((k) => k.payments), ...s.byToken.map((t) => ({ kind: t.token + (t.estimated ? " (≈)" : ""), payments: t.payments, paidUsd: t.paidUsd }))]
                .map((r) => (
                  <li key={r.kind} className="flex items-center justify-between py-2.5">
                    <span className="text-ink-2">{r.kind}</span>
                    <span className="font-mono text-ink">{r.payments} · {usd(r.paidUsd)}</span>
                  </li>
                ))}
            </ul>
          </section>

          {s.builderCodes.length > 0 && (
            <section className="card mt-3">
              <h2 className="text-[17px] font-semibold text-ink">By integrator</h2>
              <p className="mt-1 text-[13px] text-ink-3">Payments whose schedule carried the app&apos;s builder code.</p>
              <ul className="mt-3 divide-y divide-line/70 text-[14px]">
                {s.builderCodes.map((b) => (
                  <li key={b.code} className="flex items-center justify-between py-2.5">
                    <span className="font-mono text-ink-2">{b.code}</span>
                    <span className="font-mono text-ink">{b.payments} · {usd(b.paidUsd)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="card mt-3">
            <div className="flex items-center gap-2.5">
              <span className="disc h-9 w-9"><Icon name="payments" /></span>
              <h2 className="text-[17px] font-semibold text-ink">Latest payments</h2>
            </div>
            <ul className="mt-3 divide-y divide-line/70 text-[14px]">
              {s.recent.map((r) => (
                <li key={r.txHash + r.at} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <p className="font-mono text-ink">
                      {r.amountUsd === null ? "?" : `${r.estimated ? "≈" : ""}${usd(r.amountUsd)}`} <span className="text-ink-3">{r.token}</span>
                    </p>
                    <p className="text-[12px] text-ink-3">
                      {r.kind === "agent" ? "Agent payment" : "Wallet payment"} · {ago(r.at)}{r.final ? "" : " · finalizing"}
                      {r.builderCodes.length ? ` · ${r.builderCodes.join(", ")}` : ""}
                    </p>
                  </div>
                  <a className="inline-flex shrink-0 items-center gap-1 text-[13px] text-ink underline" href={`https://celoscan.io/tx/${r.txHash}`} target="_blank" rel="noreferrer">
                    Celoscan <Icon name="open_in_new" className="text-[15px]" />
                  </a>
                </li>
              ))}
            </ul>
          </section>

          <p className="mt-5 text-[13px] leading-relaxed text-ink-3">
            {s.note} Updated {ago(s.asOf)}. Developers: every payment your app creates, by builder code, is at{" "}
            <Link className="underline" href="https://docs.remesso.xyz/docs/guides/builder-codes">docs.remesso.xyz</Link>.
          </p>
        </>
      )}
    </div>
  );
}
