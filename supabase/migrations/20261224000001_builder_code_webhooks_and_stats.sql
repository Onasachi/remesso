-- Developers' payments by builder code, and the public payments dashboard.
--
-- An integrator tags the schedules its app creates with its ERC-8021 builder
-- code (remesso-sdk's `builderCodes`), and `index-events` already records the
-- codes on each `schedule_created` event (`details.builderCodes`). A run is
-- the integrator's when its schedule carries the code. That is how a
-- developer sees every payment passing through their system, though each one
-- comes from a different user's wallet: `payment-events?builderCode=` reads
-- them, and a webhook subscribed to the code announces them.
--
-- A code is claimed once, by EIP-712 signature from a wallet, first come
-- first served (`webhooks`, action "claim"). The claim only decides who may
-- manage the code's webhooks: the payments themselves are public on-chain,
-- and `payment-events` serves them to anyone. A wrong claim is released by
-- hand (delete the row).
--
-- Policy payments carry no builder code we record, so a code covers schedule
-- runs: wallet-funded payments, Pay, and `remittances.send`.

create table public.builder_code_claims (
  -- Celo's charset for builder codes, as `_shared/erc8021.ts` checks.
  code       text primary key check (code ~ '^[a-z0-9_]{1,32}$'),
  owner      text not null check (owner ~ '^0x[0-9a-f]{40}$'),
  claimed_at timestamptz not null default now()
);
alter table public.builder_code_claims enable row level security;

-- A subscription is for a receiving address (as before) or for a builder
-- code. For a code, `address` holds the claim's owner, who signs for it.
alter table public.webhook_subscriptions
  add column builder_code text references public.builder_code_claims (code) on delete cascade;

drop index public.webhook_subscriptions_live;
create unique index webhook_subscriptions_live on public.webhook_subscriptions (address, url)
  where state <> 'revoked' and builder_code is null;
create unique index webhook_subscriptions_code_live on public.webhook_subscriptions (builder_code, url)
  where state <> 'revoked' and builder_code is not null;

-- Finding a run's schedule, and a code's schedules.
create index payment_events_schedule on public.payment_events (chain_id, contract, ref_id)
  where kind = 'schedule_created';
create index payment_events_builder_codes on public.payment_events using gin ((details -> 'builderCodes'))
  where kind = 'schedule_created';

-- ---- the address subscriptions' functions, now blind to code subscriptions ----
-- Same signatures and behaviour; each only matches `builder_code is null`, so
-- an owner who also receives payments at the same url keeps the two apart.

create or replace function public.create_webhook_subscription(p_address text, p_url text, p_secret text)
returns table (subscription_id uuid, problem text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_address text := lower(p_address);
  v_old     public.webhook_subscriptions;
  v_secret  uuid;
  v_id      uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('webhooks:' || v_address, 0));

  select * into v_old from public.webhook_subscriptions
   where address = v_address and url = p_url and state <> 'revoked' and builder_code is null;
  if found then
    if v_old.state = 'active' then
      return query select null::uuid, 'already_subscribed'::text;
      return;
    end if;
    delete from vault.secrets where id in (v_old.secret_id, v_old.previous_secret_id);
    delete from public.webhook_subscriptions where id = v_old.id;
  end if;

  if (select count(*) from public.webhook_subscriptions
       where address = v_address and state <> 'revoked' and builder_code is null) >= 5 then
    return query select null::uuid, 'limit'::text;
    return;
  end if;

  v_secret := vault.create_secret(p_secret, null, 'Remesso webhook signing secret');
  insert into public.webhook_subscriptions (address, url, secret_id, cursor_seq)
  values (v_address, p_url, v_secret, coalesce((select max(seq) from public.payment_events), 0))
  returning id into v_id;
  return query select v_id, null::text;
end;
$$;

create or replace function public.rotate_webhook_secret(p_address text, p_url text, p_secret text)
returns timestamptz
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v       public.webhook_subscriptions;
  v_new   uuid;
  v_until timestamptz := now() + interval '24 hours';
begin
  select * into v from public.webhook_subscriptions
   where address = lower(p_address) and url = p_url and state = 'active' and builder_code is null for update;
  if not found then
    return null;
  end if;
  if v.previous_secret_id is not null then
    delete from vault.secrets where id = v.previous_secret_id;
  end if;
  v_new := vault.create_secret(p_secret, null, 'Remesso webhook signing secret');
  update public.webhook_subscriptions
     set previous_secret_id = secret_id, previous_until = v_until, secret_id = v_new, updated_at = now()
   where id = v.id;
  return v_until;
end;
$$;

create or replace function public.revoke_webhook_subscription(p_address text, p_url text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.webhook_subscriptions;
begin
  update public.webhook_subscriptions set state = 'revoked', updated_at = now()
   where address = lower(p_address) and url = p_url and state <> 'revoked' and builder_code is null
  returning * into v;
  if not found then
    return false;
  end if;
  delete from vault.secrets where id in (v.secret_id, v.previous_secret_id);
  update public.webhook_deliveries set failed_at = now(), last_error = 'subscription revoked'
   where subscription_id = v.id and delivered_at is null and failed_at is null;
  return true;
end;
$$;

create or replace function public.replay_webhook_deliveries(p_address text, p_url text, p_since timestamptz)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  update public.webhook_deliveries d
     set failed_at = null, next_attempt_at = now(), window_started_at = now()
    from public.webhook_subscriptions s, public.payment_events e
   where s.id = d.subscription_id and s.address = lower(p_address) and s.url = p_url and s.state = 'active'
     and s.builder_code is null
     and e.chain_id = d.chain_id and e.tx_hash = d.tx_hash and e.log_index = d.log_index
     and (d.type = 'payment.removed' or (not e.removed and e.block_hash = d.block_hash))
     and d.delivered_at is null and d.failed_at is not null and d.failed_at >= p_since;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ---- builder codes ----

-- First come, first served. Returns the owner the code now has: the caller's
-- address if this claim won, someone else's if it was already taken.
create or replace function public.claim_builder_code(p_code text, p_owner text)
returns text
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_owner text;
begin
  insert into public.builder_code_claims (code, owner) values (p_code, lower(p_owner))
  on conflict (code) do nothing;
  select owner into v_owner from public.builder_code_claims where code = p_code;
  return v_owner;
end;
$$;

-- Runs whose schedule carries the code, after `p_after` in `seq` order: the
-- same cursor `payment-events` and the webhook worker use for addresses.
create or replace function public.builder_code_events(p_code text, p_after bigint, p_limit integer)
returns setof public.payment_events
language sql
stable
set search_path = public, pg_temp
as $$
  select e.*
    from public.payment_events e
   where e.kind = 'run' and e.seq > p_after
     and exists (
       select 1 from public.payment_events c
        where c.kind = 'schedule_created' and not c.removed
          and c.chain_id = e.chain_id and c.contract = e.contract and c.ref_id = e.ref_id
          and c.details -> 'builderCodes' ? p_code
     )
   order by e.seq
   limit least(greatest(p_limit, 1), 500);
$$;

create or replace function public.create_code_webhook_subscription(p_code text, p_owner text, p_url text, p_secret text)
returns table (subscription_id uuid, problem text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_old    public.webhook_subscriptions;
  v_secret uuid;
  v_id     uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('webhooks:code:' || p_code, 0));

  if not exists (select 1 from public.builder_code_claims where code = p_code and owner = lower(p_owner)) then
    return query select null::uuid, 'not_owner'::text;
    return;
  end if;

  select * into v_old from public.webhook_subscriptions
   where builder_code = p_code and url = p_url and state <> 'revoked';
  if found then
    if v_old.state = 'active' then
      return query select null::uuid, 'already_subscribed'::text;
      return;
    end if;
    delete from vault.secrets where id in (v_old.secret_id, v_old.previous_secret_id);
    delete from public.webhook_subscriptions where id = v_old.id;
  end if;

  if (select count(*) from public.webhook_subscriptions where builder_code = p_code and state <> 'revoked') >= 5 then
    return query select null::uuid, 'limit'::text;
    return;
  end if;

  v_secret := vault.create_secret(p_secret, null, 'Remesso webhook signing secret');
  insert into public.webhook_subscriptions (address, builder_code, url, secret_id, cursor_seq)
  values (lower(p_owner), p_code, p_url, v_secret, coalesce((select max(seq) from public.payment_events), 0))
  returning id into v_id;
  return query select v_id, null::text;
end;
$$;

create or replace function public.rotate_code_webhook_secret(p_code text, p_owner text, p_url text, p_secret text)
returns timestamptz
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v       public.webhook_subscriptions;
  v_new   uuid;
  v_until timestamptz := now() + interval '24 hours';
begin
  select s.* into v from public.webhook_subscriptions s
    join public.builder_code_claims c on c.code = s.builder_code and c.owner = lower(p_owner)
   where s.builder_code = p_code and s.url = p_url and s.state = 'active' for update of s;
  if not found then
    return null;
  end if;
  if v.previous_secret_id is not null then
    delete from vault.secrets where id = v.previous_secret_id;
  end if;
  v_new := vault.create_secret(p_secret, null, 'Remesso webhook signing secret');
  update public.webhook_subscriptions
     set previous_secret_id = secret_id, previous_until = v_until, secret_id = v_new, updated_at = now()
   where id = v.id;
  return v_until;
end;
$$;

create or replace function public.revoke_code_webhook_subscription(p_code text, p_owner text, p_url text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.webhook_subscriptions;
begin
  update public.webhook_subscriptions s set state = 'revoked', updated_at = now()
    from public.builder_code_claims c
   where c.code = s.builder_code and c.owner = lower(p_owner)
     and s.builder_code = p_code and s.url = p_url and s.state <> 'revoked'
  returning s.* into v;
  if not found then
    return false;
  end if;
  delete from vault.secrets where id in (v.secret_id, v.previous_secret_id);
  update public.webhook_deliveries set failed_at = now(), last_error = 'subscription revoked'
   where subscription_id = v.id and delivered_at is null and failed_at is null;
  return true;
end;
$$;

create or replace function public.replay_code_webhook_deliveries(p_code text, p_owner text, p_url text, p_since timestamptz)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  update public.webhook_deliveries d
     set failed_at = null, next_attempt_at = now(), window_started_at = now()
    from public.webhook_subscriptions s, public.builder_code_claims c, public.payment_events e
   where s.id = d.subscription_id and s.builder_code = p_code and s.url = p_url and s.state = 'active'
     and c.code = s.builder_code and c.owner = lower(p_owner)
     and e.chain_id = d.chain_id and e.tx_hash = d.tx_hash and e.log_index = d.log_index
     and (d.type = 'payment.removed' or (not e.removed and e.block_hash = d.block_hash))
     and d.delivered_at is null and d.failed_at is not null and d.failed_at >= p_since;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ---- the public dashboard (`payment-stats`) ----

-- Payments through Remesso's contracts: schedule runs and agent policy
-- payments, not removed by a reorg, leaving out Remesso's own wallets
-- (`reward_exclusions`: the team's test and operational keys), so the figures
-- are other people's payments. Amounts are summed per token in base units;
-- `payment-stats` turns them into dollars. No address leaves this function.
create or replace function public.payment_stats(p_recent integer default 20)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with w(name, span) as (
    values ('24h', interval '1 day'), ('7d', interval '7 days'), ('30d', interval '30 days'), ('all', interval '1000 years')
  ),
  p as (
    select e.*,
           (select c.details -> 'builderCodes' from public.payment_events c
             where e.kind = 'run' and c.kind = 'schedule_created' and not c.removed
               and c.chain_id = e.chain_id and c.contract = e.contract and c.ref_id = e.ref_id
             limit 1) as codes
      from public.payment_events e
     where e.kind in ('run', 'policy_payment') and not e.removed
       and coalesce(e.from_address, '') not in (select address from public.reward_exclusions)
  )
  select jsonb_build_object(
    'groups', (
      select coalesce(jsonb_agg(g), '[]'::jsonb) from (
        select w.name as "window", p.kind, p.token, count(*) as payments,
               sum(p.amount)::text as amount,
               sum(coalesce(p.amount_in, p.amount) - p.amount)::text as fees
          from p join w on p.block_time > now() - w.span
         group by w.name, p.kind, p.token
      ) g
    ),
    'payers', (
      select coalesce(jsonb_object_agg(x.name, x.n), '{}'::jsonb) from (
        select w.name, count(distinct p.from_address) as n
          from p join w on p.block_time > now() - w.span
         group by w.name
      ) x
    ),
    'builderCodes', (
      select coalesce(jsonb_agg(b), '[]'::jsonb) from (
        select code, p.token, count(*) as payments, sum(p.amount)::text as amount
          from p, jsonb_array_elements_text(coalesce(p.codes, '[]'::jsonb)) as code
         group by code, p.token
      ) b
    ),
    'recent', (
      select coalesce(jsonb_agg(r), '[]'::jsonb) from (
        select p.kind, p.token, p.amount::text as amount, p.tx_hash as "txHash", p.block_time as "blockTime",
               p.final, coalesce(p.codes, '[]'::jsonb) as "builderCodes"
          from p
         order by p.block_time desc, p.log_index desc
         limit least(greatest(p_recent, 1), 50)
      ) r
    ),
    'asOf', now()
  );
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.claim_builder_code(text, text)',
    'public.builder_code_events(text, bigint, integer)',
    'public.create_code_webhook_subscription(text, text, text, text)',
    'public.rotate_code_webhook_secret(text, text, text, text)',
    'public.revoke_code_webhook_subscription(text, text, text)',
    'public.replay_code_webhook_deliveries(text, text, text, timestamptz)',
    'public.payment_stats(integer)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
