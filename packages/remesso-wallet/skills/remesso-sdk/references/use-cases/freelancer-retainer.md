# Bill a client every month

> A freelancer's agent sends a client one payment request each month, then writes a receipt for each payment as it arrives and becomes final.

Source: https://docs.remesso.xyz/docs/use-cases/freelancer-retainer

A freelancer in Buenos Aires bills a client every month, in Argentine pesos. With Remesso the freelancer's agent sends the client one payment request per month, in wARS. The client pays each one from their own wallet, and the agent writes a receipt as the payment lands.

Remesso doesn't bill or collect on a timer. Your agent's own scheduler (cron, a queue) sends each month's request, and the client decides when to pay it.

## What you'll build

Three small programs, run by the freelancer:

- `request.ts` asks the client for this month's retainer and prints a link for them. Run it once a month.
- `receiver.ts` serves a webhook. It writes a receipt for each payment, then marks it final once Celo finalizes the block.
- `status.ts` shows where a month's request stands.

```mermaid
sequenceDiagram
    participant F as Freelancer's agent
    participant R as Remesso
    participant C as Client
    F->>R: requests.create (this month: 1,500 wARS)
    R-->>C: the request in their inbox, and a link
    C->>C: pays it from their own wallet
    R->>F: payment.received, then payment.finalized
    F->>F: writes and updates the receipt
```

## Prerequisites

- The setup from [Installation](../installation.md), and a key for the freelancer. Receiving needs no gas and no balance.
- The client's wallet address. The client needs wARS for each payment plus Remesso's 0.25% fee, and a little CELO for gas.
- A public HTTPS address that reaches port 8787 on your machine. For a test, `cloudflared tunnel --url http://localhost:8787` prints one with no account.

wARS is Ripio's Argentine peso stablecoin. The client sends wARS and you receive wARS: nothing converts. MiniPay doesn't show it, so you need a wallet that does. Ripio's ramp turns it into pesos in a bank account, from your own wallet: `https://ramp.ripio.com/off-ramp?country=AR&chain=42220&token=WARS`.

```bash
export FREELANCER_KEY=0x… CLIENT=0x… PUBLIC_URL=https://….trycloudflare.com
```

## Step 1: Ask for this month

The amount you ask for is what you receive. A client paying from a wallet sends it plus the 0.25% fee, and a wallet payment must be at least 1,500 wARS including the fee, so ask for at least 1,497. A client whose agent pays from a policy pays no fee and has no minimum.

The script keeps one request per month in `requests.json`, so a rerun the same month prints the same link instead of asking again.

```ts title="request.ts"
import { readFile, writeFile } from "node:fs/promises";
import { createRemesso } from "remesso-sdk";
import { privateKeyToAccount } from "viem/accounts";

const freelancer = createRemesso({
  account: privateKeyToAccount(process.env.FREELANCER_KEY as `0x${string}`),
});

type Saved = Record<string, { id: string; reference: string; link: string }>;
const saved: Saved = JSON.parse(await readFile("requests.json", "utf8").catch(() => "{}"));

const month = new Date().toISOString().slice(0, 7); // "2027-01"
if (!saved[month]) {
  const req = await freelancer.requests.create({
    payer: process.env.CLIENT!,
    amount: process.env.AMOUNT ?? "1500", // wARS: what you receive
    token: "wARS",
    from: "Your name", // up to 40 characters
    note: `Retainer, ${month}`, // up to 120 characters
  });
  saved[month] = { id: req.id, reference: req.reference, link: req.link };
  await writeFile("requests.json", JSON.stringify(saved, null, 2));
}
console.log(`Send your client this link for ${month}:`, saved[month].link);
```

The request appears in the client's Remesso inbox, and the link opens its page at remesso.xyz, where the client presses Pay in their wallet. Nothing is authorised by the request itself: it can't move money.

## Step 2: The client pays

The client pays the month's request in one of three ways:

- **In the Remesso app**, from the link or their inbox.
- **From their own code**, from their wallet. The terms must match the request exactly:

```ts
await payer.remittances.send({
  funding: "wallet",
  requestId,
  to: "0xFreelancerWallet",
  amount: "1500",
  token: "wARS",
  idempotencyKey: `request:${requestId}`,
});
```

- **From their agent**, under a policy they granted it: `agent.requests.pay(requestId)`. The payment carries the request's reference as its memo.

Each way, the payment answers the request, and the SDK refuses to pay a request that's already answered or paid.

## Step 3: Hear each payment and write a receipt

`receiver.ts` matches each payment to a month by the `requestId` it carries, then writes one receipt per month. When the payment becomes final, the same receipt is rewritten as final. If a reorg undoes a payment, the receipt says it was void.

