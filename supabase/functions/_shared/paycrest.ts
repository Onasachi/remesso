/// Paycrest: naira into a Nigerian bank account, paid from stablecoins on Celo.
///
/// One-off only, and never through the executor contract. Paycrest gives every
/// order its own deposit address, valid for minutes, while V5 pins one
/// destination per schedule for good — so a signed schedule cannot pay it.
/// Instead the sender's own wallet sends the order's exact amount straight to
/// the order's deposit address, and Paycrest's provider pays the bank. Refunds
/// go back to that same wallet. Remesso creates the order (the API key is
/// ours, behind KYB) and holds no funds at any point.
///
/// Pure where it can be: the HTTP client takes its key as an argument, and
/// everything a test needs to pin (amounts, status order, the webhook
/// signature) has no I/O. `paycrest.test.ts` pins them.

export const PAYCREST_API = (Deno.env.get("PAYCREST_API_URL") ?? "https://api.paycrest.io/v2").replace(/\/$/, "");

/// What Paycrest settles from Celo, from `GET /v2/tokens` (2026-12-10): USDT,
/// USDC and cNGN, all 6dp. `network` is Paycrest's own name for the chain.
/// `unitsPerUsd` scales the dollar cap, as `_shared/config.ts` does for runs:
/// cNGN at 1,300 rounded down, so a drifting naira only makes the cap stricter.
export const PAYCREST_NETWORK = "celo";
export const PAYCREST_TOKENS = [
  { symbol: "USDT", paycrest: "USDT", address: "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e", decimals: 6, unitsPerUsd: 1 },
  { symbol: "USDC", paycrest: "USDC", address: "0xceba9300f2b948710d2653dd7b07f33a8b32118c", decimals: 6, unitsPerUsd: 1 },
  { symbol: "cNGN", paycrest: "CNGN", address: "0xf6829d7393dae24509eb1e52ee8e572e2e271a4f", decimals: 6, unitsPerUsd: 1300 },
] as const;
export type PayoutToken = (typeof PAYCREST_TOKENS)[number];

export function payoutToken(address: string | null | undefined): PayoutToken | null {
  const a = (address ?? "").toLowerCase();
  return PAYCREST_TOKENS.find((t) => t.address === a) ?? null;
}

/// Per payout, in dollars. The ceiling mirrors the executor's per-run cap
/// (`MAX_RUN_AMOUNT_USDT`, $1,000) and has its own variable so the two can
/// part. The floor is ours; Paycrest's corridor minimum still applies and
/// comes back as a 400 on `amount`.
export const NAIRA_LIMITS = {
  minUsd: Number(Deno.env.get("NAIRA_PAYOUT_MIN_USD") ?? 1),
  maxUsd: Number(Deno.env.get("NAIRA_PAYOUT_MAX_USD") ?? 1000),
};

/// A decimal string, as Paycrest writes amounts ("10", "10.25"), into the
/// token's smallest units. Paycrest's `amountToTransfer` is what must arrive,
/// so anything past the token's decimals is rounded UP: under-paying an order
/// leaves it unfillable, over-paying by a millionth does not.
export function toUnits(decimal: string, decimals: number): bigint {
  const s = String(decimal).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`not a decimal amount: ${decimal}`);
  const [, whole, frac = ""] = m;
  const kept = frac.slice(0, decimals).padEnd(decimals, "0");
  const dropped = frac.slice(decimals);
  let units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(kept || "0");
  if (/[1-9]/.test(dropped)) units += 1n;
  return units;
}

/// Why a sender may not pay this amount, or null. `amount` is what the
/// recipient's naira is priced from, in the token (fees are added on top).
export function amountProblem(token: PayoutToken, amount: string): string | null {
  let units: bigint;
  try {
    units = toUnits(amount, token.decimals);
  } catch {
    return "enter an amount like 25 or 25.50";
  }
  const unit = 10n ** BigInt(token.decimals);
  const min = BigInt(Math.round(NAIRA_LIMITS.minUsd * 100)) * BigInt(token.unitsPerUsd) * unit / 100n;
  const max = BigInt(Math.round(NAIRA_LIMITS.maxUsd * 100)) * BigInt(token.unitsPerUsd) * unit / 100n;
  if (units < min) return `the smallest payout is ${NAIRA_LIMITS.minUsd * token.unitsPerUsd} ${token.symbol}`;
  if (units > max) return `the largest payout is ${NAIRA_LIMITS.maxUsd * token.unitsPerUsd} ${token.symbol}`;
  return null;
}

/// Paycrest's order statuses (v2). Not every one fires a webhook, and
/// deliveries can arrive out of order, so a status only ever moves forward.
export const STATUSES = [
  "initiated",
  "deposited",
  "pending",
  "fulfilling",
  "fulfilled",
  "validated",
  "settling",
  "settled",
  "refunding",
  "refunded",
  "expired",
  "cancelled",
] as const;
export type OrderStatus = (typeof STATUSES)[number];

