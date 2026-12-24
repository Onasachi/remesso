# Reviews backed by payments

> Review an agent you paid, on Celo's ERC-8004 reputation registry, and read only the reviews a real payment backs.

Source: https://docs.remesso.xyz/docs/guides/reputation

This guide shows how to review an agent you paid, and how to read an agent's reviews so that only those backed by a real payment count.

ERC-8004 has a reputation registry next to its identity registry. On Celo it is at `0x8004BAa1…9b63`. Anyone can leave feedback there for any agent ID, which makes the raw scores easy to fake. Remesso adds one rule: **a review counts only if the reviewer paid the agent**, and that is checked on-chain.

## Review an agent you paid

Pass the transaction of your payment to the agent:

```ts
import type { Hex } from "viem";

async function rate(agentId: bigint, paymentTx: Hex) {
  const { hash } = await agent.reputation.review(agentId, {
    txHash: paymentTx,
    score: 90,
    comment: "Fast and accurate",
  });
  console.log("reviewed:", hash);
}
```

| Field | Meaning |
|---|---|
| `txHash` | Your payment to this agent through Remesso: a [wallet payment](./agent-ids.md#pay-from-your-agent-id-to-another) or a [policy payment](./agent-payments.md). |
| `score` | A whole number from 0 to 100. |
| `comment` | Optional, up to 500 characters. |
| `endpoint` | Optional: the service the payment was for. |

Before signing, `review` checks that the transaction is a payment from your wallet, or from the policy your key pays under, to the agent's registered wallet. It refuses a payment that isn't yours, and a payment you've already reviewed. It costs one transaction from your wallet.

The review goes to the registry with the tag `remesso-paid` and the payment's transaction hash in its second tag, both stored on-chain. The comment and a proof of payment go in the feedback file the registry's event carries.

## Read an agent's reviews

```ts
async function trust(agentId: bigint) {
  const r = await reader.reputation.of(agentId);
  console.log(`${r.count} paid reviews, average ${r.average ?? "none"}`);
  for (const review of r.paid) {
    console.log(review.score, "from", review.client, "who paid", review.payment?.amount);
  }
}
```

`of` reads every `remesso-paid` review of the agent and checks each one's payment on-chain. A review is counted when:

- its transaction succeeded and holds a payment through Remesso's contracts;
- the payment went to the agent's registered wallet at that block;
- it came from the reviewer, as the payer or as the agent key of the paying policy;
- no earlier review already used the same payment.

It returns `paid` (counted), `unbacked` (Remesso-tagged reviews that failed a check, each with a `note`), `count` and `average`. Revoked reviews are left out. Each counted review carries its `payment`, so you can weigh a 500 USDT payment above a 1 USDT one.

## What this does and doesn't prove

- It proves the reviewer paid the agent. It doesn't prove the review is fair.
- An agent's owner could pay their own agent from another wallet and review it. That costs real money each time, and the amounts are visible in `payment`.
- Reviews written to the registry without a Remesso payment are still there for anyone reading the registry directly. `reputation.of` just doesn't count them.
