import { assert, assertEquals } from "@std/assert";
import { decodePaymentRequiredHeader } from "npm:@x402/core@2.28.0/http";
import { ExactEvmScheme } from "npm:@x402/evm@2.28.0/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { amountIn, ASSETS } from "../../../supabase/functions/_shared/x402.ts";
import { X402_ASSETS, x402Amount, x402Paywall } from "../src/x402.ts";

const SELLER = "0x1111111111111111111111111111111111111111";
const b64 = (o: unknown) => btoa(Array.from(new TextEncoder().encode(JSON.stringify(o)), (b) => String.fromCharCode(b)).join(""));
const unb64 = (s: string) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))));

/// A facilitator that answers as told and records what it was asked.
function facilitator(verify: Record<string, unknown>, settle: Record<string, unknown> = { success: true, transaction: "0x" + "ab".repeat(32) }) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json(path === "/verify" ? verify : settle);
  }) as unknown as typeof fetch;
  return { f, calls };
}

Deno.test("the paywall's assets are the ones Remesso's own seller signs and prices", () => {
  for (const a of X402_ASSETS) {
    const theirs = (ASSETS as readonly { symbol: string; address: string; name: string; version: string; decimals: number; transfer?: string }[])
      .find((b) => b.address.toLowerCase() === a.address.toLowerCase());
    assert(theirs, `${a.symbol} is not in the backend's table`);
    assertEquals([a.name, a.version, a.decimals, "transfer" in a ? a.transfer : undefined], [theirs.name, theirs.version, theirs.decimals, theirs.transfer]);
    assertEquals(x402Amount(a, "0.001"), amountIn(theirs as never, "1000"), `${a.symbol} prices $0.001 differently`);
  }
});

Deno.test("no payment: a 402 the official client reads, with the price in each asset, paid to the seller", async () => {
  const { f, calls } = facilitator({ isValid: true });
  const paywall = x402Paywall({ payTo: SELLER, price: "0.01", assets: ["USDC", "USDT", "wARS"], description: "a forecast", facilitator: { apiKey: "k" }, fetch: f }, () => Response.json({ ok: 1 }));
  const res = await paywall(new Request("https://api.example/forecast"));
  assertEquals(res.status, 402);
  const req = decodePaymentRequiredHeader(res.headers.get("PAYMENT-REQUIRED")!);
  assertEquals(req.x402Version, 2);
  assertEquals(req.accepts.map((a: { amount: string }) => a.amount), ["10000", "10000", "15000000000000000000"]);
  assert(req.accepts.every((a: { payTo: string }) => a.payTo === SELLER));
  assert(req.extensions && "eip2612GasSponsoring" in req.extensions, "a Permit2 asset on offer declares gas sponsoring");
  const body = await res.json();
  assertEquals(body.accepts.length, 2, "the v1 body lists only EIP-3009 assets");
  assertEquals(calls.length, 0);
});

Deno.test("a payment the official client signs is verified, the handler runs, then it settles", async () => {
  const { f, calls } = facilitator({ isValid: true, payer: "0xpayer" });
  const paid: unknown[] = [];
  const paywall = x402Paywall({ payTo: SELLER, price: "0.01", facilitator: { apiKey: "secret" }, fetch: f, onPaid: (p) => { paid.push(p); } }, (_r, ctx) => Response.json({ payer: ctx.payer }));
  const challenge = decodePaymentRequiredHeader((await paywall(new Request("https://api.example/x"))).headers.get("PAYMENT-REQUIRED")!);
  const usdt = challenge.accepts.find((a: { asset: string }) => a.asset === "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e")!;
  const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const signer = { address: account.address, signTypedData: (m: never) => account.signTypedData(m), readContract: () => Promise.resolve(0n) };
  const signed = await new ExactEvmScheme(signer as never).createPaymentPayload(2, usdt);
  const payment = { x402Version: 2, resource: challenge.resource, accepted: usdt, payload: signed.payload };
  const res = await paywall(new Request("https://api.example/x", { headers: { "PAYMENT-SIGNATURE": b64(payment) } }));
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { payer: "0xpayer" });
  assertEquals(calls.map((c) => c.path), ["/verify", "/settle"]);
  assertEquals((calls[0].body.paymentRequirements as { amount: string; payTo: string }).amount, "10000");
  assertEquals(unb64(res.headers.get("PAYMENT-RESPONSE")!).transaction, "0x" + "ab".repeat(32));
  assertEquals((paid[0] as { amount: string; asset: { symbol: string } }).amount, "10000");
  assertEquals((paid[0] as { asset: { symbol: string } }).asset.symbol, "USDT");
});

