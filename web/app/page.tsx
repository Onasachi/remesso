"use client";

import Link from "next/link";
import { useState } from "react";
import { useAccount } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { useAllowedDirectTokens, useBalances, useIsMiniPay, useMiniPayState, useSchedules } from "@/lib/hooks";
import { myRequests, type MyRequest } from "@/lib/requests";
import { recipientLabel } from "@/lib/identity";
import { formatUnits, intervalLabel } from "@/lib/format";
import { Pill } from "@/components/StatusPill";
import { IdentityCard } from "@/components/IdentityCard";
import { RewardBanner } from "@/components/RewardBanner";
import { PaymentRequests } from "@/components/PaymentRequests";
import { Icon } from "@/components/Icon";
import { Mark } from "@/components/Mark";
import { ConnectButton } from "@/components/ConnectButton";
import { ripioRampUrl } from "@/lib/ripio";
import { TEXTILE_NAIRA_WITHDRAW, TEXTILE_SWAP_TO_CNGN } from "@/lib/textile";
import { ActionBar, Amount, CopyValue, MINIPAY_DEPOSIT_URL, Skeleton } from "@/components/ui";
import { CNGN, isConfigured, NAIRA_PAYOUTS_ENABLED, tokenFor, USDT, type TokenInfo } from "@/lib/config";
import { flagOf, REGIONS, regionOf, type Region } from "@/lib/regions";
import { one, type Schedule } from "@/lib/types";

