import { revalidatePath } from "next/cache";
import { db, insertRow, updateRow } from "@/lib/db";
import { TrayRequestError, trayConfigured, trayGet } from "@/lib/tray-client";
import { trayOrderRef, trayRecipient } from "@/lib/integracao";
import {
  addIsoDays,
  buildTrayDraft,
  cancellationFromTray,
  mergeTrayOrder,
  historicalFeeCursor,
  orderNeedsLoad,
  orderIdFromEvent,
  positiveGatewayFee,
  orderKey,
  orderListFilters,
  saoPauloToday,
  trayTimeIso,
  type StoredOrder,
  type TrayComplete,
  type TrayDraft,
} from "@/lib/tray-map";
import { FINANCE_STATUS_OUT } from "@/lib/finance";

const BATCH = 15;
const MAX_LIST_PAGES = 4;
const INTERVAL_MS = 90 * 1000;
const LOCK_MS = 90 * 1000;
const ORDER_COLUMNS =
  "id, order_key, flow, finance_month, label, origin, product_name, reference, commercial_status, sale_amount, payment_date, purchase_date, tracking_code, delivered, data_source, tray_modified_at, shipping_cost, payment_fee";

export type SyncReport = {
  ok: boolean;
  reason: string;
  listed: number;
  fetched: number;
  upserted: number;
  skipped: number;
  cancellations: number;
  failures: number;
  fees_checked: number;
  fees_filled: number;
  fees_pending: number;
};

type SyncState = {
  cursor_page: number;
  watermark: string | null;
  backfill_done: boolean;
  last_event_id: number;
  last_run_at: string | null;
  last_status: string | null;
  fee_cursor: string | null;
};

type Progress = {
  page: number;
  eventCursor: number;
  backfillDone: boolean;
  watermark: string | null;
  listed: number;
  fetched: number;
  upserted: number;
  skipped: number;
  cancellations: number;
  failures: number;
  feesChecked: number;
  feesFilled: number;
  feesPending: number;
  feeCursor: string | null;
};

function empty(reason: string, ok: boolean): SyncReport {
  return {
    ok,
    reason,
    listed: 0,
    fetched: 0,
    upserted: 0,
    skipped: 0,
    cancellations: 0,
    failures: 0,
    fees_checked: 0,
    fees_filled: 0,
    fees_pending: 0,
  };
}

function reportFrom(progress: Progress, reason: string, ok: boolean): SyncReport {
  return {
    ok,
    reason,
    listed: progress.listed,
    fetched: progress.fetched,
    upserted: progress.upserted,
    skipped: progress.skipped,
    cancellations: progress.cancellations,
    failures: progress.failures,
    fees_checked: progress.feesChecked,
    fees_filled: progress.feesFilled,
    fees_pending: progress.feesPending,
  };
}

function pause() {
  return new Promise((resolve) => setTimeout(resolve, 200));
}

function isLimit(error: unknown): boolean {
  return error instanceof TrayRequestError && error.status === 429;
}

async function readState(): Promise<SyncState> {
  const rows = await db()<Record<string, unknown>[]>`select * from ctl_tray_sync where id = 'orders' limit 1`;
  const data = rows[0];
  if (!data) throw new TrayRequestError("sync_state", 500);
  return {
    cursor_page: Number(data?.cursor_page) || 1,
    watermark: data?.watermark ? String(data.watermark).slice(0, 10) : null,
    backfill_done: data?.backfill_done === true,
    last_event_id: Number(data?.last_event_id) || 0,
    last_run_at: data?.last_run_at ? String(data.last_run_at) : null,
    last_status: data?.last_status ? String(data.last_status) : null,
    fee_cursor: feeCursorOf(data?.last_report),
  };
}

function feeCursorOf(report: unknown): string | null {
  if (!report || typeof report !== "object") return null;
  return historicalFeeCursor((report as { fee_cursor?: unknown }).fee_cursor);
}

async function claim(force: boolean): Promise<SyncState | null> {
  const state = await readState();
  const last = state.last_run_at ? new Date(state.last_run_at).getTime() : 0;
  const age = Number.isNaN(last) ? INTERVAL_MS : Date.now() - last;
  if (state.last_status === "running" && age < LOCK_MS) return null;
  if (!force && state.last_status === "ok" && age < INTERVAL_MS) return null;
  if (!force && state.last_status === "limite" && age < 2 * 60 * 1000) return null;
  await db()`
    insert into ctl_tray_sync (id, last_status, last_run_at, last_error)
    values ('orders', 'running', now(), null)
    on conflict (id) do update
      set last_status = 'running', last_run_at = now(), last_error = null
  `;
  return state;
}

