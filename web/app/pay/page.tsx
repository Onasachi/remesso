"use client";

/// Pay someone, once. Every payment is made by its payer, now, in their own
/// wallet (`lib/payOnce.ts`): Remesso makes no automated payments.
///
/// A link (`/pay?to=…&amount=…`) can fill it in. A link naming a request
/// (`req=`) goes to that request's own page instead, which says what it is
/// for and binds the payment to it.
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAccount } from "wagmi";
import { isAddress } from "viem";
import { RecipientStep, emptyRecipient, type RecipientDraft } from "@/components/RecipientStep";
import { AmountField, friendlyError, PayLines, PaySigning, toBase } from "@/components/PayFlow";
import { ActionBar } from "@/components/ui";
import { Icon } from "@/components/Icon";
import { ConnectButton } from "@/components/ConnectButton";
import { isConfigured, minRunUnits } from "@/lib/config";
import { useAllowance, useFeeBps, useIsMiniPay, useUsdtBalance } from "@/lib/hooks";
import { formatUnits } from "@/lib/format";
import { grossFor } from "@/lib/fee";
import { isEmptyPayLink, parsePayLink, type PayLink } from "@/lib/payLink";
import { payOnce, type PayPhase } from "@/lib/payOnce";

export default function PayPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { address, isConnected } = useAccount();
  const inMiniPay = useIsMiniPay();
  const [step, setStep] = useState(0);
  const [recipient, setRecipient] = useState<RecipientDraft>(emptyRecipient);
  const [amount, setAmount] = useState("");
  /// A link's amount is what the recipient asked to receive; the payer sends
  /// it plus the fee.
  const [receive, setReceive] = useState(false);
  const [fromLink, setFromLink] = useState<PayLink | null>(null);
  const [phase, setPhase] = useState<PayPhase | null>(null);
  const [error, setError] = useState<string | null>(null);

  const token = recipient.token;
  const { data: feeBps } = useFeeBps();
  const { data: allowance } = useAllowance(token.address);
  const { data: balance } = useUsdtBalance(token.address);
  const typed = toBase(amount, token.decimals);
  const amountIn = receive ? (typed && feeBps !== undefined ? grossFor(typed, feeBps) : null) : typed;

  useEffect(() => {
    const link = parsePayLink(window.location.search);
    if (isEmptyPayLink(link)) return;
    if (link.request) {
      router.replace(`/r/${link.request}`);
      return;
    }
    setFromLink(link);
    setRecipient((r) => ({
      ...r,
      displayName: r.displayName || link.name || "",
      walletAddress: isAddress(r.walletAddress) ? r.walletAddress : link.to ?? r.walletAddress,
      token: link.token ?? r.token,
    }));
    if (link.amount) {
      setAmount(link.amount);
      setReceive(true);
    }
  }, [router]);

  if (!isConfigured()) return <div className="notice-warn mt-2">The contract address is not configured.</div>;
  if (!isConnected || !address) {
    return (
      <div className="mt-6 space-y-4">
        <p className="text-[15px] text-ink-2">Connect your wallet to pay.</p>
        <ConnectButton className="btn-primary w-full">{(pending) => (pending ? "Connecting…" : "Connect wallet")}</ConnectButton>
      </div>
    );
  }

  const blocker =
    step === 0
      ? !recipient.displayName.trim()
        ? "Add a name to continue"
        : !isAddress(recipient.walletAddress)
          ? inMiniPay ? "Find their MiniPay number to continue" : "Enter their wallet address to continue"
          : null
      : receive && typed && feeBps === undefined
        ? "Reading Remesso's fee"
        : !amountIn
          ? "Enter an amount"
          : amountIn < minRunUnits(token)
            ? `The smallest payment is ${formatUnits(minRunUnits(token), token.decimals)} ${token.symbol}`
            : balance !== undefined && balance < amountIn
              ? `Not enough ${token.symbol}`
              : null;

  async function pay() {
    if (!amountIn || !address) return;
    setError(null);
    try {
      const r = await payOnce({
        payer: address,
        to: recipient.walletAddress as `0x${string}`,
        amountIn,
        token,
        label: recipient.displayName,
        phoneMasked: recipient.phoneMasked || null,
        onPhase: setPhase,
      });
      await queryClient.invalidateQueries({ queryKey: ["schedules"] });
      router.push(`/schedules/${r.rowId}?paid=1`);
    } catch (e) {
      setError(friendlyError((e as Error).message));
    } finally {
      setPhase(null);
    }
  }

  return (
    <div className="pb-bar">
      <h1 className="mt-2 font-display text-[28px] text-ink">Pay</h1>
      <p className="mt-1 text-[14px] text-ink-2">Once, now, from your wallet. Nothing is sent until you sign.</p>

      {phase ? (
        <PaySigning
          name={recipient.displayName}
          amount={amountIn ? formatUnits(amountIn, token.decimals) : "—"}
          symbol={token.symbol}
          phase={phase}
          approving={allowance === undefined || (amountIn !== null && allowance < amountIn)}
        />
      ) : (
        <div key={step} className="animate-rise mt-6">
          {step === 0 && (
            <>
              {fromLink && (
                <div className="notice-info mb-4">
                  <p className="font-medium">A payment link filled this in.</p>
                  <p className="mt-1 text-sm">
                    {fromLink.note ? `"${fromLink.note}" ` : ""}Check this is who you mean to pay. Nothing is sent until you sign.
                  </p>
                </div>
              )}
              <RecipientStep value={recipient} onChange={setRecipient} />
            </>
          )}
          {step === 1 && (
            <>
              <AmountField
                value={amount}
                onChange={(v) => { setAmount(v); setReceive(false); }}
                symbol={token.symbol}
                label={receive ? `${recipient.displayName || "They"} receive` : "Amount"}
              />
              <PayLines amountIn={amountIn} token={token} feeBps={feeBps} balance={balance} inMiniPay={inMiniPay} />
            </>
          )}
        </div>
      )}

      {error && <div className="notice-danger mt-4 animate-rise" role="alert">{error}</div>}

      <ActionBar
        note={!phase && blocker ? (
          <span className="inline-flex items-center gap-1.5"><Icon name="info" size={16} />{blocker}</span>
        ) : undefined}
      >
        {step > 0 && (
          <button className="btn-ghost w-12 shrink-0 rounded-full px-0" disabled={Boolean(phase)} onClick={() => setStep(0)} aria-label="Back">
            <Icon name="arrow_back" />
          </button>
        )}
        {step === 0 ? (
          <button className="btn-primary flex-1 rounded-[20px]" disabled={blocker !== null} onClick={() => setStep(1)}>
            Continue
            <Icon name="arrow_forward" />
          </button>
        ) : (
          <button className="btn-primary flex-1 rounded-[20px]" disabled={blocker !== null || Boolean(phase)} onClick={pay}>
            {phase ? "Waiting for your wallet…" : <><Icon name="send" />Pay {amountIn ? `${formatUnits(amountIn, token.decimals)} ${token.symbol}` : ""}</>}
          </button>
        )}
      </ActionBar>
    </div>
  );
}
