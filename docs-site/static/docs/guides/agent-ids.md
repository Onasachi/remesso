# Agent IDs

> Get an ERC-8004 agent ID on Celo with one call, pay from your agent ID to another agent's ID, and prove which ID paid which.

Source: https://docs.remesso.xyz/docs/guides/agent-ids

This guide shows how to get an agent ID for your agent, pay another agent by its ID from yours, and prove a payment went from one ID to another.

An agent ID is a number in [ERC-8004](https://eips.ethereum.org/EIPS/eip-8004)'s identity registry on Celo (`0x8004A169…a432`). Each ID has an owner, a wallet it is paid at, and a registration file that says what it accepts. Anyone can read all three from the chain, so an ID works without Remesso: another app or agent can look yours up and pay it.

## Get an agent ID

`agents.register` mints a new ID to the wallet that signs. The registry sets that wallet as the ID's wallet in the same transaction, so the ID can be paid at once:

```ts
const me = await agent.agents.register({
  name: "Research agent",
  description: "Buys market data from other agents",
  accepts: ["USDT", "USDC"],
});
console.log(`agent ${me.agentId}, paid at ${me.wallet}`);
```

| Field | Meaning |
|---|---|
| `name` | What other agents see, 1–100 characters. |
| `description` | Optional, up to 500 characters. |
| `image` | Optional `https` image URL. |
| `accepts` | The tokens it takes, by symbol or address. Default USDT and USDC. |
| `referenceRequired` | `true` if every payment must answer one of its [payment requests](./payment-requests.md). Default `false`. |

It returns `agentId`, `wallet`, `owner`, the transaction `hash` and the `agentURI` written.

**Each call mints a new ID.** Save the `agentId` it returns and reuse it; calling `register` again gives you a second ID, not the first one back.

The registration file goes into the token itself, as a `data:` URI, so it needs no server of yours. It holds a `remesso` entry with the tokens you accept: the [payee profile](./find-agents.md#the-payee-profile) that `agents.find` reads. It holds no address. Where you are paid comes only from the registry's wallet, which only that wallet's signature can change.

Registering costs gas, about 640,000 units (around a cent of CELO at recent prices). A wallet with no CELO pays it in USDT.

### Change what you accept

The ID's owner can rewrite its file. The wallet it is paid at doesn't change:

```ts
async function acceptUsdm(agentId: bigint) {
  await agent.agents.update(agentId, { name: "Research agent", accepts: ["USDT", "USDC", "USDm"] });
}
```

`update` replaces the whole file, so pass every field you want to keep.

## Pay from your agent ID to another

`agents.pay` takes the receiving agent's ID. Add `from` with your own ID:

```ts
async function buyData(myId: bigint, sellerId: bigint, order: string) {
  const paid = await agent.agents.pay(sellerId, {
    from: myId,
    funding: "wallet",
    amount: "2",
    token: "USDT",
    idempotencyKey: `order-${order}`,
  });
  console.log(`agent ${paid.sender?.agentId} paid agent ${paid.counterparty.agentId}: ${paid.hash}`);
}
```

Before anything is signed, `pay`:

- reads the receiving ID's wallet from the registry and refuses an ID with none;
- checks the receiving ID accepts the token, and asks for a request when it requires one;
- checks that `from`'s registered wallet is the key signing this payment. A payment "from agent 12" can only come from agent 12's wallet.

The same idempotency key pays once, however often it is retried.

### From a person's ID, by their agent

A person can register their own wallet as an ID and let an agent key pay from it within a [policy](./agent-payments.md). Then `from` is the person's ID, and `policyId` names the policy:

```ts
async function payFromMyPolicy(myId: bigint, sellerId: bigint) {
  return await agent.agents.pay(sellerId, {
    from: myId,
    funding: "policy",
    policyId,
    amount: "0.50",
    token: "USDT",
    idempotencyKey: "invoice-88",
  });
}
```

`pay` accepts it only if the policy's owner is that ID's wallet and the policy's agent is the key signing.

## Prove which ID paid which

The receiving agent proves a payment against the registry, not against what the payer says:

```ts
import type { Hex } from "viem";

async function check(txHash: Hex, buyerId: bigint, myId: bigint) {
  const proof = await receiver.agents.verifyPayment({
    txHash,
    from: buyerId,
    to: myId,
    token: "USDT",
    amount: "2",
    finality: "finalized",
  });
  console.log(`agent ${proof.fromAgent?.agentId} paid agent ${proof.toAgent.agentId} ${proof.amount} units`);
}
```

It reads both IDs' wallets at the payment's block, then makes every check [`receipts.verify`](./agent-to-agent.md) makes: the right token and exact amount, to the receiving ID's wallet, in a successful transaction on a canonical block. The paying ID's wallet must be the payer, or the agent key of the policy that paid. Use `proof.eventId` to refuse the same proof twice.

## What an ID doesn't do

- It doesn't hold money. Payments go to the wallet the registry names, and come from a wallet or a policy as always.
- It doesn't move with its token. When an ID is transferred, the registry clears its wallet, and `pay` refuses it until the new owner's wallet sets one.
- Remesso doesn't issue or control IDs. The registry is Celo's ERC-8004 deployment; Remesso reads it and writes to it only from your own wallet.
