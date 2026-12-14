"use client";

/// A request or an invoice, and the way to pay it. Anyone with the link can
/// pay a request that names no payer; one that names a payer is paid by that
/// wallet. The address being paid is never shown (MiniPay's rules): the
/// requester's name, what it is for and the amount are.
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount } from "wagmi";
import { formatUnits, parseUnits } from "viem";
import { DIRECT_TOKENS } from "@/lib/config";
import { useAllowance, useFeeBps, useIsMiniPay, useUsdtBalance } from "@/lib/hooks";
import { grossFor } from "@/lib/fee";
import { payOnce, type PayPhase } from "@/lib/payOnce";
import { requestStatus, shareRequest } from "@/lib/requests";
import { friendlyError, PayLines, PaySigning } from "@/components/PayFlow";
import { ConnectButton } from "@/components/ConnectButton";
import { ActionBar, Skeleton } from "@/components/ui";
import { Icon } from "@/components/Icon";

export default function RequestPage() {
  const { id } = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const { address, isConnected } = useAccount();
  const inMiniPay = useIsMiniPay();
  const [phase, setPhase] = useState<PayPhase | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paidTx, setPaidTx] = useState<string | null>(null);

  const { data: r, error: loadError, isPending } = useQuery({
    queryKey: ["request", id],
    queryFn: () => requestStatus(id),
    // Paid shows up once the payment is indexed (about a minute).
    refetchInterval: (q) => (q.state.data?.payment?.state === "paid" ? false : 15_000),
    retry: 1,
  });

  const token = DIRECT_TOKENS.find((t) => t.symbol === r?.requested.token?.toUpperCase());
  const { data: feeBps } = useFeeBps();
  const { data: allowance } = useAllowance(token?.address);
  const { data: balance } = useUsdtBalance(token?.address);

  if (isPending) return <div className="mt-6 space-y-3"><Skeleton className="h-28" /><Skeleton className="h-16" /></div>;
  if (loadError || !r) {
    return (
      <div className="mt-6 notice-warn">
        {/no such request/i.test(String(loadError?.message)) ? "This request doesn't exist." : "Couldn't load this request. Try again in a moment."}
      </div>
    );
  }

  const invoice = r.kind === "invoice";
  const what = invoice ? "invoice" : "request";
  // What the requester receives; the payer adds the fee.
  const receive = token && r.requested.amount ? safeUnits(r.requested.amount, token.decimals) : null;
  const amountIn = receive && feeBps !== undefined ? grossFor(receive, feeBps) : null;
  const mine = address && r.requested.to.toLowerCase() === address.toLowerCase();
  const paid = r.payment?.state === "paid" || Boolean(paidTx);
  const lapsed = r.status === "expired" || r.status === "declined" || r.status === "dismissed";
  const forSomeoneElse = Boolean(address && r.payer && r.payer.toLowerCase() !== address.toLowerCase());
  const notInMiniPay = inMiniPay && token && !token.miniPayVisible;
  const short = amountIn !== null && balance !== undefined && balance < amountIn;
  const due = r.invoice?.dueDate ? new Date(`${r.invoice.dueDate}T00:00:00`) : null;
  const overdue = due && !paid && due.getTime() + 86_400_000 < Date.now();

  async function pay() {
    if (!address || !token || !amountIn) return;
    setError(null);
    try {
      const out = await payOnce({
        payer: address,
        to: r!.requested.to as `0x${string}`,
        amountIn,
        token,
        label: r!.from || (invoice ? `Invoice ${r!.invoice?.number ?? ""}`.trim() : "Payment request"),
        requestId: r!.id,
        onPhase: setPhase,
      });
      setPaidTx(out.runTx);
      await queryClient.invalidateQueries({ queryKey: ["request", id] });
      await queryClient.invalidateQueries({ queryKey: ["payment-requests"] });
    } catch (e) {
      setError(friendlyError((e as Error).message));
    } finally {
      setPhase(null);
    }
  }

  const blocker = !token
    ? `${r.requested.token ?? "This token"} can't be paid here`
    : notInMiniPay
      ? `MiniPay doesn't hold ${token.symbol}. Open this link in another wallet to pay it.`
      : forSomeoneElse
        ? `This ${what} is addressed to a different wallet`
        : amountIn === null
          ? "Reading Remesso's fee"
          : short
            ? `Not enough ${token.symbol}`
            : null;

  if (phase && token && amountIn) {
    return (
      <PaySigning name={r.from || "them"} amount={formatUnits(amountIn, token.decimals)} symbol={token.symbol} phase={phase}
        approving={allowance === undefined || allowance < amountIn} />
    );
  }

  return (
    <div className="pb-bar">
      <div className="card mt-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="eyebrow flex items-center gap-1.5">
              <Icon name={invoice ? "receipt_long" : "request_quote"} size={15} />
              {invoice ? `Invoice${r.invoice?.number ? ` ${r.invoice.number}` : ""}` : "Payment request"}
            </p>
            <p className="mt-2 truncate text-[17px] font-medium text-ink">{r.from || "Someone"} {mine ? "(you)" : ""}</p>
            {r.invoice?.payerName && <p className="text-[13px] text-ink-3">To {r.invoice.payerName}</p>}
          </div>
          <StatusPill paid={paid} lapsed={lapsed} status={r.status} overdue={Boolean(overdue)} />
        </div>

        {invoice && r.invoice?.items?.length ? (
          <ul className="mt-4 divide-y divide-line/70 border-y border-line/70">
            {r.invoice.items.map((it, k) => (
              <li key={k} className="flex items-baseline justify-between gap-3 py-2 text-[14px]">
                <span className="min-w-0 text-ink-2">
                  {it.description}
                  {it.quantity > 1 && <span className="block text-[12px] text-ink-3">{it.quantity} × {it.amount} {r.requested.token}</span>}
                </span>
                <span className="shrink-0 text-ink">{token ? lineTotal(it.amount, it.quantity, token.decimals) : it.amount} {r.requested.token}</span>
              </li>
            ))}
          </ul>
        ) : null}

        <p className="mt-4 flex items-baseline gap-2">
          <span className="font-display text-[40px] leading-none text-ink">{r.requested.amount ?? "Any amount"}</span>
          <span className="text-[15px] font-medium text-ink-3">{r.requested.token}</span>
        </p>
        {r.note && <p className="mt-2 text-[14px] leading-snug text-ink-2">&ldquo;{r.note}&rdquo;</p>}
        <p className="mt-3 text-[12px] text-ink-3">
          {due ? `Due ${due.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })} · ` : ""}
          Created {new Date(r.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}
        </p>
      </div>

      {paid ? (
        <div className="mt-4 rounded-[20px] bg-naira/10 p-4">
          <p className="flex items-center gap-2 text-[15px] font-medium text-ink">
            <Icon name="check_circle" size={22} fill className="text-naira" /> Paid
          </p>
          {(paidTx || r.payment?.txs[0]?.txHash) && (
            <a className="mt-2 inline-flex items-center gap-1 text-[13px] text-clay-deep" target="_blank" rel="noopener noreferrer"
              href={`https://celoscan.io/tx/${paidTx ?? r.payment!.txs[0].txHash}`}>
              See the payment <Icon name="open_in_new" size={14} />
            </a>
          )}
        </div>
      ) : mine ? (
        <div className="mt-4 space-y-2">
          <p className="text-[14px] text-ink-2">Waiting for them to pay. Send them the link if you haven&rsquo;t.</p>
          <button type="button" className="btn-primary w-full" onClick={() => shareRequest(r.id, invoice).catch(() => undefined)}>
            <Icon name="share" /> Share link
          </button>
        </div>
      ) : lapsed ? (
        <p className="mt-4 notice-warn">This {what} is {r.status === "declined" ? "declined" : "no longer open"}.</p>
      ) : !isConnected || !address ? (
        <div className="mt-4 space-y-3">
          <p className="text-[14px] text-ink-2">Connect your wallet to pay this {what}.</p>
          <ConnectButton className="btn-primary w-full">{(p) => (p ? "Connecting…" : "Connect wallet")}</ConnectButton>
        </div>
      ) : token ? (
        <>
          <PayLines amountIn={amountIn} token={token} feeBps={feeBps} balance={balance} inMiniPay={inMiniPay} />
          {error && <div className="notice-danger mt-4" role="alert">{error}</div>}
          <ActionBar note={blocker ? <span className="inline-flex items-center gap-1.5"><Icon name="info" size={16} />{blocker}</span> : <span>Paid once, from your wallet. Nothing is sent until you sign.</span>}>
            <button className="btn-primary flex-1 rounded-[20px]" disabled={blocker !== null} onClick={pay}>
              {/* The amount asked for; the exact total, fee included, is in the
                  lines above. Six decimals on a button read as a mistake. */}
              <Icon name="send" /> Pay {r.requested.amount} {token.symbol}
            </button>
          </ActionBar>
        </>
      ) : (
        <p className="mt-4 notice-warn">{blocker}</p>
      )}

      <p className="mt-6 text-center text-[13px]"><Link href="/" className="text-ink-3 underline-offset-2 hover:underline">Remesso home</Link></p>
    </div>
  );
}

/// An invoice line's total: its price times its quantity, exactly.
function lineTotal(each: string, quantity: number, decimals: number): string {
  const u = safeUnits(each, decimals);
  return u === null ? each : formatUnits(u * BigInt(quantity), decimals);
}

function safeUnits(amount: string, decimals: number): bigint | null {
  try {
    const v = parseUnits(amount, decimals);
    return v > 0n ? v : null;
  } catch {
    return null;
  }
}

function StatusPill({ paid, lapsed, status, overdue }: { paid: boolean; lapsed: boolean; status: string; overdue: boolean }) {
  const [label, cls] = paid
    ? ["Paid", "bg-naira/15 text-naira"]
    : lapsed
      ? [status === "declined" ? "Declined" : "Closed", "bg-sand text-ink-3"]
      : overdue
        ? ["Overdue", "bg-amber-soft text-amber"]
        : ["Unpaid", "bg-clay-soft text-clay-deep"];
  return <span className={`shrink-0 rounded-full px-2.5 py-1 text-[12px] font-medium ${cls}`}>{label}</span>;
}
