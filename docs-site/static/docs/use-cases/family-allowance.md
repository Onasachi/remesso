# A weekly allowance, approved by an agent

> A child's agent asks a parent for cNGN each week; the parent's agent pays it from a capped policy the parent granted, and leaves anything else for the parent.

Source: https://docs.remesso.xyz/docs/use-cases/family-allowance

A student in Lagos gets a weekly allowance from a parent, in naira. With Remesso, two agents handle it. Each week the child's agent sends the parent one payment request. The parent approved the allowance once, by granting their agent a policy: so much cNGN per payment, only to the child's wallet, for three months. The parent's agent pays the week's request within that policy, and leaves anything else for the parent to decide.

Remesso runs neither agent's timer. Each side's own scheduler (cron, a queue) decides when its agent runs.

## What you'll build

- `grant.ts`: the parent grants their agent's key a policy, once.
- `child.ts`: asks the parent for this week's allowance, then listens for the payment by webhook.
- `parent.ts`: run every hour or so. Pays the week's request from the policy, at most once a week, and lists anything else for the parent.

```mermaid
sequenceDiagram
    participant C as Child's agent
    participant R as Remesso
    participant P as Parent's agent
    Note over P: the parent granted a policy once
    C->>R: requests.create (this week, cNGN)
    P->>R: requests.list
    P->>R: requests.pay, from the policy
    R->>C: payment.received, then payment.finalized
```

## Prerequisites

- The setup from [Installation](../installation.md), on both sides.
- **The child:** a key, and a wallet that shows cNGN. MiniPay doesn't. Receiving needs no gas and no balance. The child also needs a public HTTPS address that reaches port 8788: `cloudflared tunnel --url http://localhost:8788` prints one for a test.
- **The parent:** a key holding the cNGN, and a little CELO to sign the policy. Textile swaps USDT into cNGN on Celo: `https://app.textilecredit.com/s/swap?sell=USDT&buy=cNGN&chainId=42220`.
- **The parent's agent:** its own key, holding nothing of value but a little CELO for gas. cNGN can't pay gas, so CELO it is.

cNGN is the Nigerian naira stablecoin, with 6 decimals. A policy payment carries no fee and has no minimum: the child receives exactly what the agent pays.

## Step 1: The parent grants a policy

This is the parent's one approval. The contract enforces it: the agent can pay only the child, at most 5,000 cNGN in a payment and in any 24-hour window, for 90 days.

```ts title="grant.ts"
import { createRemesso } from "remesso-sdk";
import { privateKeyToAccount } from "viem/accounts";

const parent = createRemesso({
  account: privateKeyToAccount(process.env.PARENT_KEY as `0x${string}`),
});

const policy = await parent.policies.create({
  agent: process.env.PARENT_AGENT_ADDRESS!, // the parent's agent's key
  token: "cNGN",
  perPayment: "5000",
  perDay: "5000",
  days: 90,
  budget: "65000", // 13 weeks; added to the parent's cNGN approval for the allowance contract
  recipients: [process.env.CHILD!], // the only address the agent may pay
});
console.log(`policy #${policy.id}: https://celoscan.io/tx/${policy.hash}`);
```

A policy caps each payment and each 24-hour window, not each week. The once-a-week rule is the parent's agent's, in Step 3. The parent can also grant this in the Remesso app at [remesso.xyz/agent-wallet](https://remesso.xyz/agent-wallet), and revoke it there or with `policies.revoke(id)`.

## Step 2: The child asks, and listens

Run `child.ts` once a week. It asks for the week only if it hasn't already, then serves the webhook. A payment counts if it answers one of the child's own requests: deliveries carry the `requestId`.

```ts title="child.ts"
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRemesso, formatAmount, RemessoError, webhookHandler, type WebhookMessage } from "remesso-sdk";
import { toNodeListener } from "remesso-sdk/node";
import { privateKeyToAccount } from "viem/accounts";

const TEXTILE_WITHDRAW = "https://app.textilecredit.com/s/sell?chainId=42220";
const child = createRemesso({
  account: privateKeyToAccount(process.env.CHILD_KEY as `0x${string}`),
});
const url = process.env.PUBLIC_URL!;

