import { assert, assertEquals } from "jsr:@std/assert@1";
import { privateKeyToAccount } from "npm:viem@2/accounts";
import { verifyTypedData } from "npm:viem@2";
import { builderCodeTypedData, checkBuilderCodeAction } from "./builder-code-actions.ts";

const NOW = 1_800_000_000;
const owner = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const base = { action: "subscribe", builderCode: "bitdrum", owner: owner.address, url: "https://hooks.example/remesso", chainId: 42220, nonce: "n-12345678", expiry: NOW + 600 };

Deno.test("a well-formed request passes, and its signature verifies as the owner's", async () => {
  const unsigned = { code: base.builderCode, owner: base.owner, url: base.url, chainId: 42220, action: "subscribe" as const, nonce: base.nonce, expiry: base.expiry };
  const signature = await owner.signTypedData(builderCodeTypedData(unsigned));
  const c = checkBuilderCodeAction({ ...base, signature }, NOW);
  assert(c.ok);
  if (!c.ok) return;
  const { signature: sig, ...rest } = c.action;
  assert(await verifyTypedData({ address: owner.address, signature: sig, ...builderCodeTypedData(rest) }));
  // Signed for one code, it doesn't verify for another.
  assert(!(await verifyTypedData({ address: owner.address, signature: sig, ...builderCodeTypedData({ ...rest, code: "other" }) })));
});

Deno.test("claim needs no url; every other action does", () => {
  const sig = "0x" + "11".repeat(65);
  assert(checkBuilderCodeAction({ ...base, action: "claim", url: "", signature: sig }, NOW).ok);
  assertEquals(checkBuilderCodeAction({ ...base, url: "", signature: sig }, NOW), { ok: false, error: "url must be a URL" });
});

Deno.test("bad codes, owners, chains and expiries are refused before any signature check", () => {
  const sig = "0x" + "11".repeat(65);
  const bad = (over: Record<string, unknown>) => checkBuilderCodeAction({ ...base, signature: sig, ...over }, NOW).ok;
  assertEquals(bad({ builderCode: "Bitdrum" }), false);
  assertEquals(bad({ builderCode: "a".repeat(33) }), false);
  assertEquals(bad({ owner: "0x123" }), false);
  assertEquals(bad({ chainId: 1 }), false);
  assertEquals(bad({ expiry: NOW - 1 }), false);
  assertEquals(bad({ expiry: NOW + 3601 }), false);
  assertEquals(bad({ action: "transfer" }), false);
  assertEquals(bad({ url: "http://hooks.example" }), false);
});
