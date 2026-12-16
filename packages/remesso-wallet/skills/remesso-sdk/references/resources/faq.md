# FAQ and troubleshooting

> Answers to the questions developers ask most, and what to check when a payment doesn't arrive.

Source: https://docs.remesso.xyz/docs/resources/faq

Short answers to common questions, then what to check when something doesn't happen.

## General

### Is there a testnet?

No. Remesso runs on Celo mainnet only. Test with small amounts: the smallest payment from a wallet is 1 USDT received, which costs the payer 1.0025, and gas costs a fraction of a cent. Paying a second address of your own gets the 1 USDT back. For automated tests, `npx remesso-sdk dev` runs the real contracts on a local fork of Celo.

### Does Remesso send payments for me?

No. Since 11 December 2026 Remesso sends no payment on anyone's behalf. Every payment is sent by its payer: from their own wallet, or by their agent within a policy they signed.

### Does the recipient need gas, an account or any software?

No. Receiving needs only an address. The payer, or the payer's agent, pays the gas. You need the recipient's key only to sign as that address: to subscribe to webhooks, sign an invoice, or answer or decline a request.

### Does Remesso hold my funds?

No. The money stays in the payer's wallet until it is paid, and each payment goes straight to the recipient. The payer's token approval, and for an agent its policy, bound what the contracts can move.

### What does it cost?

0.25% of each payment from a wallet, added on top of the amount. Agent payments and receiving are free. Gas for a payment from a wallet is a fraction of a cent. See [fees, limits and gas](../guides/fees-and-gas.md).

### Can a payer pay in one currency and the recipient receive another?

No. A payment arrives in the token it is paid in. A recipient who wants local currency in a bank cashes out the tokens they receive through a ramp such as Ripio's or Textile's, with their own wallet. The Remesso app at [remesso.xyz](https://remesso.xyz) also pays naira into a Nigerian bank account, through Paycrest; the SDK doesn't offer that yet.

### Can I use the SDK in a browser?

Yes, with the user's wallet: pass a viem wallet client as `walletClient`. The user approves each transaction. Payments the SDK sends, from a wallet or a policy, need a local account, so they belong on a server.

## Schedules

### Does Remesso still run recurring schedules?

No. A schedule's payments used to be sent by Remesso's executor when they were due. It sends none now, so a schedule pays only when its payer, or a trigger the payer named, calls `runNow` on the contract for each payment. For a payment every month, send a request or an invoice each month and have the payer or their agent pay it. See [Pay on a schedule](../guides/schedules.md).

### Can I change a schedule's amount or recipient?

No. What the payer signed is fixed. Cancel the schedule and create a new one with the new terms.

### Why did `schedules.create` refuse my schedule?

Its error message says which rule. The usual ones: an amount outside the [per-payment limits](../reference/tokens-and-limits.md), more payments than fit in a year at that cadence, a token not taken for new schedules, a first payment in the past, or a recipient that is your own wallet. See [errors](../reference/errors.md#refused).

## Payments and events

### When is a payment final?

When its block is at or below Celo's finalized block, about 25 to 30 minutes after it lands. Payment events carry a `final` flag, and webhooks send `payment.finalized`. For large amounts, act on finality.

### How do I know which request or invoice a payment paid?

Payment events and webhook payloads carry `requestId` and `invoiceId` when the payment answered a request or settled a registered invoice. `invoices.create` registers an invoice for you; `invoices.register` registers one signed some other way.

### Should I trust a webhook before delivering?

A verified webhook tells you Remesso's indexer saw the payment. For anything of value, also check it on the chain with `receipts.verify`, which needs no key and no trust in Remesso, and keep the `eventId` it returns so the same payment can't fulfil two orders.

### I got "hasn't been seen on-chain yet". What does it mean?

Remesso's backend couldn't yet see a schedule you had just created, such as the one behind a payment from a wallet that answers a request. Celo's public RPC is several nodes, and a read straight after a transaction can come from one that is a block behind. The SDK retries for up to 90 seconds. If you call the HTTP API yourself, retry after a few seconds.

### A balance or status read straight after a transaction looks stale.

The same cause: a lagging node. Read again a few seconds later, or read at the block of the transaction's receipt.

### A payment returned `pending`. What now?

Call `remittances.send` (or `pay`) again with the same idempotency key and the same terms. It continues the first attempt, or reports its outcome, and never pays twice. Never retry with a new key: that is a new payment.

## Webhooks

### I receive the same delivery twice.

That is expected: delivery is at least once. Deduplicate on the `webhook-id` header, the same on every retry.

### My endpoint returns 503.

The handler has no signing secret yet. `subscribe` returns it once; pass it to `webhookHandler`, and store it if the server restarts.

### How do I stop deliveries?

`webhooks.revoke({ url })`. An address can hold five subscriptions.

## Still stuck?

The [errors reference](../reference/errors.md) lists every error code with what to do. The [source code](https://bitbucket.org/crackedstudios/remesso) and its example agents show complete programs.
