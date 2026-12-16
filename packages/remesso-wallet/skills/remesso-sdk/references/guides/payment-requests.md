# Payment requests

> Ask a wallet to pay you once, follow the request until it is paid, and answer or decline requests sent to you.

Source: https://docs.remesso.xyz/docs/guides/payment-requests

A payment request asks a wallet to pay you once: an amount and a token. This page covers sending one, following it until it is paid, and the payer's side, answering or declining.

A request is free to send and needs no account with Remesso. It lands in the payer's Remesso inbox, and you get a link to the request's page, where the payer reviews it and pays. A request can't move money. Nothing is paid until the payer signs and sends the payment from their own wallet, or their agent pays under a policy. Remesso sends no payment for anyone.

To be paid again, send a new request each time. Since 11 December 2026 Remesso refuses requests with a cadence or more than one payment.

## How a request is answered

A request can be answered in two ways:

- **From the payer's wallet.** The payer pays with [`remittances.send`](./agent-to-agent.md#2-the-buyer-pays-from-its-own-wallet) and the request's id, or with Pay in the Remesso app. Either creates a one-payment schedule, reports it against the request, and runs it.
- **By an agent payment.** The payer's agent pays through a [policy](./agent-payments.md), with the request's reference in the memo.

A request has a status:

| Status | What it means |
|---|---|
| `pending` | Waiting for the payer. |
| `accepted` | Answered with the terms you asked for. |
| `accepted_with_changes` | Answered, with some terms different. The answer lists which. |
| `declined` | The payer, or their agent, turned it down with a signature. |
| `expired` | Still pending after 30 days. |

