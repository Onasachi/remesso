/// The backend's invoice id must be the SDK's, or a registered invoice would
/// never match the payment that settles it. Run with the SDK's config:
///   deno test --allow-env --allow-read --unstable-sloppy-imports \
///     --config packages/remesso-sdk/deno.json supabase/functions/_shared/invoice.test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import { hashTypedData, recoverTypedDataAddress } from "npm:viem@2.57.7";
import { privateKeyToAccount } from "npm:viem@2.57.7/accounts";
import { INVOICE_DOMAIN as SDK_DOMAIN, invoiceReference as sdkReference, invoiceTypedData } from "../../../packages/remesso-sdk/src/invoices.ts";
import { checkInvoice, invoiceReference } from "./invoice.ts";

// A throwaway key, generated for this test and holding nothing.
const recipient = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const NOW = 1_800_000_000;

function unsigned(over: Record<string, unknown> = {}) {
  return {
    version: 1 as const,
    domain: { ...SDK_DOMAIN },
    message: {
      issuer: recipient.address,
      payer: "0x2Dd6AC02941ae011103C75bA0A0936380f767105",
      recipient: recipient.address,
      token: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
      amount: "1000000",
      orderId: "order-42",
      nonce: "0x" + "ab".repeat(32),
      issuedAt: NOW - 60,
      expiresAt: NOW + 3600,
      requestId: "907ba137-8bd0-43c0-9f73-e71aee2052f5",
      ...over,
    },
  };
}

async function signed(over: Record<string, unknown> = {}) {
  const u = unsigned(over);
  // deno-lint-ignore no-explicit-any
  const signature = await recipient.signTypedData(invoiceTypedData(u as any) as any);
  return { ...u, signature };
}

Deno.test("the id is the SDK's for the same terms, with or without a request", async () => {
  for (const requestId of ["907ba137-8bd0-43c0-9f73-e71aee2052f5", ""]) {
    const inv = await signed({ requestId });
    const c = checkInvoice(inv, NOW);
    assert(c.ok, c.ok ? "" : c.error);
    // deno-lint-ignore no-explicit-any
    const sdkId = hashTypedData(invoiceTypedData(inv as any));
    assertEquals(c.invoice.id, sdkId);
    assertEquals(c.invoice.reference, sdkReference(sdkId));
    assertEquals(c.invoice.requestId, requestId || null);
    // The signature recovers to the issuer over the backend's own typed data.
    assertEquals((await recoverTypedDataAddress({ ...c.typed, signature: c.signature })).toLowerCase(), recipient.address.toLowerCase());
  }
});

Deno.test("refuses what the SDK refuses", async () => {
  const base = await signed();
  const cases: [string, unknown][] = [
    ["issuer not recipient", { ...base, message: { ...base.message, recipient: "0x2Dd6AC02941ae011103C75bA0A0936380f767105" } }],
    ["another contract", { ...base, domain: { ...base.domain, verifyingContract: "0x288b7cDD10e069eA64D4984c3E5fa0D9c5816009" } }],
    ["another chain", { ...base, domain: { ...base.domain, chainId: 1 } }],
    ["extra field", { ...base, extra: 1 }],
    ["amount not canonical", { ...base, message: { ...base.message, amount: "01" } }],
    ["unknown token", { ...base, message: { ...base.message, token: "0x0000000000000000000000000000000000000001" } }],
    ["issued in the future", { ...base, message: { ...base.message, issuedAt: NOW + 3600, expiresAt: NOW + 7200 } }],
    ["request id not a uuid", { ...base, message: { ...base.message, requestId: "nope" } }],
    ["no signature", { ...base, signature: "" }],
  ];
  for (const [name, v] of cases) assert(!checkInvoice(v, NOW).ok, name);
});

Deno.test("reference is the first 32 hex characters", () => {
  assertEquals(invoiceReference(("0x" + "0123456789abcdef".repeat(4)) as `0x${string}`), "0123456789abcdef0123456789abcdef");
});
