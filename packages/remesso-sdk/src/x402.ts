/// A paywall for your own API: each call is paid over x402, in stablecoins on
/// Celo, into your agent ID's wallet (or any address you name).
///
///   import { x402Paywall } from "remesso-sdk/x402";
///   export default { fetch: x402Paywall({ agentId: 12n, price: "0.01", facilitator: { apiKey } }, handler) };
///
/// The same protocol Remesso's own paid services speak (supabase/functions/
/// _shared/x402.ts), for any fetch-style server: Deno, Bun, Cloudflare,
/// Hono, Next.js route handlers, or Node through an adapter.
///
/// Order, and why:
///  1. No payment: 402, with the price in every accepted asset. v2 in the
///     `PAYMENT-REQUIRED` header (what `@x402/fetch` reads), v1 in the body.
///  2. Verify the signed payment with the facilitator. Nothing has moved.
///  3. Run your handler. A response of 400 or more is returned as is and
///     nothing is charged: a caller whose call failed isn't charged.
///  4. Settle. Only a settled payment releases the handler's response, with
///     the receipt in `PAYMENT-RESPONSE`.
///
/// The facilitator submits the transfer and pays its gas, so the payer needs
/// no CELO and you run no payment infrastructure. Celo's facilitator needs an
/// API key (x402.celo.org).
///
/// Where the money goes comes from the registry's getAgentWallet when you give
/// an agentId, re-read at most once a minute; an ID with no wallet answers 503
/// and charges nobody.
import { createPublicClient, getAddress, http, isAddress, type Address, type PublicClient } from "viem";
import { celo } from "viem/chains";
import { registryAbi } from "./abi.js";
import { REGISTRY } from "./deployment.js";

