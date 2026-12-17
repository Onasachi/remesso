/// What Remesso is, in the form another program can read.
///
/// An agent that cannot be described cannot be called. This is the document a
/// caller needs before it does anything: who this agent is, what it will do,
/// what that costs, and — the part most capability docs leave out — what it
/// will refuse. The refusals are the interesting half, because they are the
/// reason a person is willing to let an agent pay within limits they set.
///
/// Since 2026-12-11 Remesso sends no payments itself: every payment is sent
/// by its payer, once, when they choose. This document says so, because an
/// agent believes it.
///
/// Public and unauthenticated (`verify_jwt = false`): a capability document
/// nobody can fetch without credentials is not discovery. It contains no
/// secret, quotes no sender, and names no schedule.
import { formatUnits } from "npm:viem@2";
import { CELO, DIRECT_TOKENS, LIMITS, runLimits, SELF_API } from "../_shared/config.ts";
import { ATTRIBUTION_CODE, OUR_CODES } from "../_shared/attribution.ts";
import { MAX_INTEGRATOR_CODES } from "../_shared/erc8021.ts";
import { priceList, X402 } from "../_shared/x402.ts";
import { allowedDirectTokens, CURRENT_EXECUTOR, executorAccount, executorV4 } from "../_shared/celo.ts";
import { LINK_ORIGIN } from "../_shared/links.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const BASE = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");

/// The app a payer actually opens. Separate from BASE: the functions host
/// serves the API, the web origin serves the form a link has to land in.
const WEB = LINK_ORIGIN;

/// The address a payer grants. Undefined rather than a throw if the key is
/// missing: a capability document that 500s teaches a caller nothing.
function triggerAddress(): string | undefined {
  try {
    return executorAccount().address;
  } catch {
    return undefined;
  }
}

