/// Reviews of agents, backed by payments: ERC-8004's reputation registry on
/// Celo, where each Remesso review names the payment it is about.
///
/// The registry takes feedback from anyone, so it can't keep out a review
/// from someone who never paid. What a review written here carries is the
/// payment's transaction hash, in the registry's own `tag2` field (on-chain,
/// readable without logs), under `tag1` "remesso-paid". Reading counts a
/// review only when that transaction is a payment through Remesso's
/// contracts, from the reviewer (as payer, or as the paying policy's agent
/// key), to the reviewed agent's registered wallet at that block. One payment
/// backs one review.
import { type Address, decodeEventLog, type Hex, keccak256, toBytes } from "viem";
import { allowanceAbi, executorAbi, registryAbi, reputationAbi } from "./abi.js";
import { atBlock, type Ctx, receiptOf, write } from "./context.js";
import { ALLOWANCE, CHAIN_ID, checksum, EXECUTOR, REGISTRY, REPUTATION, token as tokenOf } from "./deployment.js";
import { RemessoError } from "./errors.js";

export const PAID_TAG = "remesso-paid";

export type GiveReviewInput = {
  /** The payment this review is about: a payment you made to this agent through Remesso. */
  txHash: Hex;
  /** 0–100. */
  score: number;
  /** Optional, up to 500 characters. Stored in the feedback file the registry event carries. */
  comment?: string;
  /** Optional: the endpoint or service the payment was for. */
  endpoint?: string;
};

export type PaidReview = {
  client: Address;
  index: bigint;
  score: number;
  txHash: Hex | null;
  revoked: boolean;
  /** The payment that backs it, or null when it doesn't check out. */
  payment: { kind: "run" | "policy_payment"; token: Address; amount: bigint; blockNumber: bigint } | null;
  /** Why it isn't counted, when it isn't. */
  note?: string;
};

