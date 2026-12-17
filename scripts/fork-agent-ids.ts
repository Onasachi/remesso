/// Agent ids on a mainnet fork: get one with remesso-sdk, pay from one id to
/// another, and prove it. Against Celo's real ERC-8004 registry, V5 and the
/// allowance contract, on a fork, so nothing here costs anything.
///
///   anvil --fork-url https://forno.celo.org --port 8546
///   deno run --allow-all --config packages/remesso-sdk/deno.json --unstable-sloppy-imports scripts/fork-agent-ids.ts
///
/// Refuses anything but the local fork: it funds fresh keys by impersonation.
import { createPublicClient, encodeFunctionData, http, parseAbi, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";
import { createRemesso, memoryStore, RemessoError } from "../packages/remesso-sdk/src/index.ts";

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

console.log("\n1. Get an agent id");
const a = await asAlice.agents.register({ name: "Alice's research agent", description: "Buys data from other agents", accepts: ["USDT", "USDC"] });
const gas = (await chain.getTransactionReceipt({ hash: a.hash })).gasUsed;
check(a.agentId > 0n && a.wallet === alice.address && a.owner === alice.address, `register mints agent ${a.agentId} to Alice, paid at her wallet (${gas} gas)`);
const b = await asBob.agents.register({ name: "Bob's data agent", accepts: ["USDT"] });
check(b.agentId === a.agentId + 1n, `Bob gets agent ${b.agentId}`);
const foundB = await asAlice.agents.find(b.agentId);
check(foundB.wallet === bob.address && foundB.profile?.assets.length === 1 && foundB.profile.reference?.required === false, "find reads Bob's wallet and the payee profile register wrote");
const c = await asCarol.agents.register({ name: "Carol" });
await refusedWith(asMallory.agents.update(b.agentId, { name: "not Bob" }), "refused", "only an id's owner can rewrite its file");
await asBob.agents.update(b.agentId, { name: "Bob's data agent", accepts: ["USDT", "USDC"] });
check((await asAlice.agents.find(b.agentId)).profile?.assets.length === 2, "Bob's update adds USDC to what he accepts");
await refusedWith(asAlice.agents.register({ name: "x", accepts: ["DOGE"] }), "invalid", "an unknown token is refused before signing");

console.log("\n2. Pay from agent id to agent id, wallet-funded");
const before = await balance(bob.address);
const paid = await asAlice.agents.pay(b.agentId, { from: a.agentId, funding: "wallet", amount: "1", token: "USDT", idempotencyKey: "alice-to-bob-1" });
check(paid.status === "confirmed" && paid.sender?.agentId === a.agentId && paid.counterparty.agentId === b.agentId && await balance(bob.address) - before === 1_000_000n,
  `agent ${a.agentId} paid agent ${b.agentId} exactly 1 USDT (${paid.hash})`);
const again = await asAlice.agents.pay(b.agentId, { from: a.agentId, funding: "wallet", amount: "1", token: "USDT", idempotencyKey: "alice-to-bob-1" });
check(again.hash === paid.hash && await balance(bob.address) - before === 1_000_000n, "the same key again pays once");
const proof = await asBob.agents.verifyPayment({ txHash: paid.hash!, from: a.agentId, to: b.agentId, token: "USDT", amount: "1" });
check(proof.fromAgent?.agentId === a.agentId && proof.toAgent.agentId === b.agentId && proof.kind === "run", "Bob proves the payment came from agent " + a.agentId + " to him");
await refusedWith(asBob.agents.verifyPayment({ txHash: paid.hash!, from: c.agentId, to: b.agentId, token: "USDT", amount: "1" }), "conflict", "the same payment does not prove it came from Carol's id");
await refusedWith(asMallory.agents.pay(b.agentId, { from: a.agentId, funding: "wallet", amount: "1", token: "USDT", idempotencyKey: "mallory-as-alice" }), "refused", "Mallory can't pay as Alice's id");
await refusedWith(asAlice.agents.pay(a.agentId, { from: a.agentId, funding: "wallet", amount: "1", token: "USDT", idempotencyKey: "self" }), "invalid", "an agent can't pay itself");

console.log("\n3. Pay from a person's id through their agent's policy");
const pol = await asCarol.policies.create({ agent: carolsAgent.address, token: "USDT", perPayment: "1", perDay: "2", days: 1, budget: "2" });
await refusedWith(asCarolsAgent.agents.pay(b.agentId, { from: c.agentId, funding: "policy", amount: "0.5", token: "USDT", idempotencyKey: "carol-no-policy" }), "invalid", "without the policy id the agent key isn't Carol's wallet");
const beforeC = await balance(bob.address);
const viaPolicy = await asCarolsAgent.agents.pay(b.agentId, { from: c.agentId, funding: "policy", policyId: pol.id, amount: "0.5", token: "USDT", idempotencyKey: "carol-to-bob-1" });
check(viaPolicy.status === "confirmed" && await balance(bob.address) - beforeC === 500_000n, `Carol's agent paid from agent ${c.agentId}'s policy to agent ${b.agentId} (${viaPolicy.hash})`);
const policyProof = await asBob.agents.verifyPayment({ txHash: viaPolicy.hash!, from: c.agentId, to: b.agentId, token: "USDT", amount: "0.5" });
check(policyProof.kind === "policy_payment" && policyProof.fromAgent?.agentId === c.agentId, "Bob proves the policy payment came from Carol's id");

console.log("\n4. The registry decides where an id is paid");
await refusedWith(asAlice.agents.verifyPayment({ txHash: paid.hash!, from: a.agentId, to: c.agentId, token: "USDT", amount: "1" }), "conflict", "a payment to Bob doesn't prove a payment to Carol's id");

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
Deno.exit(failures ? 1 : 0);
