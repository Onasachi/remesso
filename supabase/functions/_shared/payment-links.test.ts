import { assertEquals } from "jsr:@std/assert@1";
import { type Linkable, match } from "./payment-links.ts";

const V5 = "0x3c357af3300f383ea49b6d6ed8e084199a92bed8";
const OTHER = "0x288b7cdd10e069ea64d4984c3e5fa0d9c5816009";
const PAYER = "0x2dd6ac02941ae011103c75bA0A0936380f767105";
const TO = "0x3e325b45f72dfcc3875f75b5933a5da183ec4225";
const USDT = "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e";
const INV = "0x" + "ab".repeat(32);
const REF = "ab".repeat(16);

const run = (over: Partial<Linkable> = {}): Linkable => ({
  kind: "run", contract: V5, ref_id: "13", tx_hash: "0xaaa", from_address: PAYER, to_address: TO,
  token: USDT, amount: "1000000", memo_text: null, ...over,
});
const paid = (over: Partial<Linkable> = {}): Linkable => ({
  kind: "policy_payment", contract: "0xallow", ref_id: "7", tx_hash: "0xBBB", from_address: PAYER, to_address: TO,
  token: USDT, amount: "1000000", memo_text: REF, ...over,
});
const req = { id: "907ba137-8bd0-43c0-9f73-e71aee2052f5", bound_contract: V5, bound_schedule_id: "13", bound_tx_hash: null };
const invoice = (over = {}) => ({ id: INV, reference: REF, request_id: null as string | null, payer: PAYER.toLowerCase(), recipient: TO, token: USDT, amount: "1000000", ...over });

Deno.test("a run carries the request bound to its schedule, and that request's invoice", () => {
  const [l] = match([run()], [req], [invoice({ request_id: req.id })]);
  assertEquals(l, { requestId: req.id, invoiceId: INV });
});

Deno.test("the same schedule id on another contract is a different schedule", () => {
  assertEquals(match([run({ contract: OTHER })], [req], []), [{ requestId: null, invoiceId: null }]);
});

Deno.test("a policy payment carries the request bound to its transaction", () => {
  const r = { id: "7e304243-3eef-4a9a-a49f-7d9e91a8c387", bound_contract: null, bound_schedule_id: null, bound_tx_hash: "0xbbb" };
  assertEquals(match([paid({ memo_text: r.id.replaceAll("-", "") })], [r], []), [{ requestId: r.id, invoiceId: null }]);
});

Deno.test("an invoice without a request needs its reference and every term", () => {
  assertEquals(match([paid()], [], [invoice()]), [{ requestId: null, invoiceId: INV }]);
  for (const over of [{ amount: "999999" }, { to_address: PAYER }, { from_address: TO }, { token: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C" }, { memo_text: "cd".repeat(16) }]) {
    assertEquals(match([paid(over)], [], [invoice()]), [{ requestId: null, invoiceId: null }], JSON.stringify(over));
  }
});

Deno.test("an invoice made for a request is not matched by its reference alone", () => {
  assertEquals(match([paid()], [], [invoice({ request_id: req.id })]), [{ requestId: null, invoiceId: null }]);
});

Deno.test("nothing bound, nothing named", () => {
  assertEquals(match([run(), paid({ memo_text: null })], [], []), [{ requestId: null, invoiceId: null }, { requestId: null, invoiceId: null }]);
});
