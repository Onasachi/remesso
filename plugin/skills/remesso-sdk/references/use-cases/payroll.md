# Pay a team every month

> Grant a payroll job a capped policy from the company wallet, pay each contractor an exact amount on payday with a key per person per month, and check funding before payday.

Source: https://docs.remesso.xyz/docs/use-cases/payroll

A small company pays its contractors every month in USDT. With Remesso the employer grants a payroll job a policy once: one token, a cap per payment and per day, a list of the only addresses it may pay, and an end date. On payday the job pays each contractor from the company wallet, and the contract refuses anything outside the policy.

Remesso doesn't run payroll for you. Your job runner (cron, a queue, an agent's timer) decides when payday is and runs the job. An idempotency key per contractor per month, such as `payroll:2027-01:designer`, makes sure a job that's retried, or runs twice, pays each person once.

## What you'll build

- `grant.ts`: the employer grants the payroll job's key a policy, once.
- `payday.ts`: pays everyone this month's amount. Run it on payday.
- `before-payday.ts`: checks the policy and the company wallet can cover payday.

## Prerequisites

- The setup from [Installation](../installation.md).
- **The employer's key.** It holds the USDT and signs the policy, about 0.05 CELO of gas. With no CELO, the SDK pays that gas in USDT.
- **A key for the payroll job**, generated for this and holding nothing of value. It signs each payment and pays its gas: keep a little CELO in it, or a little USDT of its own, which can pay gas instead.
- Each contractor's wallet address. Receiving needs no gas and no balance. MiniPay shows USDT, so a contractor can use it.

```bash
export EMPLOYER_KEY=0x… PAYROLL_KEY=0x… PAYROLL_ADDRESS=0x…
```

## Why a policy

A policy payment carries no fee: what you pay is what arrives, and there is no minimum per payment. The payroll key never holds the money and can't move more than the policy allows:

- **`perPayment`** caps each payment. Set it to the largest monthly pay.
- **`perDay`** caps a fixed 24-hour window, starting at the window's first payment. Set it to the whole payday total, so every contractor fits in one run.
- **`recipients`** are the only addresses it may pay, up to 50. Whether a policy has a list is fixed at creation; the employer adds or removes people later.
- **`days`** ends it by itself, at most 365.
- **`budget`** is added to the company's USDT approval for the allowance contract: the most this and its other USDT policies can spend together.

The employer can revoke it at any time, and no one can undo a revocation.

If you'd rather sign every payday yourself, the employer's own key can send each payment with `funding: "wallet"` instead: the same loop, the 0.25% fee on top of each payment, and each payment between 1 and 1,000 USDT including the fee.

## Step 1: Grant the policy

```ts title="grant.ts"
import { createRemesso } from "remesso-sdk";
import { privateKeyToAccount } from "viem/accounts";

const employer = createRemesso({
  account: privateKeyToAccount(process.env.EMPLOYER_KEY as `0x${string}`),
});

const policy = await employer.policies.create({
  agent: process.env.PAYROLL_ADDRESS!, // the payroll job's key, which signs each payment
  token: "USDT",
  perPayment: "650", // the largest monthly pay
  perDay: "1050", // the whole payday: 400 + 650
  days: 365,
  budget: "3150", // three months of payroll; add more later
  recipients: ["0xDesignerWallet", "0xDeveloperWallet"],
});
console.log(`policy #${policy.id}: https://celoscan.io/tx/${policy.hash}`);
```

This sends two transactions: an approval, then the policy. The same can be done in the Remesso app at [remesso.xyz/agent-wallet](https://remesso.xyz/agent-wallet).

## Step 2: Pay on payday

```ts title="payday.ts"
import { createRemesso, RemessoError } from "remesso-sdk";
import { fileStore } from "remesso-sdk/node";
import { privateKeyToAccount } from "viem/accounts";

const payroll = createRemesso({
  account: privateKeyToAccount(process.env.PAYROLL_KEY as `0x${string}`),
  store: fileStore("./state/payroll.json"), // a rerun pays each key once, even after a restart
});
const policyId = BigInt(process.env.POLICY_ID!);

/// Who gets paid, and what arrives each month. No fee is taken.
const team = [
  { name: "designer", wallet: "0xDesignerWallet", amount: "400" },
  { name: "developer", wallet: "0xDeveloperWallet", amount: "650" },
];