/// The assets a paywall can take. The EIP-712 `name` is the token's domain,
/// not its symbol (USA₮ signs as "Tether America USD"), and the addresses are
/// the tokens, never their 18dp fee-currency adapters, which report the same
/// symbol. Copied from Remesso's own x402 seller; test/x402.test.ts holds the
/// two equal. `unitsPerUsd` prices a dollar amount in each currency, rounded
/// down, as Remesso's backend does.
export const X402_ASSETS = [
  { symbol: "USDC", address: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C", name: "USDC", version: "2", decimals: 6, unitsPerUsd: 1 },
  { symbol: "USDT", address: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e", name: "Tether USD", version: "1", decimals: 6, unitsPerUsd: 1 },
  { symbol: "USAT", address: "0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771", name: "Tether America USD", version: "1", decimals: 6, unitsPerUsd: 1 },
  { symbol: "wARS", address: "0x0DC4F92879B7670e5f4e4e6e3c801D229129D90D", name: "Peso Argentino", version: "1", decimals: 18, unitsPerUsd: 1500, transfer: "permit2" },
  { symbol: "wBRL", address: "0xD76f5Faf6888e24D9F04Bf92a0c8B921FE4390e0", name: "Real Brasileño", version: "1", decimals: 18, unitsPerUsd: 5, transfer: "permit2" },
  { symbol: "wCOP", address: "0x8a1D45e102e886510e891d2Ec656a708991e2D76", name: "Peso Colombiano", version: "1", decimals: 18, unitsPerUsd: 3100, transfer: "permit2" },
  { symbol: "wMXN", address: "0x337E7456B420bD3481e7FA61fA9850343d610d34", name: "Peso Mexicano", version: "1", decimals: 18, unitsPerUsd: 18, transfer: "permit2" },
  { symbol: "wCLP", address: "0x61D450a098b6a7f69fC4b98CE68198fe59768651", name: "Peso Chileno", version: "1", decimals: 18, unitsPerUsd: 950, transfer: "permit2" },
  { symbol: "wPEN", address: "0x4F34c8b3b5FB6D98Da888F0feA543d4d9C9F2eBE", name: "Sol Peruano", version: "1", decimals: 18, unitsPerUsd: 3, transfer: "permit2" },
] as const;

export type X402AssetSymbol = (typeof X402_ASSETS)[number]["symbol"];

const NETWORK = "eip155:42220";
const NETWORK_V1 = "celo";
const FACILITATOR = "https://api.x402.celo.org";

export type X402Requirement = {
  scheme: "exact";
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string; assetTransferMethod?: "permit2" };
};

export type X402Paid = {
  /** The settlement transaction, from the facilitator. */
  txHash: string | null;
  payer: string | null;
  asset: { symbol: string; address: string };
  /** What was paid, in the asset's base units. */
  amount: string;
  payTo: Address;
  resource: string;
};

export type X402PaywallOptions = {
  /** Your agent ID: payments go to its registered wallet. Or give `payTo`. */
  agentId?: bigint | number | string;
  /** An address to be paid at, instead of an agent ID. */
  payTo?: string;
  /** The price of one call in US dollars, e.g. "0.01". Up to 6 decimals. */
  price: string;
  /** Which assets to accept. Default USDC, USDT and USA₮. */
  assets?: readonly X402AssetSymbol[];
  description?: string;
  mimeType?: string;
  facilitator: { apiKey: string; url?: string };
  /** For the agent ID lookup. Default forno. */
  rpcUrl?: string;
  /** Your ERC-8021 builder codes, declared so the facilitator can tag settlements. */
  builderCodes?: readonly string[];
  /** Called after each settled payment, before the response is returned. Throwing does not undo the payment. */
  onPaid?: (paid: X402Paid) => void | Promise<void>;
  /** For tests: the fetch used to reach the facilitator. */
  fetch?: typeof fetch;
  /** For tests: the client used to read the registry. */
  publicClient?: PublicClient;
};

export type X402Handler = (req: Request, ctx: { payer: string | null; asset: string }) => Response | Promise<Response>;

/// A dollar price in an asset's base units: $0.01 is 10,000 units of USDC and
/// 15 wARS (15×10^18).
export function x402Amount(asset: (typeof X402_ASSETS)[number], price: string): string {
  if (!/^\d+(\.\d{1,6})?$/.test(price)) throw new Error(`x402: price must be dollars with at most 6 decimals, got ${price}`);
  const [whole, frac = ""] = price.split(".");
  const usdUnits = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  if (usdUnits <= 0n) throw new Error("x402: price must be above zero");
  return (usdUnits * BigInt(asset.unitsPerUsd) * 10n ** BigInt(asset.decimals - 6)).toString();
}

const b64 = (text: string) => btoa(Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join(""));
const unb64 = (data: string) => new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
const isPermit2 = (r: X402Requirement) => r.extra.assetTransferMethod === "permit2";

/// The EIP-2612 gas-sponsoring declaration, verbatim from @x402/extensions
/// 2.28.0: with a Permit2 asset on offer it makes the client sign the permit
/// the facilitator lands, so the payer needs no CELO.
const GAS_SPONSORING = {
  eip2612GasSponsoring: {
    info: { description: "The facilitator accepts EIP-2612 gasless Permit to `Permit2` canonical contract.", version: "1" },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        from: { type: "string", pattern: "^0x[a-fA-F0-9]{40}$", description: "The address of the sender." },
        asset: { type: "string", pattern: "^0x[a-fA-F0-9]{40}$", description: "The address of the ERC-20 token contract." },
        spender: { type: "string", pattern: "^0x[a-fA-F0-9]{40}$", description: "The address of the spender (Canonical Permit2)." },
        amount: { type: "string", pattern: "^[0-9]+$", description: "The amount to approve (uint256). Typically MaxUint." },
        nonce: { type: "string", pattern: "^[0-9]+$", description: "The current nonce of the sender." },
        deadline: { type: "string", pattern: "^[0-9]+$", description: "The timestamp at which the signature expires." },
        signature: { type: "string", pattern: "^0x[a-fA-F0-9]+$", description: "The 65-byte concatenated signature (r, s, v) as a hex string." },
        version: { type: "string", pattern: "^[0-9]+(\\.[0-9]+)*$", description: "Schema version identifier." },
      },
      required: ["from", "asset", "spender", "amount", "nonce", "deadline", "signature", "version"],
    },
  },
};

