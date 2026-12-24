// Optional check with vet402 (https://vet402.com/docs/api) before a top-up or a signature.
// Off unless VET402_API_KEY is set. Only BLOCK stops the payment. ALLOW, WARN, a URL with no
// Celo record, an error, or no answer within 5 seconds: the payment goes ahead as before.
import { createHash } from "node:crypto";

const NETWORK = encodeURIComponent("eip155:42220");

// vet402 gets this hash, never the URL. It names its own listings the same way, so it can
// answer for a seller it already lists and finds nothing for any other.
// The query string is left out before hashing. Listings are https only.
export function sellerId(url, method) {
  const u = new URL(url);
  if (u.protocol !== "https:") return null;
  const listed = `https://${u.host}${u.pathname.replace(/\/+$/, "")}`;
  return createHash("sha256").update(`${method} ${listed}`).digest("hex");
}

export async function checkSeller(url, method, env = process.env, fetchFn = fetch) {
  const key = env.VET402_API_KEY?.trim();
  if (!key) return null;
  const base = (env.VET402_BASE_URL?.trim() || "https://vet402.com/api/v1").replace(/\/+$/, "");
  try {
    const id = sellerId(url, method);
    if (!id) return { recommendation: null, note: "no Celo record" };
    const r = await fetchFn(`${base}/resources/${id}/decision?role=payer&network=${NETWORK}`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (r.status === 404) return { recommendation: null, note: "no Celo record" };
    if (!r.ok) throw new Error(`vet402 HTTP ${r.status}`);
    const d = await r.json();
    return {
      recommendation: d?.recommendation ?? null,
      reasons: d?.reason_codes ?? [],
      lastDeliveredAt: d?.evidence_age?.last_delivered_at ?? null,
    };
  } catch (e) {
    return { recommendation: null, note: String(e?.message || e).slice(0, 80) };
  }
}
