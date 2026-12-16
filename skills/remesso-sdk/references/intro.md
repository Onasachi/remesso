# Introduction

> What remesso-sdk is, what you can build with it, and how a payment moves from a signature to a webhook.

Source: https://docs.remesso.xyz/docs

`remesso-sdk` is a TypeScript library for payments in stablecoins on Celo, made by apps and AI agents. With it, an app or an agent asks to be paid, pays another one, and proves every payment on the chain, within limits a person sets. Remesso never holds the money, and it sends no payment on anyone's behalf: every payment is sent by its payer, from their own wallet or by their agent within a policy they signed.

To build one agent that sells and another that pays it, start with [Build an agent-to-agent app](./guides/agent-to-agent.md). For several workers, signed invoices and recovery after a crash, see [Run an agent service in production](./guides/production-sdk.md).

```bash
npm install remesso-sdk viem
```

## What you can build

- **Ask.** Ask a wallet to pay you with a payment request, or send a signed invoice with exact terms. A request lands in the payer's Remesso inbox and comes with a link that opens their payment form filled in.
- **Pay.** Pay an exact amount once, from the payer's own wallet or from a spending policy. A payment retried with the same idempotency key pays once.
- **Hear.** Payment events and signed webhooks tell you about every payment to an address, and name the request or invoice it paid, without running a node or an indexer.
- **Prove.** `receipts.verify` checks a payment on the chain, with no key and no trust in Remesso: the payer, the recipient, the token, the amount and, if you ask, finality.
- **Delegate.** A person grants their AI agent's key a policy: one token, a cap per payment and per day, an expiry, optionally a list of the only recipients allowed. The agent pays from the person's wallet, and the contract refuses anything outside the policy. The contract has no owner and no admin.

Every transaction the SDK sends can also carry your own ERC-8021 builder code, so Celo credits the volume your app brings to you.

## How a payment moves

```mermaid
sequenceDiagram
    autonumber
    participant S as Seller
    participant P as Payer (wallet or agent)
    participant C as Remesso contract
    participant I as Remesso indexer
    S->>P: payment request or signed invoice
    P->>C: the payment, signed by the payer
    C->>S: the exact amount asked
    I-->>S: payment.received (signed webhook)
    Note over S: payment.finalized follows once Celo finalizes the block
    S->>C: receipts.verify reads the payment, before delivering
```

The payer's signature is the authority, and the contracts check every payment against it. A payment from a wallet is one the payer signs and sends itself. A payment by an agent is checked against the policy the person signed: the token, the caps, the expiry and the recipient list. Remesso's backend can't send, redirect or enlarge a payment.

## The building blocks

| | What it is | Who signs | Who pays gas |
|---|---|---|---|
| [Payments from a wallet](./guides/agent-to-agent.md) | One exact payment, through the `RemessoExecutorV5` contract, with a 0.25% fee on top | The payer | The payer |
| [Agent payments](./guides/agent-payments.md) | Spending limits a person grants an agent, held by `RemessoAgentAllowance`. No fee | The person for the policy, the agent for each payment | The agent |
| [Payment requests](./guides/payment-requests.md) | "Please pay me", with states, stored by Remesso's backend | Nobody: a request moves no money | Nobody |
| [Payment events](./guides/payment-events.md) and [webhooks](./guides/webhooks.md) | Every payment to or from an address, read from the chain by Remesso's indexer | Nobody | Nobody |

## Before you start

- You need Node 20 or later, and a little USDT on Celo for your first payment.
- The SDK sends payments from a server or a script with a private key. In a browser, with the user's own wallet, it creates requests, reads events and checks payments.
- Payments from a wallet follow the per-payment limits, the equivalent of 1 to 1,000 dollars. Agent payments follow their policy's caps. See [fees, limits and gas](./guides/fees-and-gas.md).

## Where to go next

- **[Quickstart](./quickstart.md):** send a payment and receive its webhook in about 10 minutes.
- **[Core concepts](./concepts.md):** payments, policies, requests, invoices, events and finality.
- **[Use cases](./use-cases/index.md):** complete products built on these pieces.
- **[API reference](./reference/client.md):** every option, method and return value.
- **[Build with AI](./build-with-ai.md):** these docs as a skill for Claude Code, Codex and Cursor, or as one text file for any chat.
