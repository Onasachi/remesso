"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount, useWriteContract } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import { erc20Abi } from "@/lib/abi";
import { NAIRA_PAYOUT_TOKENS, NAIRA_PAYOUTS_ENABLED, USDT, type TokenInfo } from "@/lib/config";
import { formatExact, formatUnits, parseUnits, relativeTime, countdown } from "@/lib/format";
import { useIsMiniPay, useUsdtBalance } from "@/lib/hooks";
import {
  naira,
  nairaBanks,
  nairaCreate,
  nairaQuote,
  nairaSubmit,
  nairaVerify,
  STAGE_COPY,
  stageOf,
  useNairaPayouts,
  type NairaPayout,
} from "@/lib/naira";
import { ensureSender } from "@/lib/supabase";
import { ensureCelo, txOverrides } from "@/lib/tx";
import { wagmiConfig } from "@/lib/wagmi";
import { ActionBar, MINIPAY_DEPOSIT_URL, Row, Sheet, Skeleton } from "@/components/ui";
import { ConnectButton } from "@/components/ConnectButton";
import { Icon } from "@/components/Icon";

/// Send naira to a Nigerian bank account, once.
///
/// Through Paycrest. The sender's own wallet sends an order's exact amount to
/// that order's deposit address, and Paycrest's provider pays the bank; a
/// payout that can't be made comes back to the same wallet. Remesso creates
/// the order and holds nothing. Not a schedule: every order has its own
/// deposit address, and a schedule pins one for good.
///
/// MiniPay: no address is shown or typed anywhere here — the recipient is a
/// bank account, and the deposit address goes from Paycrest to the wallet
/// without being rendered.
export default function NairaPayoutPage() {
  const router = useRouter();
  const { address, isConnected } = useAccount();
  const inMiniPay = useIsMiniPay();
  const { writeContractAsync } = useWriteContract();

  const tokens = NAIRA_PAYOUT_TOKENS.filter((t) => !inMiniPay || t.miniPayVisible);
  const [token, setToken] = useState<TokenInfo>(USDT);
  const [amount, setAmount] = useState("");
  const [bankCode, setBankCode] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [typedName, setTypedName] = useState("");

  const [order, setOrder] = useState<(NairaPayout & { units: string }) | null>(null);
  const [busy, setBusy] = useState<null | "creating" | "signing" | "confirming">(null);
  const [error, setError] = useState<string | null>(null);
  // Set the moment the wallet hands back a hash. From then on this order is
  // paid or on its way: a second tap would send it twice.
  const [sentHash, setSentHash] = useState<string | null>(null);

  const balance = useUsdtBalance(token.address);

  const units = useMemo(() => {
    try {
      return parseUnits(amount, token.decimals);
    } catch {
      return null;
    }
  }, [amount, token]);

  const banks = useQuery({
    queryKey: ["naira-banks"],
    queryFn: nairaBanks,
    staleTime: 24 * 3600_000,
    retry: 1,
    enabled: NAIRA_PAYOUTS_ENABLED && isConnected,
  });

  // The name the bank holds, asked once the bank and all ten digits are in.
  // `accountName: null` means the account exists but the bank wouldn't say
  // whose it is; then the sender types it.
  const accountOk = Boolean(bankCode) && /^[0-9]{10}$/.test(accountNumber);
  const holder = useQuery({
    queryKey: ["naira-verify", bankCode, accountNumber],
    queryFn: () => nairaVerify(bankCode, accountNumber),
    enabled: accountOk,
    staleTime: 3600_000,
    retry: false,
  });

  // An estimate while typing. The order is the price; this is the preview.
  const [debounced, setDebounced] = useState(amount);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(amount), 500);
    return () => clearTimeout(t);
  }, [amount]);
  const quote = useQuery({
    queryKey: ["naira-quote", token.address, debounced],
    queryFn: () => nairaQuote(token.address, debounced),
    enabled: Boolean(units && units > 0n && debounced === amount),
    staleTime: 30_000,
    retry: false,
  });

  if (!NAIRA_PAYOUTS_ENABLED) {
    return (
      <Shell>
        <p className="notice-info mt-4">Sending to a Nigerian bank account isn&rsquo;t available yet.</p>
      </Shell>
    );
  }
  if (!isConnected) {
    return (
      <Shell>
        <p className="mt-3 text-[14px] text-ink-2">Connect your wallet to send naira to a bank account.</p>
        <div className="mt-5">
          <ConnectButton className="btn-primary w-full">
            {(pending) => (pending ? "Connecting…" : "Connect wallet")}
          </ConnectButton>
        </div>
      </Shell>
    );
  }

  const name = holder.data?.accountName ?? null;
  const nameNeeded = holder.isSuccess && !name;
  const nameReady = Boolean(name) || (nameNeeded && typedName.trim().length >= 3);
  const short = units !== null && balance.data !== undefined && units > balance.data;
  const ready = Boolean(units && units > 0n) && accountOk && nameReady && !short && !busy;

  async function review() {
    if (!address) return;
    setError(null);
    setBusy("creating");
    try {
      // The refund address is the sender row's wallet; bind it to this one.
      await ensureSender(address);
      setOrder(
        await nairaCreate({
          token: token.address,
          amount: amount.trim(),
          bankCode,
          accountNumber,
          accountName: name ? undefined : typedName.trim(),
          wallet: address,
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function send() {
    if (!order?.receive_address || sentHash) return;
    setError(null);
    try {
      await ensureCelo();
      const need = BigInt(order.units);
      const have = (await balance.refetch()).data;
      if (have !== undefined && have < need) {
        setError(`You need ${formatExact(need, token.decimals)} ${token.symbol} in this wallet.`);
        return;
      }
      setBusy("signing");
      const hash = await writeContractAsync({
        address: token.address,
        abi: erc20Abi,
        functionName: "transfer",
        args: [order.receive_address as `0x${string}`, need],
        ...txOverrides(),
      });
      // The hash is recorded before waiting: a sender who closes the app now
      // still finds the payout marked as sent.
      setSentHash(hash);
      setBusy("confirming");
      await nairaSubmit(order.id, hash).catch(() => undefined);
      const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, confirmations: 1 });
      if (receipt.status !== "success") {
        // Reverted: nothing moved, so this order may be paid again.
        setSentHash(null);
        throw new Error("The transfer didn't go through. Nothing was sent.");
      }
      router.push(`/naira/${order.id}`);
    } catch (e) {
      const msg = (e as Error).message ?? "";
      setError(/reject|denied|cancel/i.test(msg) ? "You cancelled. Nothing was sent." : msg.split("\n")[0]);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Shell>
      <div className="pb-bar">
        <p className="mt-2 text-[14px] text-ink-2">
          Pay from your {inMiniPay ? "MiniPay " : ""}wallet. Paycrest turns it into naira and pays the account, usually
          within minutes.
        </p>

        {/* What they send in. */}
        <section className="mt-6">
          <p className="label">Pay with</p>
          <div className={`grid gap-2 ${tokens.length >= 3 ? "grid-cols-3" : "grid-cols-2"}`}>
            {tokens.map((t) => (
              <button
                key={t.symbol}
                type="button"
                onClick={() => setToken(t)}
                className={`tile ${t.symbol === token.symbol ? "tile-on" : ""}`}
              >
                <span className="text-[15px] font-medium text-ink">{t.symbol}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="mt-5">
          <label className="label" htmlFor="amount">
            Amount in {token.symbol}
          </label>
          <input
            id="amount"
            className={`field text-lg ${short ? "field-invalid" : ""}`}
            inputMode="decimal"
            placeholder={token.currency === "NGN" ? "20000" : "20"}
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
          />
          <p className="hint">
            {balance.data !== undefined && (
              <>You have {formatUnits(balance.data, token.decimals)} {token.symbol}. </>
            )}
            {quote.data ? (
              <span className="text-ink">
                They get about <strong>{naira(quote.data.naira)}</strong> at {naira(quote.data.rate)} per {token.symbol}.
              </span>
            ) : quote.isError ? (
              <span className="text-danger">{(quote.error as Error).message}</span>
            ) : null}
          </p>
          {short && inMiniPay && (
            <a href={MINIPAY_DEPOSIT_URL} className="btn-soft btn-sm mt-2">
              Add money
            </a>
          )}
        </section>

        {/* Whose account. */}
        <section className="mt-6 space-y-5">
          <BankPicker
            banks={banks.data}
            loading={banks.isLoading}
            failed={banks.isError ? (banks.error as Error).message : null}
            value={bankCode}
            onChange={setBankCode}
          />

          <div>
            <label className="label" htmlFor="account-number">
              Account number
            </label>
            <input
              id="account-number"
              className="field mono text-lg"
              inputMode="numeric"
              maxLength={10}
              placeholder="0123456789"
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, "").slice(0, 10))}
            />
          </div>

          {accountOk && holder.isFetching && <Skeleton className="h-20 w-full" />}
          {accountOk && holder.isError && <p className="notice-danger">{(holder.error as Error).message}</p>}
          {accountOk && name && (
            <div className="animate-rise rounded-xl bg-naira-soft px-4 py-3.5">
              <p className="eyebrow text-naira">Account name</p>
              <p className="mt-1 font-display text-[22px] leading-tight text-ink">{name}</p>
              <p className="mt-1.5 text-[13px] leading-relaxed text-ink-2">
                Make sure this is the right person. Naira sent to a bank account can&rsquo;t be recalled.
              </p>
            </div>
          )}
          {accountOk && nameNeeded && (
            <div>
              <p className="notice-warn">
                The bank confirmed this account exists but didn&rsquo;t give a name. Type the account holder&rsquo;s
                name, and make sure the number is right: naira sent to a bank account can&rsquo;t be recalled.
              </p>
              <input
                className="field mt-3"
                placeholder="Account holder's name"
                maxLength={100}
                value={typedName}
                onChange={(e) => setTypedName(e.target.value)}
              />
            </div>
          )}
        </section>

        {error && !order && <p className="notice-danger mt-5">{error}</p>}

        <Recent />
      </div>

      <ActionBar>
        <button className="btn-primary flex-1" disabled={!ready} onClick={review}>
          {busy === "creating" ? "Getting today's rate…" : "Review"}
        </button>
      </ActionBar>

      <Sheet
        open={Boolean(order)}
        onClose={() => {
          if (busy) return;
          if (sentHash) return router.push(`/naira/${order!.id}`);
          setOrder(null);
          setError(null);
        }}
        title="Check and send"
      >
        {order && (
          <ReviewOrder
            order={order}
            token={token}
            busy={busy}
            error={error}
            sent={Boolean(sentHash)}
            onSend={send}
          />
        )}
      </Sheet>
    </Shell>
  );
}

function ReviewOrder({
  order,
  token,
  busy,
  error,
  sent,
  onSend,
}: {
  order: NairaPayout & { units: string };
  token: TokenInfo;
  busy: null | "creating" | "signing" | "confirming";
  error: string | null;
  sent: boolean;
  onSend: () => void;
}) {
  const left = useCountdown(order.valid_until);
  // Half a minute of margin: a deposit that lands after the address lapses
  // is refunded, not paid out.
  const lapsed = left !== null && left <= 30_000;
  const receives = Number(order.amount) * Number(order.rate ?? 0);
  const total = BigInt(order.units);
  const fees = total - parseUnits(order.amount, token.decimals);

  return (
    <div>
      <dl className="divide-y divide-line/60">
        <Row label="They get">
          <span className="font-display text-[22px] text-naira">{naira(receives)}</span>
        </Row>
        <Row label="To" sub={`${order.bank_name ?? order.bank_code} · ${order.account_masked}`}>
          {order.account_name}
        </Row>
        <Row label="Rate">
          {naira(order.rate)} per {token.symbol}
        </Row>
        <Row
          label="You send"
          sub={fees > 0n ? `Includes ${formatExact(fees, token.decimals)} ${token.symbol} in fees` : undefined}
        >
          {formatExact(total, token.decimals)} {token.symbol}
        </Row>
      </dl>
      <p className="hint">
        {sent
          ? null
          : lapsed
          ? "This rate has expired. Close this and review again for a fresh one."
          : left !== null
            ? `Rate held for ${countdown(left)}. If the bank transfer can't be made, your ${token.symbol} comes back to this wallet.`
            : null}
      </p>
      {error && <p className="notice-danger mt-3">{error}</p>}
      {sent && !busy ? (
        <Link href={`/naira/${order.id}`} className="btn-primary mt-4 w-full">
          Your payment was sent. See where it is
        </Link>
      ) : (
      <button className="btn-primary mt-4 w-full" disabled={Boolean(busy) || lapsed} onClick={onSend}>
        {busy === "signing"
          ? "Confirm in your wallet…"
          : busy === "confirming"
            ? "Sending…"
            : `Send ${formatExact(total, token.decimals)} ${token.symbol}`}
      </button>
      )}
    </div>
  );
}

/// 448 banks and fintechs: a search box over a list, not a select a thumb
/// has to scroll.
function BankPicker({
  banks,
  loading,
  failed,
  value,
  onChange,
}: {
  banks?: { code: string; name: string }[];
  loading: boolean;
  failed: string | null;
  value: string;
  onChange: (code: string) => void;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const chosen = banks?.find((b) => b.code === value);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (banks ?? []).filter((b) => !s || b.name.toLowerCase().includes(s)).slice(0, 30);
  }, [banks, q]);

  return (
    <div>
      <label className="label" htmlFor="bank-search">
        Bank
      </label>
      {chosen && !open ? (
        <button type="button" className="field flex items-center justify-between text-left" onClick={() => setOpen(true)}>
          <span>{chosen.name}</span>
          <span className="text-[13px] text-ink-3">Change</span>
        </button>
      ) : (
        <>
          <input
            id="bank-search"
            className="field"
            placeholder={loading ? "Loading banks…" : "Search: OPay, GTBank, Moniepoint…"}
            disabled={loading || Boolean(failed)}
            value={q}
            onFocus={() => setOpen(true)}
            onChange={(e) => setQ(e.target.value)}
          />
          {open && banks && (
            <ul className="mt-2 max-h-64 overflow-y-auto rounded-xl border border-line bg-surface">
              {shown.length === 0 && <li className="px-4 py-3 text-[14px] text-ink-3">No bank by that name</li>}
              {shown.map((b) => (
                <li key={b.code}>
                  <button
                    type="button"
                    className="w-full px-4 py-3 text-left text-[15px] text-ink hover:bg-sand"
                    onClick={() => {
                      onChange(b.code);
                      setQ("");
                      setOpen(false);
                    }}
                  >
                    {b.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {failed && <p className="hint text-danger">{failed}</p>}
    </div>
  );
}

function Recent() {
  const { data } = useNairaPayouts();
  if (!data?.length) return null;
  return (
    <section className="mt-10">
      <h2 className="eyebrow">Recent</h2>
      <ul className="mt-2 space-y-2">
        {data.map((p) => {
          const stage = STAGE_COPY[stageOf(p)];
          return (
            <li key={p.id}>
              <Link href={`/naira/${p.id}`} className="card flex items-center justify-between gap-3 !p-4">
                <span className="min-w-0">
                  <span className="block truncate text-[15px] text-ink">{p.account_name}</span>
                  <span className="block text-[13px] text-ink-3">
                    {p.amount} {p.token_symbol} · {relativeTime(p.created_at)}
                  </span>
                </span>
                <span className={`shrink-0 text-[13px] ${stage.tone === "good" ? "text-naira" : "text-ink-2"}`}>
                  {stage.label}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-2">
      <Link href="/" className="inline-flex items-center gap-1 text-[13px] text-ink-3">
        <Icon name="arrow_back" size={16} /> Home
      </Link>
      <h1 className="mt-4 font-display text-[30px] leading-tight text-ink">Send to a Nigerian bank</h1>
      {children}
    </div>
  );
}

function useCountdown(iso: string | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return iso ? new Date(iso).getTime() - now : null;
}
