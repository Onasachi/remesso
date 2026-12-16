# Subscriptions for your app

> Bill each customer once per period with a payment request, grant access when that period's payment arrives, and let access lapse when it doesn't.

Source: https://docs.remesso.xyz/docs/use-cases/subscriptions

You run a SaaS or an API product and want customers to pay monthly in stablecoins. Remesso can't take money from anyone, and it sends no payment on a timer. So a subscription is a bill per period: each month your app asks the customer for that month's payment, the customer pays it, and your app grants access when the payment arrives.

## What you'll build

- **A billing job** that creates one payment request per customer per period, run by your own scheduler.
- **A webhook** that grants access when a period's payment arrives, records it once it's final, and takes it back if a reorg undoes it.
- **An expiry rule:** a customer who doesn't pay a period loses access after a grace period. No webhook announces a payment that never happened.

## How the customer pays

A request is a bill, not a mandate. Nothing moves until the customer pays it, in one of three ways:

- **They open the request's link** (`https://remesso.xyz/r/<id>`) in their wallet's browser and press Pay. The app sends one payment from their wallet.
- **Their own code pays it** from their wallet: `remittances.send({ funding: "wallet", requestId, … })`.
- **Their agent pays it** from a policy they granted: `requests.pay(requestId)`. This is how a customer gets hands-free renewals: they give their own agent a budget, and the agent pays your bill when it arrives.

Don't ask customers to grant a policy to your key so you can collect. A policy caps each payment and each 24-hour window, not each month, so a key holding one could take a payment every day.

What follows from the model:

- **The customer is in control.** They pay each period or they don't. There's nothing to cancel on their side.
- **A price change is the next request.** Each period's bill carries its own amount.
- **There are no refunds in the protocol.** A refund is a transfer you send yourself.
- **The fee depends on how they pay.** From a wallet, the customer pays your amount plus 0.25%, rounded up, and each payment must be the equivalent of 1 to 1,000 dollars including the fee. From a policy, there's no fee and no minimum. Either way, you receive exactly the amount you asked for.

## Prerequisites

- The setup from [Installation](../installation.md), and a key for your app's receiving address. Receiving needs no gas and no balance. The key signs your requests and webhook subscription, nothing else.
- A public HTTPS URL for the webhook. For a test, `cloudflared tunnel --url http://localhost:8787` prints one.
- Each customer's wallet address, and USDT on Celo to pay with.

```bash
export APP_KEY=0x… PUBLIC_URL=https://….trycloudflare.com
```

## Step 1: Bill each period

Run this from your scheduler a few days before each period starts. It makes at most one request per customer per period: the period is part of the row you save, so a rerun finds it and skips.

```ts title="bill.ts"
import { createRemesso } from "remesso-sdk";
import { privateKeyToAccount } from "viem/accounts";

const app = createRemesso({
  account: privateKeyToAccount(process.env.APP_KEY as `0x${string}`),
});

/// Bill every active customer for `period`, e.g. "2027-01". Safe to run again.
export async function billPeriod(period: string): Promise<void> {
  for (const c of await customersToBill(period)) {
    if (await billFor(c.id, period)) continue; // already billed this period
    const req = await app.requests.create({
      payer: c.wallet,
      amount: "10", // USDT: what you receive
      token: "USDT",
      from: "Example API", // up to 40 characters
      note: `Pro plan, ${period}`, // up to 120 characters
    });
    await saveBill({ customerId: c.id, period, requestId: req.id });
    await emailCustomer(c.id, `Your ${period} bill: ${req.link}`);
  }
}

// Your database and your app. These stand in for them.
async function customersToBill(period: string): Promise<{ id: string; wallet: string }[]> {
  return [];
}
async function billFor(customerId: string, period: string): Promise<string | null> {
  return null;
}
async function saveBill(row: { customerId: string; period: string; requestId: string }): Promise<void> {}
async function emailCustomer(customerId: string, message: string): Promise<void> {}
```

The request also appears in the customer's Remesso inbox. A request stays open for 30 days, and a wallet can have at most 10 open requests at a time, so bill each period once.

## Step 2: Grant access on each payment

Each payment produces up to three deliveries to your webhook:

| Delivery | What your app does |
|---|---|
| `payment.received` | Grant access for the period, plus a grace period. |
| `payment.finalized` | Record the payment as final, for your accounts. It follows 25 to 30 minutes later. |
| `payment.removed` | Take that period's access back: a reorg undid the payment. This is rare. |

A delivery for a payment that answered a request carries its `requestId`, whichever way the customer paid. That's the link back to the customer and the period.

