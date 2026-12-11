-- Remesso without automated payments (2026-12-11).
--
-- MiniPay declined the listing: it doesn't permit automated payments. So every
-- payment is now made by its payer, in their own wallet, when they choose:
-- a one-payment schedule they create and run in the same moment (`runNow`),
-- which keeps V5's fee and its receipt. Nothing runs on a timer.
--
-- The app is built around asking to be paid: payment requests and invoices.
-- An invoice is a request with an invoice's details (number, items, due date),
-- so MiniPay, which can't sign messages, can make one too. A request's payer
-- is now optional: one shared by link alone can be paid from any wallet.

-- 1. No warnings about upcoming automatic payments: there are none. The
--    executor's own cron stays scheduled; `execute-due-runs` sends nothing
--    unless AUTOMATED_RUNS_ENABLED=1, and still settles runs a dead
--    invocation left in flight. That flag, not this migration, is the switch,
--    so the app deployed before this one keeps working until the new one is
--    live, and unsetting it stops automation with no deploy.
select cron.unschedule(jobname) from cron.job
where jobname in ('remesso-preflight', 'remesso-balance-poller');

-- 2. Requests: one payment each, an optional payer, invoice details.
alter table public.payment_requests alter column payer_address drop not null;

alter table public.payment_requests
  add column kind           text not null default 'request',
  add column invoice_number text,
  add column items          jsonb,
  add column due_date       date,
  -- Who the requester says is paying ("Ada's Bakery"), shown on the invoice.
  -- The payer's wallet, when known, is `payer_address`.
  add column payer_name     text;

alter table public.payment_requests
  add constraint payment_requests_kind_known check (kind in ('request', 'invoice')),
  add constraint payment_requests_invoice_bounded check (
    coalesce(length(invoice_number), 0) <= 40 and coalesce(length(payer_name), 0) <= 60 and
    (items is null or (jsonb_typeof(items) = 'array' and jsonb_array_length(items) <= 20 and length(items::text) <= 4000))
  );

-- New requests are one-off. `not valid`: old recurring ones keep their terms
-- as history; every row written from now on is checked.
alter table public.payment_requests
  add constraint payment_requests_one_off check (interval_seconds is null and coalesce(max_runs, 1) = 1) not valid;

-- 3. Creating one. The live cap still protects a named payer's inbox; a
--    request with no payer reaches nobody's inbox, so it has none.
drop function if exists public.create_payment_request(text, text, text, text, integer, integer, text, text, integer);

create or replace function public.create_payment_request(
  p_payer          text,
  p_to             text,
  p_amount         text,
  p_token_symbol   text,
  p_from_name      text,
  p_note           text,
  p_max_live       integer,
  p_kind           text default 'request',
  p_invoice_number text default null,
  p_items          jsonb default null,
  p_due_date       date default null,
  p_payer_name     text default null
)
returns table (request_id uuid, live integer)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n      integer := 0;
  new_id uuid;
begin
  if p_payer is not null then
    perform pg_advisory_xact_lock(hashtextextended(lower(p_payer), 0));
    select count(*) into n
    from public.payment_requests r
    where lower(r.payer_address) = lower(p_payer)
      and public.payment_request_live(r.status, r.created_at);
    if n >= p_max_live then
      return query select null::uuid, n;
      return;
    end if;
  end if;

  insert into public.payment_requests (
    payer_address, to_address, amount, token_symbol, max_runs, from_name, note,
    kind, invoice_number, items, due_date, payer_name
  ) values (
    p_payer, p_to, p_amount, p_token_symbol, 1, p_from_name, p_note,
    p_kind, p_invoice_number, p_items, p_due_date, p_payer_name
  )
  returning id into new_id;

  return query select new_id, n + 1;
end;
$$;
revoke all on function public.create_payment_request(text, text, text, text, text, text, integer, text, text, jsonb, date, text)
  from public, anon, authenticated;

-- 4. The requester's own list: what they asked for and whether it was paid.
--    Public in the same way as the inbox: a request is an invoice addressed
--    from that wallet, and anyone holding its link can already read it.
create or replace function public.payment_requests_by(p_address text)
returns setof public.payment_requests
language sql
security definer
set search_path = public
as $$
  select r.*
  from public.payment_requests r
  where lower(r.to_address) = lower(p_address)
    and r.created_at > now() - interval '180 days'
  order by r.created_at desc
  limit 50;
$$;
grant execute on function public.payment_requests_by(text) to anon, authenticated;
