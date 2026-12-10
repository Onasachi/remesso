-- Naira into a Nigerian bank account through Paycrest (2026-12-10).
--
-- One-off payouts, sent from the sender's own wallet straight to a Paycrest
-- order's deposit address. Remesso creates the order and records what
-- happened; it holds no funds, and no schedule or contract is involved
-- (V5 pins one destination per schedule, and every Paycrest order has its own).
--
-- Written by the `naira-payout`, `paycrest-webhook` and
-- `reconcile-naira-payouts` functions only. Senders read their own rows.

create table public.naira_payouts (
  id                 uuid primary key default gen_random_uuid(),
  sender_id          uuid not null references public.senders(id) on delete cascade,
  -- Null only between our row and Paycrest's answer: the row is written
  -- first, so an order we asked for is never one we have no record of.
  paycrest_order_id  text unique,
  token_address      text not null check (token_address ~ '^0x[a-f0-9]{40}$'),
  token_symbol       text not null,
  -- Decimal strings exactly as Paycrest wrote them.
  amount             text not null,
  amount_to_transfer text,
  rate               text,
  sender_fee         text,
  transaction_fee    text,
  -- Whose bank account, as the bank named it. The account number itself is
  -- masked: Paycrest has it, and a table of names beside full account numbers
  -- is nothing we need to hold.
  bank_code          text not null,
  bank_name          text,
  account_masked     text not null check (length(account_masked) <= 16),
  account_name       text not null check (length(account_name) <= 200),
  -- Where Paycrest returns the money if the order can't be filled: the
  -- wallet that pays it, checked against the sender row at creation.
  refund_address     text not null check (refund_address ~ '^0x[a-f0-9]{40}$'),
  receive_address    text check (receive_address ~ '^0x[a-fA-F0-9]{40}$'),
  valid_until        timestamptz,
  -- `creating` and `create_failed` are ours; the rest are Paycrest's.
  status             text not null default 'creating' check (status in (
    'creating', 'create_failed',
    'initiated', 'deposited', 'pending', 'fulfilling', 'fulfilled', 'validated',
    'settling', 'settled', 'refunding', 'refunded', 'expired', 'cancelled'
  )),
  failure_reason     text,
  -- The sender's transfer to the deposit address, as their wallet reported it.
  deposit_tx_hash    text check (deposit_tx_hash ~ '^0x[a-fA-F0-9]{64}$'),
  -- Paycrest's settlement transaction and the bank's payout reference.
  settle_tx_hash     text,
  payment_reference  text,
  checked_at         timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create index naira_payouts_sender_idx on public.naira_payouts (sender_id, created_at desc);
create index naira_payouts_open_idx on public.naira_payouts (created_at)
  where status not in ('create_failed', 'settled', 'refunded', 'expired', 'cancelled');

alter table public.naira_payouts enable row level security;

create policy naira_payouts_own_read on public.naira_payouts
  for select using (sender_id in (select id from public.senders where auth_user_id = auth.uid()));
-- No insert/update/delete policy: only the service role writes.

-- One row per account check or order, nothing about what was asked. Each
-- spends our Paycrest key, and an unmetered account check answers "whose
-- account is this" for anyone with a session.
create table public.naira_payout_calls (
  id           bigint generated always as identity primary key,
  auth_user_id uuid not null,
  kind         text not null check (kind in ('verify', 'order')),
  created_at   timestamptz not null default now()
);

create index naira_payout_calls_recent_idx
  on public.naira_payout_calls (auth_user_id, kind, created_at desc);

alter table public.naira_payout_calls enable row level security;
-- No policies: only the function below touches it.

-- Count this call against the caller's daily allowance, or refuse it. Called
-- with the sender's own JWT, so auth.uid() names them; the limits are fixed
-- here, not passed in, so a caller can't raise their own.
create or replace function public.note_naira_payout_call(p_kind text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  uid   uuid := auth.uid();
  lim   integer := case p_kind when 'verify' then 30 when 'order' then 10 else 0 end;
  used  integer;
begin
  if uid is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  if lim = 0 then
    raise exception 'unknown kind %', p_kind using errcode = '22023';
  end if;

  -- One caller at a time, so two parallel calls can't both see room for one.
  perform pg_advisory_xact_lock(hashtext('naira_payout_calls:' || uid::text || ':' || p_kind));

  select count(*) into used
    from public.naira_payout_calls
   where auth_user_id = uid and kind = p_kind
     and created_at > now() - interval '24 hours';

  if used >= lim then
    raise exception 'daily limit reached' using errcode = 'P0001';
  end if;

  insert into public.naira_payout_calls (auth_user_id, kind) values (uid, p_kind);
  return lim - used - 1;
end;
$$;

revoke all on function public.note_naira_payout_call(text) from public;
grant execute on function public.note_naira_payout_call(text) to authenticated;

-- The webhook is not load-bearing: every open order is asked about directly.
select cron.schedule(
  'remesso-reconcile-naira-payouts',
  '*/2 * * * *',
  $$ select public.invoke_edge_function('reconcile-naira-payouts'); $$
);
