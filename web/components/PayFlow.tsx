"use client";

/// What every payment screen shares: the progress while the payer signs, the
/// amount field, the fee and balance lines, and errors in plain words. The
/// payment itself is `lib/payOnce.ts`.
import { useState } from "react";
import { parseUnits } from "viem";
import type { TokenInfo } from "@/lib/config";
import { formatExact, formatUnits } from "@/lib/format";
import { feeOf } from "@/lib/fee";
import type { PayPhase } from "@/lib/payOnce";
import { Icon } from "./Icon";
import { Mark } from "./Mark";
import { MINIPAY_DEPOSIT_URL } from "./ui";

const PHASES: { key: PayPhase; label: string; icon: string; hint: string; hintIcon: string }[] = [
  { key: "Preparing", label: "Getting it ready", icon: "cloud_upload", hint: "A moment", hintIcon: "schedule" },
  { key: "Approve", label: "Allow it in your wallet", icon: "account_balance_wallet", hint: "Check your wallet", hintIcon: "open_in_new" },
  { key: "Sign", label: "Sign the payment", icon: "draw", hint: "Check your wallet", hintIcon: "open_in_new" },
  { key: "Send", label: "Send it", icon: "send", hint: "Check your wallet", hintIcon: "open_in_new" },
  { key: "Confirming", label: "Confirming on the network", icon: "language", hint: "Usually a few seconds", hintIcon: "schedule" },
];

