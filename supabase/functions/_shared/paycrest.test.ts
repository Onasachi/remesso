import { assertEquals } from "jsr:@std/assert@1";
import { amountProblem, maskAccount, nextStatus, PAYCREST_TOKENS, toUnits, verifySignature } from "./paycrest.ts";

const [USDT, , CNGN] = PAYCREST_TOKENS;

Deno.test("toUnits: exact, padded, and rounded up past the token's decimals", () => {
  assertEquals(toUnits("10", 6), 10_000_000n);
  assertEquals(toUnits("10.5", 6), 10_500_000n);
  assertEquals(toUnits("0.000001", 6), 1n);
  // amountToTransfer must arrive in full: a seventh decimal rounds up, never down
  assertEquals(toUnits("1.0000001", 6), 1_000_001n);
  assertEquals(toUnits("1.0000000", 6), 1_000_000n);
});

Deno.test("amountProblem: dollars for USDT, naira-scaled for cNGN", () => {
  assertEquals(amountProblem(USDT, "25"), null);
  assertEquals(amountProblem(USDT, "0.5")?.includes("smallest"), true);
  assertEquals(amountProblem(USDT, "1000"), null);
  assertEquals(amountProblem(USDT, "1000.01")?.includes("largest"), true);
  assertEquals(amountProblem(CNGN, "1300"), null);
  assertEquals(amountProblem(CNGN, "25")?.includes("smallest"), true);
  assertEquals(amountProblem(USDT, "1e3") !== null, true);
  assertEquals(amountProblem(USDT, "-5") !== null, true);
});

Deno.test("nextStatus: only forward, finals stay, an expired order can still be refunded", () => {
  assertEquals(nextStatus("initiated", "deposited"), "deposited");
  assertEquals(nextStatus("validated", "pending"), "validated"); // late delivery
  assertEquals(nextStatus("settled", "refunded"), "settled");
  assertEquals(nextStatus("expired", "refunded"), "refunded");
  assertEquals(nextStatus("expired", "deposited"), "expired");
  assertEquals(nextStatus("pending", "something_new"), "pending");
  assertEquals(nextStatus("pending", "refunding"), "refunding");
  assertEquals(nextStatus("refunding", "refunded"), "refunded");
});

Deno.test("verifySignature: HMAC-SHA256 hex of the raw body, case and whitespace forgiven", async () => {
  const body = '{"event":"payment_order.settled","data":{"id":"x"}}';
  const secret = "s3cret";
  // computed independently: printf '%s' "$body" | openssl dgst -sha256 -hmac s3cret
  const hex = "c33c41c2194c681053deb796a4317f0fceb24ed3f79b61cb7f22d5741c31c51b";
  assertEquals(await verifySignature(body, hex, secret), true);
  assertEquals(await verifySignature(body, ` ${hex.toUpperCase()} `, secret), true);
  assertEquals(await verifySignature(body + " ", hex, secret), false);
  assertEquals(await verifySignature(body, hex, "other"), false);
  assertEquals(await verifySignature(body, null, secret), false);
  assertEquals(await verifySignature(body, hex, ""), false);
});

Deno.test("maskAccount keeps the last four", () => {
  assertEquals(maskAccount("0123456789"), "••••••6789");
});

Deno.test("orderPatch: forward status, receipts kept", async () => {
  const { orderPatch } = await import("./paycrest.ts");
  const p = orderPatch("deposited", { status: "validated", txHash: "0xabc", paymentReference: "NIP-123" });
  assertEquals([p.status, p.settle_tx_hash, p.payment_reference], ["validated", "0xabc", "NIP-123"]);
  assertEquals(orderPatch("settled", { status: "pending" }).status, "settled");
  assertEquals("payment_reference" in orderPatch("pending", { status: "pending", paymentReference: null }), false);
});