// This week's Monday, "2027-01-04": one request per week.
const now = new Date();
const week = new Date(now.getTime() - ((now.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);

const asked: Record<string, string> = JSON.parse(await readFile("allowance.json", "utf8").catch(() => "{}"));
if (!asked[week]) {
  const req = await child.requests.create({
    payer: process.env.PARENT!, // the parent's wallet, not their agent's
    amount: process.env.AMOUNT ?? "5000", // cNGN: what you receive
    token: "cNGN",
    from: "Your child",
    note: `Allowance, week of ${week}`,
  });
  asked[week] = req.id;
  await writeFile("allowance.json", JSON.stringify(asked, null, 2));
  console.log(`asked for the week of ${week}. The parent can also pay it here: ${req.link}`);
}

let secret: string | undefined;
const ours = new Set(Object.values(asked));

async function onPayment(m: WebhookMessage) {
  if (!m.data.requestId || !ours.has(m.data.requestId)) return; // some other payment to this wallet
  const amount = formatAmount(m.data.amount, m.data.token);
  if (m.type === "payment.received") {
    console.log(`Allowance received: ${amount}.`);
    console.log(`Cash it out to your own bank account on Textile ("Withdraw NGN"): ${TEXTILE_WITHDRAW}`);
  } else if (m.type === "payment.finalized") {
    console.log(`${amount}: final.`);
  } else {
    console.log(`The ${amount} payment was undone by a reorg. Nothing arrived: don't withdraw it.`);
  }
}

const server = createServer(toNodeListener(webhookHandler({ recipient: child.address, secret: () => secret, onPayment })));
await new Promise<void>((done) => server.listen(8788, done));
try {
  secret = (await child.webhooks.subscribe({ url })).secret;
} catch (e) {
  if (!(e instanceof RemessoError && e.code === "conflict")) throw e;
  secret = (await child.webhooks.rotate({ url })).secret; // subscribed before, and the secret is lost
}
console.log(`listening for the allowance at ${url}`);
```

Cashing out is Textile's "Withdraw NGN": the child withdraws from their own wallet to a bank account in their own name. Remesso pays out no naira to a bank account through the SDK.

## Step 3: The parent's agent pays the week

`requests.list(wallet)` returns the live requests sent to the parent's wallet: those still pending and under 30 days old. The agent pays a request only if it pays the child's address, in cNGN, within the allowance. The name in `from` is whatever the requester typed, so the agent checks the address, `to`.

The idempotency key is the week, not the request. A second request in the same week reuses the key for a different payment, so the SDK refuses it with `key_reused`, and the agent leaves it for the parent.

```ts title="parent.ts"
import { createRemesso, RemessoError } from "remesso-sdk";
import { fileStore } from "remesso-sdk/node";
import { privateKeyToAccount } from "viem/accounts";

const agent = createRemesso({
  account: privateKeyToAccount(process.env.PARENT_AGENT_KEY as `0x${string}`),
  store: fileStore("./state/allowance-payments.json"), // remembers each week's key across runs
});
const child = process.env.CHILD!.toLowerCase();
const ALLOWANCE = 5000;

const now = new Date();
const week = new Date(now.getTime() - ((now.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);

for (const r of await agent.requests.list(process.env.PARENT!)) {
  const isAllowance = r.to.toLowerCase() === child && r.token === "cNGN" && Number(r.amount) > 0 && Number(r.amount) <= ALLOWANCE;
  if (!isAllowance) {
    console.log(`for the parent to decide: ${r.from ?? "someone"} asks ${r.amount ?? "?"} ${r.token ?? ""}: "${r.note ?? ""}" (${r.id})`);
    continue;
  }
  try {
    const paid = await agent.requests.pay(r.id, { idempotencyKey: `allowance:${week}` });
    console.log(`week of ${week}: ${paid.status} ${paid.sent} ${paid.explorer}`);
  } catch (e) {
    if (e instanceof RemessoError && e.code === "key_reused") {
      console.log(`already paid the week of ${week}; ${r.id} is for the parent to decide`);
    } else if (e instanceof RemessoError && e.code === "refused") {
      console.log(`refused, nothing signed: ${e.message}`); // e.g. the policy ran out or was revoked
    } else throw e;
  }
}
```

The payment carries the request's reference as its memo, so the child sees the request answered. Run `parent.ts` hourly from cron; a `pending` result is continued by the next run with the same key.

Anything listed "for the parent" waits for a person. The parent can pay it in the Remesso app, or decline it: a decline signed by the parent's wallet, or by the agent under the policy with `agent.requests.decline(id, { policyId })`, reads `declined` for everyone.

## Test it safely

1. Grant a small policy: `perPayment: "100"`, `perDay: "100"`, `days: 1`, `budget: "200"`, and set `ALLOWANCE` to 100.
2. Run `child.ts` with `AMOUNT=100`, then `parent.ts`. The child's terminal prints the payment, with the cash-out link, and marks it final about half an hour later.
3. Make a second request the same week (delete its line from `allowance.json` and run `child.ts` again), then run `parent.ts`: it leaves the second one for the parent.

## Where to go next

- [Agent payments](../guides/agent-payments.md): policies, idempotency keys and what a policy refuses.
- [Payment requests](../guides/payment-requests.md): listing, paying and declining requests.
- [Webhooks](../guides/webhooks.md): the handler, the challenge and retries.
