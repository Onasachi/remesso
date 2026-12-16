# HTTP API

> Remesso's public endpoints over plain HTTP, for any language: payment requests, payment events, webhooks and the capability document.

Source: https://docs.remesso.xyz/docs/reference/http-api

This page documents the HTTP endpoints remesso-sdk calls, for developers working in another language or without the SDK.

## Conventions

All four endpoints live under one base URL, need no API key and allow cross-origin calls:

```text
https://engaboljiqudghvzmebq.supabase.co/functions/v1
```

- Bodies are JSON. Send `content-type: application/json`.
- An error answers with a status and `{ "error": "...", "detail": "..." }`, where `detail` is there only sometimes.
- Amounts that moved or were signed (payment events, a request's `signed` terms and its payments) are base units as strings: an 18-decimal amount doesn't survive as a JSON number. Amounts you send to `request-payment` are decimals in the token's own units, such as `"2.50"`, and a request's `requested` terms echo them that way.
- Addresses in responses are lowercase.
- A `GET` on `request-payment` or `webhooks` returns a description of what it accepts.

The SDK maps each status to an error code: see [errors](./errors.md#how-endpoint-answers-map-to-codes).

## request-payment

`POST /request-payment` asks to be paid once, and reports where that request stands. The `action` field picks what it does: leave it out (or send `"request"`) to create a request, or send `list`, `status`, `answer`, `notify`, `invoice` or `decline`. Any other `action` answers `400`.

A request can't create a payment or move a token. It shows up in the payer's Remesso inbox when you name one, and gives you a link to a page anyone holding it can pay from. Nothing moves until the payer pays in their own wallet. See [payment requests](../guides/payment-requests.md).

> **Note**
>
> Since 11 December 2026 a request asks for one payment. Remesso sends no payment on anyone's behalf, so there are no recurring requests: `every` is refused, and `runs` may only be `1`.

### Create a request

```bash
curl -X POST https://engaboljiqudghvzmebq.supabase.co/functions/v1/request-payment \
  -H 'content-type: application/json' \
  -d '{"payer":"0xTheirWallet","to":"0xYourAddress","amount":"50","token":"USDT","from":"Ada studio","note":"October retainer"}'
```

| Field | Required | Meaning |
|---|---|---|
| `to` | yes | The address you want paid. |
| `payer` | no | The wallet you're asking. Named, the request reaches that wallet's inbox, and only that wallet's payment answers it. Left out, whoever opens the link can pay it. It can't be `to`. |
| `amount` | no | What you want to receive, as a decimal: up to 12 digits, and up to 18 after the point. The payer's screen adds Remesso's fee on top. |
| `token` | no | `USDT`, `USDC`, `USDm`, `USA₮`, `wARS`, `wBRL`, `wCOP`, `wMXN`, `wCLP`, `wPEN` or `cNGN`, in any case. The `GET` description lists the current set. |
| `from` | no | Who is asking. Cut to 40 characters. |
| `note` | no | Why. Cut to 120 characters. |
| `kind` | no | `request` (the default) or `invoice`. |
| `invoice` | no | With `kind: "invoice"` only: `number` (up to 40 characters), `items` (up to 20 of `{ description, quantity, amount }`, `amount` per unit as a decimal), `dueDate` (`YYYY-MM-DD`) and `payerName` (up to 60 characters). With items, `amount` must equal their total. |
| `runs` | no | Only `1`. Anything else answers `400`. |

An invoice made this way is unsigned: its details are shown on the request's page. For an invoice signed by the recipient, see [register a signed invoice](#register-a-signed-invoice).

It answers `201`:

```json
{
  "ok": true,
  "id": "50a5be6a-079f-43fe-9804-0925179fd5f0",
  "link": "https://…/r/50a5be6a-079f-43fe-9804-0925179fd5f0",
  "prefill": "https://…/pay?to=0x…&from=Ada+studio&amount=50&token=USDT&note=October+retainer&req=50a5be6a-079f-43fe-9804-0925179fd5f0",
  "status": "pending",
  "detail": "the payer decides. Nothing is authorised until they sign."
}
```

Send the `link` to the payer however you already reach them: it opens the request's own page, with a Pay button. `prefill` opens the payment screen filled in from the same terms. Both carry the request, so the payment made from them is reported against it.

It answers `400` with the reason for a field that isn't valid: an address that isn't one (`invalid` lists which), a payer that is also `to`, `every` or `runs` other than 1, an amount that isn't a positive decimal, an unknown token or `kind`, invoice details without `kind: "invoice"`, or items whose total isn't `amount`.

A named payer can have at most 10 live requests: pending, and under 30 days old. An eleventh is refused with `429`, with `pending`, how many are waiting.

### List requests

```bash
curl -X POST https://engaboljiqudghvzmebq.supabase.co/functions/v1/request-payment \
  -H 'content-type: application/json' \
  -d '{"action":"list","payer":"0xTheirWallet"}'
```

With `payer`, it returns up to 20 live requests addressed to that wallet, newest first. With `to` instead, it returns up to 50 requests that wallet made in the last 180 days, in any state. One of the two is required.

```json
{
  "requests": [
    {
      "id": "50a5be6a-079f-43fe-9804-0925179fd5f0",
      "reference": "50a5be6a079f43fe98040925179fd5f0",
      "kind": "request",
      "payer": "0x…",
      "to": "0x…",
      "amount": "50",
      "token": "USDT",
      "intervalSeconds": null,
      "runs": 1,
      "from": "Ada studio",
      "note": "October retainer",
      "status": "pending",
      "answered": false,
      "invoiceNumber": null,
      "dueDate": null,
      "payerName": null,
      "createdAt": "2026-12-12T14:02:11.513421+00:00"
    }
  ]
}
```

`reference` is the id without its dashes, 32 characters. An agent paying under a policy puts it in the payment's memo, and the request is then answered by that payment. `answered` is true once a payment, or a schedule that pays it, answers the request. `intervalSeconds` and `runs` are kept for requests made before 11 December 2026, which could be recurring.

### A request's status

```bash
curl -X POST https://engaboljiqudghvzmebq.supabase.co/functions/v1/request-payment \
  -H 'content-type: application/json' \
  -d '{"action":"status","id":"50a5be6a-079f-43fe-9804-0925179fd5f0"}'
```

```json
{
  "id": "50a5be6a-079f-43fe-9804-0925179fd5f0",
  "reference": "50a5be6a079f43fe98040925179fd5f0",
  "invoiceId": null,
  "status": "accepted",
  "kind": "request",
  "payer": "0x…",
  "from": "Ada studio",
  "note": "October retainer",
  "createdAt": "2026-12-12T14:02:11.513421+00:00",
  "invoice": null,
  "requested": { "to": "0x…", "amount": "50", "token": "USDT", "intervalSeconds": null, "runs": 1 },
  "signed": { "amount": "50000000", "token": "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e", "intervalSeconds": 3600, "runs": 1, "changed": [] },
  "payment": {
    "state": "paid",
    "schedule": { "contract": "0x3c357af3300f383ea49b6d6ed8e084199a92bed8", "id": "41" },
    "txs": [{ "txHash": "0x…", "amount": "50000000", "final": true, "blockTime": "2026-12-12T14:20:44+00:00" }],
    "reason": null
  }
}
```

- `status` is `pending`, `accepted`, `accepted_with_changes`, `declined` or `expired`. A pending request reads as expired once it is 30 days old.
- `payer` is `null` for a request that named none.
- `invoiceId` is the signed invoice [registered](#register-a-signed-invoice) for the request, or `null`. `invoice` holds an unsigned invoice's `number`, `items`, `dueDate` and `payerName` when `kind` is `invoice`, and is `null` otherwise.
- `signed` is what the payer actually signed, with `amount` in base units after the fee: what you receive. `changed` lists which of `token`, `amount`, `cadence` and `runs` differ from what you asked. It is `null` until the request is answered.
- `payment` is `null` until the request is answered. Then its `state` is `scheduled` (answered, nothing paid yet), `paid` (with the transactions in `txs`) or `failed` (with the reason Remesso recorded). For a policy payment, `schedule` is `null`.
- An unknown id answers `404`, and one that isn't a request id `400`.

> **Warning**
>
> Accepted is not paid. Release anything only for a payment with a transaction, ideally once it is `final`, and check that transaction on the chain yourself.

### Answer a request with a schedule

The payer, or their agent, reports the V5 schedule that answers a request. remesso-sdk's wallet payments (`remittances.send` with `funding: "wallet"`) do this for you.

```bash
curl -X POST https://engaboljiqudghvzmebq.supabase.co/functions/v1/request-payment \
  -H 'content-type: application/json' \
  -d '{"action":"answer","id":"50a5be6a-079f-43fe-9804-0925179fd5f0","schedule":"41"}'
```

It answers `{ "ok": true, "id": "...", "status": "accepted", "signed": { ... }, "payment": "scheduled" }`. `contract` is optional and defaults to `RemessoExecutorV5`. `status` is `accepted`, or `accepted_with_changes` when the signed terms differ from the request.

The schedule answers the request only if:

- it was created by the wallet the request was sent to, when the request names one;
- it pays the address that asked;
- it was created after the request;
- it answers no other request.

Otherwise the answer is refused with `409` and says which rule failed. A request that is no longer open (already answered, declined, or over 30 days old) is `409` too. A schedule only seconds old can be refused with `409`, `that schedule hasn't been seen on-chain yet; try again in a minute`: try again a few seconds later. Answering again with the schedule that already answers the request returns the first answer, so a retry is safe.

For a schedule on `RemessoExecutorV5`, the answer also carries `payment`, as for [`notify`](#report-a-schedule-you-created).

### Report a schedule you created

Report a V5 schedule right after `createSchedule` lands, so Remesso records it at once rather than at its next scan:

```bash
curl -X POST https://engaboljiqudghvzmebq.supabase.co/functions/v1/request-payment \
  -H 'content-type: application/json' \
  -d '{"action":"notify","schedule":"14"}'
```

It answers `{ "ok": true, "schedule": "14", "payment": "scheduled" }`. `payment` is one of:

- `sending`: the schedule's payment is due, and Remesso has woken its payment processing;
- `scheduled`: it is due later, with `nextRunAt` (Unix seconds) when the schedule is new to Remesso;
- `completed`: every payment was made;
- `not_runnable`, with a `reason`, such as an amount outside the per-payment limits.

> **Warning**
>
> Since 11 December 2026 Remesso's executor sends no payment, so `sending` does not mean Remesso will pay it. The payer sends each payment with `runNow`, as remesso-sdk's wallet payments do, and that payment is what answers.

A `404` means the backend's node hasn't seen the schedule yet: try again a few seconds later. A `contract` other than `RemessoExecutorV5` answers `400`. Reporting a schedule twice is safe. Nothing is taken on trust: the schedule is read from the chain.

### Register a signed invoice

So the payment that settles a signed invoice names it (`invoiceId`) in payment events and webhooks, register the invoice. remesso-sdk's `invoices.create` does this for you, and `invoices.register` does it for any other.

```bash
curl -X POST https://engaboljiqudghvzmebq.supabase.co/functions/v1/request-payment \
  -H 'content-type: application/json' \
  -d '{"action":"invoice","invoice":{"version":1,"domain":{...},"message":{...},"signature":"0x..."}}'
```

`invoice` is the signed invoice exactly as remesso-sdk produces it: `version`, `domain`, `message` and `signature`. It answers `201` with `{ "ok": true, "invoiceId": "0x...", "reference": "...", "requestId": "..." }`: the invoice's EIP-712 hash, the memo a policy payment carries to settle it, and its request, or `null`. Registering the same invoice again answers `200` with the same body.

- Only the recipient's signature is the authority, so nobody else can attach an invoice to their request or their payments. A signature that isn't the recipient's answers `401`.
- An invoice that names a request must match the request's payer, recipient, token and amount, for one payment. A mismatch answers `409`, and so does a second invoice for the same request. A request that doesn't exist answers `404`.
- A malformed invoice answers `400`.

### Decline a request

Only the wallet the request was sent to can turn it down for everyone, with an EIP-712 signature over this typed data:

```json
{
  "domain": { "name": "Remesso", "version": "1", "chainId": 42220 },
  "primaryType": "PaymentRequestAction",
  "types": {
    "PaymentRequestAction": [
      { "name": "request", "type": "string" },
      { "name": "action", "type": "string" },
      { "name": "expiry", "type": "uint64" }
    ]
  },
  "message": { "request": "50a5be6a-079f-43fe-9804-0925179fd5f0", "action": "decline", "expiry": 1792940000 }
}
```

Sign it with any EIP-712 library, or `eth_signTypedData_v4`, then send:

```bash
curl -X POST https://engaboljiqudghvzmebq.supabase.co/functions/v1/request-payment \
  -H 'content-type: application/json' \
  -d '{"action":"decline","id":"50a5be6a-079f-43fe-9804-0925179fd5f0","expiry":1792940000,"signature":"0x…"}'
```

- `expiry` is Unix seconds, in the future and at most 24 hours ahead. A signature is worthless after it.
- An agent can sign instead of the payer, if it holds a live policy from the payer. Add `"agent": "0x…"` and `"policy_id": "12"`, and sign with the agent's key. A policy that doesn't let that agent act for the payer answers `401`.
- A smart account signs through ERC-1271.
- It answers `{ "ok": true, "id": "...", "status": "declined" }`. Declining twice gives the same answer.
- A signature from anyone else answers `401`. A request that is no longer pending, or that names no payer, answers `409`, and an unknown one `404`.

## payment-events

`GET /payment-events` lists every payment to or from an address, as Remesso's indexer reads it from the chain. See [payment events](../guides/payment-events.md) for what each event means.

```bash
curl 'https://engaboljiqudghvzmebq.supabase.co/functions/v1/payment-events?address=0xYourAddress&role=to&kind=run,policy_payment&after=0&limit=100'
```

| Parameter | Default | Meaning |
|---|---|---|
| `address` | required | The address to read. |
| `role` | `any` | `to`, `from`, `agent` or `any`: which side of the event the address is on. |
| `kind` | all kinds | A comma-separated list of `run`, `schedule_created`, `policy_payment`, `policy_created`, `policy_revoked`. |
| `after` | `0` | The `next` of the previous page. |
| `limit` | `100` | 1 to 500. A value outside that is brought within it. |

It answers `400` without a valid `address` (`address must be a 0x address`), and for an unknown `role` or `kind`, or an `after` that isn't a whole number of at least 0.

```json
{
  "events": [
    {
      "seq": 25,
      "chainId": 42220,
      "contract": "0x3c357af3300f383ea49b6d6ed8e084199a92bed8",
      "kind": "run",
      "refId": "2",
      "from": "0x…",
      "to": "0x…",
      "agent": null,
      "token": "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e",
      "amount": "1000000",
      "amountIn": "1002507",
      "memo": null,
      "memoText": null,
      "requestId": null,
      "invoiceId": null,
      "runNumber": 1,
      "early": false,
      "details": { "nextRunAt": "1793542263" },
      "txHash": "0x…",
      "logIndex": 8,
      "blockNumber": 81036705,
      "blockHash": "0x…",
      "blockTime": "2026-10-25T14:11:03+00:00",
      "final": true,
      "removed": false
    }
  ],
  "next": 25
}
```

`requestId` and `invoiceId` name the payment request the payment answered and the [registered invoice](#register-a-signed-invoice) it settled, or are `null`. They are looked up when the page is built and never stored on the event, so a request answered after its payment was indexed shows up without moving `seq`. If the lookup fails, both are `null` rather than the page failing.

Pass `next` back as `after` to read the next page. A page shorter than `limit` means you have caught up. `seq` moves whenever an event changes, so an event you saw before it was final comes round again once it is, and again if a reorg removes it.

## webhooks

`POST /webhooks` manages the webhook subscriptions of a receiving address: `subscribe`, `rotate`, `revoke` and `replay`. The [webhooks guide](../guides/webhooks.md) explains the flow, and [webhook payloads](./webhook-payloads.md) the messages.

Every request is signed by the receiving address, with EIP-712, over this typed data:

```json
{
  "domain": { "name": "Remesso", "version": "1", "chainId": 42220 },
  "primaryType": "WebhookAction",
  "types": {
    "WebhookAction": [
      { "name": "recipient", "type": "address" },
      { "name": "url", "type": "string" },
      { "name": "chainId", "type": "uint256" },
      { "name": "action", "type": "string" },
      { "name": "nonce", "type": "string" },
      { "name": "expiry", "type": "uint64" }
    ]
  },
  "message": {
    "recipient": "0x…",
    "url": "https://example.com/remesso",
    "chainId": 42220,
    "action": "subscribe",
    "nonce": "f3b1c9a07d2e4e18",
    "expiry": 1792938121
  }
}
```

Then send the same fields with the signature:

```bash
curl -X POST https://engaboljiqudghvzmebq.supabase.co/functions/v1/webhooks \
  -H 'content-type: application/json' \
  -d '{"action":"subscribe","recipient":"0x…","url":"https://example.com/remesso","chainId":42220,"nonce":"f3b1c9a07d2e4e18","expiry":1792938121,"signature":"0x…"}'
```

| Field | Meaning |
|---|---|
| `action` | `subscribe`, `rotate`, `revoke` or `replay`. |
| `recipient` | The receiving address. Its key, or its ERC-1271 smart account, signs. |
| `url` | Your HTTPS endpoint, at most 512 characters, with no credentials and no fragment. |
| `chainId` | `42220`. |
| `nonce` | 8 to 128 letters, digits, `-` or `_`, used once. |
| `expiry` | Unix seconds, in the future and at most an hour ahead. |
| `signature` | The EIP-712 signature. |
| `days` | `replay` only: how far back, 1 to 7. It isn't signed. |

What each action answers:

| Action | Success | Refusals |
|---|---|---|
| `subscribe` | `201`, `{ ok, subscription, recipient, url, state: "active", secret }`. The secret is shown this once. | `400` if the endpoint didn't answer the [challenge](./webhook-payloads.md#the-challenge), with why. `409` if the URL is already subscribed for the address. `429` at 5 subscriptions. |
| `rotate` | `200`, `{ ok, secret, previousSecretValidUntil }`. The old secret keeps signing until then. | `404` if there is no active subscription for the address and URL. |
| `revoke` | `200`, `{ ok, state: "revoked" }` | `404` if there is no subscription for the address and URL. |
| `replay` | `200`, `{ ok, requeued, days }` | |

Any action can also answer `400` for a malformed field, `401` if the signature isn't from `recipient`, or `409` if the nonce was already used: sign again with a new one.

## agent

`GET /agent` returns Remesso's capability document: what it is, who runs it, and everything a caller needs to use it. Machines can read it, and it is cached for 5 minutes.

```bash
curl https://engaboljiqudghvzmebq.supabase.co/functions/v1/agent
```

Its sections:

| Key | What it holds |
|---|---|
| `identity` | Remesso's ERC-8004 and Self Agent ID registrations, so a caller can check who it deals with. |
| `chain` | The network, the executor contract, the trigger sentinel, Remesso's executor key, and Remesso's attribution code. |
| `limits` | `perRun`: the smallest and largest amount per payment, before the fee, per token, in decimals and base units. remesso-sdk refuses a schedule outside them. |
| `receiving` | What being paid needs (an address, nothing else), the tokens accepted, and the ways to hand your address to a payer and to know you were paid. |
| `developers` | The SDK, its documentation, and how [builder codes](../guides/builder-codes.md) work. |
| `services` | Each endpoint, with its price where it has one and what it refuses. |
| `guarantees` | What a payer's schedule can never be made to do, whoever asks. |
| `verification` | The contract and the read calls that let anyone check a schedule themselves. |

## Paid services

Remesso also sells a few services per call over [x402](https://x402.celo.org/) on Celo, with no account. Each has one price in dollars, payable in USDC, USDT or USA₮, or in Ripio's wARS, wBRL, wCOP, wMXN, wCLP or wPEN at the same price in local currency:

- `rate-service` gives live USDT/NGN and USDC/NGN rates;
- `latam-rate` gives USD to wARS and wBRL rates;
- `latam-route` gives a route for delivering pesos, reais or soles.

A `POST` without a payment returns the price in a `402` response.

`trigger-run` sold one early payment of someone's schedule, sent by Remesso's executor. It was retired on 11 December 2026, when Remesso stopped sending payments on anyone's behalf, and now answers every `POST` with `410`, before any price is quoted:

```json
{ "error": "paid triggering is retired: Remesso no longer runs payments for anyone. The payer runs their own (runNow)." }
```

A payer brings their own payment forward by calling `runNow` on the contract, as remesso-sdk's wallet payments do. The capability document lists each one under `services`, and [AGENTS.md](https://bitbucket.org/crackedstudios/remesso/src/main/docs/AGENTS.md) explains how to pay for them.
