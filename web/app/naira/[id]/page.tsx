"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { EXPLORER } from "@/lib/config";
import { relativeTime } from "@/lib/format";
import { naira, STAGE_COPY, stageOf, useNairaPayout } from "@/lib/naira";
import { Row, Skeleton } from "@/components/ui";
import { Icon } from "@/components/Icon";

// Spelled out so Tailwind keeps every class it can't see built from a string.
const TONE = { good: "notice-good", info: "notice-info", warn: "notice-warn", danger: "notice-danger" } as const;

/// One naira payout, as Paycrest reports it. Polled every ten seconds while
/// open; the cron settles it whether or not this screen stays up.
export default function NairaPayoutStatus() {
  const { id } = useParams<{ id: string }>();
  const { data: p, error, isPending } = useNairaPayout(id);

  return (
    <div className="mt-2 pb-10">
      <Link href="/naira" className="inline-flex items-center gap-1 text-[13px] text-ink-3">
        <Icon name="arrow_back" size={16} /> Bank payouts
      </Link>

      {isPending ? (
        <Skeleton className="mt-6 h-40 w-full" />
      ) : error || !p ? (
        <p className="notice-danger mt-6">{(error as Error | null)?.message ?? "Payout not found"}</p>
      ) : (
        (() => {
          const stage = stageOf(p);
          const copy = STAGE_COPY[stage];
          const receives = p.rate ? Number(p.amount) * Number(p.rate) : null;
          return (
            <>
              <h1 className="mt-4 font-display text-[30px] leading-tight text-ink">
                {receives !== null ? naira(receives) : `${p.amount} ${p.token_symbol}`}
              </h1>
              <p className="mt-1 text-[14px] text-ink-2">to {p.account_name}</p>

              <div className={`${TONE[copy.tone]} mt-5`}>
                <p className="flex items-center gap-1.5 font-medium">
                  {stage === "paid" && <Icon name="check_circle" size={18} />}
                  {copy.label}
                </p>
                <p className="mt-0.5">{copy.detail}</p>
              </div>

              <dl className="mt-4 divide-y divide-line/60">
                <Row label="Bank" sub={p.account_masked}>
                  {p.bank_name ?? p.bank_code}
                </Row>
                <Row label="You sent">
                  {p.amount_to_transfer ?? p.amount} {p.token_symbol}
                </Row>
                {p.rate && (
                  <Row label="Rate">
                    {naira(p.rate)} per {p.token_symbol}
                  </Row>
                )}
                {p.payment_reference && (
                  <Row label="Bank reference">
                    <span className="mono break-all">{p.payment_reference}</span>
                  </Row>
                )}
                <Row label="Started">{relativeTime(p.created_at)}</Row>
              </dl>

              {p.deposit_tx_hash && (
                <a
                  href={`${EXPLORER}/tx/${p.deposit_tx_hash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-4 inline-flex items-center gap-1 text-[13px] text-ink-2"
                >
                  <Icon name="open_in_new" size={14} /> Your payment on Celoscan
                </a>
              )}

              <p className="hint mt-6">
                Paid out by Paycrest. If the bank transfer can&rsquo;t be made, your payment comes back to the
                wallet you paid from.
              </p>
            </>
          );
        })()
      )}
    </div>
  );
}
