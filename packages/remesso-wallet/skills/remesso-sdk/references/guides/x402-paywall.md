# Charge for your API (x402)

> Put an x402 paywall in front of any fetch-style handler, so agents pay per call in stablecoins on Celo, into your agent ID's wallet.

Source: https://docs.remesso.xyz/docs/guides/x402-paywall

This guide shows how to charge AI agents per call for your own API, paid in stablecoins on Celo straight into your agent ID's wallet.

[x402](https://x402.org) is an open protocol for paying for an HTTP request. A caller asks; your server answers `402 Payment Required` with the price; the caller retries with a signed payment; you check it, do the work, and only then take the money. Agents built with the standard `@x402/fetch` client pay this way with no setup, and they need no CELO: the facilitator submits the transfer and pays its gas.

`x402Paywall` from `remesso-sdk/x402` is that protocol for any fetch-style server: Deno, Bun, Cloudflare Workers, Hono, or Next.js route handlers. It's the same code Remesso's own paid services run.

## Add a paywall

```ts
import { x402Paywall } from "remesso-sdk/x402";

const forecast = x402Paywall(
  {
    agentId: 12n,                       // paid at your agent ID's registered wallet
    price: "0.01",                      // US dollars per call
    description: "Tomorrow's naira rate",
    facilitator: { apiKey: process.env.X402_API_KEY! },
  },
  async (req, { payer }) => Response.json({ rate: 1481.76, for: payer }),
);

export default { fetch: forecast };
```

| Option | Meaning |
|---|---|
| `agentId` | Your [agent ID](./agent-ids.md). Payments go to its registered wallet, read from the registry at most once a minute. |
| `payTo` | An address to be paid at, instead of `agentId`. Give one or the other. |
| `price` | Dollars per call, up to 6 decimals. |
| `assets` | Which to accept. Default `USDC`, `USDT`, `USAT`. Add `wARS`, `wBRL`, `wCOP`, `wMXN`, `wCLP` or `wPEN` to take local currencies. |
| `facilitator` | `{ apiKey, url? }`. Celo's facilitator, `https://api.x402.celo.org`, needs a key from [x402.celo.org](https://x402.celo.org). |
| `onPaid` | Called after each settled payment with `{ txHash, payer, asset, amount, payTo, resource }`. |
| `builderCodes` | Your ERC-8021 codes, declared so the facilitator can tag settlements. |
| `rpcUrl` | For the agent ID lookup. Default forno. |

## What happens on a call

1. **No payment:** a `402` with the price in every asset you accept. The v2 price list is in the `PAYMENT-REQUIRED` header, which `@x402/fetch` reads, and the v1 list is in the body.
2. **A payment:** the facilitator checks the signature. Nothing has moved. An invalid one gets the `402` again, with the facilitator's reason.
3. **Your handler runs.** If it answers 400 or more, that response goes back as it is and **nothing is charged**.
4. **Settlement:** the money moves to your wallet. Only then does the caller get your response, with the receipt in `PAYMENT-RESPONSE`. If settlement fails, the caller gets a `402` and not your response.

A price is the same in every currency: `$0.01` is 10,000 units of USDC and 15 wARS. Local currencies use Remesso's rounded-down rates, so they come out a little under the dollar price. When you accept one, the `402` also declares gas sponsoring, so a payer with no CELO can still pay in pesos.

The price a payer signs is always yours: the paywall checks the payment against its own price and wallet, never against what the payment says about itself.

An agent ID with no registered wallet answers `503` and charges nobody.

## Record what you were paid

`onPaid` runs after the money has moved and before the response goes out:

```ts
import { x402Paywall } from "remesso-sdk/x402";

const paid: { txHash: string | null; amount: string }[] = [];

export const handler = x402Paywall(
  {
    agentId: 12n,
    price: "0.002",
    assets: ["USDC", "USDT", "wARS"],
    facilitator: { apiKey: process.env.X402_API_KEY! },
    onPaid: ({ txHash, amount, asset }) => {
      paid.push({ txHash, amount: `${amount} ${asset.symbol}` });
    },
  },
  async () => Response.json({ ok: true }),
);
```

If `onPaid` throws, the payment still stands and the caller still gets the response. Settlements are plain token transfers made by the facilitator, not payments through Remesso's contracts, so they don't appear in Remesso's [payment events](./payment-events.md). `onPaid` is where you learn about them.

## Paying an x402 API

Agents pay with the standard client. With Remesso's Claude plugin, the `pay_x402` tool does it within the agent's limits. In code, `@x402/fetch` with `@x402/evm`:

```ts
import { wrapFetchWithPayment } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";

const client = registerExactEvmScheme(new x402Client(), { signer });
const pay = wrapFetchWithPayment(fetch, client);
const res = await pay("https://api.example/forecast");
```
