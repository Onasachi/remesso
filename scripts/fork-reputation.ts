/// Payment-backed reviews on a mainnet fork: against Celo's real ERC-8004
/// identity and reputation registries, V5 and the allowance contract. A review
/// counts only when its payment, from the reviewer to the agent, checks out.
///
///   anvil --fork-url https://forno.celo.org --port 8546
///   deno run --allow-all --config packages/remesso-sdk/deno.json --unstable-sloppy-imports scripts/fork-reputation.ts
///
/// Refuses anything but the local fork: it funds fresh keys by impersonation.
import { createPublicClient, encodeFunctionData, http, parseAbi, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";
import { createRemesso, memoryStore, PAID_TAG, RemessoError } from "../packages/remesso-sdk/src/index.ts";
import { reputationAbi } from "../packages/remesso-sdk/src/abi.ts";
import { REGISTRY, REPUTATION } from "../packages/remesso-sdk/src/deployment.ts";
import { createWalletClient } from "viem";

const FORK = "http://127.0.0.1:8546";
const USDT = "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e";
const POOL = "0x6519d56eb0a69fc0338657784c783b169b8f7d32"; // holds USDT on mainnet

async function rpc<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};
const refusedWith = async (p: Promise<unknown>, code: string, what: string) => {
  try {
    await p;
    check(false, `${what} (it went through)`);
  } catch (e) {
    const ok = e instanceof RemessoError && e.code === code;
    check(ok, ok ? `${what}: ${(e as Error).message.slice(0, 110)}` : `${what} (got ${(e as Error).message.slice(0, 200)})`);
  }
};

const chain = createPublicClient({ chain: celo, transport: http(FORK), pollingInterval: 200 });
if (await chain.getChainId() !== 42220 || !(await rpc<string>("web3_clientVersion")).toLowerCase().includes("anvil")) {
  throw new Error("this runs only against a local anvil fork of Celo on :8546");
}
const erc20 = parseAbi(["function transfer(address to, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const balance = (who: `0x${string}`) => chain.readContract({ address: USDT, abi: erc20, functionName: "balanceOf", args: [who] });

// Alice and Bob are two agents with wallets of their own. Carol is a person
// whose agent key pays from her policy. Mallory registers nothing.
const alice = privateKeyToAccount(generatePrivateKey());
const bob = privateKeyToAccount(generatePrivateKey());
const carol = privateKeyToAccount(generatePrivateKey());
const carolsAgent = privateKeyToAccount(generatePrivateKey());
const mallory = privateKeyToAccount(generatePrivateKey());
await rpc("evm_setAutomine", [true]);
for (const who of [alice, bob, carol, carolsAgent, mallory]) await rpc("anvil_setBalance", [who.address, toHex(10n ** 19n)]);
await rpc("anvil_setBalance", [POOL, toHex(10n ** 19n)]);
await rpc("anvil_impersonateAccount", [POOL]);
for (const who of [alice, carol, mallory]) {
  const h = await rpc<`0x${string}`>("eth_sendTransaction", [{ from: POOL, to: USDT, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [who.address, 10_000_000n] }) }]);
  await chain.waitForTransactionReceipt({ hash: h });
}
await rpc("anvil_stopImpersonatingAccount", [POOL]);

const sdk = (account: typeof alice) => createRemesso({ account, rpcUrl: FORK, publicClient: chain as never, store: memoryStore() });
const asAlice = sdk(alice), asBob = sdk(bob), asCarol = sdk(carol), asCarolsAgent = sdk(carolsAgent), asMallory = sdk(mallory);


check((await chain.readContract({ address: REPUTATION, abi: reputationAbi, functionName: "getIdentityRegistry" })).toLowerCase() === REGISTRY.toLowerCase(), "the reputation registry is linked to the identity registry the SDK uses");
const bob_ = await asBob.agents.register({ name: "Bob's data agent", accepts: ["USDT"] });
const bobId = bob_.agentId;
const paid = await asAlice.agents.pay(bobId, { funding: "wallet", amount: "1", token: "USDT", idempotencyKey: "alice-buys" });
check(paid.status === "confirmed", `Alice paid Bob's agent ${bobId}`);

console.log("\n1. Review an agent you paid");
const r = await asAlice.reputation.review(bobId, { txHash: paid.hash!, score: 90, comment: "fast and accurate", endpoint: "https://bob.example/data" });
check(r.index !== null, `Alice's review is on the registry (index ${r.index})`);
await refusedWith(asAlice.reputation.review(bobId, { txHash: paid.hash!, score: 10 }), "conflict", "the same payment can't back a second review");
await refusedWith(asMallory.reputation.review(bobId, { txHash: paid.hash!, score: 0 }), "refused", "Mallory can't review with Alice's payment");
await refusedWith(asAlice.reputation.review(bobId, { txHash: paid.hash!, score: 101 }), "invalid", "a score above 100 is refused before signing");

console.log("\n2. Policy payments back reviews too");
const pol = await asCarol.policies.create({ agent: carolsAgent.address, token: "USDT", perPayment: "1", perDay: "2", days: 1, budget: "2" });
const viaPolicy = await asCarolsAgent.agents.pay(bobId, { funding: "policy", policyId: pol.id, amount: "0.5", token: "USDT", idempotencyKey: "carol-buys" });
await asCarolsAgent.reputation.review(bobId, { txHash: viaPolicy.hash!, score: 60 });
check(true, "Carol's agent key reviews with the policy payment it made");

console.log("\n3. Reviews written around the SDK aren't counted");
const malloryWallet = createWalletClient({ chain: chain.chain, transport: http(FORK), account: mallory });
const fake = await malloryWallet.writeContract({ address: REPUTATION, abi: reputationAbi, functionName: "giveFeedback", args: [bobId, 0n, 0, PAID_TAG, paid.hash!, "", "", "0x" + "00".repeat(32) as `0x${string}`] });
await chain.waitForTransactionReceipt({ hash: fake });
const unpaid = await malloryWallet.writeContract({ address: REPUTATION, abi: reputationAbi, functionName: "giveFeedback", args: [bobId, 0n, 0, PAID_TAG, "nothing", "", "", "0x" + "00".repeat(32) as `0x${string}`] });
await chain.waitForTransactionReceipt({ hash: unpaid });
const summary = await asMallory.reputation.of(bobId);
check(summary.count === 2 && summary.average === 75, `two paid reviews count, average ${summary.average}`);
check(summary.unbacked.length === 2 && summary.unbacked.every((u) => u.client === mallory.address), "Mallory's two reviews (someone else's payment, no payment) are not counted: " + summary.unbacked.map((u) => u.note).join("; "));
check(summary.paid.some((p) => p.payment?.kind === "run") && summary.paid.some((p) => p.payment?.kind === "policy_payment"), "each counted review names its payment, wallet and policy");

console.log("\n4. The agent can't review itself");
let selfRefused = false;
try { await asBob.reputation.review(bobId, { txHash: paid.hash!, score: 100 }); } catch { selfRefused = true; }
check(selfRefused, "Bob can't review his own agent");

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
Deno.exit(failures ? 1 : 0);
