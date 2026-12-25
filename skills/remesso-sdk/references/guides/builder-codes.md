# Builder codes

> Put your own ERC-8021 code on every transaction your app sends through Remesso, so Celo credits that volume to you.

Source: https://docs.remesso.xyz/docs/guides/builder-codes

This guide shows how to get credit for the payments your app brings to Celo: your builder code goes on every transaction your client sends, payments included.

## What is a builder code?

A builder code is a short name for your app, written after a transaction's calldata in the format [ERC-8021](https://github.com/celo-org/attribution-tags) defines. The EVM ignores those trailing bytes, so the code changes nothing about what the transaction does. It only records who caused it. Celo reads these codes to credit activity to the apps that produced it, and a transaction that went out untagged can't be credited later.

Remesso tags every transaction it causes with its own codes. Builder codes add yours.

## Where your code goes

Every payment is sent by its payer: Remesso's executor sends none. So the transactions that move money are the ones your client signs, and a client created with `builderCodes` tags each of them: the approval, `createSchedule` and `runNow` of a wallet payment, and an agent's payment under a policy.

Until 11 December 2026, Remesso's executor sent scheduled payments and copied the codes from a schedule's creation onto each of them. It sends nothing now, so codes reach a payment only when the payer's own transaction carries them.

## Add your code

Pass `builderCodes` when you create the client:

```ts title="pay.ts"
import { createRemesso } from "remesso-sdk";
import { privateKeyToAccount } from "viem/accounts";

const payer = createRemesso({
  account: privateKeyToAccount(process.env.PAYER_KEY as `0x${string}`),
  builderCodes: ["your_code"],
});

const sent = await payer.remittances.send({
  funding: "wallet",
  to: "0xRecipient",
  amount: "5",
  token: "USDT",
  idempotencyKey: "order-1042",
});
console.log(sent.status, "paid in", sent.hash); // carries Remesso's codes, then "your_code"
```

Every transaction this client sends carries Remesso's codes and then yours: approvals, schedules, `runNow`, policies and agent payments.

`attribution: false` leaves Remesso's codes out and keeps yours.

## The rules

The SDK checks your codes when you create the client, and throws a `RemessoError` with code [`invalid`](../reference/errors.md#invalid) for any that breaks these rules:

- up to three codes;
- each 1 to 32 characters of lowercase `a` to `z`, `0` to `9` and `_`, as Celo's attribution codes are;
- no repeats;
- none of Remesso's own codes, `remesso` and `celo_5cd35ca55baf`: those are carried anyway.

Register your code with Celo so its volume is credited to you. Tagging works either way.

## Check that it was read

Remesso's indexer reads the transaction that created each schedule, about a minute after it lands. The schedule's `schedule_created` [payment event](./payment-events.md) lists the codes it found under `details.builderCodes`:

```ts
const { events } = await payer.events.list({ role: "from", kinds: ["schedule_created"] });
const created = events.find((e) => e.refId === scheduleId.toString());
console.log(created?.details?.builderCodes); // ["your_code"]
```

An empty list means the transaction carried none of yours.

To check a payment itself, read its transaction with `verifyTx` from Celo's [`@celo/attribution-tags`](https://www.npmjs.com/package/@celo/attribution-tags), which returns every code its suffix carries:

```ts
import { verifyTx } from "@celo/attribution-tags";
import { createPublicClient, http } from "viem";
import { celo } from "viem/chains";

const client = createPublicClient({ chain: celo, transport: http("https://forno.celo.org") });
const tag = await verifyTx({ client, hash: "0x…" }); // a payment's txHash, from a payment event or a webhook
console.log(tag?.codes); // ["remesso", "celo_5cd35ca55baf", "your_code"]
```

## Tag without the SDK

If you send transactions with your own code, such as `runNow` on a schedule, tag them yourself. `withAttribution` from `@celo/attribution-tags` adds the suffix to every transaction a viem wallet client sends, and `toDataSuffix` returns it for you to append:

```ts
import { withAttribution } from "@celo/attribution-tags";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";

const wallet = createWalletClient({
  account: privateKeyToAccount(process.env.PAYER_KEY as `0x${string}`),
  chain: celo,
  transport: http("https://forno.celo.org"),
}).extend(withAttribution("your_code"));
```

Remesso's indexer reads Schema 0, the format both functions write: a list of codes. It doesn't read Schema 2 (roles such as app and wallet). A schedule created through an ERC-4337 bundle isn't read either: the indexer reads the outer transaction, which is the bundler's.

`attributionFor` from remesso-sdk gives the suffix with Remesso's codes first and yours after, checked by the same rules, for a transaction you send yourself:

```ts
import { attributionFor } from "remesso-sdk";

const suffix = attributionFor(["your_code"]); // pass it as viem's dataSuffix
console.log(suffix);
```

## See every payment your app creates

Your users pay from their own wallets, so the payments your app creates come from many addresses. Your builder code ties them together: every wallet payment whose schedule carries your code is yours, whoever paid and whoever was paid. Agent policy payments carry no code Remesso records, so they aren't included.

List them, free and without signing anything:

```ts
async function myAppsPayments() {
  const { events, next } = await reader.events.list({ builderCode: "your_code" });
  for (const e of events) console.log(e.amount, e.token, "to", e.to, "in", e.txHash);
  return next; // pass back as `after` to get only what's new
}
```

Or have them announced to your server as they happen. Claim your code once, from a wallet you keep, then subscribe like an address:

```ts
import { createServer } from "node:http";
import { webhookHandler } from "remesso-sdk";
import { toNodeListener } from "remesso-sdk/node";

let secret: string | undefined;

const handler = webhookHandler({
  builderCode: "your_code",
  secret: () => secret,
  onPayment: (m) => console.log(m.type, m.data.amount, "to", m.data.to, m.data.txHash),
});
createServer(toNodeListener(handler)).listen(8787);

async function subscribe() {
  await seller.webhooks.claimBuilderCode("your_code");
  const sub = await seller.webhooks.subscribe({ builderCode: "your_code", url: "https://you.example/remesso" });
  secret = sub.secret; // shown once: store it
}
```

The deliveries are the same `payment.received`, `payment.finalized` and `payment.removed` messages as an address's [webhooks](./webhooks.md), with the same signature, retries and `rotate`, `revoke` and `replay`, each given `builderCode` instead of `recipient`.

A code is claimed first come, first served, and the claim only decides who manages its webhooks: the payments are public on-chain, and `events.list({ builderCode })` serves them to anyone. If someone else has claimed yours, write to the Remesso team.

remesso.xyz/stats shows every integrator's payments by builder code, next to Remesso's totals.

## What it doesn't change

The suffix sits after the calldata, where the contract never reads it. A builder code changes who is credited, never what a payment does: the recipient and the amount are the ones the payer signed.
