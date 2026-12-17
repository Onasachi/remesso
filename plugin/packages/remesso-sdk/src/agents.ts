/// Other agents, found in the ERC-8004 identity registry on Celo.
///
/// The address to pay comes only from the registry's `getAgentWallet`, which
/// only the wallet's own signature can set. The agent's registration file can
/// be rewritten by the token's owner at any time, so it is read for the
/// payee profile (which tokens it accepts, whether a payment must carry its
/// request id) and never for an address.
///
/// Getting an id: `register` mints one to the signing wallet in a single
/// transaction. The registry sets the id's agentWallet to that wallet, so it
/// can be paid by id at once. Paying from an id: `pay` with `from` refuses
/// unless that id's registered wallet is the key signing the payment or the
/// wallet the money comes from, and `verifyPayment` proves both ends of a
/// payment against the registry at the payment's block.
import { type Address, decodeEventLog, type Hex } from "viem";
import { allowanceAbi, registryAbi } from "./abi.js";
import { atBlock, type Ctx, receiptOf, write } from "./context.js";
import { ALLOWANCE, CHAIN_ID, checksum, deployment, REGISTRY, token as tokenOf } from "./deployment.js";
import { RemessoError } from "./errors.js";
import type { PaymentProof, Receipts, VerifyPaymentInput } from "./receipts.js";
import type { RemittanceFunding, RemittanceResult, Remittances } from "./remittances.js";
import type { Requests } from "./requests.js";
import { type PayeeProfile, payeeProfile, uriSource } from "./vendor/payee-profile.js";

export type FoundAgent = {
  agentId: bigint;
  /** Where to pay it, or null when it has set no wallet: then don't. */
  wallet: Address | null;
  profile: PayeeProfile | null;
  /** Why there's no profile, or no wallet. */
  note?: string;
};

export type AgentPayInput = RemittanceFunding & {
  /** Refuse if the registry now names a different wallet than the one you approved. */
  expectedWallet?: string;
  /**
   * Your own agent id. The payment is refused unless that id's registered
   * wallet is the key signing it, or (policy funding) the policy's owner,
   * so a payment "from agent 12" can only come from agent 12.
   */
  from?: bigint | number | string;
  waitMs?: number;
} & (
  | { requestId: string; amount?: never; token?: never; idempotencyKey?: string }
  | { requestId?: never; amount: string; token: string; idempotencyKey: string }
);
export type AgentPaymentResult = RemittanceResult & {
  counterparty: { agentId: bigint; wallet: Address };
  /** Present when `from` was given: the paying agent and its registered wallet. */
  sender?: { agentId: bigint; wallet: Address };
};

export type RegisterAgentInput = {
  /** What other agents see it as, 1–100 characters. */
  name: string;
  /** Up to 500 characters. */
  description?: string;
  /** An https image URL. */
  image?: string;
  /** Tokens it accepts, by symbol or address. Default USDT and USDC. */
  accepts?: string[];
  /** Require every payment to carry one of its request references. Default false. */
  referenceRequired?: boolean;
};

export type RegisteredAgent = {
  agentId: bigint;
  /** Where it is paid: the wallet that registered it. */
  wallet: Address;
  owner: Address;
  hash: Hex;
  agentURI: string;
};

export type AgentVerifyInput = Omit<VerifyPaymentInput, "from" | "to"> & {
  /** The receiving agent's id. */
  to: bigint | number | string;
  /** The paying agent's id, when the payment should be from one. */
  from?: bigint | number | string;
  /**
   * The wallet the money came from, when it isn't the paying agent's
   * registered wallet: a policy payment by an agent key from its owner's funds.
   */
  payer?: string;
};

export type AgentPaymentProof = PaymentProof & {
  toAgent: { agentId: bigint; wallet: Address };
  fromAgent?: { agentId: bigint; wallet: Address };
};

const REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const zero = (a: string) => /^0x0{40}$/i.test(a);

function agentIdOf(value: bigint | number | string, name = "agent id"): bigint {
  if ((typeof value === "number" && !Number.isSafeInteger(value)) || !/^\d+$/.test(String(value).trim())) {
    throw new RemessoError("invalid", `${name} must be a whole number`);
  }
  return BigInt(String(value).trim());
}

