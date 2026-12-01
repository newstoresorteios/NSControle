begin;

set local lock_timeout = '5s';

-- Sale confirmed in Financeiro 1126, row 232, and the order's payment and shipment records.
update public.ctl_orders as o
set sale_amount = 2299.99,
    notes_internal = concat_ws(E'\n', nullif(o.notes_internal, ''),
      'Venda conferida na planilha de 30/11/2026 (Financeiro 1126, linha 232).')
where o.order_key = '1490060:495'
  and o.finance_month = date '2026-11-01'
  and o.payment_date = date '2026-11-06'
  and o.purchase_amount = 900.00
  and o.commercial_status = 'ENVIADO'
  and o.reference ilike '%SRPH77%'
  and o.sale_amount is null
  and (select count(*) from public.ctl_orders where order_key = o.order_key) = 1;

-- The Tray BI confirmed the qualified 531 was cancelled. The legacy record
-- shares its payment date, purchase cost and tracking, so it is the same order.
update public.ctl_orders as legacy
set commercial_status = 'CANCELADO',
    origin = coalesce(legacy.origin, 'Pronta Entrega'),
    notes_internal = concat_ws(E'\n', nullif(legacy.notes_internal, ''),
      'Registro legado do pedido 1490060:531. Cancelamento confirmado na origem sincronizada da Tray em 01/12/2026. Valor original preservado para auditoria.')
from public.ctl_orders as canonical
where legacy.order_key = '531'
  and canonical.order_key = '1490060:531'
  and legacy.finance_month = date '2026-11-01'
  and canonical.finance_month = legacy.finance_month
  and legacy.payment_date = date '2026-11-12'
  and canonical.payment_date = legacy.payment_date
  and legacy.tracking_code is not null
  and nullif(upper(btrim(legacy.tracking_code)), '') = upper(btrim(canonical.tracking_code))
  and legacy.purchase_amount = 6237.00
  and canonical.purchase_amount = legacy.purchase_amount
  and legacy.sale_amount = 12653.34
  and legacy.commercial_status = 'ENVIADO'
  and canonical.commercial_status = 'CANCELADO'
  and canonical.reference = 'M026.907.11.041.01'
  and (select count(*) from public.ctl_orders where order_key = legacy.order_key) = 1
  and (select count(*) from public.ctl_orders where order_key = canonical.order_key) = 1;

-- Only record the commercial cancellation. Refund amount and date require proof.
lock table public.ctl_cancellations in share row exclusive mode;

-- Completed refunds recorded in the November reconciliation workbook.
update public.ctl_cancellations as c
set amount = confirmed.amount,
    done_date = confirmed.done_date
from (values
  ('26362', 9049.04, date '2026-11-27'),
  ('26376', 1645.14, date '2026-11-27'),
  ('26898', 17104.21, date '2026-11-24'),
  ('27008', 781.39, date '2026-11-26')
) as confirmed(order_key, amount, done_date)
where c.order_key = confirmed.order_key
  and c.status = 'Cancelado'
  and c.amount is null
  and c.done_date is null
  and (select count(*) from public.ctl_cancellations where order_key = c.order_key) = 1
  and exists (
    select 1 from public.ctl_orders as o
    where o.order_key = c.order_key and o.commercial_status = 'CANCELADO'
  );

insert into public.ctl_cancellations
  (order_id, order_key, model, status, reason, source, source_occurrence)
select o.id, o.order_key, confirmed.model, 'Cancelado',
       'Cancelamento confirmado na origem sincronizada da Tray; reembolso aguarda conciliação.',
       'bi', o.order_key
from public.ctl_orders as o
join (values
  ('1490060:531', '531', 'M026.907.11.041.01', 6237.00, date '2026-11-12'),
  ('26740', '26740', 'Seiko SBTQ041', 780.00, date '2026-11-05')
) as confirmed(order_key, previous_key, model, cost, payment_date) using (order_key)
where o.finance_month = date '2026-11-01'
  and o.commercial_status = 'CANCELADO'
  and o.sale_amount is null
  and o.purchase_amount = confirmed.cost
  and o.payment_date = confirmed.payment_date
  and ((o.order_key = '1490060:531' and o.reference = 'M026.907.11.041.01')
       or (o.order_key = '26740' and o.reference ilike '%SBTQ041%'))
  and (select count(*) from public.ctl_orders where order_key = o.order_key) = 1
  and not exists (
    select 1 from public.ctl_cancellations as c
    where c.order_key in (o.order_key, confirmed.previous_key) or c.order_id = o.id
  )
on conflict (source, source_occurrence)
  where source is not null and source_occurrence is not null do nothing;

-- The live BI and the Tray cancellation ledger disagree on this order.
-- Keep the conflict visible on the cancellation while waiting for the history.
update public.ctl_cancellations as c
set reason = concat_ws(E'\n', nullif(c.reason, ''),
  'Auditoria de novembro: BI registra venda de R$ 18.368,24 e a Tray registra cancelamento. Conferir histórico do pedido e reembolso.')
where c.order_key = '26908'
  and c.source = 'tray'
  and c.status = 'Cancelado'
  and c.done_date is null
  and coalesce(c.reason, '') not like '%Auditoria de novembro: BI registra venda%'
  and (select count(*) from public.ctl_cancellations where order_key = c.order_key) = 1
  and exists (
    select 1 from public.ctl_orders as o
    where o.id = c.order_id and o.order_key = c.order_key
      and o.finance_month = date '2026-11-01' and o.commercial_status = 'CANCELADO'
      and o.sale_amount = 18368.24
  );

-- Some historical rows carried the same HTML breaks in the reference field.
update public.ctl_orders
set reference = btrim(regexp_replace(reference, '<br[[:space:]]*/?>', ' ', 'gi'))
where reference ~* '<br[[:space:]]*/?>';

commit;
