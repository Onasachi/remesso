/// Mirror one schedule created straight on the contract, and wake the executor.
///
/// `execute-due-runs` takes its work from `due_schedules`, which reads
/// Postgres, so a schedule another app creates (Bitdrum, an agent, the SDK)
/// can't run until it has a row. Until 2026-12-11 only `sync-schedules` made
/// that row, every five minutes, so an integrator's "pay now" landed up to
/// five minutes late (Bitdrum's schedule #12: created 11:20:50, paid 11:25:06).
///
/// Now four paths adopt, all through `adoptSchedule`:
///   - `request-payment` `answer`, when a schedule answers a request;
///   - `request-payment` `notify`, which an integrator calls after creating one;
///   - `index-events`, every minute, from the `ScheduleCreated` it records;
///   - `sync-schedules`, every five minutes, scanning by id, as the backstop.
/// The first two then wake `execute-due-runs` at once, so a payment due now is
/// sent within seconds rather than at the next tick.
///
/// None of this can move money the sender didn't sign for. A row only lets the
/// executor find the work: every value it acts on is read from the contract at
/// run time, and the contract refuses anything not due. Waking the executor
/// early runs what is due, nothing else, and its claim on each run (the unique
/// attempt) makes a second wake a no-op.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { CELO, runAmountProblem } from "./config.ts";
import { getSchedule } from "./celo.ts";
import { CNGN_RAILS_ENABLED, PAYOUT_DIRECT } from "./rails.ts";

/// `sane_interval` on the schedules table. A schedule below it is valid
/// on-chain and cannot be mirrored, so it is reported rather than dropped
/// silently — a payment nobody can explain is worse than one nobody can run.
export const MIN_INTERVAL = 300;

const PAYOUT_NAME = ["wallet", "ngn_bank", "direct"] as const;
const ZERO = "0x0000000000000000000000000000000000000000";

export type Onchain = {
  sender: string;
  interval: bigint;
  maxRuns: number;
  destination: string;
  nextRunAt: bigint;
  amountIn: bigint;
  minRateE6: bigint;
  expiresAt: bigint;
  payoutType: number;
  active: boolean;
  cancelled: boolean;
  token: string;
};

export type Adopted = {
  id: string;
  /// A row now exists that didn't before.
  adopted?: true;
  /// The app's own pending row it filled in, if it was one.
  into?: string;
  /// Already mirrored: nothing to do.
  known?: true;
  /// Read, and decided not to mirror (with the reason).
  skipped?: string;
  /// The node answered with an empty schedule: not created yet, or a node a
  /// block behind. Never recorded as a skip — see `adoptWhenSeen`.
  unseen?: true;
  error?: string;
  sender?: string;
  to?: string;
  /// When it is next due, as the contract says (unix seconds).
  nextRunAt?: string;
};

/// Remember that `id` was looked at and not adopted, and why. `sync-schedules`
/// leaves such ids alone for a day.
export async function noteSkip(db: SupabaseClient, id: bigint, reason: string) {
  await db.from("schedule_sync_skips").upsert({
    executor_address: CELO.executor.toLowerCase(),
    onchain_id: String(id),
    reason: reason.slice(0, 200),
    checked_at: new Date().toISOString(),
  });
}

/// Is schedule `id` of this executor already mirrored?
export async function isMirrored(db: SupabaseClient, id: bigint): Promise<boolean> {
  const { data, error } = await db
    .from("schedules")
    .select("id")
    .ilike("executor_address", CELO.executor)
    .eq("onchain_id", String(id))
    .limit(1);
  if (error) throw new Error(`schedules: ${error.message}`);
  return (data ?? []).length > 0;
}

