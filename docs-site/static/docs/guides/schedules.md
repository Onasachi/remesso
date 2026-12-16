# Schedules

> What a schedule on the contract still does now that Remesso sends no payments, how to create one and send each payment yourself, and how to read, pause or cancel it.

Source: https://docs.remesso.xyz/docs/guides/schedules

A schedule is a mandate the payer signs once on `RemessoExecutorV5`: a fixed amount, to a fixed address, at most once per interval, for a set number of payments. This page covers creating one with the SDK, sending its payments, and managing it afterwards.

> **Remesso no longer sends scheduled payments**
>
> Since 11 December 2026, Remesso sends no payment on anyone's behalf. Its executor runs no schedule, old or new, and the paid early send (`trigger-run`) answers `410 Gone`. A schedule pays only when its payer, or a trigger the payer named, calls `runNow` on the contract.
>
> - **To pay once**, use [`remittances.send`](./agent-to-agent.md) with `funding: "wallet"`. It creates a one-payment schedule and runs it at once, and a retry with the same key never pays twice.
> - **To be paid again and again**, send a [payment request](./payment-requests.md) or a [signed invoice](./production-sdk.md#sign-an-invoice) for each payment, or have the payer give your agent a [spending policy](./agent-payments.md).

After signing, nothing can change the recipient, the amount or the cadence: not Remesso, not the contract's owner, not the payer. The payer can pause, resume, cancel, or change who may send a payment. Cancelling is the only edit to the terms.

## Before you start

You need:

- a client with an account that holds the token you pay in. See [Installation](../installation.md).
- gas for each transaction: the approval, the schedule, and every payment you send. CELO works for every token. With no CELO, USDT, USDC, USDm and USA₮ can pay their own gas. See [Fees, limits and gas](./fees-and-gas.md).
- at least the SDK's minimum per payment: the equivalent of 1 US dollar, such as 1 USDT or 1,500 wARS.

## Create a schedule

`schedules.create` approves the contract for the schedule's total, creates the schedule, and returns its id. This program sets up 5 USDT a month, twelve times, and names the payer's own address as the trigger, so the payer can send each payment:

```ts title="pay-monthly.ts"
import { createRemesso, formatAmount } from "remesso-sdk";
import { privateKeyToAccount } from "viem/accounts";

const payer = createRemesso({
  account: privateKeyToAccount(process.env.PAYER_KEY as `0x${string}`),
});

const s = await payer.schedules.create({
  to: process.env.RECIPIENT!,
  amount: "5",
  token: "USDT",
  every: "month",
  runs: 12,
  trigger: payer.address, // who may call runNow: here, the payer
});

console.log(`schedule ${s.id}: ${formatAmount(s.recipientGets, s.token)} arrives each time it is run`);
console.log(`approval ${s.approveHash}, schedule ${s.hash}`);
for (const w of s.warnings) console.warn(w);
```

Two transactions go out, in order:

1. **An approval.** The SDK adds this schedule's total (here 60 USDT) to the approval you have already given the contract. It never replaces it, because another schedule may rely on it. Pass `approve: false` if you manage approvals yourself.
2. **The schedule.** The SDK reads its id from the transaction's own `ScheduleCreated` log.

Nothing is paid yet. Each payment is a further transaction: see [Send each payment](#send-each-payment).

Before either transaction is signed, the SDK checks everything the contract would refuse, and the per-payment range. See [What the SDK refuses before signing](#what-the-sdk-refuses-before-signing).

### Options

| Option | Required | What it is |
|---|---|---|
| `to` | Yes, unless `request` gives it | The recipient's address. |
| `amount` | One of `amount` or `receive` | What leaves your wallet each payment, as a decimal string: `"1.50"`. |
| `receive` | One of `amount` or `receive` | What the recipient receives each payment, after the fee. The SDK works out what to send. |
| `token` | No | A symbol or an address. Default `USDT`, or the request's token. |
| `every` | No | `"week"`, `"fortnight"`, `"month"`, `"quarter"`, or a number of seconds, at least 3,600. Default `"week"`, or the request's cadence. |
| `runs` | Yes, unless `request` gives it | How many payments. |
| `firstRunAt` | No | A `Date` for the first payment. Default: now. |
| `trigger` | No | An address that may call `runNow`: your own, or an agent's. Default: nobody, and then nobody can send a payment. |
| `triggers` | No | How many payments the trigger may send ahead of their date. Default: one per payment. |
| `request` | No | The id of a payment request this schedule answers. Its terms fill whatever you leave out. |
| `approve` | No | `false` to skip the approval. Default: approve this schedule's total on top of what is already approved. |

`trigger` also takes `"remesso"`, which names Remesso's executor. The executor no longer sends anything, so a schedule whose only trigger is `"remesso"` is never paid.

## Send an amount, or make an amount arrive

The 0.25% fee comes out of each payment. Choose which side of it you fix:

```ts
// 1 USDT leaves your wallet. The recipient receives 0.9975 USDT.
await payer.schedules.create({ to: "0xRecipient", amount: "1", token: "USDT", every: "week", runs: 4, trigger: payer.address });

// 1 USDT arrives. Your wallet sends 1.002507 USDT.
await payer.schedules.create({ to: "0xRecipient", receive: "1", token: "USDT", every: "week", runs: 4, trigger: payer.address });
```

Use `receive` when the recipient is owed an exact amount, such as an invoice. The per-payment limits apply to what leaves your wallet in both cases. [Fees, limits and gas](./fees-and-gas.md) shows the arithmetic.

## Choose the cadence and the first payment

`every` takes a cadence name or a number of seconds:

| `every` | Interval |
|---|---|
| `"week"` | 7 days |
| `"fortnight"` | 14 days |
| `"month"` | 30 days |
| `"quarter"` | 90 days |
| a number | that many seconds, at least 3,600 |

`"weekly"`, `"monthly"` and the other `-ly` forms are accepted too. A month is always 30 days, as in the Remesso app.

```ts
// Every three days, ten times.
await payer.schedules.create({ to: "0xRecipient", amount: "20", every: 3 * 86_400, runs: 10, trigger: payer.address });

// Monthly in USDC, the first payment a week from now.
await payer.schedules.create({
  to: "0xRecipient",
  amount: "250",
  token: "USDC",
  every: "month",
  runs: 6,
  firstRunAt: new Date(Date.now() + 7 * 86_400_000),
  trigger: payer.address,
});
```

A schedule lasts at most a year. The SDK sets its expiry to one interval and an hour after the last payment's slot, so `runs` payments must fit within 365 days: 12 monthly payments or 52 weekly ones fit, 13 monthly ones don't. For longer arrangements, create a new schedule before the old one ends.

`firstRunAt` can't be in the past.

## What you get back

`create` returns a `CreatedSchedule`:

| Field | What it is |
|---|---|
| `id` | The schedule's id on the contract, a `bigint`. |
| `hash` | The `createSchedule` transaction. |
| `approveHash` | The approval transaction, or `null` with `approve: false`. |
| `to`, `token` | The recipient, checksummed, and the token's symbol. |
| `amountIn` | What leaves your wallet each payment, in base units. |
| `recipientGets` | What the recipient receives each payment, in base units, after the fee. |
| `feeBps` | The commission this schedule pinned, in basis points (25 is 0.25%). |
| `runs`, `intervalSeconds` | How many payments, and how far apart. |
| `firstRunAt`, `expiresAt` | When the first payment is due, and when the schedule ends. |
| `request` | With `request`: how the request took the answer (`status` and `signed`), or `error`. |
| `warnings` | Things to fix that didn't stop the schedule, such as a balance below one payment. |

Check `warnings`. A schedule whose payer can't cover a payment is valid, and `runNow` is refused until the wallet is funded.

## Send each payment

A payment goes out when the payer, or the trigger the payer named, calls `runNow(id, 0)` on the contract. The SDK has no method for it, so call the contract with viem:

```ts
import { EXECUTOR, executorAbi } from "remesso-sdk";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";

const wallet = createWalletClient({
  account: privateKeyToAccount(process.env.PAYER_KEY as `0x${string}`),
  chain: celo,
  transport: http("https://forno.celo.org"),
});

// Simulate first: a refusal comes back with the contract's reason, and costs no gas.
await payer.publicClient.simulateContract({
  address: EXECUTOR,
  abi: executorAbi,
  functionName: "runNow",
  args: [scheduleId, 0n],
  account: wallet.account,
});
const hash = await wallet.writeContract({ address: EXECUTOR, abi: executorAbi, functionName: "runNow", args: [scheduleId, 0n] });
console.log("paid in", hash);
```

The second argument is a minimum output for the swap rails. Schedules made with the SDK convert nothing, so pass `0`. The caller pays the gas, about 92,000 gas per payment. To carry your [builder codes](./builder-codes.md), pass `dataSuffix: attributionFor(["your_code"])` to `writeContract`.

The contract enforces the same rules whoever calls:

- **Only the payer or the named trigger.** Anyone else is refused with `NotTrigger`. The payer can call even when the trigger is someone else.
- **A count is needed even for the payer.** `runNow` is refused with `NoTriggersLeft` when the schedule's count is 0, which is the case when it was created with no trigger. Grant one with `setTrigger` (below).
- **A payment that is due costs no count.** Sending it ahead of its date uses one, and it uses up the next payment rather than adding one: if a payment is due next week and is sent today, the one after keeps its own date.
- **At most one a minute,** never past the expiry, never more than `runs` in all, never while the schedule is paused, and never more than the approval and the balance cover.
- **The recipient and the amount never change.** A trigger can only pay the recipient sooner.
- **Missed payments aren't caught up.** If nobody calls `runNow` for a while, the next call pays once, and the payment after it is due one interval later.

`payer.schedules.status(id)` reads the contract's `runnability`: `due` means the payment's date has come and the schedule is active, unexpired and not finished, and `funded` and `approved` say whether the balance and the approval cover one payment. Being due sends nothing by itself.

### Name or change the trigger

```ts
await payer.schedules.setTrigger(scheduleId, "0xTheirAgent", 3); // that key may call runNow, three payments ahead of date
await payer.schedules.setTrigger(scheduleId, payer.address, 12); // only the payer
await payer.schedules.setTrigger(scheduleId, null); // nobody, not even the payer, until a trigger is granted again
```

`setTrigger` takes the count as its third argument, and it defaults to 0, so pass a count whenever you grant a trigger. A named trigger, such as the payee's agent, can collect each payment when it falls due, at its own gas cost, and never more than the payer signed.

## Answer a payment request

A [payment request](./payment-requests.md) asks for one payment. To pay one from a wallet, use `remittances.send` with its `requestId`, which creates the schedule, reports it against the request and runs it in one call. See [Build an agent-to-agent app](./agent-to-agent.md#2-the-buyer-pays-from-its-own-wallet).

`schedules.create({ request })` still works. The request's terms fill everything you leave out, and the SDK reports the schedule against the request:

```ts
const s = await payer.schedules.create({ request: requestId, trigger: payer.address });
if (s.request && "status" in s.request) console.log("the request reads", s.request.status);
else console.log("created, but not reported against the request:", s.request?.error);
```

The request's amount is what the recipient receives, so the SDK sends the amount plus the fee. The SDK refuses the request if it was sent to a different wallet, if it is no longer pending, or if you pass a `to` it didn't ask for. If reporting fails after the schedule is created, `create` still returns the schedule, with the reason in `s.request.error`. The request counts as paid only once you send the payment with `runNow`.

## Read a schedule back

```ts
import { formatAmount } from "remesso-sdk";

const s = await payer.schedules.get(scheduleId);
console.log(`${s.runsExecuted} of ${s.maxRuns} paid, next due ${s.nextRunAt.toISOString()}`);
console.log(`${formatAmount(s.recipientGets, s.token)} arrives each time`);

const { due, funded, approved } = await payer.schedules.status(scheduleId);
if (due && !funded) console.warn("a payment is due and the wallet holds less than one payment");
if (!approved) console.warn("the approval is below one payment: approve the contract again");

const ids = await payer.schedules.list(); // every schedule this wallet created
```

- **`get(id)`** returns the schedule as the contract stores it: `sender`, `to`, `token`, `amountIn`, `recipientGets`, `feeBps`, `intervalSeconds`, `maxRuns`, `runsExecuted`, `nextRunAt`, `lastRunAt`, `expiresAt`, `active`, `cancelled`, `payoutType`, `trigger` and `triggersLeft`. Right after a schedule is created, a node can still answer from an earlier block, so `get` keeps asking for a few seconds. An id that doesn't exist throws [`not_found`](../reference/errors.md#not_found).
- **`status(id)`** returns `due`, `funded`, `approved` and `nextRunAt`, as described under [Send each payment](#send-each-payment).
- **`list(sender?)`** returns the ids of every schedule a sender has created, by default this account's. A read-only client can pass any address.

## Pause, resume or cancel

Only the wallet that created a schedule can change it.

```ts
await payer.schedules.setActive(scheduleId, false); // pause
await payer.schedules.setActive(scheduleId, true); // resume
await payer.schedules.cancel(scheduleId); // for good
```

- **Pausing** stops `runNow` until you resume. Nothing is caught up afterwards.
- **Cancelling** is permanent. A cancelled schedule can't be resumed. Create a new one instead.
- **The approval stays** after a cancel. Lower it yourself if nothing else needs it. Revoking the token approval also stops every future payment from that token, which is the backstop if you can't reach the contract.

Each of these is a transaction. It pays gas in CELO, or in the schedule's token if you hold no CELO and the token can pay gas.

## What the SDK refuses before signing

Each refusal is a [`RemessoError`](../reference/errors.md) with a `code`, thrown before anything is signed:

| Situation | Code |
|---|---|
| `to` is missing or isn't an address | [`invalid`](../reference/errors.md#invalid) |
| `to` is your own wallet: a schedule paying itself only loses the fee | [`invalid`](../reference/errors.md#invalid) |
| Both `amount` and `receive`, or neither | [`invalid`](../reference/errors.md#invalid) |
| `runs` is missing or not a whole number | [`invalid`](../reference/errors.md#invalid) |
| `every` is under 3,600 seconds, or not a cadence name | [`invalid`](../reference/errors.md#invalid) |
| `firstRunAt` is in the past | [`invalid`](../reference/errors.md#invalid) |
| The token isn't one Remesso knows | [`invalid`](../reference/errors.md#invalid) |
| The contract doesn't take the token for new schedules | [`refused`](../reference/errors.md#refused) |
| The amount is outside the per-payment range | [`refused`](../reference/errors.md#refused) |
| The payments don't fit in a year | [`refused`](../reference/errors.md#refused) |
| The request was sent to another wallet, isn't pending, or asks for another `to` | [`refused`](../reference/errors.md#refused) |
| The RPC isn't Celo mainnet | [`wrong_chain`](../reference/errors.md#wrong_chain) |
| The client has no account | [`no_account`](../reference/errors.md#no_account) |
| Neither CELO nor the token can pay the gas | [`no_gas`](../reference/errors.md#no_gas) |

The SDK also simulates each transaction first, and a refusal from the contract arrives as `refused` with the contract's reason in words. A transaction that is mined and then reverts throws [`reverted`](../reference/errors.md#reverted): nothing moved.

The per-payment range, the equivalent of 1 to 1,000 US dollars, is the SDK's rule, not the contract's: the contract only refuses an amount of zero. The SDK keeps it for every payment it builds:

```ts
import { RemessoError } from "remesso-sdk";

try {
  await payer.schedules.create({ to: "0xRecipient", amount: "0.50", token: "USDT", every: "week", runs: 4 });
} catch (e) {
  if (e instanceof RemessoError && e.code === "refused") console.error(e.message); // under the 1 USDT minimum
  else throw e;
}
```

## Next steps

- [Build an agent-to-agent app](./agent-to-agent.md): pay once from a wallet or a policy, with `remittances.send`.
- [Payment requests](./payment-requests.md): ask to be paid, one payment at a time.
- [Payment events](./payment-events.md) and [webhooks](./webhooks.md): know when each payment arrives.
- [Fees, limits and gas](./fees-and-gas.md): what each payment costs, and every token's range.
