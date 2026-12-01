begin;

alter table public.ctl_orders
  add column if not exists payment_fee_checked_at timestamptz,
  add column if not exists payment_fee_check_status text;

create index if not exists ctl_orders_pending_gateway_check_idx
  on public.ctl_orders (finance_month, payment_fee_checked_at)
  where sale_amount > 0 and coalesce(payment_fee, 0) = 0;

commit;