export type ReputationSummary = {
  agentId: bigint;
  /** Reviews backed by a payment that checks out, one per payment. */
  paid: PaidReview[];
  /** Remesso-tagged reviews that don't check out. Not counted. */
  unbacked: PaidReview[];
  count: number;
  /** Average score of the paid reviews, or null with none. */
  average: number | null;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isHash = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

export function makeReputation(ctx: Ctx) {
  /// Is `txHash` a Remesso payment from `client` to `agentId`'s wallet?
  async function backing(agentId: bigint, client: Address, txHash: Hex): Promise<NonNullable<PaidReview["payment"]> | string> {
    const receipt = await receiptOf(ctx.pub, txHash).catch(() => null);
    if (!receipt) return "its payment has no receipt";
    if (receipt.status !== "success") return "its payment reverted";
    const wallet = await atBlock(() => ctx.pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "getAgentWallet", args: [agentId], blockNumber: receipt.blockNumber }));
    if (/^0x0{40}$/i.test(wallet)) return "the agent had no wallet when it was paid";
    for (const log of receipt.logs) {
      if (log.removed) continue;
      if (same(log.address, EXECUTOR)) {
        let e;
        try { e = decodeEventLog({ abi: executorAbi, eventName: "RunExecuted", topics: log.topics, data: log.data, strict: true }); } catch { continue; }
        if (e.eventName !== "RunExecuted" || !same(e.args.destination, wallet) || !same(e.args.sender, client)) continue;
        const s = await atBlock(() => ctx.pub.readContract({ address: EXECUTOR, abi: executorAbi, functionName: "getSchedule", args: [e.args.id], blockNumber: receipt.blockNumber }));
        return { kind: "run", token: checksum(s.payoutType === 2 ? s.token : s.tokenOut), amount: e.args.amountOut, blockNumber: receipt.blockNumber };
      }
      if (same(log.address, ALLOWANCE)) {
        let e;
        try { e = decodeEventLog({ abi: allowanceAbi, eventName: "Paid", topics: log.topics, data: log.data, strict: true }); } catch { continue; }
        if (e.eventName !== "Paid" || !same(e.args.to, wallet)) continue;
        const p = await atBlock(() => ctx.pub.readContract({ address: ALLOWANCE, abi: allowanceAbi, functionName: "policy", args: [e.args.id], blockNumber: receipt.blockNumber }));
        if (!same(p.owner, client) && !same(p.agent, client)) continue;
        return { kind: "policy_payment", token: checksum(p.token), amount: e.args.amount, blockNumber: receipt.blockNumber };
      }
    }
    return "its transaction holds no Remesso payment from the reviewer to this agent";
  }

  return {
    /**
     * Review an agent you paid. Checks first that `txHash` is your payment to
     * it, then writes the review to the registry with the payment's hash, so
     * anyone can check it. One transaction from your wallet.
     */
    async review(agentId: bigint | number | string, input: GiveReviewInput): Promise<{ hash: Hex; index: bigint | null }> {
      const id = BigInt(agentId);
      if (!input || !isHash(input.txHash)) throw new RemessoError("invalid", "txHash must be the payment's 32-byte transaction hash");
      if (!Number.isInteger(input.score) || input.score < 0 || input.score > 100) throw new RemessoError("invalid", "score must be a whole number from 0 to 100");
      if (input.comment !== undefined && (typeof input.comment !== "string" || input.comment.length > 500)) throw new RemessoError("invalid", "comment must be at most 500 characters");
      if (input.endpoint !== undefined && (typeof input.endpoint !== "string" || input.endpoint.length > 200)) throw new RemessoError("invalid", "endpoint must be at most 200 characters");
      const me = ctx.requireAccount().address;
      const backed = await backing(id, me, input.txHash);
      if (typeof backed === "string" || !backed) throw new RemessoError("refused", `that payment can't back a review of agent ${id}: ${backed ?? "no payment"}`);
      const existing = await ctx.pub.readContract({ address: REPUTATION, abi: reputationAbi, functionName: "readAllFeedback", args: [id, [me], PAID_TAG, input.txHash, false] });
      if (existing[0].length > 0) throw new RemessoError("conflict", "you've already reviewed this payment");
      const file = {
        agentRegistry: `eip155:${CHAIN_ID}:${REGISTRY}`,
        agentId: Number(id),
        clientAddress: `eip155:${CHAIN_ID}:${me}`,
        createdAt: new Date().toISOString(),
        value: input.score,
        valueDecimals: 0,
        tag1: PAID_TAG,
        tag2: input.txHash,
        ...(input.endpoint ? { endpoint: input.endpoint } : {}),
        ...(input.comment ? { comment: input.comment } : {}),
        proofOfPayment: { chainId: String(CHAIN_ID), txHash: input.txHash, fromAddress: me, token: backed.token, amount: backed.amount.toString() },
      };
      const json = JSON.stringify(file);
      const bytes = new TextEncoder().encode(json);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      const uri = `data:application/json;base64,${btoa(bin)}`;
      const { hash, receipt } = await write(ctx, {
        address: REPUTATION, abi: reputationAbi, functionName: "giveFeedback",
        args: [id, BigInt(input.score), 0, PAID_TAG, input.txHash, input.endpoint ?? "", uri, keccak256(toBytes(json))],
        gasToken: tokenOf("USDT"),
      });
      let index: bigint | null = null;
      for (const log of receipt.logs) {
        if (!same(log.address, REPUTATION)) continue;
        try {
          const e = decodeEventLog({ abi: reputationAbi, eventName: "NewFeedback", topics: log.topics, data: log.data, strict: false });
          if (e.eventName === "NewFeedback") index = e.args.feedbackIndex ?? null;
        } catch { /* not ours */ }
      }
      return { hash, index };
    },

    /**
     * An agent's Remesso reviews, each checked against its payment on-chain.
     * Only reviews backed by a real payment from the reviewer to the agent
     * are counted, one per payment. Revoked reviews are left out.
     */
    async of(agentId: bigint | number | string): Promise<ReputationSummary> {
      const id = BigInt(agentId);
      const [clients, indexes, values, decimals, , tag2s, revoked] = await ctx.pub.readContract({
        address: REPUTATION, abi: reputationAbi, functionName: "readAllFeedback", args: [id, [], PAID_TAG, "", false],
      });
      const paid: PaidReview[] = [];
      const unbacked: PaidReview[] = [];
      const used = new Set<string>();
      for (let i = 0; i < clients.length; i++) {
        if (revoked[i]) continue;
        const score = Number(values[i]) / 10 ** Number(decimals[i]);
        const txHash = isHash(tag2s[i]) ? tag2s[i] as Hex : null;
        const base = { client: checksum(clients[i]), index: indexes[i], score, txHash, revoked: false };
        if (!txHash) { unbacked.push({ ...base, payment: null, note: "it names no payment" }); continue; }
        if (used.has(txHash.toLowerCase())) { unbacked.push({ ...base, payment: null, note: "its payment already backs another review" }); continue; }
        const b = await backing(id, base.client, txHash);
        if (typeof b === "string") { unbacked.push({ ...base, payment: null, note: b }); continue; }
        used.add(txHash.toLowerCase());
        paid.push({ ...base, payment: b });
      }
      const average = paid.length ? paid.reduce((s, r) => s + r.score, 0) / paid.length : null;
      return { agentId: id, paid, unbacked, count: paid.length, average };
    },
  };
}

export type Reputation = ReturnType<typeof makeReputation>;