/// Mirror schedule `id` of the configured executor, if it can run.
///
/// `s` is the schedule as already read, when the caller has it. Pass
/// `checkKnown: false` only when the caller has just established that it isn't
/// mirrored (`sync-schedules` reads every known id at once).
export async function adoptSchedule(
  db: SupabaseClient,
  id: bigint,
  opts: { schedule?: Onchain; checkKnown?: boolean } = {},
): Promise<Adopted> {
  const out = (r: Omit<Adopted, "id">): Adopted => ({ id: String(id), ...r });
  try {
    if (opts.checkKnown !== false && await isMirrored(db, id)) return out({ known: true });
    const s = opts.schedule ?? await getSchedule(id) as unknown as Onchain;

    // An empty answer is a schedule this node hasn't seen, not a cancelled
    // one. Recording it as "not active" would hide a real schedule from
    // `sync-schedules` for a day.
    if (s.sender.toLowerCase() === ZERO) return out({ unseen: true });

    // Only what can actually run. A cancelled or finished schedule is
    // history, and mirroring it would put a row in front of the executor
    // that it has to re-derive its way out of on every tick.
    const skip = async (reason: string) => {
      await noteSkip(db, id, reason);
      return out({ skipped: reason });
    };
    if (s.cancelled || !s.active) return await skip("not active");
    if (s.expiresAt !== 0n && s.expiresAt * 1000n < BigInt(Date.now())) return await skip("expired");
    // The same refusal execute-due-runs makes. Mirroring it would only create
    // a row that is skipped every minute from now on.
    if (!CNGN_RAILS_ENABLED && s.payoutType !== PAYOUT_DIRECT) return await skip("cngn_rails_disabled");
    if (Number(s.interval) < MIN_INTERVAL) {
      return await skip(`interval ${s.interval}s below the ${MIN_INTERVAL}s floor`);
    }
    // Too small to pay for its own gas, too large for the backend cap, or in
    // an asset we cannot scale: the cron refuses each of these, so a mirrored
    // row would only collect a failed run every backoff period.
    const problem = runAmountProblem(s.token, s.amountIn);
    if (problem) return await skip(problem);

    const wallet = s.sender.toLowerCase();
    const nextRunAt = String(s.nextRunAt);

    // The sender may be a wallet and nothing else. `auth_user_id` stays null
    // until somebody opens the app holding it, at which point `claim_sender`
    // adopts this row rather than making a second one.
    let senderId: string | undefined;
    const { data: existing } = await db
      .from("senders")
      .select("id")
      .eq("wallet_address", wallet)
      .maybeSingle();
    senderId = existing?.id;
    if (!senderId) {
      const { data: made, error: e1 } = await db
        .from("senders")
        .insert({ wallet_address: wallet })
        .select("id")
        .single();
      if (e1) {
        // Another path adopting a schedule of the same new sender at the same
        // moment: its row is as good as ours.
        const { data: again } = await db.from("senders").select("id").eq("wallet_address", wallet).maybeSingle();
        if (!again) throw new Error(`sender: ${e1.message}`);
        senderId = again.id;
      } else {
        senderId = made.id;
      }
    }

    // The app's own row, if the sender made this schedule in the app and its
    // confirm call never arrived (a phone dropping the request after the
    // signature: seen in MiniPay 2026-11-11). It has the names the sender
    // typed, so fill it in from the chain rather than making a second row
    // called "Created on-chain" and leaving it stuck at pending. It must be
    // this sender's, unconfirmed, and match the chain's terms exactly; the
    // values written are the chain's, never the row's.
    const { data: pending } = await db
      .from("schedules")
      .select("id, token_address, recipients!inner(wallet_address)")
      .eq("sender_id", senderId)
      .is("onchain_id", null)
      .eq("status", "pending_authorization")
      .eq("amount_in", String(s.amountIn))
      .eq("interval_seconds", Number(s.interval))
      .ilike("recipients.wallet_address", s.destination)
      .gte("created_at", new Date(Date.now() - 3 * 86_400_000).toISOString())
      .order("created_at", { ascending: false })
      .limit(5);
    const own = (pending ?? []).find((r) => r.token_address.toLowerCase() === s.token.toLowerCase());
    if (own) {
      const { data: filled, error: e0 } = await db
        .from("schedules")
        .update({
          onchain_id: String(id),
          executor_address: CELO.executor,
          min_rate_e6: String(s.minRateE6),
          max_runs: Number(s.maxRuns),
          token_address: s.token,
          expires_at: s.expiresAt === 0n ? null : new Date(Number(s.expiresAt) * 1000).toISOString(),
          next_run_at: new Date(Number(s.nextRunAt) * 1000).toISOString(),
          status: "active",
        })
        .eq("id", own.id)
        .is("onchain_id", null) // a confirm landing meanwhile wins
        .select("id");
      if (e0) throw new Error(`schedule: ${e0.message}`);
      if (filled?.length) return out({ adopted: true, into: own.id, sender: wallet, to: s.destination, nextRunAt });
    }

    // A name we can show before anyone has given us one. The sender never
    // typed a display name, so the address is the only honest label.
    const short = `${s.destination.slice(0, 6)}…${s.destination.slice(-4)}`;
    const { data: recipient, error: e2 } = await db
      .from("recipients")
      .insert({
        sender_id: senderId,
        display_name: short,
        payout_type: PAYOUT_NAME[s.payoutType] ?? "direct",
        wallet_address: s.destination,
      })
      .select("id")
      .single();
    if (e2) throw new Error(`recipient: ${e2.message}`);

    const { error: e3 } = await db.from("schedules").insert({
      sender_id: senderId,
      recipient_id: recipient.id,
      onchain_id: String(id),
      executor_address: CELO.executor,
      chain_id: CELO.chainId,
      amount_in: String(s.amountIn),
      interval_seconds: Number(s.interval),
      min_rate_e6: String(s.minRateE6),
      max_runs: Number(s.maxRuns),
      token_address: s.token,
      expires_at: s.expiresAt === 0n ? null : new Date(Number(s.expiresAt) * 1000).toISOString(),
      next_run_at: new Date(Number(s.nextRunAt) * 1000).toISOString(),
      status: "active",
      label: "Created on-chain",
    });
    if (e3) {
      // A duplicate is another path adopting the same schedule first: the
      // unique index doing its job. Take back the recipient we made for it.
      await db.from("recipients").delete().eq("id", recipient.id);
      if (e3.code === "23505") return out({ known: true });
      throw new Error(`schedule: ${e3.message}`);
    }
    return out({ adopted: true, sender: wallet, to: s.destination, nextRunAt });
  } catch (e) {
    console.error(`adopt: #${id}`, (e as Error).message);
    return out({ error: (e as Error).message.slice(0, 200) });
  }
}