async function finish(status: string, error: string | null, progress: Progress) {
  const report = {
    listed: progress.listed,
    fetched: progress.fetched,
    upserted: progress.upserted,
    skipped: progress.skipped,
    cancellations: progress.cancellations,
    failures: progress.failures,
    fees_checked: progress.feesChecked,
    fees_filled: progress.feesFilled,
    fees_pending: progress.feesPending,
    fee_cursor: progress.feeCursor,
  };
  await db()`
    update ctl_tray_sync set
      cursor_page = ${progress.page},
      watermark = ${progress.watermark},
      backfill_done = ${progress.backfillDone},
      last_event_id = ${progress.eventCursor},
      last_run_at = now(),
      last_status = ${status},
      last_error = ${error},
      last_report = ${db().json(report)}
    where id = 'orders'
  `;
}

async function listPage(
  page: number,
  filters: Record<string, string>,
  sort: { enabled: boolean },
): Promise<Array<Record<string, unknown>>> {
  const params: Record<string, string> = { ...filters, page: String(page), limit: "50" };
  if (sort.enabled) params.sort = "id_desc";
  try {
    const body = await trayGet("/internal/orders", params);
    return Array.isArray(body.orders) ? (body.orders as Array<Record<string, unknown>>) : [];
  } catch (error) {
    if (sort.enabled && error instanceof TrayRequestError && (error.status === 400 || error.status === 422)) {
      sort.enabled = false;
      return listPage(page, filters, sort);
    }
    throw error;
  }
}

async function findOrder(key: string): Promise<StoredOrder | null> {
  const rows = await db()<StoredOrder[]>`
    select ${db().unsafe(ORDER_COLUMNS)}
    from ctl_orders
    where order_key = ${key}
    order by case flow when 'encomenda' then 0 when 'loja_nova' then 1 else 2 end,
             finance_month desc nulls last
    limit 1
  `;
  return rows[0] ?? null;
}

function isUnique(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "23505";
}

async function writeOrder(existing: StoredOrder | null, draft: TrayDraft): Promise<string | null> {
  const merged = mergeTrayOrder(existing, draft);
  if (!existing || merged.mode === "insert") {
    try {
      const inserted = await insertRow("ctl_orders", merged.row);
      return String(inserted.id);
    } catch (error) {
      if (!isUnique(error)) throw new TrayRequestError("order_insert", 500);
      const again = await findOrder(draft.order_key);
      if (!again) throw new TrayRequestError("order_insert", 500);
      return saveOrder(again.id, mergeTrayOrder(again, draft).row);
    }
  }
  try {
    return await saveOrder(existing.id, merged.row);
  } catch (error) {
    if (!(error instanceof TrayRequestError) || error.code !== "order_conflict") throw error;
    const rest = { ...merged.row };
    delete rest.finance_month;
    delete rest.finance_month_key;
    return saveOrder(existing.id, rest);
  }
}

async function saveOrder(id: string, row: Record<string, unknown>): Promise<string> {
  try {
    await updateRow("ctl_orders", row, "id", id);
  } catch (error) {
    if (isUnique(error)) throw new TrayRequestError("order_conflict", 409);
    throw new TrayRequestError("order_update", 500);
  }
  return id;
}

async function writeCancellation(draft: TrayDraft, orderId: string | null) {
  const cancel = cancellationFromTray(draft, orderId);
  if (!cancel) return false;
  try {
    const inserted = await db()<{ id: string }[]>`
      insert into ctl_cancellations
        (order_id, order_key, model, amount, status, gateway, refund_method, reason, source, source_occurrence)
      select ${cancel.order_id}, ${cancel.order_key}, ${cancel.model}, ${cancel.amount}, ${cancel.status},
        ${cancel.gateway}, ${cancel.refund_method}, ${cancel.reason}, 'tray', ${draft.order_key}
      where not exists (
        select 1 from ctl_cancellations
        where order_key = ${draft.order_key}
      )
      on conflict (source, source_occurrence)
        where source is not null and source_occurrence is not null do nothing
      returning id
    `;
    return inserted.length > 0;
  } catch {
    return false;
  }
}

