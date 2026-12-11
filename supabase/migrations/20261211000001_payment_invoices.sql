-- Signed invoices (remesso-sdk), registered so payment events and webhooks can
-- name the invoice a payment settled. See `_shared/invoice.ts`.
--
-- A row is written only after the recipient's EIP-712 signature checks, by
-- `request-payment` (`action: "invoice"`), with the service role. Nothing here
-- can move money or change a request's terms: it labels payments.
create table public.payment_invoices (
  -- The EIP-712 typed-data hash, as the SDK computes it.
  id          text primary key,
  -- What a policy payment carries as its memo for an invoice with no request.
  reference   text generated always as (substr(id, 3, 32)) stored,
  -- One invoice per request: the request is the invoice's way to be paid
  -- from a wallet, and its schedule pays exactly one of them.
  request_id  uuid unique references public.payment_requests(id) on delete set null,
  issuer      text not null,
  payer       text not null,
  recipient   text not null,
  token       text not null,
  amount      numeric(78,0) not null,
  issued_at   timestamptz not null,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now(),

  constraint payment_invoices_id_hash check (id ~ '^0x[0-9a-f]{64}$'),
  constraint payment_invoices_addresses check (
    issuer ~ '^0x[0-9a-f]{40}$' and payer ~ '^0x[0-9a-f]{40}$' and
    recipient ~ '^0x[0-9a-f]{40}$' and token ~ '^0x[0-9a-f]{40}$'
  ),
  constraint payment_invoices_amount_positive check (amount > 0)
);

create unique index payment_invoices_reference_idx on public.payment_invoices (reference);

alter table public.payment_invoices enable row level security;
revoke all on public.payment_invoices from anon, authenticated;
