import { setTimeout as delay } from "node:timers/promises";
import { db } from "../src/lib/db.ts";
import { FINANCE_STATUS_OUT } from "../src/lib/finance.ts";
import { trayOrderRef } from "../src/lib/integracao.ts";
import { TrayRequestError, trayConfigured, trayGet } from "../src/lib/tray-client.ts";
import { buildTrayDraft } from "../src/lib/tray-map.ts";

const [month = "2026-11", mode] = process.argv.slice(2);
if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month) || (mode && mode !== "--apply") || process.argv.length > 4) {
  console.error("Uso: node --experimental-transform-types --env-file=.env.local scripts/backfill-tray-payments.mjs AAAA-MM [--apply]");
  process.exit(1);
}
if (!trayConfigured()) {
  console.error("Configure TRAY_ADAPTER_URL e TRAY_ADAPTER_TOKEN.");
  process.exit(1);
}

const apply = mode === "--apply";
const sql = db();
const report = {
  month, apply, candidates: 0, checked: 0, confirmed: 0, unconfirmed: 0,
  dateAvailable: 0, feeAvailable: 0, saleAvailable: 0,
  datesFilled: 0, feesFilled: 0, salesFilled: 0, failures: {},
};

try {
  const rows = await sql`
    select id, order_key, label, payment_date, sale_amount, payment_fee
    from ctl_orders
    where finance_month = ${month + "-01"}::date
      and flow in ('encomenda', 'loja_nova')
      and order_key ~ '^([0-9]{6,}:)?[0-9]+$'
      and coalesce(commercial_status, '') !~* ${FINANCE_STATUS_OUT}
      and (payment_date is null or sale_amount is null or coalesce(payment_fee, 0) = 0)
    order by order_key, id
  `;
  report.candidates = rows.length;
  for (const row of rows) {
    const ref = trayOrderRef(row.order_key, row.label ?? "");
    if (report.checked > 0) await delay(250);
    report.checked++;
    try {
      const complete = await trayGet(`/internal/orders/${ref.id}/complete`, ref.store ? { store: ref.store } : undefined);
      const returnedId = String(complete.order?.id ?? "");
      if (returnedId !== ref.id && returnedId !== `${ref.store}:${ref.id}`) {
        throw new TrayRequestError("pedido_incompativel", 422);
      }
      const draft = buildTrayDraft(complete);
      const confirmed = complete.payment?.has_payment ?? complete.order?.has_payment;
      if (confirmed !== true || !draft || draft.cancelled) {
        report.unconfirmed++;
        continue;
      }
      report.confirmed++;
      const date = row.payment_date == null ? draft.payment_date : null;
      const fee = Number(row.payment_fee) === 0 ? draft.payment_fee : null;
      const sale = row.sale_amount == null && draft.finance_month === month + "-01" ? draft.sale_amount : null;
      report.dateAvailable += Number(date != null);
      report.feeAvailable += Number(fee != null);
      report.saleAvailable += Number(sale != null);
      if (!apply || (date == null && fee == null && sale == null)) continue;

      const [updated] = await sql`
        update ctl_orders
        set payment_date = coalesce(payment_date, ${date}::date),
            payment_fee = case when coalesce(payment_fee, 0) = 0
                               then coalesce(${fee}::numeric, payment_fee) else payment_fee end,
            sale_amount = coalesce(sale_amount, ${sale}::numeric)
        where id = ${row.id} and order_key = ${row.order_key}
          and finance_month = ${month + "-01"}::date
          and coalesce(commercial_status, '') !~* ${FINANCE_STATUS_OUT}
          and payment_date is not distinct from ${row.payment_date}::date
          and payment_fee is not distinct from ${row.payment_fee}::numeric
          and sale_amount is not distinct from ${row.sale_amount}::numeric
        returning id
      `;
      if (!updated) throw new TrayRequestError("pedido_alterado", 409);
      report.datesFilled += Number(date != null);
      report.feesFilled += Number(fee != null);
      report.salesFilled += Number(sale != null);
    } catch (error) {
      const key = error instanceof TrayRequestError ? String(error.status) : "operacao";
      report.failures[key] = (report.failures[key] ?? 0) + 1;
      if (["401", "403", "429"].includes(key)) break;
    }
  }
  if (Object.keys(report.failures).length) process.exitCode = 1;
} finally {
  console.log(JSON.stringify(report, null, 2));
  await sql.end();
}