```ts title="webhook.ts"
import { createServer } from "node:http";
import { createRemesso, webhookHandler, type WebhookMessage } from "remesso-sdk";
import { toNodeListener } from "remesso-sdk/node";
import { privateKeyToAccount } from "viem/accounts";

const app = createRemesso({
  account: privateKeyToAccount(process.env.APP_KEY as `0x${string}`),
});
const GRACE_MS = 3 * 86_400_000;

async function onPayment(m: WebhookMessage) {
  if (!m.data.requestId) return; // a payment that isn't a bill
  const bill = await billByRequest(m.data.requestId);
  if (!bill) return;
  // One payment has several deliveries: dedupe each action on the payment itself.
  const action = `${m.type}:${m.data.txHash}:${m.data.logIndex}`;
  if (await alreadyHandled(action)) return;
  if (m.type === "payment.received") {
    await grantAccess(bill.customerId, bill.period, new Date(periodEnd(bill.period).getTime() + GRACE_MS));
  } else if (m.type === "payment.finalized") {
    await recordFinal(bill.customerId, bill.period, m.data.txHash);
  } else {
    await revokePeriod(bill.customerId, bill.period, m.data.txHash);
  }
  await markHandled(action);
}

/// The first instant after a "YYYY-MM" period.
function periodEnd(period: string): Date {
  const [y, mo] = period.split("-").map(Number);
  return new Date(Date.UTC(y, mo, 1));
}

// Your database and your app. These stand in for them.
async function billByRequest(requestId: string): Promise<{ customerId: string; period: string } | null> {
  return null;
}
async function grantAccess(customerId: string, period: string, until: Date): Promise<void> {}
async function recordFinal(customerId: string, period: string, txHash: string): Promise<void> {}
async function revokePeriod(customerId: string, period: string, txHash: string): Promise<void> {}
async function alreadyHandled(action: string): Promise<boolean> {
  return false;
}
async function markHandled(action: string): Promise<void> {}

let secret = process.env.WEBHOOK_SECRET; // saved from the first subscribe
const handler = webhookHandler({ recipient: app.address, secret: () => secret, onPayment });
createServer(toNodeListener(handler)).listen(8787);

if (!secret) {
  secret = (await app.webhooks.subscribe({ url: process.env.PUBLIC_URL! })).secret;
  console.log("Store this signing secret as WEBHOOK_SECRET:", secret);
}
```

If `onPayment` throws, the handler answers 500 and Remesso retries with the same `webhook-id` for 24 hours. An outage of your database is safe: nothing is lost, it arrives later.

Before granting something valuable, you can check the payment yourself rather than trust the delivery: `app.receipts.verify({ txHash, from, to, token, amount, scheduleId })` for a wallet payment, or with `policyId` and the request's `reference` as `memo` for a policy payment. See [Agent-to-agent payments](../guides/agent-to-agent.md).

## Step 3: Let unpaid periods lapse

Webhooks tell you about payments, not about payments that never came. Access granted in Step 2 ends on its own at the period's end plus the grace period, so a customer who doesn't pay simply loses it. To remind them first, read the bill before the grace period runs out. Reading a request needs no key:

```ts title="remind.ts"
import { createRemesso } from "remesso-sdk";

const reader = createRemesso();

for (const bill of await unpaidBills()) {
  const r = await reader.requests.get(bill.requestId);
  if (r.payment?.state === "paid") continue; // the webhook will catch up
  if (r.status === "declined") await tellCustomer(bill.customerId, "you declined this period's bill");
  else await tellCustomer(bill.customerId, "this period's bill is still open");
}

// Your database and your app. These stand in for them.
async function unpaidBills(): Promise<{ customerId: string; requestId: string }[]> {
  return [];
}
async function tellCustomer(customerId: string, message: string): Promise<void> {}
```

A request reads `paid` only once a payment has a transaction. A customer's signed decline reads `declined`.

## Test it safely

1. Use a second wallet you control as the customer, holding about 1.01 USDT and a little CELO.
2. Bill it `amount: "1"`, then open the link in that wallet and pay, or pay from code with `remittances.send({ funding: "wallet", requestId, … })`.
3. With `webhook.ts` running, watch `payment.received` arrive within a minute or two, then `payment.finalized` about half an hour later.

## Where to go next

- [Payment requests](../guides/payment-requests.md): request states, and what a payer sees.
- [Webhooks](../guides/webhooks.md): the challenge, rotating the secret, and replaying failed deliveries.
- [Give an AI agent a budget](./ai-agent-budget.md): the customer's side of hands-free renewals.
- [Webhook payloads](../reference/webhook-payloads.md): every field of a delivery.