export const FINAL: ReadonlySet<OrderStatus> = new Set(["settled", "refunded", "expired", "cancelled"]);

/// `validated` is the provider confirming the bank paid out; `settled` is the
/// order closing on-chain. Either means the naira has gone.
export const PAID: ReadonlySet<OrderStatus> = new Set(["validated", "settling", "settled"]);

const RANK: Record<OrderStatus, number> = {
  initiated: 0,
  deposited: 1,
  pending: 2,
  fulfilling: 3,
  fulfilled: 4,
  validated: 5,
  settling: 6,
  refunding: 6,
  settled: 7,
  refunded: 7,
  expired: 7,
  cancelled: 7,
};

export function isStatus(s: unknown): s is OrderStatus {
  return typeof s === "string" && (STATUSES as readonly string[]).includes(s);
}

/// The status to keep when `incoming` arrives on a row at `current`.
///
/// - Unknown strings change nothing: a status we can't name is not one we can
///   show a sender.
/// - A final status stays, except `expired` → `refunded`: a deposit that lands
///   after the deposit address lapsed is returned, and Paycrest says so with
///   `refunded` while the order itself stays expired. The sender needs to know
///   the money came back.
/// - Otherwise only forward, so a late `pending` never undoes `validated`.
export function nextStatus(current: OrderStatus, incoming: unknown): OrderStatus {
  if (!isStatus(incoming)) return current;
  if (FINAL.has(current)) return current === "expired" && incoming === "refunded" ? "refunded" : current;
  return RANK[incoming] >= RANK[current] ? incoming : current;
}

/// Paycrest signs a webhook with HMAC-SHA256 over the raw body, keyed by the
/// API secret, as lowercase hex in `X-Paycrest-Signature`. Compared in
/// constant time over the hex bytes.
export async function verifySignature(raw: string, header: string | null, secret: string): Promise<boolean> {
  if (!header || !secret) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const expected = new TextEncoder().encode([...mac].map((b) => b.toString(16).padStart(2, "0")).join(""));
  const got = new TextEncoder().encode(header.trim().toLowerCase());
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ expected[i];
  return diff === 0;
}

/// "0123456789" → "••••••6789". The full number goes to Paycrest once, when
/// the order is created, and is stored nowhere of ours.
export function maskAccount(n: string): string {
  return `••••••${n.slice(-4)}`;
}

export class PaycrestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly field?: string,
  ) {
    super(message);
  }
}

/// Paycrest's v2 envelope is `{status, message, data}`. A 400 for a routing
/// problem puts `{field, message}` in `data`; a 403 names "KYB" or "Sender".
export async function paycrest<T>(
  path: string,
  { apiKey, method = "GET", body }: { apiKey?: string; method?: string; body?: unknown } = {},
): Promise<T> {
  const res = await fetch(`${PAYCREST_API}${path}`, {
    method,
    headers: {
      ...(apiKey ? { "API-Key": apiKey } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({})) as {
    status?: string;
    message?: string;
    data?: unknown;
  };
  if (!res.ok || json.status === "error") {
    const d = json.data as { field?: string; message?: string } | null | undefined;
    const field = d && typeof d === "object" ? d.field : undefined;
    const msg = (d && typeof d === "object" && d.message) || json.message || `Paycrest answered ${res.status}`;
    throw new PaycrestError(msg, res.status, field);
  }
  return json.data as T;
}

export type Institution = { name: string; code: string; type: string; available?: boolean };

export type PaycrestOrder = {
  id: string;
  status: string;
  amount: string;
  rate: string;
  senderFee?: string;
  transactionFee?: string;
  reference?: string;
  txHash?: string | null;
  paymentReference?: string | null;
  providerAccount?: {
    network: string;
    receiveAddress: string;
    validUntil: string;
    amountToTransfer: string;
    currency: string;
  };
};

/// The columns to write when Paycrest tells us about an order — from
/// `GET /orders/{id}`, the cron or a webhook, all three through here. The
/// status only moves forward (`nextStatus`); the receipts are kept once seen.
export function orderPatch(
  current: string,
  order: { status?: unknown; txHash?: string | null; paymentReference?: string | null },
): Record<string, unknown> {
  const base = isStatus(current) ? current : "initiated";
  const status = nextStatus(base, order.status);
  return {
    status,
    ...(order.txHash ? { settle_tx_hash: String(order.txHash).slice(0, 100) } : {}),
    ...(order.paymentReference ? { payment_reference: String(order.paymentReference).slice(0, 200) } : {}),
    checked_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}