async function pullOne(key: string, listedModified: unknown) {
  const ref = trayOrderRef(key);
  if (!ref) return { upserted: false, cancellation: false, payment_fee: null as number | null };
  const complete = await trayGet(
    `/internal/orders/${ref.id}/complete`,
    ref.store ? { store: ref.store } : undefined,
  );
  const draft = buildTrayDraft(complete as TrayComplete, ref.store);
  if (!draft || draft.order_key !== key) return { upserted: false, cancellation: false, payment_fee: null as number | null };
  if (!draft.tray_modified_at) draft.tray_modified_at = trayTimeIso(listedModified);
  const existing = await findOrder(key);
  const orderId = await writeOrder(existing, draft);
  if (orderId) {
    const sql = db();
    await sql`insert into ctl_integration_order_data (order_id, recipient)
      values (${orderId}, ${sql.json(trayRecipient(complete))})
      on conflict (order_id) do update set recipient = excluded.recipient, updated_at = now()`;
  }
  if (draft.tracking_code && orderId) {
    await db()`
      update ctl_inventory_items set order_id = ${orderId}
      where tracking_code = ${draft.tracking_code} and order_id is null
        and (select count(*) from ctl_inventory_items where tracking_code = ${draft.tracking_code}) = 1
    `;
  }
  const products = (complete as TrayComplete).products;
  if (orderId && draft.order_key.startsWith("1490060:") && !draft.cancelled &&
      draft.sale_amount != null && products?.length === 1 && Number(products[0].quantity) === 1) {
    await db()`
      update ctl_inventory_items as item set status = 'Vendido'
      where item.order_id = ${orderId} and item.status in ('Disponível', 'Em negociação')
        and (select count(*) from ctl_inventory_items where order_id = ${orderId}) = 1
    `;
  }
  const cancellation = await writeCancellation(draft, orderId);
  return { upserted: true, cancellation, payment_fee: draft.payment_fee };
}

const HISTORICAL_FEE_LIMIT = 25;
const HISTORICAL_FEE_BUDGET_MS = 25_000;

async function missingFeeKeys(limit: number, cursor: string | null) {
  const load = (after: string | null, size: number) => db()<{ order_key: string; sort_key: string }[]>`
    select order_key, sort_key
    from (
      select distinct on (order_key)
        order_key,
        coalesce(to_char(finance_month, 'YYYY-MM-DD'), '9999-12-31') || '|' || order_key as sort_key
      from ctl_orders
      where (payment_fee is null or payment_fee = 0)
        and order_key ~ '^[0-9]+(:[0-9]+)?$'
        and coalesce(commercial_status, '') !~* ${FINANCE_STATUS_OUT}
        and (
          data_source is distinct from 'tray'
          or sale_amount is not null
          or payment_date is not null
        )
      order by order_key, finance_month asc nulls last
    ) missing
    where (${after}::text is null or sort_key > ${after})
    order by sort_key
    limit ${size}
  `;
  let rows: { order_key: string; sort_key: string }[] = await load(cursor, limit);
  if (cursor && rows.length < limit) {
    const seen = new Set(rows.map((row) => row.order_key));
    const rest = await load(null, limit - rows.length);
    rows = rows.concat(rest.filter((row) => !seen.has(row.order_key)));
  }
  return rows;
}

async function countMissingFees() {
  const rows = await db()<{ total: number }[]>`
    select count(distinct order_key)::int as total
    from ctl_orders
    where (payment_fee is null or payment_fee = 0)
      and order_key ~ '^[0-9]+(:[0-9]+)?$'
      and coalesce(commercial_status, '') !~* ${FINANCE_STATUS_OUT}
      and (
        data_source is distinct from 'tray'
        or sale_amount is not null
        or payment_date is not null
      )
  `;
  return rows[0]?.total ?? 0;
}

async function refreshMissingFees(limit: number, cursor: string | null, deadlineAt: number) {
  const rows = await missingFeeKeys(limit, cursor);
  let filled = 0;
  let checked = 0;
  let failures = 0;
  let nextCursor = cursor;
  for (const row of rows) {
    if (Date.now() >= deadlineAt) break;
    if (checked > 0) await pause();
    if (Date.now() >= deadlineAt) break;
    checked += 1;
    nextCursor = row.sort_key;
    try {
      const result = await pullOne(row.order_key, null);
      if (!result.upserted) failures += 1;
      else if ((result.payment_fee ?? 0) > 0) filled += 1;
    } catch (error) {
      if (isLimit(error)) throw error;
      failures += 1;
    }
  }
  return {
    checked,
    filled,
    failures,
    pending: await countMissingFees(),
    cursor: nextCursor,
  };
}

