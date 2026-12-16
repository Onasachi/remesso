# Use cases

> Six worked examples of building on remesso-sdk, from a freelancer's monthly bill to an AI agent with a spending budget.

Source: https://docs.remesso.xyz/docs/use-cases

Each use case is a small, complete program you can run on Celo mainnet with a few dollars. They all use the same building blocks: payments from a wallet, spending policies, payment requests, payment events and webhooks. Each one puts them together for a single job. Pick the one closest to what you're building, then read the guides it links to for the details.

| Use case | Who it's for | What it does | SDK features |
|---|---|---|---|
| [Bill a client every month](./freelancer-retainer.md) | Freelancers and agencies | Sends a client one request a month in pesos, and writes a receipt for each payment as it lands | Payment requests, webhooks |
| [Subscriptions for your app](./subscriptions.md) | SaaS and API products | Bills each customer once per period, grants access when that period's payment arrives, and lets unpaid periods lapse | Payment requests, webhooks |
| [Pay a team every month](./payroll.md) | Small companies, a payroll agent | Grants a payroll job a capped policy, pays each contractor an exact amount on payday, and checks funding first | Agent policies, `remittances.send` |
| [Send money home every month](./remittances.md) | People supporting family abroad | Sends a family member USDT once a month from the sender's wallet, and tells them each time | `remittances.send`, payment events |
| [A weekly allowance, approved by an agent](./family-allowance.md) | Families, two agents | The child's agent asks for cNGN each week, and the parent's agent pays it within a policy the parent granted | Payment requests, agent policies, webhooks |
| [Give an AI agent a budget](./ai-agent-budget.md) | People whose agent pays for things | Caps what an agent's key can spend, pays with idempotency keys so a retry never pays twice, and lets the person review and revoke | Agent policies, agent payments, payment requests |

## Before you start

Every use case assumes the setup from [Installation](../installation.md): Node 20 or later, `remesso-sdk` and `viem` installed, and `tsx` to run TypeScript files directly. If you haven't sent a payment yet, the [Quickstart](../quickstart.md) does it end to end in about 15 minutes.

A few facts hold across all of them:

- **Every payment is sent by its payer.** Remesso holds no one's money or keys, and sends no payment on anyone's behalf. A payment leaves the payer's wallet in one of two ways: signed by the payer's own key (`funding: "wallet"`), or signed by an agent's key within a policy the payer granted (`funding: "policy"`).
- **Repeating payments are your program's loop.** Monthly pay, a weekly allowance or a subscription is one payment per period. Remesso runs nothing on a timer: your own job runner (cron, a queue, an agent's timer) decides when to pay. An idempotency key per period, such as `payroll:2027-01:alice`, makes a retried or doubled job pay once.
- **A policy is the safety for unattended payments.** One token, a cap per payment and per 24-hour window, an expiry, and optionally the only addresses it may pay. The contract refuses anything outside it, and the person can revoke it at any time.
- **Requests ask, they never take.** A request asks for one payment. It can't move money: the payer pays it, or their agent does within a policy.
- **Receiving costs nothing.** A recipient needs an address, and no gas, balance or account.
- **Wallet payments carry a 0.25% fee**, rounded up and added to what leaves the payer's wallet, so the recipient gets the exact amount. Each is the equivalent of 1 to 1,000 dollars including the fee; [Tokens and limits](../reference/tokens-and-limits.md) lists the bounds per token. **Policy payments carry no fee** and have no minimum. See [Fees and gas](../guides/fees-and-gas.md).
- **The recipient receives the token you send.** USDT, USDC, USDm, USA₮, cNGN and Ripio's wARS, wBRL, wCOP, wMXN, wCLP and wPEN are paid as they are, with no conversion.