```ts title="receiver.ts"
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRemesso, formatAmount, RemessoError, webhookHandler, type WebhookMessage } from "remesso-sdk";
import { toNodeListener } from "remesso-sdk/node";
import { privateKeyToAccount } from "viem/accounts";

const freelancer = createRemesso({
  account: privateKeyToAccount(process.env.FREELANCER_KEY as `0x${string}`),
});
const url = process.env.PUBLIC_URL!;

/// Which month a request was for, from request.ts's file. Read on each delivery: new months appear.
async function monthOf(requestId: string): Promise<{ month: string; reference: string } | null> {
  const saved = JSON.parse(await readFile("requests.json", "utf8").catch(() => "{}")) as Record<string, { id: string; reference: string }>;
  for (const [month, r] of Object.entries(saved)) if (r.id === requestId) return { month, reference: r.reference };
  return null;
}

let secret: string | undefined;

async function onPayment(m: WebhookMessage) {
  if (!m.data.requestId) return; // a payment that answered no request
  const bill = await monthOf(m.data.requestId);
  if (!bill) return; // someone else's request
  const d = m.data;
  const state = m.type === "payment.removed"
    ? "Void: the block holding this payment was replaced. Nothing was received."
    : d.final
    ? "Final."
    : "Received. Not final yet: Celo finalizes in about half an hour.";
  // Rewriting the same file makes a retried delivery harmless.
  await mkdir("receipts", { recursive: true });
  await writeFile(`receipts/${bill.month}.md`, [
    `# Receipt ${bill.month} (${bill.reference.slice(0, 8)})`,
    `Received: ${formatAmount(d.amount, d.token)}`,
    `From: ${d.from}`,
    `Date: ${d.blockTime}`,
    `Transaction: https://celoscan.io/tx/${d.txHash}`,
    "",
    state,
  ].join("\n"));
  console.log(`${m.type}: ${bill.month}, ${formatAmount(d.amount, d.token)}`);
}

const handler = webhookHandler({ recipient: freelancer.address, secret: () => secret, onPayment });
const server = createServer(toNodeListener(handler));
await new Promise<void>((done) => server.listen(8787, done));

try {
  secret = (await freelancer.webhooks.subscribe({ url })).secret;
} catch (e) {
  // Subscribed before, and the secret is lost: rotate to a new one.
  if (!(e instanceof RemessoError && e.code === "conflict")) throw e;
  secret = (await freelancer.webhooks.rotate({ url })).secret;
}
console.log(`listening for payments at ${url}`);
```

A few details matter here:

- **The secret arrives after the server starts.** Remesso first posts a challenge to your URL, and the handler answers it only for your address. `subscribe` returns the signing secret once that has worked, so the handler reads `secret` on each delivery. Store it with mode 0600 if the receiver must survive a restart.
- **Retries reuse the `webhook-id`.** A failed delivery is retried with the same id for 24 hours. Writing the same receipt file again is harmless, so this receiver needs no dedupe; anything with side effects, such as an email, should dedupe on the payment's `txHash` and `logIndex` plus the delivery type.
- **Throwing asks for a retry.** If `onPayment` throws, the handler answers 500 and Remesso delivers the message again later.

## Step 4: Check where a month stands

Reading a request needs no key:

```ts title="status.ts"
import { readFile } from "node:fs/promises";
import { createRemesso, formatAmount } from "remesso-sdk";

const month = process.argv[2] ?? new Date().toISOString().slice(0, 7);
const saved = JSON.parse(await readFile("requests.json", "utf8")) as Record<string, { id: string }>;
const r = await createRemesso().requests.get(saved[month].id);

console.log(`${month}: request ${r.status}, ${r.payment ? `payment ${r.payment.state}` : "not paid"}`);
for (const tx of r.payment?.txs ?? []) {
  console.log(`${tx.blockTime}  ${formatAmount(tx.amount, "wARS")}  ${tx.final ? "final" : "not final yet"}  https://celoscan.io/tx/${tx.txHash}`);
}
```

A request's payment reads `paid` only once a payment has a transaction. A client's signed decline reads `declined`, and a request nobody pays expires after 30 days.

## Test it safely

1. Use a second wallet you control as the client. Give it about 1,504 wARS and a little CELO.
2. Run `request.ts` with `AMOUNT=1500`, then start `receiver.ts`.
3. Pay from the client wallet, by the link or from code.
4. `payment.received` arrives within a minute or two, and `payment.finalized` follows 25 to 30 minutes later. Run `status.ts` before and after.

## Where to go next

- [Payment requests](../guides/payment-requests.md): request states, declines and links.
- [Webhooks](../guides/webhooks.md): subscriptions, secret rotation and replays.
- [Payment events](../guides/payment-events.md): the same payments by polling, if you can't run a public endpoint.
- [Agent-to-agent payments](../guides/agent-to-agent.md): signed invoices, for an order that needs authenticated terms.
