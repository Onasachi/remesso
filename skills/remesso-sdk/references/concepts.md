# Core concepts

> Payments from a wallet, agent policies, fees, payment requests, signed invoices, payment events, finality, webhooks and receipts, and how they fit together.

Source: https://docs.remesso.xyz/docs/concepts

Remesso has a small number of moving parts. This page explains each one and what it guarantees, so the guides that follow read as variations on the same model.

## Celo mainnet, stablecoins only

Remesso runs on Celo mainnet (chain id `42220`) and nowhere else.

Payments are in stablecoins and local-currency tokens: USDT, USDC, USDm and USA₮ (US dollars), Ripio's wARS, wBRL, wCOP, wMXN, wCLP and wPEN (Argentine, Colombian, Mexican and Chilean pesos, Brazilian reais and Peruvian soles), and cNGN (Nigerian naira). Tokens have different decimals: USDT has 6 and wARS has 18. The SDK takes amounts as decimal strings, like `"2.50"`, and returns base units as `bigint`. The full list is in [tokens and limits](./reference/tokens-and-limits.md).

## Every payment is sent by its payer

Remesso holds no money and sends no payment on anyone's behalf. A payment moves in one of two ways:

- **From the payer's own wallet.** The payer signs and sends it.
- **By an agent, within a policy.** A person signed limits for their agent's key once; the agent sends each payment, and the contract checks it against those limits.

Both go straight from the payer's wallet to the recipient. A payment is gone once it is sent: Remesso can't reverse it, and neither can the payer.

## Payments from a wallet

`remittances.send` with `funding: "wallet"` pays an exact amount once from the payer's own key. Under the hood it is a schedule in the `RemessoExecutorV5` contract, capped at one payment, that the payer creates and runs at once: three transactions (the schedule, an approval for this payment on top of any existing one, then `runNow`), all signed by the payer. The schedule pins the recipient, the amount and the token, and it expires within a day.

- **The amount is what the recipient receives.** The payer sends it plus the fee.
- **Each payment must be worth between 1 and 1,000 dollars**, or the same in local currency. The SDK refuses anything outside that before signing. See [fees, limits and gas](./guides/fees-and-gas.md).
- **A retry with the same idempotency key continues the same payment.** It never creates a second one.
- **"Not paid" is said only when the chain proves it.** A payment that can't be completed has its schedule cancelled first, and is reported as `refused` once the cancellation has landed. Until then it is `pending`.

See [Build an agent-to-agent app](./guides/agent-to-agent.md).

### Recurring schedules

The contract also holds recurring schedules, and `schedules.create` still creates one: this amount, to this address, this often, this many times. What the payer signs is final. Nobody can change the recipient, the amount or the cadence afterwards, and cancelling is the only edit.

**Remesso no longer sends scheduled payments.** Until 11 December 2026, Remesso's executor sent each payment of a schedule when it was due. It sends none now, so a schedule pays only when its payer, or a trigger the payer named, calls `runNow` on the contract for each payment. To be paid every month, ask for each payment with a request or an invoice, and have the payer or their agent pay it. See [Pay on a schedule](./guides/schedules.md).

## Fees

Remesso takes **0.25% of each payment from a wallet**, on top of the amount and rounded up: to deliver 1 USDT the payer sends 1.0025. The fee is pinned in the schedule when it is signed. Agent payments carry no fee, and receiving costs nothing.

## Agent policies: spending within limits

A **policy** lets a person's agent pay from the person's wallet, within limits the person sets. It lives in the `RemessoAgentAllowance` contract, which has no owner and no admin. A policy has:

- one token;
- a cap per payment, and a cap per day: a 24-hour window that opens with the first payment after the previous window has closed;
- an expiry;
- optionally, a list of the only addresses the agent may pay;
- a budget: the person's token approval for the allowance contract, shared by their policies for that token.

The agent's key calls `pay` and pays its own gas. The contract refuses any payment outside the policy, and the person can revoke the policy at any time. `remittances.send` with `funding: "policy"` pays the same way.