async function take(progress: Progress, seen: Set<string>, key: string, modified: unknown) {
  if (progress.fetched > 0) await pause();
  progress.fetched += 1;
  seen.add(key);
  try {
    const result = await pullOne(key, modified);
    if (result.upserted) progress.upserted += 1;
    if (result.cancellation) progress.cancellations += 1;
  } catch (error) {
    if (isLimit(error)) throw error;
    progress.failures += 1;
  }
}

async function execute(state: SyncState, progress: Progress, today: string) {
  const filled = await db()`
    update ctl_orders
    set shipping_cost = substring(notes_tray from 'frete ([0-9]+([.][0-9]+)?)')::numeric
    where shipping_cost is null
      and substring(notes_tray from 'frete ([0-9]+([.][0-9]+)?)') ~ '^[0-9]'
  `;
  const fees = await db()`
    update ctl_orders
    set payment_fee = substring(notes_tray from 'tarifa ([0-9]+([.][0-9]+)?)')::numeric
    where (payment_fee is null or payment_fee = 0)
      and substring(notes_tray from 'tarifa ([0-9]+([.][0-9]+)?)') ~ '^[0-9]'
      and substring(notes_tray from 'tarifa ([0-9]+([.][0-9]+)?)')::numeric > 0
  `;
  progress.upserted += fees.count;
  progress.upserted += filled.count;

  const feePass = await refreshMissingFees(
    HISTORICAL_FEE_LIMIT,
    progress.feeCursor,
    Date.now() + HISTORICAL_FEE_BUDGET_MS,
  );
  progress.upserted += feePass.checked - feePass.failures;
  progress.failures += feePass.failures;
  progress.feesChecked = feePass.checked;
  progress.feesFilled = feePass.filled;
  progress.feesPending = feePass.pending;
  progress.feeCursor = feePass.cursor;

  const seen = new Set<string>();
  let events: Array<Record<string, unknown>> = [];
  try {
    const body = await trayGet("/internal/webhooks/events", {
      since_id: String(state.last_event_id || 0),
      limit: "50",
    });
    events = Array.isArray(body.events) ? (body.events as Array<Record<string, unknown>>) : [];
  } catch (error) {
    if (isLimit(error)) throw error;
  }

  for (const event of events) {
    if (progress.fetched >= BATCH) break;
    const id = Number(event.id);
    const key = orderIdFromEvent(event);
    if (!key) {
      if (Number.isFinite(id)) progress.eventCursor = Math.max(progress.eventCursor, id);
      continue;
    }
    await take(progress, seen, key, null);
    if (Number.isFinite(id)) progress.eventCursor = Math.max(progress.eventCursor, id);
  }

  const activeFilters = orderListFilters({
    backfillDone: state.backfill_done,
    watermark: state.watermark,
    today,
  });
  const sort = { enabled: true };
  const load = async (page: number) => {
    try {
      return await listPage(page, activeFilters, sort);
    } catch (error) {
      const rejected = error instanceof TrayRequestError && (error.status === 400 || error.status === 422);
      if (!rejected || Object.keys(activeFilters).length === 0) throw error;
      for (const key of Object.keys(activeFilters)) delete activeFilters[key];
      return listPage(page, activeFilters, sort);
    }
  };
  const ingest = async (orders: Array<Record<string, unknown>>) => {
    progress.listed += orders.length;
    let pendingLeft = false;
    for (const order of orders) {
      const key = orderKey(order.id);
      if (!key || seen.has(key)) continue;
      const storedOrder = await findOrder(key);
      const listedFee = positiveGatewayFee(order.payment_method_rate);
      if (storedOrder && listedFee != null && positiveGatewayFee(storedOrder.payment_fee) == null) {
        await saveOrder(storedOrder.id, { payment_fee: listedFee });
        storedOrder.payment_fee = listedFee;
        progress.feesFilled += 1;
      }
      if (!orderNeedsLoad(storedOrder, { modified: order.modified, payment_method_rate: order.payment_method_rate })) {
        progress.skipped += 1;
        continue;
      }
      if (progress.fetched >= BATCH) {
        pendingLeft = true;
        break;
      }
      await take(progress, seen, key, order.modified);
    }
    return pendingLeft;
  };
  if ((progress.page || 1) > 1 && progress.fetched < BATCH) {
    await ingest(await load(1));
  }
  let pages = 0;
  while (progress.fetched < BATCH && pages < MAX_LIST_PAGES) {
    const orders = await load(progress.page);
    pages += 1;
    if (orders.length === 0) {
      progress.backfillDone = true;
      progress.page = 1;
      break;
    }
    const pendingLeft = await ingest(orders);
    if (orders.length < 50) {
      if (!pendingLeft) {
        progress.backfillDone = true;
        progress.page = 1;
      }
      break;
    }
    if (pendingLeft) break;
    progress.page += 1;
  }
}

