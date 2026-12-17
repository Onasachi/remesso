import { assertEquals, assertThrows } from "@std/assert";
import { registrationFile } from "../src/agents.ts";
import { RemessoError } from "../src/errors.ts";
import { payeeProfile, uriSource } from "../src/vendor/payee-profile.ts";

Deno.test("register's file reads back as the payee profile find returns", () => {
  const { uri, doc } = registrationFile({ name: "  Ada ", description: "Pays for data — fairly", accepts: ["usdt", "USDC", "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e"], referenceRequired: true });
  const src = uriSource(uri);
  assertEquals(src.kind, "inline");
  const read = JSON.parse((src as { json: string }).json);
  assertEquals(read, doc);
  assertEquals(read.name, "Ada");
  assertEquals(read.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  const { profile } = payeeProfile(read);
  assertEquals(profile?.version, "1");
  assertEquals(profile?.reference, { required: true });
  // USDT named twice (symbol and address) is listed once.
  assertEquals(profile?.assets.map((a) => a.asset), ["0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e", "0xceba9300f2b948710d2653dd7b07f33a8b32118c"]);
  assertEquals(new Set(profile?.assets.map((a) => a.network)), new Set(["eip155:42220"]));
});

Deno.test("register's file defaults to USDT and USDC, no reference needed", () => {
  const { profile } = payeeProfile(registrationFile({ name: "Bo" }).doc);
  assertEquals(profile?.assets.length, 2);
  assertEquals(profile?.reference, { required: false });
});

Deno.test("register refuses a bad file before anything is signed", () => {
  for (const bad of [{ name: "" }, { name: "x".repeat(101) }, { name: "a", image: "http://x" }, { name: "a", accepts: [] }, { name: "a", accepts: ["DOGE"] }, { name: "a", description: "d".repeat(501) }]) {
    assertThrows(() => registrationFile(bad as never), RemessoError);
  }
});
