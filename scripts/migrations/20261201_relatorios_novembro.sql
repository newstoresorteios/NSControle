begin;

alter table public.ctl_orders add column if not exists tax_paid_date date;

alter table public.ctl_intermediation_notes
  add column if not exists sale_amount numeric(14,2);

update public.ctl_orders
set product_name = btrim(regexp_replace(product_name, '<br[[:space:]]*/?>', ' ', 'gi'))
where product_name ~* '<br[[:space:]]*/?>';

update public.ctl_intermediation_notes
set tracking_code = null, purchase_done = true
where lower(btrim(tracking_code)) = 'feito';

-- Preserve the record ID and its links, and leave ambiguous matches for reconciliation.
update public.ctl_orders as legacy
set order_key = '1490060:531', label = 'Pedido 531 · 1490060'
where legacy.order_key = '531'
  and legacy.finance_month = date '2026-11-01'
  and legacy.sale_amount = 12653.34
  and legacy.purchase_amount = 6237.00
  and (select count(*) from public.ctl_orders where order_key = '531'
    and finance_month = date '2026-11-01') = 1
  and not exists (select 1 from public.ctl_orders where order_key = '1490060:531');

commit;
