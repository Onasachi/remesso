"use client";

/// Ask to be paid: a request, or an invoice (a request with an invoice's
/// number, items and due date). In MiniPay too: nothing here is signed. The
/// request reaches the payer's Remesso inbox when they are named, and its page
/// (`/r/[id]`) is a link anyone can pay from.
import Link from "next/link";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAccount } from "wagmi";
import { isAddress, parseUnits } from "viem";
import { emptyRecipient, PhoneField, type RecipientDraft } from "@/components/RecipientStep";
import { AmountField, toBase } from "@/components/PayFlow";
import { ActionBar } from "@/components/ui";
import { Icon } from "@/components/Icon";
import { ConnectButton } from "@/components/ConnectButton";
import { minRunUnits, type TokenInfo } from "@/lib/config";
import { useAllowedDirectTokens, useIsMiniPay } from "@/lib/hooks";
import { formatUnits } from "@/lib/format";
import { createRequest, requestUrl, shareRequest } from "@/lib/requests";

type Item = { description: string; quantity: string; amount: string };

export default function NewRequestPage() {
  const queryClient = useQueryClient();
  const { address, isConnected } = useAccount();
  const inMiniPay = useIsMiniPay();
  const tokens = useAllowedDirectTokens().filter((t) => !inMiniPay || t.miniPayVisible);

  const [kind, setKind] = useState<"request" | "invoice">("request");
  const [token, setToken] = useState<TokenInfo | null>(null);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [fromName, setFromName] = useState("");
  /// Who pays, optional. Their wallet (from a MiniPay number, a contact, or
  /// an address) puts the request in their inbox; without it, the link alone.
  const [payer, setPayer] = useState<RecipientDraft>(emptyRecipient);
  const [payerAddress, setPayerAddress] = useState("");
  const [number, setNumber] = useState("");
  const [items, setItems] = useState<Item[]>([{ description: "", quantity: "1", amount: "" }]);
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<string | null>(null);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("kind") === "invoice") setKind("invoice");
    const d = new Date();
    setNumber(`INV-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`);
    try {
      setFromName(localStorage.getItem("remesso.fromName") ?? "");
    } catch { /* storage blocked */ }
  }, []);

  const t = token ?? tokens[0];
  if (!isConnected || !address) {
    return (
      <div className="mt-6 space-y-4">
        <p className="text-[15px] text-ink-2">Connect your wallet to ask for a payment. It&rsquo;s paid into this wallet.</p>
        <ConnectButton className="btn-primary w-full">{(pending) => (pending ? "Connecting…" : "Connect wallet")}</ConnectButton>
      </div>
    );
  }
  if (!t) return <p className="mt-6 text-[14px] text-ink-3">Loading…</p>;

  const invoice = kind === "invoice";
  // An invoice's amount is its items' total.
  const total = invoice ? itemsTotal(items, t.decimals) : null;
  const units = invoice ? total : toBase(amount, t.decimals);
  const payerWallet = inMiniPay ? payer.walletAddress : payerAddress.trim();
  const payerBad = Boolean(payerWallet) && !isAddress(payerWallet);

  const blocker = !units
    ? invoice ? "Add an item with an amount" : "Enter an amount"
    : units < minRunUnits(t)
      ? `The smallest payment is ${formatUnits(minRunUnits(t), t.decimals)} ${t.symbol}`
      : payerBad
        ? "That payer address isn't complete"
        : payerWallet && payerWallet.toLowerCase() === address.toLowerCase()
          ? "You can't ask yourself to pay"
          : invoice && items.some((i) => (i.description.trim() === "") !== (i.amount.trim() === ""))
            ? "Each item needs a description and an amount"
            : null;

  async function submit() {
    if (!units || !address) return;
    setBusy(true);
    setError(null);
    try {
      try {
        localStorage.setItem("remesso.fromName", fromName.trim());
      } catch { /* storage blocked */ }
      const filled = items.filter((i) => i.description.trim() && i.amount.trim());
      const id = await createRequest({
        to: address,
        payer: payerWallet || null,
        amount: formatUnits(units, t.decimals).replace(/,/g, ""),
        token: t.symbol,
        from: fromName.trim() || null,
        note: note.trim() || null,
        kind,
        invoice: invoice
          ? {
            number: number.trim() || null,
            payerName: (inMiniPay ? payer.displayName : payer.displayName).trim() || null,
            dueDate: due || null,
            items: filled.map((i) => ({ description: i.description.trim(), quantity: Number(i.quantity) || 1, amount: i.amount.trim() })),
          }
          : undefined,
      });
      await queryClient.invalidateQueries({ queryKey: ["my-requests"] });
      setMade(id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (made) return <Made id={made} invoice={invoice} />;

  return (
    <div className="pb-bar">
      <div className="seg mt-2 grid-cols-2" role="tablist" aria-label="What to make">
        {(["request", "invoice"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={kind === k} onClick={() => setKind(k)} className={`seg-item ${kind === k ? "seg-on" : ""}`}>
            <Icon name={k === "request" ? "request_quote" : "receipt_long"} size={18} />
            {k === "request" ? "Request" : "Invoice"}
          </button>
        ))}
      </div>
      <p className="mt-3 text-[14px] text-ink-2">
        {invoice
          ? "An invoice with its items and a due date. Share the link; they pay it once, from their wallet."
          : "Ask someone to pay you, once. Share the link; they pay it from their wallet."}
      </p>

      <div className="mt-6 space-y-6">
        <div>
          <p className="label">Paid in</p>
          <div className="grid grid-cols-4 gap-2">
            {tokens.slice(0, inMiniPay ? 4 : 8).map((x) => (
              <button key={x.symbol} type="button" onClick={() => setToken(x)} aria-pressed={x.symbol === t.symbol}
                className={`tile min-h-11 px-1 text-center text-[15px] font-medium ${x.symbol === t.symbol ? "tile-on" : ""}`}>
                {x.symbol}
              </button>
            ))}
          </div>
        </div>

        {invoice ? (
          <Items items={items} setItems={setItems} symbol={t.symbol} total={total} decimals={t.decimals} />
        ) : (
          <AmountField value={amount} onChange={setAmount} symbol={t.symbol} label="You receive" />
        )}

        <Field label={invoice ? "Notes (optional)" : "What's it for? (optional)"} value={note} onChange={setNote} max={120} placeholder={invoice ? "Thanks for your business" : "Rent for December"} />
        <Field label="Your name (shown to them)" value={fromName} onChange={setFromName} max={40} placeholder="Ada's Bakery" />

        <div className="rounded-[20px] border border-line p-4">
          <p className="text-[15px] font-medium text-ink">Who&rsquo;s paying? <span className="font-normal text-ink-3">Optional</span></p>
          <p className="mt-1 text-[13px] text-ink-2">
            Named, it shows in their Remesso inbox. Either way you get a link to send them.
          </p>
          <div className="mt-4 space-y-4">
            <Field label="Their name" value={payer.displayName} onChange={(v) => setPayer({ ...payer, displayName: v })} max={60} placeholder="Tunde" />
            {inMiniPay ? (
              <PhoneField value={payer} set={(p) => setPayer({ ...payer, ...p })} sender={address} />
            ) : (
              <div>
                <label className="label" htmlFor="payer-address">Their wallet address</label>
                <input id="payer-address" className={`field mono ${payerBad ? "field-invalid" : ""}`} placeholder="0x…" spellCheck={false}
                  autoComplete="off" autoCapitalize="none" value={payerAddress} onChange={(e) => setPayerAddress(e.target.value.trim())} />
              </div>
            )}
          </div>
        </div>

        {invoice && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Invoice number" value={number} onChange={setNumber} max={40} />
            <div>
              <label className="label" htmlFor="due">Due date</label>
              <input id="due" type="date" className="field" value={due} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setDue(e.target.value)} />
            </div>
          </div>
        )}
      </div>

      {error && <div className="notice-danger mt-4" role="alert">{error}</div>}

      <ActionBar note={blocker ? <span className="inline-flex items-center gap-1.5"><Icon name="info" size={16} />{blocker}</span> : undefined}>
        <button className="btn-primary flex-1 rounded-[20px]" disabled={blocker !== null || busy} onClick={submit}>
          <Icon name={invoice ? "receipt_long" : "request_quote"} />
          {busy ? "Creating…" : invoice ? "Create invoice" : "Create request"}
        </button>
      </ActionBar>
    </div>
  );
}