/// The payer's progress through `payOnce`. "Confirming" happens twice (after
/// the signing and after the send); it is shown as the step it follows.
export function PaySigning({ name, amount, symbol, phase, approving }: {
  name: string;
  amount: string;
  symbol: string;
  phase: PayPhase | null;
  /// Whether the approval step is part of this payment.
  approving: boolean;
}) {
  const shown = PHASES.filter((p) => p.key !== "Confirming" && (p.key !== "Approve" || approving));
  const [seen, setSeen] = useState<PayPhase[]>([]);
  if (phase && !seen.includes(phase)) setSeen([...seen, phase]);
  // The furthest step reached; "Confirming" stays on the step before it.
  const at = Math.max(0, ...shown.map((p, i) => (seen.includes(p.key) ? i : -1)));
  const confirming = phase === "Confirming";
  return (
    <div className="mt-6 animate-rise" aria-live="polite">
      <div className="flex items-center gap-3.5 rounded-[20px] bg-clay-soft/70 p-4">
        <span className="disc h-11 w-11 bg-surface font-display text-[20px]">
          {(name.trim() || "?").charAt(0).toUpperCase()}
        </span>
        <div className="min-w-0">
          <p className="flex items-baseline gap-1">
            <span className="font-display text-[28px] leading-none text-ink">{amount}</span>
            <span className="text-[13px] font-medium text-ink-3">{symbol}</span>
          </p>
          <p className="mt-1 truncate text-[13px] text-ink-2">to {name || "them"} · once</p>
        </div>
      </div>

      <div className="card mt-4 px-4 py-[18px]">
        <div className="flex items-center justify-between text-[12px] text-ink-3">
          <span className="flex items-center gap-2">
            <Mark className="h-4 w-4 text-clay" motion="loop" />
            <span className="font-semibold uppercase tracking-[0.12em]">Paying</span>
          </span>
          <span>{at + 1} of {shown.length}</span>
        </div>
        <ol className="mt-4 space-y-1">
          {shown.map((p, k) => {
            const state = k < at ? "done" : k === at ? "now" : "later";
            const hint = k === at && confirming ? { hint: "Confirming on the network", hintIcon: "language" } : p;
            return (
              <li key={p.key} className="flex items-center gap-3 py-2">
                <span
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
                    state === "done" ? "bg-naira text-surface" : state === "now" ? "bg-clay-soft text-clay-deep" : "border border-line text-ink-3"
                  }`}
                >
                  {state === "now" && <span className="absolute -inset-[3px] animate-pulse2 rounded-full border-2 border-clay/35" aria-hidden />}
                  <Icon name={state === "done" ? "check" : p.icon} size={18} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className={`text-[14px] ${state === "later" ? "text-ink-3" : "text-ink"} ${state === "now" ? "font-medium" : ""}`}>{p.label}</p>
                  {state === "now" && (
                    <p className="mt-px flex items-center gap-1 text-[12px] text-clay-deep">
                      <Icon name={hint.hintIcon} size={14} />
                      {hint.hint}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </div>
      <p className="mx-1 mt-3.5 flex items-center gap-2 text-[12px] text-ink-3">
        <Icon name="do_not_disturb_on" size={16} />
        Keep this page open until it finishes
      </p>
    </div>
  );
}

/// The amount, set large: the headline of the screen.
export function AmountField({ value, onChange, symbol, label, quick = ["5", "10", "20", "50"] }: {
  value: string;
  onChange: (v: string) => void;
  symbol: string;
  label: string;
  quick?: string[];
}) {
  return (
    <div>
      <label className="label" htmlFor="amount">{label}</label>
      <div className="flex items-baseline gap-2 border-b-2 border-line pb-2 transition-colors focus-within:border-clay">
        <input
          id="amount"
          className="min-w-0 flex-1 bg-transparent font-display text-[44px] leading-none text-ink outline-none placeholder:text-ink-3/50"
          inputMode="decimal"
          placeholder="0"
          autoComplete="off"
          value={value}
          onChange={(e) => onChange(e.target.value.replace(/[^0-9.]/g, ""))}
        />
        <span className="text-lg font-medium text-ink-3">{symbol}</span>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {quick.map((q) => (
          <button
            key={q}
            type="button"
            className={`chip ${value === q ? "border-clay bg-clay-soft text-clay-deep" : ""}`}
            onClick={() => onChange(q)}
          >
            {q}
          </button>
        ))}
      </div>
    </div>
  );
}

/// A typed decimal in base units, or null when it isn't a positive amount.
export function toBase(amount: string, decimals: number): bigint | null {
  try {
    const v = parseUnits(amount.trim() || "0", decimals);
    return v > 0n ? v : null;
  } catch {
    return null;
  }
}

/// The fee and what arrives, and whether the payer holds enough.
export function PayLines({ amountIn, token, feeBps, balance, inMiniPay }: {
  amountIn: bigint | null;
  token: TokenInfo;
  feeBps?: number;
  balance?: bigint;
  inMiniPay: boolean;
}) {
  if (amountIn === null) return null;
  const fee = feeBps !== undefined ? feeOf(amountIn, feeBps) : undefined;
  const short = balance !== undefined && balance < amountIn;
  return (
    <div className="mt-4 space-y-2">
      <dl className="rounded-xl bg-sand/70 px-4 py-3 text-[13px] text-ink-2">
        <div className="flex justify-between">
          <dt>You send</dt>
          <dd className="text-ink">{formatExact(amountIn, token.decimals)} {token.symbol}</dd>
        </div>
        {fee !== undefined && fee > 0n && (
          <div className="mt-1 flex justify-between">
            <dt>Remesso fee ({(feeBps! / 100).toFixed(2)}%)</dt>
            <dd>{formatExact(fee, token.decimals)} {token.symbol}</dd>
          </div>
        )}
        {fee !== undefined && (
          <div className="mt-1 flex justify-between">
            <dt>They get</dt>
            <dd className="font-medium text-ink">{formatExact(amountIn - fee, token.decimals)} {token.symbol}</dd>
          </div>
        )}
      </dl>
      {short && (
        <div className="notice-warn flex items-center justify-between gap-3">
          <span>You hold {formatUnits(balance!, token.decimals)} {token.symbol}, less than this payment.</span>
          {inMiniPay && <a href={MINIPAY_DEPOSIT_URL} className="btn-ink btn-sm shrink-0">Add money</a>}
        </div>
      )}
    </div>
  );
}

/// Keyed off the custom error NAME, which viem only produces because the error
/// entries are in `executorAbi`. Anything unmapped keeps its name.
const CONTRACT_ERRORS: Record<string, string> = {
  TokenNotAllowed: "That asset can't be sent through Remesso. Choose one of the assets offered.",
  InvalidDestination: "That recipient can't receive payments.",
  InvalidAmount: "Enter an amount greater than zero.",
  NotTrigger: "Only the wallet that signed this payment can send it.",
  NoTriggersLeft: "This payment was already sent.",
  ScheduleExpired: "This payment lapsed before it was sent. Nothing left your wallet; try again.",
  RunCapReached: "This payment was already sent.",
  ScheduleIsCancelled: "This payment was cancelled.",
};

export function friendlyError(msg: string): string {
  if (/User rejected|User denied/i.test(msg)) return "You cancelled the signature.";
  // MiniPay's copy rules: "network fee", never "gas", and never name CELO.
  if (/insufficient funds/i.test(msg)) return "Not enough funds to cover the network fee.";
  if (/transfer amount exceeds balance|exceeds balance/i.test(msg)) return "You don't hold enough for this payment.";
  if (/duplicate key|unique/i.test(msg)) return "That wallet is already registered in another session.";
  for (const [name, text] of Object.entries(CONTRACT_ERRORS)) if (msg.includes(name)) return text;
  const custom = msg.match(/reverted with the following reason:\s*\n?\s*(\w+)/);
  if (custom) return `The contract rejected this: ${custom[1]}.`;
  return msg.split("\n")[0].slice(0, 300);
}
