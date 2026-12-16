# Security model

> What the contracts guarantee, what Remesso operates and can't do, and how to handle keys, approvals and webhooks safely.

Source: https://docs.remesso.xyz/docs/resources/security

Remesso is built so that the money path depends on contracts, not on trusting Remesso. This page sets out what is enforced, what is operated, and what is left to you.

## Contract status

`RemessoExecutorV5` and `RemessoAgentAllowance` are live on Celo mainnet and their source is verified on the block explorer. They are tested, but **no person has audited them**. Size what you move through them accordingly. Their addresses are in [contracts](../reference/contracts.md).

## What the contracts enforce

**Payments from a wallet and schedules (`RemessoExecutorV5`)**

- A schedule's recipient, amount, token, cadence, number of payments and expiry are fixed when the payer signs. No one can change them, including Remesso and the contract's owner. A payment from a wallet is a schedule capped at one payment.
- Each payment moves only when it is due or brought forward, and never more than the amount signed.
- A payment can be brought forward only by the payer or a trigger the payer named, and only as many times as the payer allowed. It moves the next payment earlier; it never adds one.
- The payer can pause, resume or cancel at any time, and revoking the token approval stops every future payment.
- The fee is pinned in each schedule when it is signed, and capped at 0.5% in the contract's code.
- The contract's owner can pause it, which stops every payment, and change settings for new schedules: which tokens they may use and their fee. It can also change which key is Remesso's executor and where the fee is paid. It can't change a signed schedule or redirect a payment.

**Agent policies (`RemessoAgentAllowance`)**

- An agent can pay only within its policy: one token, a cap per payment and per day, an expiry and, optionally, a list of allowed recipients.
- The contract has no owner and no admin. Only the person who created a policy can revoke it or change its recipient list.
- The person's token approval to the contract caps what all their policies for that token can spend together.

## What Remesso operates

Remesso's backend sends no payment for anyone. It runs:

- **The indexer**, which reads the contracts and records payment events.
- **Webhooks**, signed deliveries of those events.
- **Payment requests and registered invoices**, which are notes asking to be paid. No request can authorise or move money.

If any of these stopped, events would stop arriving, but payers and agents could still pay, and no payment could go to the wrong place or for the wrong amount. Check a payment on the chain with `receipts.verify` before you deliver anything of value, rather than trusting an event alone.

## What you are responsible for

### Keys

- Keep private keys out of code and repositories. Load them from the environment or a secrets manager.
- Use a separate key for each role: the wallet that pays, an agent's key, and a receiving address.
- An agent's key should hold only CELO for gas. It spends the person's tokens through its policy, not its own balance.

### Approvals

- A payment from a wallet approves its own amount, `schedules.create` approves the schedule's total and `policies.create` approves the budget, each on top of what is already approved. Keep approvals close to what you intend to pay.
- To stop everything at once, revoke the token approval for the contract.

### Webhooks

- Verify every delivery's signature. `webhookHandler` does it for you; if you handle requests yourself, use `verifyWebhook` or `parseWebhook` on the raw body, before any JSON parser.
- Deduplicate on `webhook-id`: a delivery can arrive more than once.
- For large amounts, act on `payment.finalized`, not `payment.received`, and handle `payment.removed`.
- Treat the signing secret like a password. Rotate it with `webhooks.rotate` if it may have leaked.

### Agent payments

- Give every payment an idempotency key, so a retry after a timeout can't pay twice.
- Keep payment records on disk (`fileStore`, `fileRemittanceStore`) or in Postgres, not in memory, for any agent that restarts.
- Set the tightest policy that works: a low cap per payment and per day, a short expiry and a recipient list when you know who will be paid.

## Reporting a vulnerability

Report security issues privately to the Remesso maintainers, through the [repository](https://bitbucket.org/crackedstudios/remesso), rather than in a public issue.
