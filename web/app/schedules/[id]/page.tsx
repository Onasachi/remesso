"use client";

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { classifyRun } from "@/lib/ai";
import { useAccount, useWriteContract } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureCelo, txOverrides } from "@/lib/tx";
import { executorAbi } from "@/lib/abi";
import { EXECUTOR_ADDRESS, EXPLORER, CNGN, tokenFor } from "@/lib/config";
import { functionError, supabase } from "@/lib/supabase";
import {
  useHistory,
  useIsMiniPay,
  useOnchainSchedule,
  useSchedule,
} from "@/lib/hooks";
import { recipientLabel } from "@/lib/identity";
import { TEXTILE_NAIRA_WITHDRAW, textileNairaCashOut } from "@/lib/textile";
import {
  everyLabel,
  formatUnits,
  rateToNairaPerUsd,
  relativeTime,
} from "@/lib/format";
import { Pill, RunPill } from "@/components/StatusPill";
import { Amount, CopyValue, Row, Sheet, Skeleton } from "@/components/ui";
import { one, type Run } from "@/lib/types";
import { REWARD_WAIT, useRewardEligibility } from "@/lib/hooks";
import { failureCopy } from "@/lib/failures";

/// No trigger. `setTrigger(id, ZERO, 0)` withdraws a grant.
const ZERO = "0x0000000000000000000000000000000000000000" as const;

