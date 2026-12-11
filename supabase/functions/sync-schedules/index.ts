/// Mirror schedules created straight on the contract into this database.
///
/// `execute-due-runs` takes its work from `due_schedules`, which reads
/// Postgres. That was complete while the app was the only way to create a
/// schedule. It stopped being complete when an agent could call
/// `createSchedule` itself: the mandate is real, the allowance is real,
/// `runNow` moves it — and the cron has never heard of it, so its cadence
/// never fires. A valid schedule that silently never runs.
///
/// Found live on 2026-09-30 with schedule #7, created by an agent. It was paid
/// only because somebody paid `trigger-run` to pull it.
///
/// The chain stays the authority. This writes a mirror so the executor can
/// find the work; every value it acts on is still read from the contract at
/// run time, and a row here can no more move money than any other row.
///
/// Not from the subgraph, deliberately. `NEXT_PUBLIC_GOLDSKY_SUBGRAPH_URL` is
/// a UI accelerant and an invariant says the money path must not read it — a
/// dead subgraph should mean a slower history, never a missed payment. This
/// reads the contract.
///
/// Scanning by id rather than by log range: `nextScheduleId` gives the upper
/// bound, the database gives what is already known, and the difference is a
/// handful of `getSchedule` calls with no checkpoint to keep, no block range
/// to page and no reorg to unwind. That is the right trade at a few hundred
/// schedules. Past that, index `ScheduleCreated` instead.
///
/// Since 2026-12-11 this is the backstop, not the fast path: `request-payment`
/// (`answer`, `notify`) and `index-events` adopt a new schedule within seconds
/// or a minute (`_shared/adopt.ts`). This still finds whatever they missed.
import { createClient } from "npm:@supabase/supabase-js@2";
import { CELO } from "../_shared/config.ts";
import { nextScheduleId } from "../_shared/celo.ts";
import { type Adopted, adoptSchedule, dueSoon, wakeExecutor } from "../_shared/adopt.ts";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

/// How many unknown schedules to adopt per invocation. A bound, not a target:
/// each one is an RPC read plus three inserts, and a tick that tries to do
/// five hundred of them times out halfway and leaves the work half done.
const BATCH = 25;

/// How long a skipped id is left alone before it is read again.
const SKIP_RECHECK_MS = 24 * 60 * 60 * 1000;

Deno.serve(async () => {
  if (!CELO.executor) return json({ error: "no executor configured" }, 500);

  let upper: bigint;
  try {
    upper = await nextScheduleId();
  } catch (e) {
    console.error("sync-schedules: chain read failed", (e as Error).message);
    return json({ error: "could not read the contract" }, 502);
  }

  // What we already hold for THIS contract. Ids are per-deployment, so a row
  // for another executor's #7 says nothing about this one's.
  const { data: known, error } = await db
    .from("schedules")
    .select("onchain_id")
    .ilike("executor_address", CELO.executor)
    .not("onchain_id", "is", null);
  if (error) return json({ error: error.message }, 500);

  const mirrored = new Set((known ?? []).map((r) => String(r.onchain_id)));

  // Ids skipped recently are not "missing", they are decided. Without this a
  // skipped id stays unmirrored forever and is re-read first on every tick, so
  // 25 of them — cheap to create — filled every batch and no new schedule was
  // ever found again (solidity-auditor scan 2026-10-16). Rechecked after a day,
  // because some reasons (the rails flag, the cap) can change.
  const { data: skips } = await db
    .from("schedule_sync_skips")
    .select("onchain_id")
    .eq("executor_address", CELO.executor.toLowerCase())
    .gt("checked_at", new Date(Date.now() - SKIP_RECHECK_MS).toISOString());
  for (const r of skips ?? []) mirrored.add(String(r.onchain_id));

  const missing: bigint[] = [];
  for (let i = 1n; i < upper && missing.length < BATCH; i++) {
    if (!mirrored.has(String(i))) missing.push(i);
  }
  if (!missing.length) return json({ scanned: Number(upper) - 1, adopted: 0, results: [] });

  const results: Adopted[] = [];
  let adopted = 0;

  for (const id of missing) {
    // The adoption rules (what can run, the app's own pending row, the
    // skips) live in `_shared/adopt.ts`, shared with the faster paths.
    const r = await adoptSchedule(db, id, { checkKnown: false });
    if (r.adopted) adopted++;
    results.push(r);
  }
  // Anything adopted that is due now runs now, not at the next tick.
  if (results.some((r) => dueSoon(r))) await wakeExecutor(db, "sync-schedules");

  return json({ scanned: Number(upper) - 1, adopted, results });
});

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