export default function SchedulesPage() {
  const { isConnected, address } = useAccount();
  const { data: schedules, isPending, error } = useSchedules();
  // Which asset the balance strip is showing. The total is always the sum;
  // the switcher only changes which per-asset figure and allowance appear.
  const [token, setToken] = useState<TokenInfo>(USDT);
  const [region, setRegion] = useState<Region>("usd");
  const { balances, totalUsd6 } = useBalances();
  const inMiniPay = useIsMiniPay();

  if (!isConfigured()) {
    return (
      <div className="notice-warn mt-2">
        <p className="font-medium">Not configured</p>
        <p className="mt-1">
          <code>NEXT_PUBLIC_REMESSO_EXECUTOR_ADDRESS</code> is unset, so there is no contract
          to read. Deploy <code>RemessoExecutor</code> and set it in <code>.env.local</code>.
        </p>
      </div>
    );
  }

  if (!isConnected) return <Landing />;

  const hasSchedules = Boolean(schedules?.length);

  return (
    <div className="pb-bar">
      <section className="mt-2">
        <div className="flex items-end justify-between gap-4">
          <div>
            <p className="eyebrow">Total balance</p>
            {totalUsd6 === undefined ? (
              <Skeleton className="mt-1.5 h-9 w-36" />
            ) : (
              <p className="font-display text-[36px] leading-none text-ink">
                <span className="mr-0.5 text-[22px] text-ink-3">$</span>
                {formatUnits(totalUsd6, 6)}
              </p>
            )}
          </div>
          {inMiniPay && (
            <a href={MINIPAY_DEPOSIT_URL} className="btn-soft btn-sm">
              Add money
            </a>
          )}
        </div>

        {/* Assets in three groups — Dollars, LatAm, Nigeria — one group on
            screen at a time, so eight tiles never crowd a 360px phone. Every
            asset shows, held or not: a sender deciding whether to try pesos
            has to see they are on offer before holding any. Inside MiniPay
            there are no tabs and only its own four dollars: its rules forbid
            offering any other token there. Tapping a tile changes which
            allowance and actions show below; the total never changes. */}
        {!inMiniPay && (
          <div className="seg mt-4 grid-cols-3" role="tablist" aria-label="Currency group">
            {REGIONS.map((r) => (
              <button
                key={r.key}
                type="button"
                role="tab"
                aria-selected={region === r.key}
                onClick={() => {
                  setRegion(r.key);
                  const first = balances.find((b) => regionOf(b.token) === r.key);
                  if (first) setToken(first.token);
                }}
                className={`seg-item ${region === r.key ? "seg-on" : ""}`}
              >
                {r.icon && <Icon name={r.icon} size={18} />}
                {r.flags && <span className="tracking-[-1px]">{r.flags}</span>}
                <span>{r.label}</span>
              </button>
            ))}
          </div>
        )}
        {(() => {
          const shown = balances.filter(({ token: t }) =>
            inMiniPay ? t.miniPayVisible : regionOf(t) === region,
          );
          return (
            <div
              className={`mt-2.5 grid gap-2 ${shown.length >= 4 ? "grid-cols-4" : "grid-cols-3"}`}
              role="tablist"
              aria-label="Asset"
            >
              {shown.map(({ token: t, balance }) => {
                const on = t.symbol === token.symbol;
                return (
                  <button
                    key={t.symbol}
                    type="button"
                    role="tab"
                    aria-selected={on}
                    onClick={() => setToken(t)}
                    className={`tile min-w-0 px-3 py-2.5 ${on ? "tile-on" : ""}`}
                  >
                    <span className={`flex items-center gap-1 text-[12px] font-medium ${on ? "text-clay-deep" : "text-ink-3"}`}>
                      {flagOf(t) && <span>{flagOf(t)}</span>}
                      <span className="truncate">{t.symbol}</span>
                    </span>
                    {balance === undefined ? (
                      <Skeleton className="mt-1 h-4 w-12" />
                    ) : (
                      <span className="block truncate text-[15px] font-medium text-ink">
                        {formatUnits(balance, t.decimals)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          );
        })()}
      </section>

      {/* What Remesso does since 2026-12-11: ask to be paid, and pay, once.
          Nothing runs on its own (MiniPay declined automated payments). */}
      <div className="mt-4 grid grid-cols-3 gap-2">
        <ActionTile href="/request/new" icon="request_quote" label="Request" />
        <ActionTile href="/request/new?kind=invoice" icon="receipt_long" label="Invoice" />
        <ActionTile href="/pay" icon="send" label="Pay" />
      </div>
      {/* Naira into a Nigerian bank account, once, through Paycrest. In
          MiniPay too: the recipient is a bank account, so nothing about it
          breaks MiniPay's no-address rules. */}
      {NAIRA_PAYOUTS_ENABLED && (
        <Link href="/naira" className="well-btn mt-2 w-full">
          <Icon name="account_balance" size={18} />
          Send to a Nigerian bank
        </Link>
      )}
      {/* Getting the selected local currency in and out — a sender who holds
          no pesos or cNGN gets them here, not halfway through the send form.
          Links only; never inside MiniPay, which shows none of these. */}
      {!inMiniPay && <LocalActions token={token} address={address} />}

      {/* The first-payment reward, while places are left. Above the identity
          check, which is how a browser wallet qualifies for it. */}
      <RewardBanner />

      {/* `#verify`: the reward sheet scrolls here for a wallet with no identity yet. */}
      <div id="verify" className="scroll-mt-24">
        <IdentityCard />
      </div>

      {/* Requests waiting on this wallet: the only thing on this screen that
          waits on the person. */}
      <PaymentRequests />

      <MyRequests address={address} />


      <section className="mt-8">
        <div className="mb-3 flex items-baseline justify-between">
          <h2 className="font-display text-[22px] text-ink">Payments</h2>
        </div>

        {error && (
          <div className="notice-danger mb-3">
            <p className="font-medium">Couldn&rsquo;t load your payments</p>
            <p className="mt-0.5">{error.message}</p>
          </div>
        )}

        {isPending && !error ? (
          <ul className="space-y-3">
            {[0, 1].map((i) => (
              <li key={i} className="card flex items-center gap-4">
                <Skeleton className="h-11 w-11 rounded-full" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-3 w-3/4" />
                </div>
                <Skeleton className="h-6 w-14 rounded-full" />
              </li>
            ))}
          </ul>
        ) : !hasSchedules ? (
          <EmptyState />
        ) : (
          <ul className="stagger space-y-3">
            {schedules!.map((s) => (
              <ScheduleCard key={s.id} schedule={s} />
            ))}
          </ul>
        )}
      </section>

      <ActionBar>
        <Link href="/pay" className="btn-primary flex-1">
          <Icon name="send" />
          Pay someone
        </Link>
        <Link href="/request/new" className="btn-soft flex-1">
          <Icon name="request_quote" />
          Request
        </Link>
      </ActionBar>
    </div>
  );
}

/// Under the tiles when a local currency is selected: buy it and cash it out.
/// Pesos and reais through Ripio's hosted ramp, cNGN through Textile — both
/// links, done there from this wallet; Remesso never sees the bank side.
function LocalActions({ token, address }: { token: TokenInfo; address?: string }) {
  const ng = token.symbol === CNGN.symbol;
  const buy = ng ? TEXTILE_SWAP_TO_CNGN : ripioRampUrl("on", token, { address });
  // Ripio takes the wallet in the link, both ways; Textile cannot, so the
  // caption names the wallet to connect there, with a copy button.
  const out = ng ? TEXTILE_NAIRA_WITHDRAW : ripioRampUrl("off", token, { address });
  if (!buy || !out) return null;
  return (
    <>
      <div className="mt-2 flex items-center gap-2">
        <a href={buy} target="_blank" rel="noopener noreferrer" className="well-btn">
          <Icon name={ng ? "swap_horiz" : "add"} size={18} />
          {ng ? "Get cNGN" : `Buy ${token.symbol}`}
        </a>
        <a href={out} target="_blank" rel="noopener noreferrer" className="well-btn">
          <Icon name="account_balance" size={18} />
          {ng ? "Withdraw" : "Cash out"}
        </a>
      </div>
      <p className="mt-1.5 flex items-center gap-1 text-[12px] text-ink-3">
        <Icon name="open_in_new" size={14} />
        {ng ? "Via Textile · about ₦1 per cNGN" : "Via Ripio · this wallet is filled in for you"}
      </p>
      {ng && address && (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-sand/70 px-3 py-2 text-[12px] text-ink-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <Icon name="account_balance_wallet" size={16} className="shrink-0 text-ink-3" />
            <span className="truncate">On Textile, connect this same wallet</span>
          </span>
          <CopyValue value={address} display={`${address.slice(0, 6)}…${address.slice(-4)}`} />
        </div>
      )}
    </>
  );
}

function ScheduleCard({ schedule }: { schedule: Schedule }) {
  const recipient = one(schedule.recipients);
  const isBank = recipient?.payout_type === "ngn_bank";
  const name = schedule.label || recipient?.display_name || "Remittance";
  const token = tokenFor(schedule.token_address);
  const state = paymentState(schedule);
  const quiet = state.tone !== "working";

  return (
    <li>
      <Link
        href={`/schedules/${schedule.id}`}
        className={`card flex items-center gap-4 transition duration-200 ease-out hover:border-ink-3/60 active:scale-[0.99] ${
          quiet ? "bg-surface/60" : ""
        }`}
      >
        <Initial name={name} muted={quiet} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-3">
            <p className="truncate text-[16px] font-medium text-ink">{name}</p>
            <Pill label={state.label} tone={state.tone} />
          </div>
          <p className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-[13px] text-ink-2">
            <Amount value={formatUnits(schedule.amount_in, token.decimals)} unit={token.symbol} size="sm" />
            <span className="text-ink-3">·</span>
            <span>{once(schedule) ? new Date(schedule.created_at).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : `was ${intervalLabel(schedule.interval_seconds).toLowerCase()}`}</span>
          </p>
          <p className="mt-0.5 truncate text-[13px] text-ink-3">
            {isBank
                ? `${recipient?.account_name ?? "Bank account"} · ${recipient?.account_number ?? ""}`
                : recipientLabel(null, recipient?.wallet_address)}
          </p>
        </div>
      </Link>
    </li>
  );
}

/// A payment made once by its payer (`lib/payOnce.ts`): one run, an hour's
/// interval. Anything else is a recurring schedule from before 2026-12-11.
function once(s: Schedule): boolean {
  return Number(s.max_runs) === 1;
}

/// What a payment's row says to a person. Recurring schedules made before
/// 2026-12-11 no longer run: Remesso makes no automated payments, so an
/// "active" one is stopped, and its page offers to cancel it.
function paymentState(s: Schedule): { label: string; tone: "neutral" | "working" | "good" | "warn" | "bad" } {
  if (once(s)) {
    if (s.status === "completed") return { label: "Sent", tone: "good" };
    if (s.status === "active" || s.status === "pending_authorization") return { label: "Not sent", tone: "warn" };
    return { label: "Not sent", tone: "neutral" };
  }
  if (s.status === "completed") return { label: "Finished", tone: "neutral" };
  if (s.status === "cancelled") return { label: "Cancelled", tone: "neutral" };
  return { label: "Stopped", tone: "neutral" };
}

function ActionTile({ href, icon, label }: { href: string; icon: string; label: string }) {
  return (
    <Link href={href} className="tile flex min-h-[76px] flex-col items-center justify-center gap-1.5 px-2 py-3 text-center">
      <span className="disc h-9 w-9"><Icon name={icon} /></span>
      <span className="text-[14px] font-medium text-ink">{label}</span>
    </Link>
  );
}

/// What this wallet asked to be paid, newest first: open ones to share again,
/// answered ones marked. The truth about a payment is on the request's page.
function MyRequests({ address }: { address?: string }) {
  const { data } = useQuery({
    queryKey: ["my-requests", address],
    enabled: Boolean(address),
    queryFn: () => myRequests(address!),
    refetchInterval: 60_000,
  });
  if (!data?.length) return null;
  return (
    <section className="mt-8">
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="font-display text-[22px] text-ink">Your requests</h2>
        <span className="text-[13px] text-ink-3">{data.filter((r) => !r.answered && r.status === "pending").length} open</span>
      </div>
      <ul className="space-y-2">
        {data.slice(0, 8).map((r) => <MyRequestRow key={r.id} r={r} />)}
      </ul>
    </section>
  );
}

function MyRequestRow({ r }: { r: MyRequest }) {
  const invoice = r.kind === "invoice";
  const [label, tone]: [string, "neutral" | "working" | "good" | "warn"] = r.answered
    ? ["Paid", "good"]
    : r.status === "declined"
      ? ["Declined", "neutral"]
      : Date.parse(r.createdAt) < Date.now() - 30 * 86_400_000 || r.status !== "pending"
        ? ["Closed", "neutral"]
        : r.dueDate && Date.parse(`${r.dueDate}T23:59:59`) < Date.now()
          ? ["Overdue", "warn"]
          : ["Unpaid", "working"];
  const who = r.payerName || (r.payer ? "Named payer" : "Anyone with the link");
  return (
    <li>
      <Link href={`/r/${r.id}`} className="card flex items-center gap-3 py-3 transition hover:border-ink-3/60">
        <span className="disc h-9 w-9 shrink-0"><Icon name={invoice ? "receipt_long" : "request_quote"} size={18} /></span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-medium text-ink">
            {invoice ? `Invoice${r.invoiceNumber ? ` ${r.invoiceNumber}` : ""}` : r.note || "Payment request"}
          </p>
          <p className="truncate text-[12px] text-ink-3">{who}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span className="text-[14px] text-ink">{r.amount} {r.token}</span>
          <Pill label={label} tone={tone} />
        </div>
      </Link>
    </li>
  );
}

/// A person, not a row. Initials in a warm disc do more for "this is Mum's
/// money" than any icon could.
function Initial({ name, muted }: { name: string; muted?: boolean }) {
  const letter = name.trim().charAt(0).toUpperCase() || "•";
  return (
    <span
      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full font-display text-xl ${
        muted ? "bg-sand text-ink-3" : "bg-clay-soft text-clay-deep"
      }`}
      aria-hidden
    >
      {letter}
    </span>
  );
}

function EmptyState() {
  return (
    <div className="rounded-[20px] border border-dashed border-line px-5 py-6">
      <p className="font-display text-[22px] leading-tight text-ink">No payments yet.</p>
      <p className="mt-1.5 text-[14px] text-ink-2">Ask to be paid, send an invoice, or pay someone. Nothing moves until you sign.</p>
      <ol className="mt-5 grid grid-cols-3 gap-2">
        {[
          ["request_quote", "Ask"],
          ["share", "Share the link"],
          ["check_circle", "Get paid"],
        ].map(([icon, label]) => (
          <li key={label} className="flex flex-col items-center gap-2 text-center text-[13px] text-ink">
            <span className="disc h-10 w-10">
              <Icon name={icon} />
            </span>
            {label}
          </li>
        ))}
      </ol>
    </div>
  );
}

/// Seen only outside MiniPay, or for the moment before MiniPay auto-connects.
function Landing() {
  const miniPay = useMiniPayState();
  // Both lists are read from the contract's allowlist like the send form, so
  // neither can promise a currency the contract would refuse — and a token
  // appears here the day it is allowed, without anyone editing copy.
  const allowed = useAllowedDirectTokens();
  const inMiniPay = allowed.filter((t) => t.miniPayVisible);
  const local = allowed.filter((t) => !t.miniPayVisible);

  return (
    <div className="stagger mt-6">
      <h1 className="font-display text-[40px] leading-[1.02] text-ink">
        Get paid,
        <br />
        <span className="text-clay">and pay, in stablecoins.</span>
      </h1>
      <p className="mt-4 max-w-sm text-[16px] leading-relaxed text-ink-2">
        Send a request or an invoice as a link. Pay one in a tap, from your own wallet.
      </p>

      <div className="mt-7 grid grid-cols-2 gap-2">
        <Feature icon="receipt_long" title="Requests and invoices" body="Share a link. See when it’s paid." />
        <Feature icon="shield_lock" title="You sign every payment" body="Nothing moves on its own." />
      </div>

      <div className="mt-2 rounded-2xl border border-line/70 bg-surface">
        <TokenRow icon="smartphone" tone="naira" title="Shows in MiniPay" tokens={inMiniPay} />
        {local.length > 0 && (
          <>
            <div className="mx-3.5 h-px bg-line/70" />
            <TokenRow icon="language" tone="clay" title="Local currencies on the web" tokens={local} />
          </>
        )}
      </div>

      {/* Outside MiniPay only: its listing rules keep the in-wallet screens to
          the app itself, and Claude is a separate place to use Remesso. */}
      {miniPay === false && (
        <Link
          href="/claude"
          className="mt-2 flex items-center gap-3 rounded-2xl border border-line/70 bg-surface p-3.5 transition hover:border-ink-3"
        >
          <span className="disc h-9 w-9 shrink-0">
            <Icon name="auto_awesome" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-medium text-ink">Use Remesso in Claude</span>
            <span className="block text-[12px] leading-snug text-ink-2">Ask Claude to send money or ask to be paid.</span>
          </span>
          <Icon name="arrow_forward" />
        </Link>
      )}

      <div className="mt-6">
        {/* No button until we know this is not MiniPay — see ConnectBar. */}
        {miniPay !== false ? (
          // The one moment the sender is genuinely waiting on first open, and
          // the mark's own meaning — a lap in progress — is what is happening.
          <p className="flex items-center gap-2.5 text-[14px] text-ink-3">
            <Mark className="h-5 w-5 text-clay" motion="loop" />
            Connecting to your wallet…
          </p>
        ) : (
          <ConnectButton className="btn-primary w-full">
            {(pending) => (
              <>
                <Icon name="account_balance_wallet" />
                {pending ? "Connecting…" : "Connect wallet to begin"}
              </>
            )}
          </ConnectButton>
        )}
      </div>
    </div>
  );
}

function Feature({ icon, title, body }: { icon: string; title: string; body: string }) {
  return (
    <div className="flex flex-col gap-2.5 rounded-2xl border border-line/70 bg-surface p-3.5">
      <span className="disc h-9 w-9">
        <Icon name={icon} />
      </span>
      <div>
        <p className="text-[14px] font-medium text-ink">{title}</p>
        <p className="mt-0.5 text-[12px] leading-snug text-ink-2">{body}</p>
      </div>
    </div>
  );
}

function TokenRow({
  icon,
  tone,
  title,
  tokens,
}: {
  icon: string;
  tone: "naira" | "clay";
  title: string;
  tokens: TokenInfo[];
}) {
  return (
    <div className="flex items-center gap-3 p-3.5">
      <span className={`disc h-9 w-9 ${tone === "naira" ? "bg-naira-soft text-naira" : ""}`}>
        <Icon name={icon} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[14px] font-medium text-ink">{title}</p>
        <div className="mt-1.5 flex flex-wrap gap-1">
          {tokens.map((t) => (
            <span key={t.symbol} className="flex items-center gap-1 rounded-full bg-sand px-2 py-0.5 text-[12px] font-medium text-ink-2">
              {flagOf(t) && <span>{flagOf(t)}</span>}
              {t.symbol}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