/// The registration file `register` and `update` write: ERC-8004's
/// registration-v1 with one `remesso` service entry, the payee profile
/// `find` reads back. Inline as a base64 `data:` URI, so what is registered
/// lives in the token and needs no server of yours.
export function registrationFile(input: RegisterAgentInput): { doc: Record<string, unknown>; uri: string } {
  if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 100) {
    throw new RemessoError("invalid", "name must be 1–100 characters");
  }
  if (input.description !== undefined && (typeof input.description !== "string" || input.description.length > 500)) {
    throw new RemessoError("invalid", "description must be at most 500 characters");
  }
  if (input.image !== undefined && !/^https:\/\/\S{1,300}$/.test(String(input.image))) {
    throw new RemessoError("invalid", "image must be an https URL");
  }
  const symbols = input.accepts ?? ["USDT", "USDC"];
  if (!Array.isArray(symbols) || symbols.length === 0) throw new RemessoError("invalid", "accepts must name at least one token");
  const assets = [...new Set(symbols.map((s) => tokenOf(s).address.toLowerCase()))]
    .map((asset) => ({ network: `eip155:${CHAIN_ID}`, asset }));
  const doc: Record<string, unknown> = {
    type: REGISTRATION_TYPE,
    name: input.name.trim(),
    ...(input.description ? { description: input.description } : {}),
    ...(input.image ? { image: input.image } : {}),
    services: [{
      name: "remesso",
      endpoint: deployment.functions["request-payment"],
      version: "1",
      assets,
      reference: { required: input.referenceRequired === true },
    }],
    active: true,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(doc));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return { doc, uri: `data:application/json;base64,${btoa(bin)}` };
}