Deno.test("the payer's echoed amount and payTo are never used: our own entry is verified", async () => {
  const { f, calls } = facilitator({ isValid: true });
  const paywall = x402Paywall({ payTo: SELLER, price: "0.05", facilitator: { apiKey: "k" }, fetch: f }, () => new Response("ok"));
  const forged = { x402Version: 2, accepted: { asset: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C", amount: "1", payTo: "0x2222222222222222222222222222222222222222" }, payload: {} };
  await paywall(new Request("https://api.example/x", { headers: { "PAYMENT-SIGNATURE": b64(forged) } }));
  const sent = calls[0].body.paymentRequirements as { amount: string; payTo: string };
  assertEquals([sent.amount, sent.payTo], ["50000", SELLER]);
});

Deno.test("a failing handler is returned as is and nothing is charged", async () => {
  const { f, calls } = facilitator({ isValid: true });
  const paywall = x402Paywall({ payTo: SELLER, price: "0.01", facilitator: { apiKey: "k" }, fetch: f }, () => Response.json({ error: "no data" }, { status: 500 }));
  const res = await paywall(new Request("https://api.example/x", { headers: { "PAYMENT-SIGNATURE": b64({ x402Version: 2, accepted: { asset: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C" }, payload: {} }) } }));
  assertEquals(res.status, 500);
  assertEquals(calls.map((c) => c.path), ["/verify"]);
});

Deno.test("an invalid payment gets the 402 again with the facilitator's reason; the handler never runs", async () => {
  const { f } = facilitator({ isValid: false, invalidReason: "insufficient_funds" });
  let ran = false;
  const paywall = x402Paywall({ payTo: SELLER, price: "0.01", facilitator: { apiKey: "k" }, fetch: f }, () => { ran = true; return new Response("x"); });
  const res = await paywall(new Request("https://api.example/x", { headers: { "PAYMENT-SIGNATURE": b64({ x402Version: 2, accepted: { asset: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C" }, payload: {} }) } }));
  assertEquals(res.status, 402);
  assertEquals(decodePaymentRequiredHeader(res.headers.get("PAYMENT-REQUIRED")!).error, "insufficient_funds");
  assertEquals(ran, false);
});

Deno.test("a settlement that fails releases nothing", async () => {
  const { f } = facilitator({ isValid: true }, { success: false });
  const paywall = x402Paywall({ payTo: SELLER, price: "0.01", facilitator: { apiKey: "k" }, fetch: f }, () => new Response("the goods"));
  const res = await paywall(new Request("https://api.example/x", { headers: { "PAYMENT-SIGNATURE": b64({ x402Version: 2, accepted: { asset: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C" }, payload: {} }) } }));
  assertEquals(res.status, 402);
  assert(!(await res.text()).includes("the goods"));
});

Deno.test("an agent ID is paid at its registered wallet, and an ID with none answers 503", async () => {
  const { f } = facilitator({ isValid: true });
  let wallet = "0x3333333333333333333333333333333333333333";
  const pub = { readContract: () => Promise.resolve(wallet) } as never;
  const paywall = x402Paywall({ agentId: 42n, price: "0.01", facilitator: { apiKey: "k" }, fetch: f, publicClient: pub }, () => new Response("ok"));
  const req = decodePaymentRequiredHeader((await paywall(new Request("https://api.example/x"))).headers.get("PAYMENT-REQUIRED")!);
  assertEquals(req.accepts[0].payTo, "0x3333333333333333333333333333333333333333");
  wallet = "0x0000000000000000000000000000000000000000";
  const fresh = x402Paywall({ agentId: 42n, price: "0.01", facilitator: { apiKey: "k" }, fetch: f, publicClient: pub }, () => new Response("ok"));
  assertEquals((await fresh(new Request("https://api.example/x"))).status, 503);
});

Deno.test("bad options are refused when the paywall is built", () => {
  const h = () => new Response("");
  for (const bad of [{ price: "0.01", facilitator: { apiKey: "k" } }, { payTo: SELLER, agentId: 1, price: "0.01", facilitator: { apiKey: "k" } }, { payTo: SELLER, price: "0.0000001", facilitator: { apiKey: "k" } }, { payTo: SELLER, price: "0.01", facilitator: { apiKey: "" } }, { payTo: SELLER, price: "0.01", assets: ["DOGE"], facilitator: { apiKey: "k" } }]) {
    let threw = false;
    try { x402Paywall(bad as never, h); } catch { threw = true; }
    assert(threw, JSON.stringify(bad));
  }
});