export default function ScheduleDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const search = useSearchParams();
  const justCreated = search.get("created") === "1";
  // Just paid from the Pay screen (`lib/payOnce.ts`).
  const justPaid = search.get("paid") === "1";
  // How the payment request a link named was answered, as confirm-schedule
  // judged it from the chain. Only these values are rendered.
  const answered = search.get("answered");
  const inMiniPay = useIsMiniPay();
  const queryClient = useQueryClient();
  const { writeContractAsync } = useWriteContract();
  const { address: connected } = useAccount();

  // `isPending`, not `isLoading`: the latter drops to false between retry
  // attempts, and this page would then say the schedule does not exist while
  // the fetch was still in flight.
  const { data: schedule, isPending, error: loadError, refetch } = useSchedule(id);
  // Database rows with the chain allowed ahead of them — see `useHistory`.
  const { data: runs } = useHistory(id, schedule);
  const { refetch: refetchOnchain } = useOnchainSchedule(
    schedule?.onchain_id ?? null,
    schedule?.executor_address,
  );

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);

  if (isPending) return <DetailSkeleton />;
  // A failed fetch and a missing row are different answers. Telling someone
  // their schedule "doesn't exist" because the network dropped is the kind of
  // message that makes them think their money is gone.
  if (loadError) {
    return (
      <div className="notice-danger mt-2 flex items-center justify-between gap-3">
        <span>Couldn&rsquo;t load this payment. Check your connection.</span>
        <button className="btn-ink btn-sm shrink-0" onClick={() => refetch()}>
          Retry
        </button>
      </div>
    );
  }
  if (!schedule) return <div className="notice-info mt-2">This payment doesn&rsquo;t exist.</div>;

  const recipient = one(schedule.recipients);
  const isBank = recipient?.payout_type === "ngn_bank";
  // A sender paying their own wallet. Rare, but the one case where showing
  // the recipient address would be showing them their own — which MiniPay's
  // listing rules forbid outright.
  const isOwnWallet =
    Boolean(connected) &&
    recipient?.wallet_address?.toLowerCase() === connected?.toLowerCase();
  // Direct moves the funding asset untouched — there is no swap to link to.
  const converts = recipient?.payout_type !== "direct";
  const live = schedule.status === "active" || schedule.status === "paused";
  // A payment made once by its payer, or a recurring schedule from before
  // 2026-12-11, which no longer runs: Remesso makes no automated payments.
  const once = Number(schedule.max_runs) === 1;
  const pill = once
    ? schedule.status === "completed" ? { label: "Sent", tone: "good" as const } : { label: "Not sent", tone: "neutral" as const }
    : schedule.status === "completed" ? { label: "Finished", tone: "neutral" as const }
    : schedule.status === "cancelled" ? { label: "Cancelled", tone: "neutral" as const }
    : { label: "Stopped", tone: "neutral" as const };

  async function act(action: "pause" | "resume" | "cancel" | "revoke") {
    if (!schedule?.onchain_id) return;
    setError(null);
    setBusy(
      action === "cancel" ? "Cancelling…" : action === "revoke" ? "Revoking…" : "Updating…",
    );
    try {
      await ensureCelo();
      const hash =
        // Withdrawing a grant is `setTrigger(id, 0, 0)`: nobody may collect,
        // and nothing else about the schedule moves.
        action === "revoke"
          ? await writeContractAsync({
              address: EXECUTOR_ADDRESS,
              abi: executorAbi,
              functionName: "setTrigger",
              args: [BigInt(schedule.onchain_id), ZERO, 0],
              ...txOverrides(),
            })
          : action === "cancel"
          ? await writeContractAsync({
              address: EXECUTOR_ADDRESS,
              abi: executorAbi,
              functionName: "cancelSchedule",
              args: [BigInt(schedule.onchain_id)],
              ...txOverrides(),
            })
          : await writeContractAsync({
              address: EXECUTOR_ADDRESS,
              abi: executorAbi,
              functionName: "setScheduleActive",
              args: [BigInt(schedule.onchain_id), action === "resume"],
              ...txOverrides(),
            });
      await waitForTransactionReceipt(wagmiConfig, { hash });

      // A grant lives only on-chain, so there is no mirror to update — just
      // re-read it.
      if (action === "revoke") {
        await refetchOnchain();
      } else {
        // The contract is already the authority; the server mirrors it so the
        // executor loop stops (or resumes) picking the schedule up. Read at
        // this transaction's block, so the mirror cannot lag the chain. The
        // app no longer writes `status` itself (migration 20261016000001).
        const { error: mErr } = await supabase().functions.invoke("confirm-schedule", {
          body: { schedule: schedule.id, txHash: hash },
        });
        if (mErr) throw new Error(await functionError(mErr));
      }

      await queryClient.invalidateQueries({ queryKey: ["schedule", schedule.id] });
      await queryClient.invalidateQueries({ queryKey: ["schedules"] });
      if (action === "cancel") router.push("/");
    } catch (e) {
      const msg = (e as Error).message;
      setError(/User rejected|denied/i.test(msg) ? "You cancelled the signature." : msg.split("\n")[0]);
    } finally {
      setBusy(null);
    }
  }

  const token = tokenFor(schedule.token_address);
  const name = schedule.label || recipient?.display_name || "Remittance";

  return (
    <div className="stagger">
      {justPaid && (
        <div className="notice-good mt-2 flex items-start gap-3">
          <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-naira text-[11px] text-surface" aria-hidden>
            ✓
          </span>
          <span>
            <span className="font-medium">Sent.</span> It&rsquo;s in their wallet now.
            <RewardComing />
          </span>
        </div>
      )}
      {justCreated && !justPaid && (
        <div className="notice-good mt-2 flex items-start gap-3">
          <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-naira text-[11px] text-surface" aria-hidden>
            ✓
          </span>
          <span>
            <span className="font-medium">You&rsquo;re all set.</span> It&rsquo;s set up.
            {answered === "accepted" && " It answers the payment request, on the terms they asked for."}
            {answered === "accepted_with_changes" &&
              " It answers the payment request with your changes; they see the terms you signed."}
            {answered && answered !== "accepted" && answered !== "accepted_with_changes" &&
              " It couldn't be linked to the payment request, so they won't see it there. The payment still runs."}
            <RewardComing />
          </span>
        </div>
      )}

      <section className="mt-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-clay-soft font-display text-2xl text-clay-deep" aria-hidden>
              {name.trim().charAt(0).toUpperCase()}
            </span>
            <div className="min-w-0">
              <h1 className="truncate text-[17px] font-medium text-ink">{name}</h1>
              <p className="truncate text-[13px] text-ink-2">
                {isBank
                  ? `${recipient?.account_name} · ${recipient?.account_number}`
                  : recipient?.phone_masked || recipientLabel(null, recipient?.wallet_address)}
              </p>
            </div>
          </div>
          <Pill label={pill.label} tone={pill.tone} />
        </div>

        <div className="mt-5">
          <Amount value={formatUnits(schedule.amount_in, token.decimals)} unit={token.symbol} size="hero" />
          <p className="mt-2 text-[15px] text-ink-2">
            {once
              ? `Once · ${new Date(schedule.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`
              : `Was ${everyLabel(schedule.interval_seconds).replace(" (testing)", "").toLowerCase()}`}
          </p>
        </div>
      </section>


      <dl className="mt-5 divide-y divide-line/70 border-y border-line/70">
        {converts && (
          <Row label="Rate floor">₦{rateToNairaPerUsd(schedule.min_rate_e6).toFixed(0)} per USDT</Row>
        )}
        {!once && schedule.max_runs > 0 && <Row label="Transfers">{schedule.max_runs}</Row>}
        {!once && schedule.expires_at && (
          <Row label="Expires">
            {new Date(schedule.expires_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
          </Row>
        )}
        {/* The recipient's address, in full and copyable.
            Shown so a sender can hand it to an agent that needs to watch for
            these payments, and so they can check against what they were given
            before the next transfer goes out. Never rendered when it is the
            sender's own wallet: MiniPay's rules forbid showing the user their
            own address, truncated forms included. Inside MiniPay it is never
            shown at all — the rule covers every address, and a recipient
            found by phone number is named by that number instead. */}
        {!isBank && recipient?.phone_masked && (
          <Row label="Paid to">MiniPay · {recipient.phone_masked}</Row>
        )}
        {!isBank && recipient?.wallet_address && !isOwnWallet && !inMiniPay && !recipient?.phone_masked && (
          <Row label="Paid to">
            <CopyValue
              value={recipient.wallet_address}
              display={`${recipient.wallet_address.slice(0, 10)}…${recipient.wallet_address.slice(-6)}`}
            />
          </Row>
        )}
        {schedule.onchain_id && (
          <Row label="Reference">
            <span className="mono">#{schedule.onchain_id}</span>
          </Row>
        )}
      </dl>

      {/* How a Nigerian recipient of USDT gets naira into a bank: Textile's
          swap to cNGN, then its Withdraw NGN. Theirs to do, on Textile, with
          their own wallet; Remesso only links (lib/textile.ts). Not inside
          MiniPay, which has its own cash-out and whose rules keep a Mini App
          from sending people to withdraw elsewhere. */}
      {!isBank && !inMiniPay && textileNairaCashOut(token) && (
        <p className="hint mt-3">
          Recipient in Nigeria? They can turn this USDT into naira in their bank account on{" "}
          <a href={textileNairaCashOut(token)!} target="_blank" rel="noopener noreferrer" className="underline">
            Textile
          </a>
          : swap it to cNGN, then Withdraw NGN. They do it from their own wallet.
        </p>
      )}
      {!isBank && !inMiniPay && token.currency === "NGN" && recipient?.payout_type === "direct" && (
        <p className="hint mt-3">
          They receive cNGN and can{" "}
          <a href={TEXTILE_NAIRA_WITHDRAW} target="_blank" rel="noopener noreferrer" className="underline">
            withdraw it to their own Nigerian bank account on Textile
          </a>
          , from their own wallet.
        </p>
      )}

      {/* Remesso makes no automated payments since 2026-12-11 (MiniPay
          declined them). A recurring schedule from before then stays on-chain
          and never runs; cancelling it ends it there too. A payment made once
          that was never sent lapses on its own within a day. */}
      {live && !once && (
        <div className="notice-info mt-6">
          <p className="font-medium text-ink">This schedule no longer runs</p>
          <p className="mt-0.5">
            Remesso doesn&rsquo;t make automatic payments any more, so nothing more will be sent. Cancel it to end it
            on the contract too. To pay {name}, use Pay: you send it yourself, once.
          </p>
        </div>
      )}
      {live && (
        <div className="mt-4 flex gap-2">
          {!once && (
            <Link href="/pay" className="btn-soft flex-1">
              Pay {name}
            </Link>
          )}
          <button className="btn-danger flex-1" disabled={Boolean(busy)} onClick={() => setConfirmCancel(true)}>
            {busy === "Cancelling…" ? busy : once ? "Cancel this payment" : "Cancel schedule"}
          </button>
        </div>
      )}
      {error && (
        <div className="notice-danger mt-3" role="alert">
          {error}
        </div>
      )}

      <Sheet open={confirmCancel} onClose={() => setConfirmCancel(false)} title={once ? "Cancel this payment?" : "Cancel this schedule?"}>
        <p className="text-[15px] leading-relaxed text-ink-2">
          Nothing will be sent to {name} from it. This is written to the contract and cannot be undone.
        </p>
        <div className="mt-5 flex flex-col gap-2">
          <button
            className="btn-danger bg-danger text-surface hover:bg-danger/90"
            onClick={() => {
              setConfirmCancel(false);
              act("cancel");
            }}
          >
            Yes, cancel it
          </button>
          <button className="btn-ghost" onClick={() => setConfirmCancel(false)}>
            Keep it
          </button>
        </div>
      </Sheet>

      <section className="mt-8">
        <h2 className="font-display text-[22px] text-ink">History</h2>
        {!runs?.length ? (
          <p className="mt-2 text-[14px] text-ink-2">
            No transfers were made.
          </p>
        ) : (
          <ol className="mt-3">
            {runs.map((r, i) => (
              <RunRow key={r.id} run={r} isBank={isBank} converts={converts} last={i === runs.length - 1} />
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="mt-4" aria-busy>
      <div className="flex items-center gap-3">
        <Skeleton className="h-12 w-12 rounded-full" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-3 w-1/3" />
        </div>
      </div>
      <Skeleton className="mt-6 h-11 w-2/3" />
      <Skeleton className="mt-3 h-4 w-1/2" />
      <div className="mt-6 space-y-3">
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
      </div>
    </div>
  );
}

const DOT: Record<Run["status"], string> = {
  pending: "bg-amber",
  swapping: "bg-amber",
  delivered: "bg-naira",
  redeeming: "bg-amber",
  paid_out: "bg-naira",
  failed: "bg-danger",
  skipped: "bg-ink-3",
};

function RunRow({
  run,
  isBank,
  converts,
  last,
}: {
  run: Run;
  isBank: boolean;
  converts: boolean;
  last: boolean;
}) {
  const token = tokenFor(run.token_address);
  // A bank run's `delivered` is mid-flight, not done, so its dot stays amber.
  const dot = isBank && run.status === "delivered" ? "bg-amber" : DOT[run.status];

  return (
    <li className="relative flex gap-4 pb-6">
      {!last && <span className="absolute left-[5px] top-4 h-full w-px bg-line" aria-hidden />}
      <span className={`relative mt-1.5 h-[11px] w-[11px] shrink-0 rounded-full ring-4 ring-paper ${dot}`} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[15px] text-ink">
              <Amount value={formatUnits(run.amount_in, token.decimals)} unit={token.symbol} size="sm" />
              {run.amount_out && run.amount_out !== run.amount_in && (
                <>
                  <span className="text-ink-3"> → </span>
                  <span className="font-medium text-naira">₦{formatUnits(run.amount_out, CNGN.decimals, 0)}</span>
                </>
              )}
            </p>
            <p className="mt-0.5 text-[13px] text-ink-3">
              {relativeTime(run.started_at)} · #{run.attempt}
            </p>
          </div>
          <RunPill status={run.status} isBank={isBank} converts={converts} />
        </div>

        {/* The distinction this whole design exists to preserve: the swap landing
            is not the recipient being paid. */}
        {isBank && (run.status === "redeeming" || run.status === "delivered") && (
          <p className="notice-info mt-2">
            The conversion is done and the bank payout is in progress. It isn&rsquo;t settled
            until the bank confirms it.
          </p>
        )}

        {run.failure_reason && (
          <WhatHappened reason={run.failure_reason} skipped={run.status === "skipped"} />
        )}

        {(run.tx_hash || run.cngn_trx_ref) && (
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
            {run.tx_hash && (
              <a
                className="text-ink-2 underline underline-offset-2 hover:text-ink"
                href={`${EXPLORER}/tx/${run.tx_hash}`}
                target="_blank"
                rel="noreferrer"
              >
                {converts ? "View conversion" : "View transfer"}
              </a>
            )}
            {run.cngn_trx_ref && <span className="mono text-ink-3">{run.cngn_trx_ref}</span>}
          </div>
        )}
      </div>
    </li>
  );
}

function WhatHappened({ reason, skipped }: { reason: string; skipped: boolean }) {
  const { data } = useQuery({
    queryKey: ["classify", reason],
    queryFn: () => classifyRun(reason),
    // Reasons repeat across runs and a category is not time-sensitive, so this
    // is cached hard rather than re-asked per render.
    staleTime: 24 * 3600 * 1000,
    gcTime: 24 * 3600 * 1000,
    retry: false,
  });

  const copy = failureCopy(data?.category);
  // A skip is usually the contract doing its job — the floor held, or the
  // wallet was short — so it is drawn as a caution, not a failure.
  const calm = skipped || copy.expected;

  return (
    <div className={`${calm ? "notice-warn" : "notice-danger"} mt-2`}>
      <p className="text-ink">
        <span className="font-medium">{copy.title}.</span> {copy.detail}
        {copy.action && <span className="font-medium"> {copy.action}.</span>}
      </p>
      <p className="mono mt-1.5 border-t border-ink/10 pt-1.5 text-[12px] opacity-80">{reason}</p>
    </div>
  );
}

/// On the "all set" screen: if this payment earns the first-payment reward,
/// say when it lands. Silent unless the wallet surely qualifies, so nobody is
/// promised money pay-rewards will refuse.
function RewardComing() {
  const { campaign: c, eligible } = useRewardEligibility();
  if (!eligible || !c) return null;
  const t = tokenFor(c.token);
  return (
    <span className="mt-1.5 block">
      Your first payment also earns {formatUnits(c.amount_units, t.decimals)} {t.symbol} back. It lands in this wallet{" "}
      {REWARD_WAIT} after the first payment goes through.
    </span>
  );
}