const BUILDER_CODE_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    a: { type: "string", pattern: "^[a-z0-9_]{1,32}$", description: "App builder code" },
    w: { type: "string", pattern: "^[a-z0-9_]{1,32}$", description: "Wallet builder code" },
    s: { type: "array", maxItems: 11, items: { type: "string", pattern: "^[a-z0-9_]{1,32}$" }, description: "Service builder codes" },
  },
  additionalProperties: false,
};

function builderCodes(codes: readonly string[] | undefined) {
  const valid = (codes ?? []).filter((c) => /^[a-z0-9_]{1,32}$/.test(c));
  const [a, ...rest] = valid;
  if (!a) return {};
  const s = rest.slice(0, 5);
  return { "builder-code": { info: s.length ? { a, s } : { a }, schema: BUILDER_CODE_SCHEMA } };
}

export function x402Paywall(opts: X402PaywallOptions, handler: X402Handler): (req: Request) => Promise<Response> {
  if (!opts || (opts.agentId === undefined) === (opts.payTo === undefined)) throw new Error("x402Paywall: give exactly one of agentId or payTo");
  if (opts.payTo !== undefined && !isAddress(opts.payTo)) throw new Error("x402Paywall: payTo must be an address");
  if (!opts.facilitator?.apiKey) throw new Error("x402Paywall: facilitator.apiKey is required (x402.celo.org)");
  const agentId = opts.agentId === undefined ? undefined : BigInt(opts.agentId);
  const symbols = opts.assets ?? ["USDC", "USDT", "USAT"];
  const assets = symbols.map((s) => {
    const a = X402_ASSETS.find((x) => x.symbol === s);
    if (!a) throw new Error(`x402Paywall: unknown asset ${s}`);
    return a;
  });
  if (assets.length === 0) throw new Error("x402Paywall: accept at least one asset");
  const amounts = new Map(assets.map((a) => [a.address.toLowerCase(), x402Amount(a, opts.price)]));
  const base = (opts.facilitator.url ?? FACILITATOR).replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const pub = opts.publicClient ?? (createPublicClient({ chain: celo, transport: http(opts.rpcUrl ?? "https://forno.celo.org") }) as PublicClient);
  let cached: { at: number; payTo: Address | null } | undefined;

  async function payTo(): Promise<Address | null> {
    if (opts.payTo) return getAddress(opts.payTo);
    if (cached && Date.now() - cached.at < 60_000) return cached.payTo;
    const wallet = await pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "getAgentWallet", args: [agentId!] });
    const found = /^0x0{40}$/i.test(wallet) ? null : getAddress(wallet);
    cached = { at: Date.now(), payTo: found };
    return found;
  }

  const requirementsFor = (to: Address): X402Requirement[] =>
    assets.map((a) => ({
      scheme: "exact" as const,
      network: NETWORK,
      asset: a.address,
      amount: amounts.get(a.address.toLowerCase())!,
      payTo: to,
      maxTimeoutSeconds: 60,
      extra: "transfer" in a ? { name: a.name, version: a.version, assetTransferMethod: "permit2" as const } : { name: a.name, version: a.version },
    }));

  const asV1 = (r: X402Requirement, url: string) => ({
    scheme: r.scheme, network: NETWORK_V1, resource: url, description: opts.description ?? "", mimeType: opts.mimeType ?? "application/json",
    payTo: r.payTo, maxAmountRequired: r.amount, asset: r.asset, maxTimeoutSeconds: r.maxTimeoutSeconds, outputSchema: {}, extra: r.extra,
  });

  const required = (accepts: X402Requirement[], url: string, error: string, status = 402) => {
    const extensions = { ...builderCodes(opts.builderCodes), ...(accepts.some(isPermit2) ? GAS_SPONSORING : {}) };
    const resource = { url, ...(opts.description ? { description: opts.description } : {}), mimeType: opts.mimeType ?? "application/json" };
    return new Response(JSON.stringify({ x402Version: 1, error, accepts: accepts.filter((a) => !isPermit2(a)).map((a) => asV1(a, url)) }), {
      status,
      headers: {
        "content-type": "application/json",
        "PAYMENT-REQUIRED": b64(JSON.stringify({ x402Version: 2, error, resource, accepts, ...(Object.keys(extensions).length ? { extensions } : {}) })),
        "Access-Control-Expose-Headers": "payment-required, payment-response, x-payment-response",
      },
    });
  };

  async function facilitator(path: string, body: unknown): Promise<Record<string, unknown> | null> {
    try {
      const res = await doFetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": opts.facilitator.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const json = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!res.ok && json.isValid === undefined && json.success === undefined) return null;
      return json;
    } catch {
      return null;
    }
  }

  return async (req: Request): Promise<Response> => {
    const url = req.url;
    let to: Address | null;
    try {
      to = await payTo();
    } catch {
      return Response.json({ error: "couldn't read where this service is paid; try again" }, { status: 503 });
    }
    if (!to) return Response.json({ error: `agent ${agentId} has no registered wallet, so it can't be paid` }, { status: 503 });
    const accepts = requirementsFor(to);
    const raw = req.headers.get("payment-signature") ?? req.headers.get("x-payment");
    if (!raw) return required(accepts, url, "payment required");
    let payment: { x402Version?: unknown; accepted?: { asset?: unknown } };
    try {
      payment = JSON.parse(unb64(raw));
    } catch {
      return required(accepts, url, "the payment header isn't base64 JSON");
    }
    // The payer's echo of `accepted` only selects which of OUR entries to
    // verify against; its own amount or payTo are never used.
    const version = payment?.x402Version === 1 ? 1 : 2;
    const candidates = version === 1
      ? accepts.filter((a) => !isPermit2(a))
      : accepts.filter((a) => a.asset.toLowerCase() === String(payment?.accepted?.asset ?? "").toLowerCase());
    if (!candidates.length) return required(accepts, url, "that asset is not one this service accepts");

    let matched: X402Requirement | undefined;
    let payer: string | null = null;
    let reason = "payment not valid";
    for (const c of candidates) {
      const out = await facilitator("/verify", { x402Version: version, paymentPayload: payment, paymentRequirements: version === 1 ? asV1(c, url) : c });
      if (!out) return Response.json({ error: "payment verification unavailable; you were not charged" }, { status: 503 });
      if (out.isValid === true) {
        matched = c;
        payer = typeof out.payer === "string" ? out.payer : null;
        break;
      }
      if (typeof out.invalidReason === "string") reason = out.invalidReason;
    }
    if (!matched) return required(accepts, url, reason);

    const response = await handler(req, { payer, asset: matched.asset });
    if (response.status >= 400) return response;

    const settled = await facilitator("/settle", { x402Version: version, paymentPayload: payment, paymentRequirements: version === 1 ? asV1(matched, url) : matched });
    if (!settled || settled.success !== true) return required(accepts, url, "the payment could not be settled; you were not charged");
    const txHash = typeof settled.transaction === "string" ? settled.transaction : null;
    const asset = assets.find((a) => a.address.toLowerCase() === matched!.asset.toLowerCase())!;
    try {
      await opts.onPaid?.({ txHash, payer, asset: { symbol: asset.symbol, address: asset.address }, amount: matched.amount, payTo: to, resource: url });
    } catch { /* the payment stands; the caller still gets what they paid for */ }

    const receipt = b64(JSON.stringify({ success: true, transaction: txHash, network: version === 1 ? NETWORK_V1 : NETWORK }));
    const headers = new Headers(response.headers);
    headers.set("PAYMENT-RESPONSE", receipt);
    headers.set("X-PAYMENT-RESPONSE", receipt);
    headers.set("Access-Control-Expose-Headers", "payment-required, payment-response, x-payment-response");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}