**Idempotency** keeps retries safe. Give each payment you intend an idempotency key, such as an invoice id. A retry with the same key reports the first attempt's outcome and never pays twice, even if the first attempt timed out after it was sent. Without a key, an identical payment within ten minutes is refused.

## Payment requests: asking to be paid

A **payment request** asks a wallet to pay you once: how much and in which token. It costs nothing to send. It appears in the payer's Remesso inbox and comes with a link that opens their payment form filled in. A request can't move money: the payer still signs in their own wallet, or their agent pays it within a policy.

A request has a state:

| State | Meaning |
|---|---|
| `pending` | Waiting for the payer. Requests stay live for 30 days. |
| `accepted` | A payment answered it on the requested terms. |
| `accepted_with_changes` | It was answered, but some terms differ from what was asked. |
| `declined` | The payer, or their agent, turned it down with a signature. |
| `expired` | Not answered in time. |

**Accepted is not paid.** A request counts as paid only when a payment with a transaction is recorded against it.

## Signed invoices

A **signed invoice** carries exact terms the recipient signs (EIP-712): the payer, the amount, the token, an order id and an expiry. The payer checks the signature before paying, and only that invoice's own payment settles it. `invoices.create` also registers the invoice with Remesso, so the payment events and webhooks for its payment carry its `invoiceId`. See [Run an agent service in production](./guides/production-sdk.md).

## Payment events and finality

Remesso's **indexer** reads the contracts every minute and records each payment as a **payment event**: payments from a wallet (`run`), schedules created, agent payments (`policy_payment`), and policies created or revoked. A payment that answered a request or settled a registered invoice carries its `requestId` or `invoiceId`. You can list events by address, or have them delivered as webhooks.

Two fields matter most:

- **`final`** turns true once the block is at or below Celo's finalized block, about 25 to 30 minutes after the payment. Before that, a payment is very likely to stand but not yet certain. Ship goods or grant access on `final` when the amount warrants it.
- **`removed`** turns true if a chain reorganisation undid the block. The event is kept and marked, never deleted.

Every change to an event gives it a new `seq`, so reading from your last `seq` misses nothing.

## Webhooks

A **webhook** subscription sends an address's payment events to your HTTPS endpoint as they happen. Deliveries follow the Standard Webhooks format and are signed with a secret only you and Remesso know. There are three types: `payment.received`, `payment.finalized` and `payment.removed`.

Delivery is at least once: a failed delivery is retried with the same `webhook-id` for 24 hours. Deduplicate on that id.

## Receipts: proof without trusting Remesso

Events and webhooks come from Remesso's backend. Before you deliver something of value, check the payment on the chain yourself: `receipts.verify` reads the transaction's receipt and confirms the payer, the recipient, the token and the exact amount, paid through Remesso's contracts, and optionally that the block is finalized. It needs no key.

## Builder codes

Celo credits on-chain activity to the app that caused it, through ERC-8021 attribution codes on each transaction. Every transaction the SDK sends carries Remesso's codes. Add your own **builder code** and it rides along on every transaction your client sends, including the one that sends a payment. See [builder codes](./guides/builder-codes.md).

## Reads can lag behind writes

Celo's public RPC is several nodes behind a load balancer. For a few seconds after a transaction lands, a read can come from a node that hasn't seen it. The SDK waits for things it has just created to become visible, and retries an answer to a request while the backend can't see the payment yet. In your own code, expect a balance or a status read straight after a transaction to be a block behind, and read again.

## What is on-chain and what isn't

| On-chain, enforced by contracts | Off-chain, run by Remesso |
|---|---|
| Every payment, its recipient and its amount | Payment requests, their states and registered invoices |
| What a payer signed for a schedule | The indexer, payment events and webhooks |
| Agent policies and their limits | |

The contracts are the authority. Payments go straight to them, so if Remesso's backend stopped, payers and agents could still pay; only requests, events and webhooks would stop until it came back. No part of Remesso's backend can make a payment larger, send it to someone else, or move money outside what a payer signed.

## Next steps

- [Build an agent-to-agent app](./guides/agent-to-agent.md)
- [Agent payments](./guides/agent-payments.md)
- [Payment requests](./guides/payment-requests.md)