const month = new Date().toISOString().slice(0, 7); // "2027-01"
let unfinished = 0;
for (const p of team) {
  try {
    const r = await payroll.remittances.send({
      funding: "policy",
      policyId,
      to: p.wallet,
      amount: p.amount,
      token: "USDT",
      idempotencyKey: `payroll:${month}:${p.name}`, // one payment per person per month
      memo: `pay ${month}`, // up to 32 bytes, recorded on-chain
    });
    if (r.status === "pending") unfinished++; // run again: the key continues it
    console.log(`${p.name}: ${r.repeat ? "already paid" : r.status} ${r.sent} ${r.explorer}`);
  } catch (e) {
    if (!(e instanceof RemessoError && e.code === "refused")) throw e;
    unfinished++; // over a cap, wallet short, or not on the list: nothing was signed
    console.log(`${p.name}: refused, ${e.message}`);
  }
}
if (unfinished) process.exitCode = 1; // so your job runner retries, or tells you
```

Run it on payday, for example from cron at 09:00 UTC on the 1st:

```bash
0 9 1 * * cd /srv/payroll && POLICY_ID=… npx tsx payday.ts >> payroll.log 2>&1
```

A rerun the same month skips everyone already paid (`repeat`), continues anyone `pending`, and pays only who is left. A refused payment signs nothing, so after a top-up the same key pays it.

## Step 3: Check before payday

`policies.get` reads the contract's view of the policy: `spendable` is the largest single payment it allows now, counting every limit at once, and `ownerBalance` and `ownerAllowance` are the company wallet's balance and its approval to the allowance contract.

```ts title="before-payday.ts"
import { createRemesso, formatAmount, token, toUnits } from "remesso-sdk";

const reader = createRemesso(); // reading needs no key
const usdt = token("USDT");
const total = ["400", "650"].reduce((sum, a) => sum + toUnits(a, usdt), 0n);

const p = await reader.policies.get(BigInt(process.env.POLICY_ID!));
const problems = [
  !p.active && (p.revoked ? "the policy is revoked" : "the policy has expired"),
  p.expiresAt.getTime() < Date.now() + 35 * 86_400_000 && `the policy ends ${p.expiresAt.toDateString()}: grant a new one`,
  p.perDay < total && "perDay is below the payday total",
  p.ownerBalance < total && `the wallet holds ${formatAmount(p.ownerBalance, usdt)}`,
  p.ownerAllowance < total && `the approval left is ${formatAmount(p.ownerAllowance, usdt)}`,
].filter(Boolean);
console.log(`payday needs ${formatAmount(total, usdt)}${problems.length ? `. PROBLEM: ${problems.join("; ")}` : ": covered"}`);
```

Each payment uses up approval as well as balance. When `ownerAllowance` runs low, the employer raises the approval with an ordinary ERC-20 `approve` to the allowance contract, or grants a fresh policy with a new `budget`.

## When the team changes

- **Someone joins:** add them to `team`, and add their address to the policy: `employer.policies.setRecipient(policyId, wallet, true)`. Raise `perPayment` or `perDay` if their pay doesn't fit, which means a new policy: limits are fixed at creation.
- **A contract ends:** take them out of `team`, and off the policy with `setRecipient(policyId, wallet, false)`.
- **A pay change:** change the amount in `team`. A new month means a new key, so nothing clashes.
- **Stop payroll entirely:** `employer.policies.revoke(policyId)`. It takes effect at once.

For your books, `events.list({ address: employerWallet, role: "from", kinds: ["policy_payment"] })` lists every payment made under the employer's policies, with its memo.

## Test it safely

1. Grant a small policy to a second wallet you control: `perPayment: "1"`, `perDay: "2"`, `days: 1`, `budget: "2"`.
2. Put one contractor in `team`, with `amount: "0.50"`, and run `payday.ts`.
3. Run it again: it answers `already paid`, and nothing new is sent.
4. Run `before-payday.ts`, then revoke the policy.

## Where to go next

- [Agent payments](../guides/agent-payments.md): policies, stores and what the policy refuses.
- [Fees and gas](../guides/fees-and-gas.md): who pays gas when.
- [Payment events](../guides/payment-events.md): a record of every payment for your accounts.