function itemsTotal(items: Item[], decimals: number): bigint | null {
  let sum = 0n;
  for (const i of items) {
    if (!i.amount.trim()) continue;
    const q = Number(i.quantity || "1");
    if (!Number.isInteger(q) || q < 1) return null;
    try {
      sum += parseUnits(i.amount.trim(), decimals) * BigInt(q);
    } catch {
      return null;
    }
  }
  return sum > 0n ? sum : null;
}

function Items({ items, setItems, symbol, total, decimals }: {
  items: Item[];
  setItems: (i: Item[]) => void;
  symbol: string;
  total: bigint | null;
  decimals: number;
}) {
  const set = (k: number, patch: Partial<Item>) => setItems(items.map((it, i) => (i === k ? { ...it, ...patch } : it)));
  return (
    <div>
      <p className="label">Items</p>
      <ul className="space-y-2">
        {items.map((it, k) => (
          <li key={k} className="flex items-center gap-2">
            <input className="field min-w-0 flex-[3]" placeholder="Description" maxLength={80} value={it.description} onChange={(e) => set(k, { description: e.target.value })} />
            <input className="field w-14 flex-none text-center" inputMode="numeric" aria-label="Quantity" value={it.quantity} onChange={(e) => set(k, { quantity: e.target.value.replace(/[^0-9]/g, "") })} />
            <input className="field min-w-0 flex-[2]" inputMode="decimal" placeholder="Price" aria-label={`Price in ${symbol}`} value={it.amount} onChange={(e) => set(k, { amount: e.target.value.replace(/[^0-9.]/g, "") })} />
            {items.length > 1 && (
              <button type="button" className="btn-ghost h-10 w-10 shrink-0 px-0" aria-label="Remove item" onClick={() => setItems(items.filter((_, i) => i !== k))}>
                <Icon name="close" size={18} />
              </button>
            )}
          </li>
        ))}
      </ul>
      {items.length < 20 && (
        <button type="button" className="btn-ghost btn-sm mt-2" onClick={() => setItems([...items, { description: "", quantity: "1", amount: "" }])}>
          <Icon name="add" size={18} /> Add item
        </button>
      )}
      <p className="mt-3 flex items-baseline justify-between border-t border-line pt-3">
        <span className="text-[14px] text-ink-2">Total</span>
        <span className="font-display text-[28px] text-ink">{total ? formatUnits(total, decimals) : "0"} <span className="text-[14px] text-ink-3">{symbol}</span></span>
      </p>
    </div>
  );
}

