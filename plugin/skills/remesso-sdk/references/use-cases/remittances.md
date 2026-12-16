# Send money home every month

> Pay a family member in USDT once a month from your own wallet, with a key per month so a rerun never pays twice, and tell them each time money arrives.

Source: https://docs.remesso.xyz/docs/use-cases/remittances

Someone working in London supports family in Lagos, and sends money every month. With Remesso each month's payment is one call from the sender's own wallet: the family receives an exact amount of USDT in a wallet they already use, such as MiniPay, and a short program tells them when it arrives.

Remesso doesn't send the payment for you, and doesn't run anything on a timer. Your program sends each month's payment, run by hand or by your own scheduler (cron, a systemd timer, a queue). An idempotency key per month makes sure a rerun, or a job that fires twice, pays once.

## What you'll build

- `send-home.ts` sends this month's payment from the sender's wallet. Run it once a month.
- `notify.ts` watches for each payment and sends the family a message with the amount and a link to cash it out.

## Choose the token

The family's wallet and their way to cash out decide the token:

- **In MiniPay, pay USDT, USDC, USDm or USA₮.** MiniPay shows only those four. It doesn't show cNGN or Ripio's local-currency tokens: a recipient paid in those needs another wallet.
- **For naira, pay USDT.** On Celo, USDT is the token Textile pairs with cNGN. The recipient opens Textile with their own wallet, swaps USDT to cNGN, and uses "Withdraw NGN" to a Nigerian bank account in their own name: `https://app.textilecredit.com/s/swap?sell=USDT&buy=cNGN&chainId=42220`.
- **For pesos, reais or soles, pay the country's Ripio token:** wARS, wBRL, wCOP, wMXN, wCLP or wPEN. The recipient cashes out on Ripio's ramp, for example `https://ramp.ripio.com/off-ramp?country=AR&chain=42220&token=WARS` for Argentina, or `country=BR` with `token=WBRL` for Brazil. Which countries Ripio ramps on Celo is Ripio's to decide.

Every token is paid on the Direct rail: the family receives the same token you send, with no conversion. The SDK never pays into a bank account. The reference app at [remesso.xyz](https://remesso.xyz) can send a one-off payment to a Nigerian bank account, through Paycrest, but that isn't part of the SDK.

## Prerequisites

- The setup from [Installation](../installation.md), and the sender's key. It holds the USDT: each payment plus Remesso's 0.25% fee.
- A little CELO for gas. Each payment is up to three transactions from the sender's wallet: an approval when the current one is too low, then a one-payment mandate, then running it. With no CELO, the SDK pays the gas in USDT.
- The family member's wallet address. Receiving needs no gas, no balance and no software.

```bash
export SENDER_KEY=0x… FAMILY_WALLET=0x…
```

## Step 1: Send this month's payment

`amount` is what arrives. The SDK adds the fee to what leaves your wallet. The key names the month, and the file store remembers it across runs, so running the script again in the same month reports the payment already made instead of sending another.

```ts title="send-home.ts"
import { createRemesso, formatAmount } from "remesso-sdk";
import { fileRemittanceStore } from "remesso-sdk/node";
import { privateKeyToAccount } from "viem/accounts";

const sender = createRemesso({
  account: privateKeyToAccount(process.env.SENDER_KEY as `0x${string}`),
  remittanceStore: fileRemittanceStore("./state/send-home.json"), // remembers this month's key across runs
});

const month = new Date().toISOString().slice(0, 7); // "2027-01"
const sent = await sender.remittances.send({
  funding: "wallet",
  to: process.env.FAMILY_WALLET!,
  amount: "50", // USDT that arrives
  token: "USDT",
  idempotencyKey: `home:${month}`, // one payment per month, however often this runs
});

if (sent.status === "pending") {
  // Not confirmed yet. Run again: the same key continues this payment, never starts a second.
  console.log(`still going (${sent.stage}); run again shortly`);
} else {
  console.log(`${sent.repeat ? "already sent this month" : "sent"}: ${formatAmount(sent.amount, sent.token)} arrives`);
  console.log(`${formatAmount(sent.amountIn, sent.token)} left your wallet, ${formatAmount(sent.fee, sent.token)} of it the fee`);
  console.log(`https://celoscan.io/tx/${sent.hash}`);
}
```

To run it on the 1st of each month at 09:00, a crontab line is enough:

```bash
0 9 1 * * cd /home/me/send-home && npx tsx send-home.ts >> send-home.log 2>&1
```

If the wallet is short, `send` throws `refused` before signing anything, and nothing is sent. Top up and run it again: the month's key is still unused. Each payment is the equivalent of 1 to 1,000 dollars, fee included; [Tokens and limits](../reference/tokens-and-limits.md) lists the bounds per token.

### Unattended, without your wallet's key on a server

A cron job needs the key it signs with. If the job runs on a server, don't put your main wallet's key there. Instead, give the job its own key and grant it a [policy](../guides/agent-payments.md) from your wallet: USDT only, at most one month's amount per payment and per day, only to your family's address, for up to a year. The job then sends with `funding: "policy"` and the same monthly key, and the contract refuses anything outside the policy. Policy payments carry no fee. [Give an AI agent a budget](./ai-agent-budget.md) walks through granting and revoking one.

## Step 2: Tell the family each time

Payment events are public, so the watcher needs no key, and the family needs no software. This one tells them once each payment is final, about half an hour after it lands, so a message never has to be taken back.

```ts title="notify.ts"
import { readFile, writeFile } from "node:fs/promises";
import { createRemesso, formatAmount } from "remesso-sdk";