**Accepted is not paid.** A schedule answers a request when it is reported, before its payment runs, and the payer may never run it. A request counts as paid only once a payment with a transaction answers it. That shows in `payment.state`, described in [Check where a request stands](#check-where-a-request-stands).

## Ask to be paid

```ts
const req = await receiver.requests.create({
  payer: "0xTheirWallet",
  amount: "50",
  token: "USDT",
  from: "Ada's studio",
  note: "December retainer",
});
console.log(req.id, req.reference);
console.log(req.link); // send it however you already reach them
```

| Field | Required | What it is |
|---|---|---|
| `payer` | Yes | The wallet you are asking to pay. |
| `to` | No | Where you want to be paid. Default: this account. |
| `amount` | No | What you want to receive, as a decimal string. A wallet payer covers the fee on top. |
| `token` | No | The token, one of those the contract accepts for payments. |
| `every`, `runs` | No | Leave them out. Remesso refuses `every`, and `runs` other than 1. |
| `from` | No | Who is asking, shown to the payer. Up to 40 characters. |
| `note` | No | Why, up to 120 characters. |

Anything you leave out, the payer chooses. `create` returns:

- `id`: the request's id, which every other call takes;
- `reference`: the id without its dashes, 32 characters, which an agent payment carries in its memo to answer the request;
- `link`: the request's page in the Remesso app, at `/r/<id>`;
- `status`: `"pending"`.

**A wallet can have at most 10 live requests**, meaning pending and under 30 days old. Beyond that, `create` throws [`refused`](../reference/errors.md#refused) until the payer answers or declines some, or they expire. The cap protects the payer's inbox.

> **Note**
>
> Requests are public to anyone who names the payer's address, the way an invoice is. Don't put anything private in `from` or `note`.

## Share the link

The link opens the request's own page: who is asking, the amount and token, and a Pay button. Paying from that page reports the payment against your request. The address being paid isn't shown on the page, and the payer reviews the payment in their wallet before signing.

Send the link however you already reach the payer: by email, in a chat, or as a QR code. The request also shows in their Remesso inbox, so a payer who opens the app sees it without the link.

## See the requests sent to you

The payer's inbox is a list of live requests addressed to a wallet:

```ts
for (const r of await payer.requests.list()) {
  const amount = r.amount ? `${r.amount} ${r.token ?? ""}` : "an amount you choose";
  console.log(`${r.id}: ${r.from ?? "someone"} asks for ${amount}`, r.note ?? "");
}
```

`list(payer?)` defaults to this account. A read-only client can pass any address. Each entry has the request's `id`, `reference`, `to`, `amount`, `token`, `intervalSeconds`, `runs`, `from`, `note`, `status` and `createdAt`. It lists live requests only, pending and under 30 days old, the newest 20.

## Pay a request from a wallet

As the payer, pay the request with `remittances.send`. The terms must match the request exactly, and the request's id doubles as a safe idempotency key:

```ts
const r = await payer.requests.get(requestId);
if (!r.requested.amount || !r.requested.token) throw new Error("the request leaves the amount or token to the payer");
const sent = await payer.remittances.send({
  funding: "wallet",
  to: r.requested.to,
  amount: r.requested.amount,
  token: r.requested.token,
  requestId,
  idempotencyKey: `request:${requestId}`,
});
console.log(sent.status, sent.hash);
```

The request's amount is what the recipient receives, so the payer's wallet sends that amount plus the 0.25% fee. The SDK creates a one-payment schedule, reports it against the request, then approves and runs it. [Build an agent-to-agent app](./agent-to-agent.md#2-the-buyer-pays-from-its-own-wallet) covers retries and what a `pending` result means.

### Report a schedule yourself

If you created the schedule another way, with [`schedules.create`](./schedules.md) or straight on the contract, report it:

```ts
const answer = await payer.requests.answer(requestId, scheduleId);
console.log(answer.status, answer.signed, answer.payment);
```

The answer is `accepted` when every term matches, and `accepted_with_changes` when the schedule differs in token, amount, cadence or number of payments. `signed.changed` names which. The backend may not see a new schedule for a few seconds, because a node behind Celo's RPC can answer from an earlier block. `answer` retries for up to 90 seconds while the backend says the schedule hasn't been seen yet, and after a server error. Answering again with the same schedule is safe: it returns the first answer.

A schedule answers a request only if all of these hold. Otherwise `answer` throws [`conflict`](../reference/errors.md#conflict) with the reason:

- it is from the wallet the request was sent to;
- it pays the address that asked;
- it was created after the request;
- it doesn't already answer another request.

Reporting doesn't pay. The payer still sends the payment with `runNow`; see [Send each payment](./schedules.md#send-each-payment).

### Tell Remesso about a schedule

A schedule that answers no request can be reported with `notify`, so Remesso records it in seconds rather than at its next scan of the contract:

```ts
const seen = await payer.requests.notify(scheduleId);
console.log(seen.payment, seen.reason ?? "");
```

`notify` reads the schedule from the chain, so it can't change anything the payer signed, and it is safe to repeat. While the backend's node hasn't seen the schedule yet, it retries for up to 30 seconds. Remesso's indexer finds every new schedule within about a minute anyway, so `notify` only makes that sooner.

`payment`, from `notify` and `answer`, is the schedule as Remesso mirrors it: `scheduled` (its date is still ahead), `sending` (its date has come), `completed` (every payment made) or `not_runnable`, with `reason`. Remesso sends no payment, so `sending` means only that the payment is due: it goes out when the payer calls `runNow`.

## Pay a request as an agent

An agent with a policy from the payer can pay the request directly:

```ts
const r = await agent.requests.pay(requestId);
console.log(r.status, r.sent, r.explorer);
```

`requests.pay` reads the request and finds an active policy from the wallet the request was sent to, for the request's token (USDT if it names none). Then it pays the requested amount to the requested address, with:

- the request's 32-character reference as the memo, which is how the payment answers the request;
- the idempotency key `request:<id>` unless you pass your own, so the request is paid at most once.

Pass `amount` if the request names none. You can also pass `policyId`, `idempotencyKey`, `allowRepeat` and `waitMs`, as for [`pay`](./agent-payments.md#pay-as-the-agent). A request that is declined or expired is refused. Remesso's indexer binds the payment to the request within about a minute.

## Decline a request

Declining turns a request down for everyone: the requester sees it as `declined`. It needs a signature from the wallet the request was sent to:

```ts
await payer.requests.decline(requestId);
```

An agent can decline for its person, under a live policy from that wallet:

```ts
await agent.requests.decline(requestId, { policyId });
```

The signature is EIP-712 typed data that expires after 10 minutes. `ttlSeconds` sets it from 60 seconds to a day. Declining needs an account that can sign: a local account or a wallet client. Hiding a request in the Remesso app is different: it is private to that session and declines nothing.

## Wait until it is paid

```ts
const paid = await receiver.requests.waitUntilPaid(requestId, { timeoutMs: 30 * 60_000 });
for (const tx of paid.payment?.txs ?? []) {
  console.log(tx.txHash, tx.amount, tx.final ? "final" : "not final yet");
}
```

`waitUntilPaid` checks the request every 15 seconds until a payment with a transaction answers it:

- it throws [`refused`](../reference/errors.md#refused) if the request is declined or expires;
- it throws [`timeout`](../reference/errors.md#timeout) if it isn't paid within `timeoutMs`, 20 minutes by default;
- it takes an `AbortSignal` as `signal`, `intervalMs` to change how often it checks, and `final`.

Remesso's indexer sees a payment within about a minute of it landing. Pass `final: true` to wait until a payment's block is finalized, typically 20 to 30 minutes later. In a server, [webhooks](./webhooks.md) tell you when a payment lands, without polling.

## Check where a request stands

```ts
const r = await receiver.requests.get(requestId);
console.log(r.status, r.payment?.state ?? "not answered yet");
if (r.payment?.state === "failed") console.log("the last attempt failed:", r.payment.reason);
```

`get(id)` returns the request's `status`, the `payer` asked, the `requested` terms, the `signed` terms once answered, the `invoiceId` of an invoice registered for it, and `payment`:

| `payment.state` | What it means |
|---|---|
| `null` | Not answered yet. |
| `"scheduled"` | Answered, and no payment seen yet: a schedule that hasn't been run, or a policy payment the indexer hasn't recorded. |
| `"paid"` | At least one payment landed. `payment.txs` lists each, with `txHash`, `amount`, `final` and `blockTime`. |
| `"failed"` | Answered by a schedule whose last attempt by Remesso's executor failed, with `payment.reason`. The executor no longer sends payments, so new requests don't reach this state. |

For a schedule, `payment.schedule` gives its contract and id.

## Pay links

A pay link opens the Remesso app's Pay form filled in, but it creates no request: nothing reaches the payer's inbox, and nothing is tracked unless the link carries a request id. The form makes one payment. Build a link with `payLink`, and read one with `parsePayLink`:

```ts
import { parsePayLink, payLink } from "remesso-sdk";

// To this account, at the client's app origin.
const mine = receiver.payLink({ amount: "25", token: "USDT", from: "Ada's studio", note: "Logo design" });

// To any address.
const theirs = payLink({ to: process.env.RECIPIENT!, amount: "10", token: "USDC" });

const fields = parsePayLink(mine);
console.log(fields.to, fields.amount, fields.token, fields.note);
```

A link is input from a stranger, so `parsePayLink` keeps only what validates, the same rules as the app's form:

- an address;
- `from` cut to 40 characters, and a note cut to 120;
- a positive decimal amount;
- a token the contract accepts for payments;
- a cadence and `runs` from 1 to 9,999, which older links carry;
- a request id.

It drops anything else. The app's form ignores a cadence and `runs` and asks for one payment, and `payLink` still writes them if you pass `every` or `runs`, so leave them out. A link can't approve an allowance, sign anything or send a payment.

## Next steps

- [Build an agent-to-agent app](./agent-to-agent.md): pay a request from a wallet or a policy, exactly once.
- [Agent payments](./agent-payments.md): policies, and paying exactly once.
- [Webhooks](./webhooks.md): be told when a request's payment lands.
- [Bill a client monthly](../use-cases/freelancer-retainer.md): a complete requester.