export async function runTraySync(options?: { force?: boolean }): Promise<SyncReport> {
  if (!trayConfigured()) return empty("nao_configurado", false);

  let state: SyncState | null;
  try {
    state = await claim(options?.force === true);
  } catch (error) {
    console.error("tray sync", error instanceof Error ? error.message : "erro");
    return empty("erro", false);
  }
  if (!state) return empty("aguardando", true);

  const today = saoPauloToday();
  const progress: Progress = {
    page: state.cursor_page || 1,
    eventCursor: state.last_event_id || 0,
    backfillDone: state.backfill_done,
    watermark: state.watermark,
    listed: 0,
    fetched: 0,
    upserted: 0,
    skipped: 0,
    cancellations: 0,
    failures: 0,
    feesChecked: 0,
    feesFilled: 0,
    feesPending: 0,
    feeCursor: state.fee_cursor,
  };

  try {
    await execute(state, progress, today);
    if (progress.backfillDone) progress.watermark = addIsoDays(today, -2);
    await finish("ok", null, progress);
    return reportFrom(progress, "ok", true);
  } catch (error) {
    const limited = isLimit(error);
    if (!limited) console.error("tray sync", error instanceof Error ? error.message : "erro");
    await finish(limited ? "limite" : "erro", limited ? "limite" : "erro", progress).catch(() => undefined);
    return reportFrom(progress, limited ? "limite" : "erro", false);
  }
}

export async function runPaymentFeeRefresh(options?: { force?: boolean }): Promise<SyncReport> {
  if (!trayConfigured()) return empty("nao_configurado", false);
  let state: SyncState | null;
  try {
    state = await claim(options?.force === true);
  } catch (error) {
    console.error("tray fee refresh", error instanceof Error ? error.message : "erro");
    return empty("erro", false);
  }
  if (!state) return empty("aguardando", true);
  const progress: Progress = {
    page: state.cursor_page || 1,
    eventCursor: state.last_event_id || 0,
    backfillDone: state.backfill_done,
    watermark: state.watermark,
    listed: 0,
    fetched: 0,
    upserted: 0,
    skipped: 0,
    cancellations: 0,
    failures: 0,
    feesChecked: 0,
    feesFilled: 0,
    feesPending: 0,
    feeCursor: state.fee_cursor,
  };
  try {
    const feePass = await refreshMissingFees(40, state.fee_cursor, Date.now() + 45_000);
    progress.fetched = feePass.checked;
    progress.upserted = feePass.checked - feePass.failures;
    progress.failures = feePass.failures;
    progress.feesChecked = feePass.checked;
    progress.feesFilled = feePass.filled;
    progress.feesPending = feePass.pending;
    progress.feeCursor = feePass.cursor;
    await finish("ok", null, progress);
    revalidatePath("/");
    revalidatePath("/pedidos");
    revalidatePath("/financeiro");
    return reportFrom(progress, "ok", true);
  } catch (error) {
    const limited = isLimit(error);
    if (!limited) console.error("tray fee refresh", error instanceof Error ? error.message : "erro");
    await finish(limited ? "limite" : "erro", limited ? "limite" : "erro", progress).catch(() => undefined);
    return reportFrom(progress, limited ? "limite" : "erro", false);
  }
}

export async function scheduleTraySync() {
  if (!trayConfigured()) return false;
  try {
    const report = await runTraySync({ force: false });
    if (report.upserted > 0 || report.cancellations > 0) {
      revalidatePath("/");
      revalidatePath("/pedidos");
      revalidatePath("/financeiro");
      revalidatePath("/cancelamentos");
      return true;
    }
    return false;
  } catch (error) {
    console.error("tray sync", error instanceof Error ? error.message : "erro");
    return false;
  }
}
