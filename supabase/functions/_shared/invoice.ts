/// Signed invoices, as remesso-sdk makes them (`packages/remesso-sdk/src/invoices.ts`):
/// what the backend checks before it records one, so a payment event can name
/// the invoice it paid.
///
/// An invoice is the recipient's EIP-712 signature over exact one-off terms.
/// Its id is the typed-data hash. The SDK keeps invoices off the backend; since
/// 2026-12-11 a signed one can be registered (`request-payment`
/// `action: "invoice"`), and payment events and webhooks then carry its id:
///   - through its request, when it has one (the run that answers the request);
///   - through its reference otherwise: the first 32 hex characters of the id,
///     which a policy payment carries as its memo.
///
/// Registering needs nothing but the invoice: only the recipient can have
/// signed it, so nobody can attach an invoice to someone else's request or
/// payment. `invoice.test.ts` pins the id to the SDK's own for the same terms.
import { getAddress, hashTypedData, type Hex } from "npm:viem@2";
import { publicClient } from "./celo.ts";
import { DIRECT_TOKENS } from "./config.ts";
import { CHAIN_ID, V5 } from "./deployments.ts";

export const INVOICE_DOMAIN = { name: "Remesso Invoice", version: "1", chainId: CHAIN_ID, verifyingContract: getAddress(V5.address) } as const;
export const INVOICE_TYPES = {
  Invoice: [
    { name: "issuer", type: "address" }, { name: "payer", type: "address" },
    { name: "recipient", type: "address" }, { name: "token", type: "address" },
    { name: "amount", type: "uint256" }, { name: "orderId", type: "string" },
    { name: "nonce", type: "bytes32" }, { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" }, { name: "requestId", type: "string" },
  ],
} as const;

/// What the backend keeps of an invoice. Not the order id: it is the
/// recipient's own label, and the payer and recipient both hold it already.
export type InvoiceRecord = {
  id: Hex;
  reference: string;
  issuer: string;
  payer: string;
  recipient: string;
  token: string;
  amount: string;
  issuedAt: number;
  expiresAt: number;
  requestId: string | null;
};

const SKEW_S = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";

type Checked = { ok: true; invoice: InvoiceRecord; typed: ReturnType<typeof typedData>; signature: Hex } | { ok: false; error: string };

const keysAre = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && Object.keys(v).every((k) => keys.includes(k));

function typedData(m: Record<string, unknown>) {
  return {
    domain: INVOICE_DOMAIN,
    types: INVOICE_TYPES,
    primaryType: "Invoice" as const,
    message: {
      issuer: getAddress(String(m.issuer)),
      payer: getAddress(String(m.payer)),
      recipient: getAddress(String(m.recipient)),
      token: getAddress(String(m.token)),
      amount: BigInt(String(m.amount)),
      orderId: String(m.orderId),
      nonce: m.nonce as Hex,
      issuedAt: BigInt(Number(m.issuedAt)),
      expiresAt: BigInt(Number(m.expiresAt)),
      requestId: String(m.requestId),
    },
  };
}

/// The same rules as the SDK's `validate`, so an invoice the SDK would refuse
/// is refused here too. Pure: the signature is checked by `verifyInvoice`.
export function checkInvoice(v: unknown, nowS = Math.floor(Date.now() / 1000)): Checked {
  const bad = (error: string): Checked => ({ ok: false, error });
  if (!keysAre(v, ["version", "domain", "message", "signature"])) return bad("invoice must be { version, domain, message, signature }");
  if (v.version !== 1) return bad("unsupported invoice version");
  const d = v.domain;
  if (!keysAre(d, ["name", "version", "chainId", "verifyingContract"])) return bad("invoice domain has missing or unknown fields");
  if (d.chainId !== CHAIN_ID) return bad(`invoice signatures are for Celo mainnet (${CHAIN_ID})`);
  if (d.name !== INVOICE_DOMAIN.name || d.version !== INVOICE_DOMAIN.version ||
    String(d.verifyingContract).toLowerCase() !== V5.address.toLowerCase()) return bad("invoice has a different signing domain or contract");
  const m = v.message;
  if (!keysAre(m, ["issuer", "payer", "recipient", "token", "amount", "orderId", "nonce", "issuedAt", "expiresAt", "requestId"])) {
    return bad("invoice message has missing or unknown fields");
  }
  for (const k of ["issuer", "payer", "recipient", "token"] as const) {
    if (typeof m[k] !== "string" || !ADDRESS.test(m[k] as string) || (m[k] as string).toLowerCase() === ZERO) return bad(`${k} must be a nonzero address`);
  }
  const issuer = String(m.issuer).toLowerCase(), recipient = String(m.recipient).toLowerCase();
  if (issuer !== recipient) return bad("the invoice recipient must sign as its issuer");
  if (!DIRECT_TOKENS.some((t) => t.address.toLowerCase() === String(m.token).toLowerCase())) return bad("invoice token is not one Remesso pays in");
  if (typeof m.amount !== "string" || !/^[1-9]\d*$/.test(m.amount) || m.amount.length > 78 || BigInt(m.amount) >= 2n ** 256n) {
    return bad("invoice amount must be a canonical positive base-unit integer string");
  }
  if (typeof m.orderId !== "string" || !m.orderId.trim() || new TextEncoder().encode(m.orderId).length > 128 || /[\u0000-\u001f\u007f]/.test(m.orderId)) {
    return bad("orderId must contain 1 to 128 UTF-8 bytes without control characters");
  }
  if (typeof m.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(m.nonce) || BigInt(m.nonce) === 0n) return bad("invoice nonce must be nonzero bytes32");
  const issued = m.issuedAt, expiry = m.expiresAt;
  if (typeof issued !== "number" || !Number.isSafeInteger(issued) || issued <= 0) return bad("issuedAt must be positive Unix seconds");
  if (typeof expiry !== "number" || !Number.isSafeInteger(expiry) || expiry <= 0) return bad("expiresAt must be positive Unix seconds");
  if (expiry <= issued) return bad("invoice expiresAt must be after issuedAt");
  if (issued > nowS + SKEW_S) return bad("the invoice has not been issued yet");
  if (typeof m.requestId !== "string" || (m.requestId !== "" && !UUID.test(m.requestId))) return bad("requestId must be a lowercase request UUID or empty");
  const sig = v.signature;
  if (typeof sig !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(sig) || sig.length > 16_386) return bad("invoice signature must be hex bytes (at most 8192)");

  const typed = typedData(m);
  const id = hashTypedData(typed);
  return {
    ok: true,
    typed,
    signature: sig as Hex,
    invoice: {
      id,
      reference: invoiceReference(id),
      issuer,
      payer: String(m.payer).toLowerCase(),
      recipient,
      token: String(m.token).toLowerCase(),
      amount: m.amount,
      issuedAt: issued,
      expiresAt: expiry,
      requestId: m.requestId || null,
    },
  };
}

/// The memo a policy payment carries to settle an invoice made without a
/// request: the first 32 hex characters of its id (the SDK's `invoiceReference`).
export function invoiceReference(id: Hex): string {
  return id.slice(2, 34).toLowerCase();
}

/// Is the signature the issuer's? An EOA's recovers; a smart account answers
/// ERC-1271 (viem's public `verifyTypedData` asks it).
export async function verifyInvoice(c: Extract<Checked, { ok: true }>): Promise<boolean> {
  try {
    return await publicClient.verifyTypedData({ address: getAddress(c.invoice.issuer), ...c.typed, signature: c.signature });
  } catch {
    return false;
  }
}