const reader = createRemesso(); // payment events are public: no key needed
const family = process.env.FAMILY_WALLET!;
const sender = process.env.SENDER!.toLowerCase(); // the sender's address
const CASH_OUT = "https://app.textilecredit.com/s/swap?sell=USDT&buy=cNGN&chainId=42220";

// Where the last run stopped, so a restart doesn't announce a payment again.
const after = Number(await readFile("notify-seq.txt", "utf8").catch(() => "0"));

const kinds: ("run" | "policy_payment")[] = ["run", "policy_payment"]; // from a wallet, or from a policy
for await (const e of reader.events.watch({ address: family, role: "to", kinds, after })) {
  if (e.from?.toLowerCase() === sender && e.final && !e.removed) {
    await tell(`${formatAmount(e.amount!, e.token!)} has arrived. To cash it out to your bank account: ${CASH_OUT}`);
  }
  await writeFile("notify-seq.txt", String(e.seq)); // after telling: a crash repeats a message, never skips one
}

async function tell(message: string) {
  // Your messaging: SMS, WhatsApp, email. Printed here.
  console.log(new Date().toISOString(), message);
}
```

`from` is the wallet whose money moved, so a payment made by a policy job still reads as the sender's. Each event comes round again when it changes, so a payment appears once when it lands and again when it becomes final. Announcing only the final one sends exactly one message per payment.

## Changing or stopping

There's nothing to cancel. Each month is its own payment, so:

- **To send a different amount**, change `amount`. Do it before the month's payment, or use a new key: the same key with different terms throws `key_reused`.
- **If the family moves to a new wallet**, change `FAMILY_WALLET`.
- **To stop**, stop running the script. With a policy, also revoke it, which ends it at once.

## Test it safely

1. Use a second wallet you control as the family's wallet. A MiniPay wallet works, and shows the USDT arriving.
2. Send `amount: "1"`: 1.0025 USDT leaves the sender's wallet.
3. Run `send-home.ts` again: it answers `already sent this month`, and nothing new is sent.
4. Start `notify.ts` with the sender's address. The message follows once the payment is final, about half an hour later.

## Where to go next

- [Agent-to-agent payments](../guides/agent-to-agent.md): `remittances.send`, both funding routes, and pending payments.
- [Payment events](../guides/payment-events.md): paging, finality and reorgs.
- [Fees and gas](../guides/fees-and-gas.md): the fee, and who pays gas when.