function Field({ label, value, onChange, max, placeholder }: {
  label: string; value: string; onChange: (v: string) => void; max: number; placeholder?: string;
}) {
  const id = label.toLowerCase().replace(/[^a-z]+/g, "-");
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <input id={id} className="field" maxLength={max} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/// Made: the link to send, and the way to share it.
function Made({ id, invoice }: { id: string; invoice: boolean }) {
  const url = requestUrl(id);
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-6 animate-rise">
      <div className="rounded-[20px] bg-clay-soft/70 p-5">
        <Icon name="check_circle" size={28} fill className="text-naira" />
        <p className="mt-2 font-display text-[24px] text-ink">{invoice ? "Invoice ready" : "Request ready"}</p>
        <p className="mt-1 text-[14px] text-ink-2">Send them the link. When they pay, it lands in this wallet and shows here as paid.</p>
      </div>
      <div className="mt-4 grid gap-2">
        <button type="button" className="btn-primary w-full" onClick={() => shareRequest(id, invoice).catch(() => undefined)}>
          <Icon name="share" /> Share link
        </button>
        <button type="button" className="btn-soft w-full" onClick={async () => {
          await navigator.clipboard?.writeText(url).catch(() => undefined);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        }}>
          <Icon name={copied ? "check" : "content_copy"} /> {copied ? "Copied" : "Copy link"}
        </button>
        <Link href={`/r/${id}`} className="btn-ghost w-full">View {invoice ? "invoice" : "request"}</Link>
      </div>
    </div>
  );
}