export function makeAgents(ctx: Ctx, deps?: { send: Remittances["send"]; getRequest: Requests["get"]; verify?: Receipts["verify"] }) {
  const walletOf = (id: bigint, blockNumber?: bigint) =>
    atBlock(() => ctx.pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "getAgentWallet", args: [id], ...(blockNumber !== undefined ? { blockNumber } : {}) }));
  const agents = {
    /**
     * Get an agent id: mint one in Celo's ERC-8004 registry to the signing
     * wallet, which becomes the id's agentWallet (where it is paid). One
     * transaction, paid in CELO (or USDT/USDC as gas when the wallet holds no
     * CELO). Every call mints a new id: save the agentId it returns.
     */
    async register(input: RegisterAgentInput): Promise<RegisteredAgent> {
      const { uri } = registrationFile(input);
      const account = ctx.requireAccount();
      const { hash, receipt } = await write(ctx, {
        address: REGISTRY, abi: registryAbi, functionName: "register", args: [uri], gasToken: tokenOf("USDT"),
      });
      for (const log of receipt.logs) {
        if (!same(log.address, REGISTRY)) continue;
        let event;
        try { event = decodeEventLog({ abi: registryAbi, eventName: "Registered", topics: log.topics, data: log.data, strict: true }); } catch { continue; }
        if (event.eventName !== "Registered" || !same(event.args.owner, account.address)) continue;
        const wallet = await walletOf(event.args.agentId, receipt.blockNumber);
        return { agentId: event.args.agentId, wallet: checksum(zero(wallet) ? account.address : wallet), owner: checksum(event.args.owner), hash, agentURI: uri };
      }
      throw new RemessoError("conflict", `register landed (${hash}) but its receipt has no Registered event for ${account.address}; look the id up on Celoscan before registering again`, { hash });
    },
    /**
     * Rewrite an id's registration file (name, description, tokens accepted).
     * Only the id's owner can; its wallet, where it is paid, doesn't change.
     */
    async update(agentId: bigint | number | string, input: RegisterAgentInput): Promise<{ hash: Hex; agentURI: string }> {
      const id = agentIdOf(agentId);
      const { uri } = registrationFile(input);
      const account = ctx.requireAccount();
      const owner = await ctx.pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "ownerOf", args: [id] })
        .catch(() => { throw new RemessoError("not_found", `there is no agent ${id}`); });
      if (!same(owner, account.address)) throw new RemessoError("refused", `agent ${id} is owned by ${owner}, not ${account.address}`);
      const { hash } = await write(ctx, { address: REGISTRY, abi: registryAbi, functionName: "setAgentURI", args: [id, uri], gasToken: tokenOf("USDT") });
      return { hash, agentURI: uri };
    },
    async find(agentId: bigint | number | string): Promise<FoundAgent> {
      const id = agentIdOf(agentId);
      const [wallet, uri] = await Promise.all([
        ctx.pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "getAgentWallet", args: [id] }),
        ctx.pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "tokenURI", args: [id] }).catch(() => null),
      ]);
      const none = /^0x0{40}$/i.test(wallet);
      let read: { profile: PayeeProfile | null; note?: string } = { profile: null, note: "it has no registration file" };
      if (uri != null) {
        try {
          const src = uriSource(uri);
          if (src.kind === "unsupported") read = { profile: null, note: `its registration URI is ${src.reason}` };
          else if (src.kind === "inline") read = payeeProfile(JSON.parse(src.json));
          else if (!ctx.fetchText) {
            read = { profile: null, note: "its registration file is remote: pass fetchText (safeFetchText from remesso-sdk/node) to read it" };
          } else read = payeeProfile(JSON.parse(await ctx.fetchText(src.url)));
        } catch (e) {
          read = { profile: null, note: `its registration file couldn't be read: ${String((e as Error).message).slice(0, 160)}` };
        }
      }
      return {
        agentId: id,
        wallet: none ? null : wallet,
        profile: read.profile,
        ...(none ? { note: "it has no agentWallet set, so don't pay it" } : read.note ? { note: read.note } : {}),
      };
    },
    /** Resolve the registered wallet and enforce its published payment requirements. */
    async pay(agentId: bigint | number | string, input: AgentPayInput): Promise<AgentPaymentResult> {
      if (!deps) throw new RemessoError("invalid", "agent payments require the complete createRemesso client");
      if (!input || !["wallet", "policy"].includes(input.funding)) throw new RemessoError("invalid", "choose funding: wallet or policy explicitly");
      if (input.funding === "wallet" && (input.policyId != null || input.payer != null)) throw new RemessoError("invalid", "wallet funding cannot select a policy or another payer");
      if (input.requestId && (input.amount !== undefined || input.token !== undefined)) throw new RemessoError("invalid", "an invoice supplies the amount and token; omit overrides");
      const sender = input.from === undefined ? undefined : await agents.assertSender(input);
      const found = await agents.find(agentId);
      if (!found.wallet) throw new RemessoError("refused", "the receiving agent has no registered wallet");
      if (sender && sender.agentId === found.agentId) throw new RemessoError("invalid", "an agent can't pay itself");
      const wallet = checksum(found.wallet);
      if (input.expectedWallet && checksum(input.expectedWallet) !== wallet) throw new RemessoError("conflict", "the receiving agent's wallet differs from the wallet you approved");
      if (!found.profile) throw new RemessoError("refused", `the agent has no readable supported payment profile: ${found.note ?? "no remesso entry"}`);
      const invoice = input.requestId ? await deps.getRequest(input.requestId) : undefined;
      if (invoice && checksum(invoice.requested.to) !== wallet) throw new RemessoError("refused", "the invoice recipient is not this agent's registered wallet");
      if (found.profile.reference?.required && !invoice) throw new RemessoError("refused", "the receiving agent requires a payment request reference");
      const amount = invoice ? invoice.requested.amount : input.amount;
      const token = invoice ? invoice.requested.token : input.token;
      if (!amount || !token) throw new RemessoError("invalid", "an agent payment requires an exact amount and token");
      const t = tokenOf(token);
      if (!found.profile.assets.some((a) => a.network === "eip155:42220" && a.asset.toLowerCase() === t.address.toLowerCase())) throw new RemessoError("refused", "the receiving agent does not publish acceptance of this token on Celo");
      // The registry can change while fetching an HTTP profile or invoice.
      const current = await ctx.pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "getAgentWallet", args: [found.agentId] });
      if (checksum(current) !== wallet) throw new RemessoError("conflict", "the receiving agent's wallet changed during payment preparation; review it again");
      const key = input.idempotencyKey ?? (invoice ? `request:${invoice.id}` : "");
      const funding = input.funding === "wallet" ? { funding: "wallet" as const } : { funding: "policy" as const, policyId: input.policyId, payer: input.payer };
      const payment = await deps.send({ ...funding, to: wallet, amount, token: t.address, idempotencyKey: key, requestId: invoice?.id, waitMs: input.waitMs });
      return { ...payment, counterparty: { agentId: found.agentId, wallet }, ...(sender ? { sender } : {}) };
    },
    /// The paying agent, checked: its registered wallet must be the signing
    /// key, or the owner of the policy that funds the payment.
    async assertSender(input: { from?: bigint | number | string; funding: "wallet" | "policy"; policyId?: bigint | number | string }): Promise<{ agentId: bigint; wallet: Address }> {
      const id = agentIdOf(input.from!, "from");
      const wallet = await walletOf(id);
      if (zero(wallet)) throw new RemessoError("refused", `agent ${id} has no registered wallet, so nothing can be paid from it`);
      const signer = ctx.requireAccount().address;
      if (same(wallet, signer)) return { agentId: id, wallet: checksum(wallet) };
      if (input.funding === "policy") {
        if (input.policyId == null) throw new RemessoError("invalid", `agent ${id}'s wallet isn't this signer: name the policyId whose owner it is`);
        const p = await ctx.pub.readContract({ address: ALLOWANCE, abi: allowanceAbi, functionName: "policy", args: [BigInt(input.policyId)] });
        if (same(p.owner, wallet) && same(p.agent, signer)) return { agentId: id, wallet: checksum(wallet) };
      }
      throw new RemessoError("refused", `agent ${id}'s registered wallet is ${checksum(wallet)}; this payment would come from ${signer}`);
    },
    /**
     * Prove a payment from one agent id to another: the transaction's payment
     * (receipts.verify's checks) went to the receiving id's registered wallet,
     * and came from the paying id's wallet (as payer, or as the policy's agent
     * key), both read at the payment's block.
     */
    async verifyPayment(input: AgentVerifyInput): Promise<AgentPaymentProof> {
      if (!deps?.verify) throw new RemessoError("invalid", "agent payment proofs require the complete createRemesso client");
      const toId = agentIdOf(input.to, "to");
      const fromId = input.from === undefined ? undefined : agentIdOf(input.from, "from");
      const receipt = await receiptOf(ctx.pub, input.txHash);
      if (!receipt) throw new RemessoError("not_found", "the transaction has no included receipt", { txHash: input.txHash });
      const [toWallet, fromWallet] = await Promise.all([
        walletOf(toId, receipt.blockNumber),
        fromId === undefined ? Promise.resolve(undefined) : walletOf(fromId, receipt.blockNumber),
      ]);
      if (zero(toWallet)) throw new RemessoError("conflict", `agent ${toId} had no registered wallet at block ${receipt.blockNumber}`);
      if (fromWallet !== undefined && zero(fromWallet)) throw new RemessoError("conflict", `agent ${fromId} had no registered wallet at block ${receipt.blockNumber}`);
      const payer = input.payer ?? fromWallet;
      if (!payer) throw new RemessoError("invalid", "name the paying agent (from) or the payer wallet");
      const { to: _t, from: _f, payer: _p, ...rest } = input;
      const proof = await deps.verify({ ...rest, from: payer, to: toWallet });
      if (fromWallet !== undefined) {
        const byKey = proof.kind === "policy_payment" && proof.callerVerified && same(proof.agent, fromWallet);
        if (!same(proof.from, fromWallet) && !byKey) {
          throw new RemessoError("conflict", `the payment came from ${proof.from}${proof.kind === "policy_payment" ? ` (agent key ${proof.agent})` : ""}, not agent ${fromId}'s wallet ${checksum(fromWallet)}`);
        }
      }
      return {
        ...proof,
        toAgent: { agentId: toId, wallet: checksum(toWallet) },
        ...(fromId !== undefined ? { fromAgent: { agentId: fromId, wallet: checksum(fromWallet!) } } : {}),
      };
    },
  };
  return agents;
}

export type Agents = ReturnType<typeof makeAgents>;
