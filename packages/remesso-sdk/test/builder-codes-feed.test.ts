/// A developer's own feed: every payment their app created, by builder code.
/// The SDK signs what the backend checks, and its webhook handler answers a
/// code's challenge and takes deliveries to any recipient.
import { assert, assertEquals, assertThrows } from "@std/assert";
import { toHex, verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { signedHeaders } from "../../../supabase/functions/_shared/standard-webhooks.ts";
import { builderCodeTypedData, checkBuilderCodeAction } from "../../../supabase/functions/_shared/builder-code-actions.ts";
import { createRemesso, EXECUTOR, token, webhookHandler, type WebhookMessage } from "../src/index.ts";

const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const FN = "https://remesso.test/functions/v1";

function fakeFetch(reply: unknown) {
  const calls: { url: string; body: Record<string, unknown> | null }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

Deno.test("claim and subscribe by builder code: signed as the backend checks it", async () => {
  const f = fakeFetch({ ok: true });
  const r = createRemesso({ account, functionsUrl: FN, fetch: f.fetch });
  await r.webhooks.claimBuilderCode("bitdrum");
  await r.webhooks.subscribe({ builderCode: "bitdrum", url: "https://me.example/hook" });
  for (const [i, action] of [[0, "claim"], [1, "subscribe"]] as const) {
    const body = f.calls[i].body!;
    assertEquals(f.calls[i].url, `${FN}/webhooks`);
    assertEquals([body.action, body.builderCode, body.owner], [action, "bitdrum", account.address]);
    const c = checkBuilderCodeAction(body, Math.floor(Date.now() / 1000));
    assert(c.ok, JSON.stringify(c));
    if (!c.ok) return;
    const { signature, ...rest } = c.action;
    assert(await verifyTypedData({ address: account.address, signature, ...builderCodeTypedData(rest) }));
  }
});

Deno.test("events.list by builder code asks for the code, not an address", async () => {
  const f = fakeFetch({ events: [], next: 0 });
  const r = createRemesso({ functionsUrl: FN, fetch: f.fetch });
  await r.events.list({ builderCode: "bitdrum", after: 5 });
  const u = new URL(f.calls[0].url);
  assertEquals([u.searchParams.get("builderCode"), u.searchParams.get("after"), u.searchParams.get("address")], ["bitdrum", "5", null]);
});

Deno.test("the handler answers its code's challenge and takes payments to anyone", async () => {
  const secret = "whsec_" + btoa("0123456789abcdef0123456789abcdef");
  const got: WebhookMessage[] = [];
  const handle = webhookHandler({ secret, builderCode: "bitdrum", onPayment: (m) => { got.push(m); } });
  const post = (body: string, headers: Record<string, string> = {}) =>
    handle(new Request("https://me.example/hook", { method: "POST", body, headers: { "content-type": "application/json", ...headers } }));
  const challenge = (data: Record<string, string>) => JSON.stringify({ type: "webhook.verification", timestamp: new Date().toISOString(), data: { challenge: "c0ffee", url: "https://me.example/hook", ...data } });

  assertEquals(await (await post(challenge({ builderCode: "bitdrum" }))).json(), { challenge: "c0ffee" });
  assertEquals((await post(challenge({ builderCode: "someone_else" }))).status, 403);
  assertEquals((await post(challenge({ recipient: account.address.toLowerCase() }))).status, 403);

  const stranger = "0x000000000000000000000000000000000000beef";
  const body = JSON.stringify({
    type: "payment.received",
    timestamp: new Date().toISOString(),
    data: { chainId: 42220, contract: EXECUTOR, schedule: "19", from: account.address, to: stranger, token: token("USDT").address, amount: "300247500", amountIn: "301000000", runNumber: 1, early: true, requestId: null, invoiceId: null, txHash: toHex(1, { size: 32 }), logIndex: 3, blockNumber: 86232900, blockHash: toHex(2, { size: 32 }), blockTime: "2026-12-24T17:32:17Z", final: false, removed: false },
  });
  assertEquals((await post(body, await signedHeaders([secret], "msg_1", body))).status, 200);
  assertEquals(got[0].data.to, stranger);
  // Unsigned, or signed with another secret, it's refused.
  assertEquals((await post(body)).status, 401);
  assertThrows(() => webhookHandler({ onPayment: () => {} }));
  assertThrows(() => webhookHandler({ builderCode: "Bad Code", onPayment: () => {} }));
});