/// `adoptSchedule` for a schedule somebody has just created: the node may not
/// have it yet (see CLAUDE.md, "Reads lag"), so an empty answer is asked again,
/// about seven seconds in all, before it counts as unseen.
export async function adoptWhenSeen(db: SupabaseClient, id: bigint, tries = 4, waitMs = 2_500): Promise<Adopted> {
  let r: Adopted = { id: String(id), unseen: true };
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((ok) => setTimeout(ok, waitMs));
    r = await adoptSchedule(db, id);
    if (!r.unseen && !r.error) return r;
  }
  return r;
}

/// Is a schedule the contract says is due now (or within a minute)?
export function dueSoon(r: Adopted, nowS = Math.floor(Date.now() / 1000)): boolean {
  return Boolean(r.adopted && r.nextRunAt && Number(r.nextRunAt) <= nowS + 60);
}

/// Wake `execute-due-runs` now instead of at its next tick, the way the cron
/// calls it: `invoke_edge_function` posts through pg_net with the vault's key,
/// so the caller answers at once and nothing waits on the executor. Safe to
/// call twice, or alongside the cron: each run is claimed once (`runs` unique
/// attempt), and sends hold the executor lease.
export async function wakeExecutor(db: SupabaseClient, why: string): Promise<void> {
  const { error } = await db.rpc("invoke_edge_function", { fn: "execute-due-runs", body: { why } });
  if (error) console.error(`wakeExecutor (${why}):`, error.message);
}
