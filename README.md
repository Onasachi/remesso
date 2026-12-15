# Remesso

**Agentic payment infrastructure on Celo: apps and AI agents ask to be paid,
pay each other and prove every payment on-chain, within limits a person
sets.**

[App](https://remesso.xyz) ·
[Docs](https://docs.remesso.xyz) ·
[SDK on npm](https://www.npmjs.com/package/remesso-sdk) ·
[Updates](https://updates.remesso.xyz) ·
[Agent document](https://engaboljiqudghvzmebq.supabase.co/functions/v1/agent) ·
[X](https://x.com/useremesso_si)

Agents can already hold a wallet. What they can't yet do is be trusted to pay:
a retried call pays twice, a key can spend everything it holds, a transfer
doesn't say what it paid for, and the chain answers late. Remesso is the layer
that fixes that, live on Celo mainnet. Money never sits with Remesso: every
payment moves straight from the payer's wallet to the recipient's, signed by
the payer's own key.

- **Ask.** A request or an invoice asks a wallet for an exact amount in one
  token. It shows in the payer's app and comes with a link anyone can pay from.
- **Pay.** `remittances.send` pays it once per idempotency key, from the
  payer's wallet or from a spending policy. A retry never pays twice.
- **Hear.** Remesso reads the payment from the chain, ties it to the request
  and invoice it answered, and sends a signed webhook.
- **Prove.** `receipts.verify` checks payer, recipient, token and amount on
  the chain, with no key and no trust in Remesso.
- **Delegate.** A person caps their agent on-chain: one token, a limit per
  payment and per day, an expiry, and optionally only listed payees. A
  prompt-injected agent hits the same limits as an honest one.

Eleven tokens in eight currencies: USDT, USDC, USDm and USA₮; Ripio's wARS,
wBRL, wCOP, wMXN, wCLP and wPEN; and cNGN. The recipient receives the token
sent.

Built for developers whose apps and agents pay or get paid. Bitdrum runs on
it [in production](#in-production-bitdrum), and Outbid and Trialoom build on
it.

### The stack

| Layer | What it does | Used by |
|---|---|---|
| [`remesso-sdk`](https://www.npmjs.com/package/remesso-sdk) | Requests, signed invoices, payments that pay once per key, payment events, webhooks, receipt checks | Apps and agents, in TypeScript |
| `RemessoAgentAllowance` | Spending caps a person grants an agent's key, enforced on-chain, with no owner and no admin | Agents spending a person's money |
| `RemessoExecutorV5` | Moves the exact amount from payer to recipient and emits the proof | Every wallet-funded payment |
| Payment events and webhooks | Read from the chain, tied to the request and invoice each payment answered, signed (Standard Webhooks) | The receiving side |
| Agent wallet (MCP) | [`remesso-wallet`](https://www.npmjs.com/package/remesso-wallet) and the Claude plugin: an agent pays on its own, within its caps | Claude Code, Codex, Cursor |
| Claude connector | `https://remesso.xyz/mcp`, added as a custom connector: prepares payments and requests for a person to sign | Claude's web and mobile apps |
| x402 services | Pay-per-call data, priced in dollars, payable in nine currencies | Agents buying data |
| Identity and discovery | ERC-8004 #9867 and #9879, Self Agent ID 191, [`agent.json`](https://remesso.xyz/.well-known/agent.json) | Agents finding and checking agents |

---

## In production: Bitdrum

Bitdrum is a self-custodial wallet that pays people and Nigerian banks. Since
11 December 2026 it sends its Celo stablecoin payments through `remesso-sdk`,
signed by Bitdrum's own wallet: Remesso holds none of its money or keys.

Bitdrum's totals on 15 December 2026, from its own dashboard:

| | |
|---|---|
| Sent through Bitdrum | **$1,438**: 20 payments and 18 bank payouts, in dollars when each was made |
| Paid to banks | **₦947,304** in 18 payouts |
| Swapped | **775.95 USDT** in 26 swaps |
| Wallets | **11**, 7 of them connected in the last 7 days |
| Bitdrum's fees earned | **0.0777 USDT** and 1,390.76 cNGN |

These are Bitdrum's totals for its whole wallet, not only what passed through
Remesso's contracts. Its payments through RemessoExecutorV5 are on the chain:
five so far, on 11 and 15 December, linked [below](#deployed-on-celo-mainnet).

Its integration changed Remesso: an integrator's payment is now seen within
seconds instead of minutes, and every payment event and webhook names the
request and invoice it answered.


---

## For developers: remesso-sdk

```
npm install remesso-sdk viem
```

TypeScript on viem, Celo mainnet. Version 0.3.3.

```ts
import { createRemesso } from "remesso-sdk";
import { privateKeyToAccount } from "viem/accounts";

const buyer = createRemesso({ account: privateKeyToAccount(process.env.BUYER_KEY as `0x${string}`) });
const seller = createRemesso({ account: privateKeyToAccount(process.env.SELLER_KEY as `0x${string}`) });

// The selling agent asks
const request = await seller.requests.create({
  payer: buyer.address, amount: "1", token: "USDT", runs: 1, note: "Translate order 1042",
});

// The buying agent pays, once, however often it retries
const sent = await buyer.remittances.send({
  funding: "wallet", to: seller.address, amount: "1", token: "USDT",
  requestId: request.id, idempotencyKey: `request:${request.id}`,
});

// The selling agent checks the chain, trusting no one
const proof = await seller.receipts.verify({
  txHash: sent.hash!, scheduleId: sent.scheduleId,
  from: buyer.address, to: seller.address, token: "USDT", amount: "1", finality: "finalized",
});
```

[docs.remesso.xyz](https://docs.remesso.xyz) has the whole flow, including
journals that survive a restart. Every code sample there is type-checked against
the SDK.

- **Two ways to fund a payment.** `funding: "wallet"`: the payer's own key
  approves, creates and runs a one-payment schedule (up to three transactions,
  about 370k gas). `funding: "policy"`: one call to `RemessoAgentAllowance`
  within the limits a person set (about 90k gas, no fee).
- **It pays once, or proves it didn't.** "Nothing was paid" is only reported
  when the chain shows it. Anything else answers `pending` until it is
  settled.
- **Built for production.** Shared journals across workers (Postgres),
  nonces that recover from a lost broadcast, reads that survive a lagging
  node, and `reconcile`/`recoverPending` after a crash.
- **Requests, invoices, events and webhooks.** Signed EIP-712 invoices,
  `payment-events` with a cursor, and Standard Webhooks
  (`payment.received`, `payment.finalized`, `payment.removed`) that name the
  request and invoice they answered.
- **Builder codes.** An app's ERC-8021 code rides on its payments, so Celo
  credits the volume to it.
- **A local fork in one command:** `npx remesso-sdk dev`.

The docs ship as `llms.txt`, each page as Markdown, and a `remesso-sdk` skill
for coding assistants. [remesso.xyz/developers](https://remesso.xyz/developers)
goes from install to a mainnet payment and its webhook.

**Built with it**
- [Outbid](https://github.com/JemIIahh/outbid), by
  [@Jemii_aHH](https://x.com/Jemii_aHH/status/2119062713234022515): agents bid
  for a job with signed invoices, and the winner is paid from a spending
  policy, then checks the payment before starting work.
- **Bitdrum**, a self-custodial wallet, sends its Celo stablecoin payments
  through `remesso-sdk` since December 2026
  ([its numbers](#in-production-bitdrum)).
- [Trialoom](https://github.com/Thekal33d/trialoom) pays its testers with
  `remesso-sdk`.

---

## For agents

### Claude plugin: an agent wallet with on-chain limits

```
/plugin marketplace add https://bitbucket.org/crackedstudios/remesso.git
/plugin install remesso@remesso
```

The plugin gives Claude a wallet of its own on Celo, plus the Remesso skills.
The agent's key is created on your machine (`~/.remesso-agent/`) and never
reaches the model. It spends from **your** wallet only through a policy you
create at [`/agent-wallet`](https://remesso.xyz/agent-wallet), which
[`RemessoAgentAllowance`](https://celoscan.io/address/0xA6351fAeEb097698289586C4D6188530300DB209)
enforces. **Stop** on the same page ends the policy at once.

| Tool | What it does |
|---|---|
| `wallet` | The agent's address, balances and readiness, with the one next step |
| `await_setup` | Waits while the person sets the limits |
| `limits` | What the agent may still spend now, read from the chain |
| `pay` | Pays from your wallet within the policy, once per idempotency key |
| `payment_requests` | Requests addressed to your wallet |
| `decline_request` | Turns a request down with a signature |
| `request_payment` | Asks a person or agent to pay this agent |
| `pay_x402` | Pays an x402 price on Celo, never above `max_amount` |
| `find_agent` | Looks up another agent's wallet in the ERC-8004 registry |
| `remesso_send`, `remesso_quote`, `remesso_verify`, … | The SDK's remittance, invoice and reconcile calls |

Needs Node.js 20 or later. It runs in Claude Code and Cowork. The plugin is in
[`plugin/`](plugin/README.md); its [privacy notice](plugin/PRIVACY.md) says
what stays on the machine.

### Codex, Cursor and other MCP hosts

The same wallet and skills, on npm as
[`remesso-wallet`](packages/remesso-wallet/README.md):

```
codex mcp add remesso-wallet -- npx -y remesso-wallet          # Codex
{ "mcpServers": { "remesso-wallet": { "command": "npx", "args": ["-y", "remesso-wallet"] } } }   # Cursor
npx -y remesso-wallet skills                                    # the skills, into ~/.agents/skills
```

Every host on one machine shares one agent key, so a policy linked in Claude
Code works in Cursor and Codex too.

### Claude on the web, iOS and Android

Add `https://remesso.xyz/mcp` in claude.ai (**Customize → Connectors → Add
custom connector**). It holds **no keys**: it reads the chain and turns a
payment into a link you sign in your own wallet.

| Tool | What it does |
|---|---|
| `prepare_payment` | One payment, as a prefilled Pay link |
| `request_payment` | Ask to be paid, once; returns a link anyone can pay from |
| `check_wallet` | A wallet's balances and what it has approved for Remesso |
| `list_schedules` | A wallet's schedules, read from the contract |
| `find_agent` | An agent's wallet from the ERC-8004 registry |

On a phone the answer adds MetaMask and Trust Wallet links, since a plain
browser tab has no wallet.

### Paid services over x402

Sold through Celo's facilitator, which pays the gas, so **the payer needs no
CELO**. Each price is in dollars and payable in nine currencies: USDC, USD₮
and USA₮, or Ripio's six wFIAT through Permit2.

| Service | Price | What it does |
|---|---|---|
| `rate-service` (naira-rate) | 0.001 | Live USDT/NGN and USDC/NGN |
| `latam-rate` | 0.001 | USD→wARS and USD→wBRL from two on-chain sources side by side |
| `latam-route` | 0.002 | How to deliver pesos, reais or soles, with the best venue at your size |

x402 v2 on the wire, v1 still accepted. A request that can't succeed is
refused before a price is quoted. The skill `remesso-x402` ships a payer
(`scripts/pay.mjs`) and a manifest generated from the live 402s.

### Remesso's own agent identity

| | |
|---|---|
| ERC-8004 | agent **9867** (owner) and **9879** (held by the agent wallet), registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` |
| Proof of a human | Self Agent ID **191**, soulbound, from a passport proof |
| Capabilities | `GET https://engaboljiqudghvzmebq.supabase.co/functions/v1/agent` |
| Agent card | https://remesso.xyz/.well-known/agent.json |

Every transaction Remesso causes carries the ERC-8021 tag `remesso`, pinned
byte for byte to `@celo/attribution-tags`.

---

## Every payment is sent by its payer

Since 2026-12-11 Remesso makes **no automated payments**, anywhere. MiniPay
does not permit them, and a payment layer people can trust should not need
them. Remesso's own key sends nothing. Each payment is signed and sent by the
person, app or agent that pays, when they choose to.

Older schedules stay on-chain and show as "Stopped" in the app, with Cancel.

---

## Deployed on Celo mainnet

| | |
|---|---|
| **RemessoExecutorV5** | `0x3C357af3300f383Ea49B6D6ED8e084199a92bEd8`, deployed 2026-10-16, verified, **not audited by a person** |
| **RemessoAgentAllowance** | `0xA6351fAeEb097698289586C4D6188530300DB209`, deployed 2026-10-19, verified, **not audited by a person**. No owner and no admin: only a policy's owner can change it. |
| Owner (cold) | `0xc998739EEF304d39771901c0d379215a7C1AA15e`. It can pause, set the fee within the coded cap (50 bps) and add tokens. It cannot touch a signed payment. |
| Treasury | `0x2dA4cd408bd8051385B5Dd113F8beD56E4F9F134`, where the 0.25% fee lands |
| Earlier versions | V4 `0x288b7cDD…5816009`, V3 `0xd2e68acd…7e08f`, V2 `0x218414aD…DB0e95D2`, V1 `0xC7eF75fC…1189`, all superseded |
| Tokens | USDT `0x48065fbB…483D5e` · USDC `0xcebA9300…32118C` · USDm `0x765DE816…B1282a` · USA₮ `0xD2ab3C9A…67F771` · wARS `0x0DC4F928…29D90D` · wBRL `0xD76f5Faf…4390e0` · wCOP `0x8a1D45e1…91e2D76` · wMXN `0x337E7456…610d34` · wCLP `0x61D450a0…768651` · wPEN `0x4F34c8b3…9F2eBE` · cNGN `0xF6829D73…271a4f` |

**Decimals are not uniform.** USDm and the Ripio tokens are 18dp; USDT, USDC,
USA₮ and cNGN are 6dp. The contract's own allowlist (`directTokenAllowed`)
decides which tokens a payment may use.

**On mainnet, from our own test wallets:**
- the first wallet-funded agent-to-agent payment (`0xafa1e88d…7e6b`);
- the first peso payment (`0x4eaf6976…9cdc`) and the first x402 payment in
  wARS (`0xcff27a83…e846`);
- the first naira bank payout, 2 USDT to an OPay account on 2026-12-10
  (deposit `0xa984c4f6…9dff`, settled `0x21c44265…d696`);
- the first first-payment reward (`0x1881803a…8834`).

**On mainnet, from outside wallets.** Bitdrum's payments through V5, each one
sent and signed by Bitdrum's wallet:
- 2026-12-11: [`0x144569f6…58d4`](https://celoscan.io/tx/0x144569f672e3859437e2c97acde721efed819b16b8bddfe6eff64434a0ca58d4),
  [`0x613d47c4…6129`](https://celoscan.io/tx/0x613d47c4982a2525c13fbd5ea8c7570457d53eaeec47d7f4f84ae28fe4856129),
  [`0xd899f776…4676`](https://celoscan.io/tx/0xd899f776678905328ce5eadee97caa5109e1982b96825c55c3d3340634de4676)
- 2026-12-15: [`0xf9c2a480…25ef`](https://celoscan.io/tx/0xf9c2a48036012952217d75e18d5dc25fbff4c649e9a11934e9000c20bae725ef),
  [`0x5f548520…be0b`](https://celoscan.io/tx/0x5f5485203a52d71e815d54624d43f97df324e4f90d361618e92996632271be0b)

Any address's payments through V5 and the allowance contract can be read
without a key from `payment-events?address=0x…`
(`https://engaboljiqudghvzmebq.supabase.co/functions/v1/payment-events`),
which `index-events` fills from the chain.

---

## The reference app: remesso.xyz

[remesso.xyz](https://remesso.xyz) shows the same stack working for people,
built first for MiniPay. It uses the contracts and the request API that the
SDK uses, so every request, invoice and payment made in it is one an agent
could have made.

- **Request money** (`/request/new`). Ask for an amount, with an optional
  name and note. Name a payer and it lands in their inbox; name nobody and
  whoever opens the link pays it.
- **Invoices.** A request with a number, line items that add up to the amount,
  and a due date. Unsigned, so they can be made in MiniPay too.
- **Pay** (`/pay`, `/r/<id>`). One payment, sent in the payer's own wallet:
  1. approve the token, only if the current approval is short;
  2. `createSchedule` on `RemessoExecutorV5` for exactly one payment;
  3. `runNow`, signed by the payer, which sends it.

  The contract moves the money straight to the recipient, less a 0.25% fee.
  A request is marked paid only from the payment on the chain.
- **Naira to a bank** (`/naira`). Send USDT or USDC (cNGN too, outside
  MiniPay) and the recipient's Nigerian bank account receives naira. The bank
  confirms the account holder's name before you sign, and the wallet sends the
  order's exact amount to Paycrest, whose provider pays the bank. Remesso holds
  nothing; a payout that can't be made comes back to your wallet.
- **First-payment rewards.** A verified person's first real payment to someone
  else earns 0.20 USDT. A MiniPay verified phone number counts as a person; on
  the web, a Self passport check does.

### MiniPay

Built to MiniPay's Mini App rules:

- **It connects by itself.** No connect button inside MiniPay.
- **Recipients are contacts or phone numbers, never addresses.** "Choose from
  contacts" opens MiniPay's own picker, so no number leaves the phone. A typed
  number is resolved through ODIS and FederatedAttestations, trusting only
  MiniPay's issuer, and only a masked number is stored (`+234 706 ••• 1245`).
- **No address is ever shown**, truncated or not.
- **MiniPay's tokens only:** USDT, USDC, USDm and USA₮.
- **No automated payments.**

MiniPay declined the first submission because Remesso then ran recurring
payments. The app has been rebuilt without them.

---

## Repository

```
contracts/          Foundry: RemessoExecutor V1–V5 and RemessoAgentAllowance, 96 tests.
packages/remesso-sdk/     The TypeScript SDK on npm, generated in part from the live deployment.
packages/remesso-wallet/  The agent wallet on npm, for Codex, Cursor and other MCP hosts.
mcp/                The agent wallet's MCP server (src/), bundled to dist/.
plugin/             The Claude plugin as it ships, built by scripts/build-plugin.sh.
skills/             remesso, remesso-x402, remesso-wallet and remesso-sdk.
docs-site/          docs.remesso.xyz (Docusaurus), held to the SDK's source.
updates/            updates.remesso.xyz, the articles site.
indexer/            Goldsky subgraph, read by the UI only.
examples/           Agent-to-agent with the SDK.
scripts/            End-to-end and fork tests, manifest and docs builders.
web/                The reference app (Next.js, MiniPay-first) and the Claude connector.
  app/request/, app/r/, app/pay/, app/naira/   Requests, invoices, Pay, naira payouts.
  app/mcp/          The Claude connector.
supabase/
  migrations/       Schema, row-level security, pg_cron jobs.
  functions/
    request-payment/        Requests and invoices: create, answer, decline, notify.
    index-events/, payment-events/, webhooks/, deliver-webhooks/
                            Payments read from the chain, and signed webhooks.
    naira-payout/, paycrest-webhook/, reconcile-naira-payouts/
                            Naira bank payouts through Paycrest.
    pay-rewards/            First-payment rewards.
    rate-service/, latam-rate/, latam-route/   Paid services over x402.
    agent/                  The public capability document.
    confirm-schedule/       Reads a payment's state from the chain for the app.
    self-verify/, self-webhook/   Optional identity check with Self.
    execute-due-runs/, trigger-run/, sync-schedules/, preflight/
                            Retired automation: execute-due-runs sends nothing
                            and trigger-run answers 410.
    cngn-proxy/, cngn-webhook/, reconcile-redemptions/, balance-poller/
                            The cNGN API payout rail (off).
```

---

## Running it

```bash
cp .env.example .env                       # secrets; never commit
deno run --allow-env --allow-read --allow-net scripts/check-env.ts

cd contracts && forge install && forge test   # 96 passing

cd ..
supabase db push
supabase functions deploy request-payment index-events payment-events webhooks \
  deliver-webhooks naira-payout paycrest-webhook reconcile-naira-payouts pay-rewards \
  rate-service latam-rate latam-route agent confirm-schedule self-verify self-webhook
grep -vE '^(SUPABASE_(URL|ANON_KEY|SERVICE_ROLE_KEY)|TESTING_|YOUR_AGENT_VAULT_)' .env \
  | grep -E '^[A-Z0-9_]+=' > .env.functions
supabase secrets set --env-file .env.functions

cd web && cp .env.local.example .env.local && npm install && npm run dev   # localhost:3000
```

- **`.env.functions`, not `.env`.** Supabase rejects the keys it injects
  itself, and `TESTING_*` holds a funded test key that must never reach a
  deployed function.
- **Enable anonymous sign-in** in Supabase (Authentication → Sign In /
  Providers). MiniPay cannot sign messages, so wallets are bound to an
  anonymous session.
- **Naira payouts** need `PAYCREST_API_KEY`, `NAIRA_PAYOUTS_ENABLED=1` and
  `NEXT_PUBLIC_ENABLE_NAIRA_PAYOUTS=1`. Both flags are off by default.

SDK checks:

```bash
deno run --allow-read --allow-write scripts/build-sdk.ts --check
deno test --config packages/remesso-sdk/deno.json --unstable-sloppy-imports --allow-read --allow-write \
  --allow-env --allow-net=127.0.0.1 packages/remesso-sdk/test/
```

`CLAUDE.md` has the full list of commands and the traps that aren't visible
from the code.

---

## Team

Remesso is built by [Cracked Studios](https://www.crackedstudios.xyz/). The
team works in the studio's [Bitbucket organization](https://bitbucket.org/crackedstudios/remesso),
mirrored here on GitHub.

- **Abdulsamad Sadiq**, founder.
- **Onanike Samuel**, co-founder and engineer: the contracts, backend, SDK
  and app. GitHub [@Onasachi](https://github.com/Onasachi).

Remesso holds Self Agent ID 191, registered from a team member's passport, so
a verified human stands behind the agent without disclosing who.

---

## Limits and open items

- **The contracts are not audited by a person.** V5 and RemessoAgentAllowance
  are live and have moved real payments. Keep agent limits small until an
  audit.
- **Naira payouts are one-off.** Each Paycrest order has its own deposit
  address, so a recurring naira payout would need a new contract. Whether
  sending naira to third parties needs a licence for Remesso is still a
  question for a Nigerian lawyer.
- **Not yet a listed MiniPay Mini App.**
- **Some documents still describe schedules.** The SDK's recurring API, the
  `/agent` document, parts of the docs and skills, and the ERC-8004
  registration date from before 2026-12-11. A schedule created through them
  is never run by Remesso; the payer runs each payment with `runNow`.
- **Gas sets the floor.** A wallet-funded payment is up to three
  transactions; a policy payment is one, about 90k gas.
- **Sender identity in the app is a claim, not a proof.** MiniPay cannot sign
  messages, so a wallet is bound to an anonymous session. It shows a payment
  list and never moves money: the contract checks the signer for everything
  that does.