/// The payment block for a paid service, shaped exactly like the hand-written
/// ones above it: one dollar price (`amount`, 6dp), and that price in each
/// accepted asset at its own scale — the dollars at 6dp, the wFIAT at 18.
function paid(amount: string) {
  return X402.isConfigured
    ? {
      protocol: "x402",
      version: 2,
      network: "celo",
      ...priceList(amount),
      facilitator: X402.base,
      discover: "POST without a payment header: the price list is in the PAYMENT-REQUIRED header (v2) and the 402 body (v1)",
    }
    : { protocol: "none", note: "not configured to take payment" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "GET") {
    return json({ error: "method not allowed" }, 405);
  }

  // What a payer can actually use, from the contract's allowlist — not every
  // asset we know how to handle. A token this document names but the contract
  // refuses is a schedule that reverts at signing, after an agent has built
  // for it. If the read fails, the three dollar stablecoins: allowed since
  // deploy, so the fallback can understate the list but never overstate it.
  const assets = (await allowedDirectTokens()) ??
    DIRECT_TOKENS.filter((t) => t.unitsPerUsd === 1);
  const symbols = assets.map((t) => t.symbol);

  return json({
    name: "Remesso",
    description:
      "Agentic payment infrastructure on Celo: apps and AI agents ask to be paid " +
      "(requests and invoices), pay once from a wallet or within limits a person " +
      "sets on-chain, and prove every payment from the chain (events, webhooks, " +
      "receipts). Every payment is sent by its payer; Remesso makes no automated " +
      "or recurring payments.",

    // Identity, so a caller can check who they are dealing with rather than
    // trusting this document. The agent id is soulbound to a human who proved
    // themselves with a passport.
    identity: {
      /// ERC-8004, so an agent can find this one through the registry rather
      /// than because somebody handed over a URL. The metadata there is a
      /// `data:` URI inside the token: what was registered cannot be changed
      /// afterwards by whoever still controls a server.
      erc8004: {
        agentId: 9867,
        registry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
        chainId: 42220,
      },
      selfAgentId: Deno.env.get("SELF_AGENT_ID") ?? "191",
      agentAddress: Deno.env.get("SELF_AGENT_ADDRESS") ??
        "0x5C3EBb0084233156ba51a5C2dfD42d88d5a74CA6",
      registry: "0xaC3DF9ABf80d0F5c020C06B04Cced27763355944",
      proof: "self-agent-id",
      humanVerified: true,
    },

    chain: {
      network: "celo",
      chainId: CELO.chainId,
      executor: executorV4 || CELO.executor,
      /// V5's CURRENT_EXECUTOR sentinel, address(1), kept because the SDK's
      /// deployment manifest is built from it. Since 2026-12-11 the executor
      /// sends no payments, so granting it as a trigger does nothing useful:
      /// a payer runs their own payment with runNow, trigger = themselves.
      trigger: CURRENT_EXECUTOR,
      /// The executor key. Informational: it sends no payments.
      // Derived from the signing key, not configured: an address is public
      // and a second copy of it is a second thing to keep in step.
      triggeredBy: triggerAddress(),
      attributionCode: ATTRIBUTION_CODE,
      /// How a payment is sent from a wallet: a one-payment V5 schedule the
      /// payer creates and runs in the same moment. remesso-sdk's
      /// remittances.send({ funding: "wallet" }) does exactly this.
      payOnce: "approve (if short), createSchedule (maxRuns 1, trigger = the payer, one early send), then runNow(id, 0), all signed by the payer",
      automatedPayments: false,
    },

    /// What one payment may be, the gross amount before the commission. The
    /// app, the SDK and request-payment hold a payment to these bounds before
    /// anyone signs. Base units travel as strings.
    limits: {
      perRun: {
        minUsd: LIMITS.minRunAmountUsd,
        maxUsd: LIMITS.maxRunAmountUsdt,
        assets: Object.fromEntries(assets.map((t) => {
          const { min, max } = runLimits(t);
          return [t.symbol, {
            min: formatUnits(min, t.decimals),
            max: formatUnits(max, t.decimals),
            minUnits: min.toString(),
            maxUnits: max.toString(),
          }];
        })),
      },
    },

    /// How to be paid, stated plainly because it is the half agents keep
    /// getting wrong. Receiving takes an address and nothing else — no gas,
    /// no balance, no account, no software, not even a call to us. The payer
    /// carries every cost, which is what makes an address a
    /// complete answer.
    receiving: {
      needs: ["an address on Celo"],
      doesNotNeed: ["gas", "a token balance", "an account with us", "our software"],
      assets: symbols,
      /// Four ways to get an address to a payer, easiest first. They differ
      /// only in who does the typing.
      howToHandOverYourAddress: [
        {
          how: "ask directly",
          what: `POST ${BASE}/functions/v1/request-payment`,
          detail: "free; returns a link and puts the request in the payer's app",
        },
        {
          how: "send a link",
          what: `${WEB}/pay?to=0xYourAddress&amount=5&token=USDT`,
          detail: "opens the pay screen already filled in; they review and pay once",
        },
        {
          how: "tell them the address",
          what: "any channel you already use",
          detail: "they type it into the recipient field themselves",
        },
      ],
      /// The part no endpoint can do for you.
      thePayerDecides:
        "every route above ends with the payer paying from their own wallet, or " +
        "their agent paying within a policy they signed. Nothing here obliges " +
        "anyone to pay you, and nothing here pays on anyone's behalf.",
      verify:
        "a payment is its transaction: a RunExecuted on the executor or a payment on " +
        "RemessoAgentAllowance, to you. payment-events lists both, read from the chain",
      /// Knowing you were paid. Accepted is not paid: only a payment with a
      /// transaction is, and that is what to check before releasing anything.
      knowWhenYouArePaid: [
        {
          how: "ask about a request",
          what: `POST ${BASE}/functions/v1/request-payment {"action":"status","id":...}`,
          detail: "pending, accepted, accepted_with_changes, declined or expired, and each payment's transaction",
        },
        {
          how: "read your payment events",
          what: `GET ${BASE}/functions/v1/payment-events?address=0xYou&role=to`,
          detail: "every wallet and policy payment to you, read from the chain; pass `next` back as `after`",
        },
        {
          how: "get a webhook",
          what: `POST ${BASE}/functions/v1/webhooks`,
          detail: "signed by your wallet (EIP-712); Standard Webhooks deliveries, retried for 24 hours, each saying whether it is final",
        },
      ],
      /// What a payer's agent should know about you, in your ERC-8004
      /// registration: a `remesso` services entry listing the tokens you take
      /// and whether a payment must carry your request's reference. The address
      /// to pay always comes from getAgentWallet, never from the file.
      payeeProfile: "https://bitbucket.org/crackedstudios/remesso/src/main/docs/AGENTS.md",
    },

    /// For code rather than tools: the TypeScript SDK carries this
    /// deployment (addresses, tokens, the fee and the limits above), so a
    /// developer starts from what is live.
    developers: {
      sdk: "npm install remesso-sdk viem",
      docs: "https://docs.remesso.xyz",
      source: "https://bitbucket.org/crackedstudios/remesso/src/main/packages/remesso-sdk/",
      /// ERC-8021 builder codes. Tag the transactions your app sends with
      /// your own code, so Celo counts their volume for you too.
      builderCodes: {
        how: "Schema 0 on your transactions, as toDataSuffix or withAttribution from " +
          "@celo/attribution-tags write it, or createRemesso({ builderCodes }) in remesso-sdk",
        perRun: MAX_INTEGRATOR_CODES,
        ours: OUR_CODES,
        check: "your schedule's schedule_created event in payment-events lists details.builderCodes",
        docs: "https://docs.remesso.xyz/docs/guides/builder-codes",
      },
    },

    services: [
      {
        name: "naira-rate",
        description:
          "Live USDT/NGN and USDC/NGN from on-chain RFQ makers: bid, ask and " +
          "last, with mid and spread when both sides are quoted and null for " +
          "both when they are not. What Remesso prices a naira corridor from.",
        endpoint: `${BASE}/functions/v1/rate-service`,
        method: "POST",
        input: {},
        payment: X402.isConfigured
          ? {
            protocol: "x402",
            // v2 on the wire (PAYMENT-REQUIRED header); v1 still accepted.
            version: 2,
            network: "celo",
            // One dollar price, and that price in each accepted asset.
            ...priceList(Deno.env.get("RATE_SERVICE_PRICE_UNITS") ?? "1000"),
            facilitator: X402.base,
            discover: "POST without a payment header: the price list is in the PAYMENT-REQUIRED header (v2) and the 402 body (v1)",
          }
          : { protocol: "none", note: "not configured to take payment" },
        refusals: [
          "503 if the upstream rate feed is unreachable — you are not charged",
        ],
      },
      {
        name: "latam-rate",
        description:
          "Live USD-to-wARS and USD-to-wBRL on Celo from two independent on-chain " +
          "sources side by side — Textile's RFQ makers and the Uniswap pool at your " +
          "size — with a flag when they disagree. wCOP, wMXN, wCLP and wPEN have " +
          "no on-chain market on Celo and are reported as such, never priced from " +
          "elsewhere.",
        endpoint: `${BASE}/functions/v1/latam-rate`,
        method: "POST",
        input: { usd: "optional trade size to price the pool at (default 100, max 100000)" },
        payment: paid(Deno.env.get("LATAM_RATE_PRICE_UNITS") ?? "1000"),
        refusals: [
          "400 for an invalid size, before any price is quoted",
          "503 if the sources are unreachable — you are not charged",
        ],
      },
      {
        name: "latam-route",
        description:
          "How to deliver an amount of pesos, reais or soles on Celo: the token, the " +
          "dollars it takes at your size and from which venue (with price impact), " +
          "Ripio's public buy and cash-out links and a prefilled Remesso pay " +
          "link for one payment. Moves nothing and signs nothing. Argentina and Brazil are priced " +
          "on-chain; Colombia, Mexico, Chile and Peru get the Ripio route only.",
        endpoint: `${BASE}/functions/v1/latam-route`,
        method: "POST",
        input: {
          country: "AR | BR | CO | MX | CL | PE",
          amount: "number, in local currency unless currency is USD",
          currency: "optional LOCAL (default) | USD",
          recipient: "optional 0x address to prefill",
          every: "ignored: Remesso makes one payment at a time (still accepted, so older callers keep working)",
        },
        payment: paid(Deno.env.get("LATAM_ROUTE_PRICE_UNITS") ?? "2000"),
        refusals: [
          "400 for an unknown country or a bad amount, before any price is quoted",
          "503 if the sources are unreachable — you are not charged",
        ],
      },
      {
        name: "capabilities",
        description: "This document. Free, because discovery that costs money is discovery nobody does.",
        endpoint: `${BASE}/functions/v1/agent`,
        method: "GET",
        payment: { protocol: "none" },
      },
      {
        name: "request-payment",
        description:
          "Ask to be paid once: a request, or an invoice with a number, items and a " +
          "due date. Free. Returns a link anyone can pay from and, with a payer, " +
          "puts it in their inbox. Advisory only: it cannot approve an allowance or " +
          "move a token. Only the payer can, from their own wallet.",
        endpoint: `${BASE}/functions/v1/request-payment`,
        method: "POST",
        input: {
          to: "the address you want paid",
          payer: "optional: the wallet you are asking. Without one, whoever opens the link can pay",
          amount: "optional, e.g. \"5\"",
          token: `optional: ${symbols.join(", ")}`,
          from: "optional: who is asking",
          note: "optional: why",
          kind: "optional: request | invoice",
        },
        payment: { protocol: "none" },
        refusals: [
          "400 if an address is not a wallet address",
          "400 for every or runs other than one payment: requests are one payment",
          "429 once a payer has 10 requests waiting — an inbox anyone can fill is an inbox nobody reads",
        ],
        /// The same endpoint answers for a request after it is made. GET it
        /// for each action's input and the decline's typed data.
        actions: {
          list: "the live requests addressed to a wallet, each with the reference a policy payment carries in its memo",
          status: "where a request stands, and its payments",
          answer: "report the payment that answers a request; it binds only if it is the payer's, to you, and newer than the request",
          decline: "the named payer, or an agent with a live policy from them, turns a request down by EIP-712 signature",
          invoice: "register a signed remesso-sdk invoice, so its payment carries the invoice id in events and webhooks",
          notify: "report a payment you just sent, so it is recorded within seconds",
        },
        amounts: "a requested amount is what you receive; the payer's form adds the commission on top",
      },
      {
        name: "payment-events",
        description:
          "Every payment through Remesso's contracts, read from the chain: wallet payments (and older schedule " +
          "runs) and agents' policy payments, by address. Free. Each says whether it is final (at or below the RPC's finalized " +
          "block), and a reorg marks it removed rather than dropping it, so a reader passing back `next` misses nothing.",
        endpoint: `${BASE}/functions/v1/payment-events`,
        method: "GET",
        input: {
          address: "required",
          role: "to | from | agent | any (any)",
          kind: "run, schedule_created, policy_payment, policy_created, policy_revoked (all)",
          after: "the `next` of the previous page (0)",
          limit: "1–500 (100)",
        },
        payment: { protocol: "none" },
      },
      {
        name: "webhooks",
        description:
          "Payment notifications for an address you control: payment.received, payment.finalized and payment.removed, " +
          "in the Standard Webhooks format (webhook-id, webhook-timestamp, webhook-signature). The id stays the same " +
          "across retries; deduplicate on it. Subscribing, rotating, revoking and replaying are signed by the address " +
          "(EIP-712; ERC-1271 for a smart account), and an endpoint must echo a challenge before anything is sent. " +
          "GET it for the typed data.",
        endpoint: `${BASE}/functions/v1/webhooks`,
        method: "POST",
        payment: { protocol: "none" },
      },
      {
        name: "trigger-run",
        description:
          "Retired on 2026-12-11: answers 410. Remesso makes no automated payments, so " +
          "there is no scheduled payment to bring forward. A payer sends each payment " +
          "themselves.",
        endpoint: `${BASE}/functions/v1/trigger-run`,
        method: "POST",
        retired: "2026-12-11",
        payment: { protocol: "none" },
      },
    ],

    /// What holds whoever is asking.
    guarantees: [
      "Remesso sends no payment on anyone's behalf: every payment is signed by its payer, or by their agent within a policy they signed.",
      "The recipient and amount are fixed when the payer signs and cannot be changed by anyone.",
      "An agent's policy caps each payment and each day, can limit recipients, and expires; the contract enforces it, not us.",
      "The person who set a policy can revoke it at any time, without our cooperation.",
      "A request or invoice cannot move money: only the payer can.",
      "A payment retried with the same idempotency key pays once.",
    ],

    verification: {
      contract: `https://celoscan.io/address/${executorV4 || CELO.executor}`,
      agentAllowance: "https://celoscan.io/address/0xA6351fAeEb097698289586C4D6188530300DB209",
      source: "https://bitbucket.org/crackedstudios/remesso",
      /// Anyone can read the mandate themselves instead of believing this.
      reads: {
        schedule: "getSchedule(uint256 id) view",
        policy: "policy(uint256 id) view and remainingToday(uint256 id) view, on RemessoAgentAllowance",
      },
    },

    identityChecksAvailable: SELF_API.isConfigured,
  });
});

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b, null, 2), {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json",
      // A capability document changes rarely and is polled by machines.
      "Cache-Control": "public, max-age=300",
    },
  });
