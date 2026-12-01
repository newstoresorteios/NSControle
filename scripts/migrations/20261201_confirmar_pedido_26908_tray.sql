begin;

set local lock_timeout = '5s';

-- The authenticated Tray lookup on 2026-12-01 returned A ENVIAR,
-- payment confirmed on 2026-11-16 and an order value of R$ 18,368.24.
with confirmed as (
  select o.id as order_id, c.id as cancellation_id
  from public.ctl_orders as o
  join public.ctl_cancellations as c on c.order_id = o.id and c.order_key = o.order_key
  where o.order_key = '26908'
    and o.finance_month = date '2026-11-01'
    and o.payment_date = date '2026-11-16'
    and o.sale_amount = 18368.24
    and o.commercial_status = 'CANCELADO'
    and c.source = 'tray'
    and c.status = 'Cancelado'
    and c.amount is null
    and c.done_date is null
    and c.reason like '%Auditoria de novembro: BI registra venda%'
    and (select count(*) from public.ctl_orders where order_key = o.order_key) = 1
    and (select count(*) from public.ctl_cancellations where order_key = c.order_key) = 1
  for update of o, c
), reopened as (
  update public.ctl_orders as o
  set commercial_status = 'A ENVIAR',
      notes_internal = concat_ws(E'\n', nullif(o.notes_internal, ''),
        'Consulta direta à Tray em 01/12/2026 confirmou pagamento e status A ENVIAR.')
  from confirmed
  where o.id = confirmed.order_id
  returning confirmed.cancellation_id
)
update public.ctl_cancellations as c
set status = 'Aguardando',
    reason = concat_ws(E'\n', nullif(c.reason, ''),
      'Consulta direta à Tray em 01/12/2026: pedido pago e ativo. Registro original preservado para eventual conciliação de reembolso.')
from reopened
where c.id = reopened.cancellation_id;

commit;
