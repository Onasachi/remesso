import { assertEquals } from "jsr:@std/assert@1";
import { type Raw, summarise, usd } from "./payment-stats.ts";

const USDT = "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e";
const USDM = "0x765de816845861e75a25fca122bb6898b8b1282a";
const WARS = "0x0dc4f92879b7670e5f4e4e6e3c801d229129d90d";

Deno.test("base units become dollars by each token's decimals and rate", () => {
  assertEquals(usd(USDT, "300247500"), 300.24);
  assertEquals(usd(USDM, "2500000000000000000"), 2.5);
  assertEquals(usd(WARS, "1500000000000000000000"), 1); // 1,500 wARS ≈ $1
  assertEquals(usd("0x0000000000000000000000000000000000000001", "5"), null);
  assertEquals(usd(USDT, null), null);
});

Deno.test("an 18dp sum past a double's precision still converts", () => {
  assertEquals(usd(USDM, "123456789012345678901234"), 123456.78);
});

Deno.test("windows, tokens, kinds and builder codes add up", () => {
  const raw: Raw = {
    groups: [
      { window: "all", kind: "run", token: USDT, payments: 5, amount: "406990000", fees: "1020000" },
      { window: "all", kind: "policy_payment", token: USDT, payments: 2, amount: "2000000", fees: "0" },
      { window: "all", kind: "run", token: WARS, payments: 1, amount: "3000000000000000000000", fees: "7500000000000000000" },
      { window: "24h", kind: "run", token: USDT, payments: 1, amount: "300247500", fees: "752500" },
    ],
    payers: { all: 2, "24h": 1 },
    builderCodes: [{ code: "bitdrum", token: USDT, payments: 3, amount: "3000000" }],
    recent: [{ kind: "run", token: WARS, amount: "1500000000000000000000", txHash: "0xab", blockTime: "2026-12-24T17:32:17Z", final: true, builderCodes: [] }],
    asOf: "2026-12-24T18:00:00Z",
  };
  const s = summarise(raw);
  assertEquals(s.windows.all, { payments: 8, paidUsd: 410.99, feesUsd: 1.02, payers: 2 });
  assertEquals(s.windows["24h"], { payments: 1, paidUsd: 300.24, feesUsd: 0.75, payers: 1 });
  assertEquals(s.windows["7d"], { payments: 0, paidUsd: 0, feesUsd: 0, payers: 0 });
  assertEquals(s.byToken.map((t) => [t.token, t.payments, t.paidUsd, t.estimated]), [["USDT", 7, 408.99, false], ["wARS", 1, 2, true]]);
  assertEquals(s.byKind.map((k) => k.payments), [6, 2]);
  assertEquals(s.builderCodes, [{ code: "bitdrum", payments: 3, paidUsd: 3 }]);
  assertEquals(s.recent[0].amountUsd, 1);
  assertEquals(s.recent[0].estimated, true);
});
