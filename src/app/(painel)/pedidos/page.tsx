import Link from "next/link";
import { addSheetRow } from "@/app/(painel)/pedidos/actions";
import { OrderSheet, type SheetMode, type SheetOrder } from "@/components/order-sheet";
import { PageSizeSelect } from "@/components/page-size-select";
import { requireTeam } from "@/lib/auth";
import { db } from "@/lib/db";
import { FINANCE_STATUS_OUT } from "@/lib/finance";
import { brl, monthLabel } from "@/lib/format";
import { ACCENTS, PLAIN, idPresence, likePattern, orderDigits } from "@/lib/order-filters";
import { needsAna } from "@/lib/order-rules";
import { taxPaymentText } from "@/lib/taxes";
import { OPEN_COMMERCIAL_STATUSES, ORIGINS, withCurrent } from "@/lib/lists";

const PAGE_SIZES = [30, 50, 100, 200];
const DEFAULT_PAGE_SIZE = 100;

function pageSizeOf(value: string | undefined) {
  const size = Number(value);
  return PAGE_SIZES.includes(size) ? size : DEFAULT_PAGE_SIZE;
}

const ABAS: { id: SheetMode; label: string; hint: string }[] = [
  { id: "pedidos", label: "Pedidos", hint: "Somente pedidos aprovados do mês, com compra ainda em aberto." },
  { id: "acompanhamento", label: "Acompanhamento", hint: "Pedidos em aberto. Pedidos com rastreio aparecem em Rastreio." },
  { id: "rastreio", label: "Rastreio", hint: "Códigos que ainda não foram marcados como entregues." },
  { id: "entregues", label: "Entregues", hint: "Arquivo. Desmarcar Entregue devolve o pedido para a lista aberta." },
];

const FILAS: Record<string, string> = {
  devolucao: "Devolução",
  alfandega: "Alfândega",
  sem_retorno: "Sem retorno",
  vindi: "A enviar Vindi",
  a_enviar: "A enviar",
  sem_rastreio: "Sem rastreio",
};

const COLUMNS =
  "id, label, order_key, origin, product_name, supplier_ref, supplier_name, supplier_purchase_date, purchased, purchase_amount, cpf_linked, tax_paid, delivered, tracking_code, tracking_situation, tracking_alert, tracking_correios, tracking_event_at, tracking_checked_at, purchase_date, payment_date, commercial_status, supplier_days, notes_internal, notes_robot, notes_human, notes_tray, exists(select 1 from ctl_integration_purchase_requests r where r.order_id = ctl_orders.id) as ana_requested";

export default async function PedidosPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    numero?: string;
    nome?: string;
    idref?: string;
    com_id?: string;
    fila?: string;
    aba?: string;
    page?: string;
    tamanho?: string;
    mes?: string;
    loja?: string;
    envio?: string;
    erro?: string;
    ok?: string;
  }>;
}) {
  const params = await searchParams;
  const aba = resolveAba(params.aba, params.fila);
  const pageSize = pageSizeOf(params.tamanho);
  const page = Math.max(Number(params.page || 1), 1);
  const numero = (params.numero || "").trim();
  const nome = (params.nome || "").trim();
  const idref = (params.idref || "").trim();
  const comId = idPresence(params.com_id);
  const legacy = numero || nome || idref || comId ? "" : (params.q || "").trim();
  const numeroLike = likePattern(numero);
  const nomeLike = likePattern(nome);
  const idLike = likePattern(idref);
  const legacyLike = likePattern(legacy);
  const digits = orderDigits(numero);
  const textSearch = Boolean(numero || nome || idref || legacy);
  const loja = params.loja === "ns" || params.loja === "newstore" ? params.loja : "";
  const envio = aba === "rastreio" && (params.envio === "nacional" || params.envio === "importacao") ? params.envio : "";
  const monthParam = (params.mes || "").trim();
  const month = monthParam === "todos" || textSearch
    ? ""
    : /^\d{4}-\d{2}$/.test(monthParam)
      ? monthParam
      : params.fila
        ? ""
        : aba === "pedidos"
          ? saoPauloMonth()
          : "";
  await requireTeam();
  const archive = aba === "entregues" && !textSearch;
  const sql = db();
  const filters: SheetFilters = {
    numero,
    nome,
    idref,
    legacy,
    numeroLike,
    nomeLike,
    idLike,
    legacyLike,
    digits,
    comId,
    textSearch,
    aba,
    fila: params.fila ?? "",
    month,
    loja,
    envio,
  };
  const [found, counted, macroRows, monthRows] = await Promise.all([
    sql<RawOrder[]>`
      select ${sql.unsafe(COLUMNS)}
      from ctl_orders
      ${sheetWhere(sql, filters)}
      ${sheetOrder(sql, archive, aba)}
      limit ${pageSize}
      offset ${(page - 1) * pageSize}
    `,
    sql<{ total_count: number }[]>`
      select count(*)::int as total_count
      from ctl_orders
      ${sheetWhere(sql, filters)}
    `,
    sql<{
      venda: string;
      compra: string;
      alfandega: string;
      frete: string;
      taxa: string;
      lucro: string;
    }[]>`
      select
        coalesce(sum(sale_amount), 0) as venda,
        coalesce(sum(purchase_amount), 0) as compra,
        coalesce(sum(import_tax), 0) as alfandega,
        coalesce(sum(shipping_cost), 0) as frete,
        coalesce(sum(payment_fee), 0) as taxa,
        coalesce(sum(coalesce(sale_amount, 0) - coalesce(purchase_amount, 0)
          - coalesce(import_tax, 0) - coalesce(shipping_cost, 0) - coalesce(payment_fee, 0)), 0) as lucro
      from ctl_orders
      ${sheetWhere(sql, aba === "pedidos" && month && !filteringForTotals(filters) ? { ...filters, aba: "financeiro" } : filters)}
    `,
    sql<{ month: string }[]>`
      select to_char(finance_month, 'YYYY-MM') as month
      from ctl_orders
      where finance_month is not null
      group by 1
      order by 1 desc
      limit 18
    `,
  ]);
  const count = counted[0]?.total_count ?? 0;
  const [payments, missingCounted] = await Promise.all([
    taxPayments(sql, found.map((order) => order.id)),
    aba === "acompanhamento" && !textSearch
      ? sql<{ missing_count: number }[]>`
          select count(*)::int as missing_count
          from ctl_orders
          where delivered = false
            and data_source in ('tray', 'bi')
            and (commercial_status is null or btrim(commercial_status) = '')
            and nullif(btrim(coalesce(tracking_code, '')), '') is null
        `
      : Promise.resolve([]),
  ]);
  const rows = found.map((order) => toSheetOrder(order, payments.get(order.id) ?? null));
  const pages = Math.max(Math.ceil((count ?? 0) / pageSize), 1);
  const missingStatus = missingCounted[0]?.missing_count ?? 0;
  const macro = macroRows[0];
  const months = monthRows.map((row) => row.month);
  const hint = ABAS.find((item) => item.id === aba)?.hint;
  const listQuery = { aba, numero, nome, idref, com_id: comId, fila: params.fila, tamanho: pageSize, mes: month || (monthParam === "todos" ? "todos" : ""), loja, envio };
  const filtering = Boolean(numero || nome || idref || comId || legacy || params.fila || loja || envio || monthParam === "todos" || (month && month !== saoPauloMonth()));
  const summary = filterSummary({ numero, nome, idref, comId, legacy, fila: params.fila, month });

  return (
    <div className="grid gap-4">
      <div>
        <h1 className="page-title">Pedidos</h1>
        <p className="text-muted">
          {count} {count === 1 ? "pedido" : "pedidos"}
          {summary ? ` · ${summary}` : ""}
          {hint ? ` · ${hint}` : ""}
          {pages > 1 ? ` · página ${Math.min(page, pages)} de ${pages}` : ""}
          {" "}
          A lista abre em leitura. Editar grava só o campo alterado.
        </p>
        {missingStatus > 0 ? (
          <p className="text-sm text-warn">
            {missingStatus} {missingStatus === 1 ? "pedido está" : "pedidos estão"} sem status e continuam nesta lista até alguém escolher.
          </p>
        ) : null}
      </div>
      {params.erro === "duplicado" ? (
        <p className="text-sm text-danger">Esse número já existe. A busca abaixo mostra a ficha.</p>
      ) : null}
      {params.erro === "salvar" || params.erro === "numero" ? (
        <p className="text-sm text-danger">Não foi possível incluir a linha.</p>
      ) : null}
      {params.erro === "ana" ? (
        <p className="text-sm text-danger">Não foi possível solicitar este pedido à Ana.</p>
      ) : null}
      {params.erro === "excluir" ? (
        <p className="text-sm text-danger">Não foi possível excluir o pedido.</p>
      ) : null}
      {params.erro === "envio" ? (
        <p className="text-sm text-danger">Este pedido tem um envio para a Europa em andamento. Cancele a reserva antes de excluir.</p>
      ) : null}
      {params.ok === "excluido" ? <p className="text-sm text-ok">Pedido excluído.</p> : null}
      <nav className="flex flex-wrap gap-2">
        {ABAS.map((item) => (
          <Link
            key={item.id}
            href={href({ ...listQuery, aba: item.id })}
            className={item.id === aba ? "button" : "button secondary"}
          >
            {item.label}
          </Link>
        ))}
      </nav>
      <form
        className="card grid items-end gap-3 lg:grid-cols-[minmax(0,0.7fr)_minmax(0,1fr)_minmax(0,0.8fr)_9rem_9rem_8rem_7rem_auto]"
        action="/pedidos"
      >
        <label className="grid gap-1 text-sm">
          Buscar pedido
          <input name="numero" defaultValue={numero || legacy} placeholder="Buscar pedido" autoComplete="off" />
        </label>
        <label className="grid gap-1 text-sm">
          Nome
          <input name="nome" defaultValue={nome} placeholder="produto" autoComplete="off" />
        </label>
        <label className="grid gap-1 text-sm">
          ID
          <input name="idref" defaultValue={idref} placeholder="código" autoComplete="off" />
        </label>
        <label className="grid gap-1 text-sm">
          Tem ID
          <select name="com_id" defaultValue={comId}>
            <option value="">Todos</option>
            <option value="com">Com ID</option>
            <option value="sem">Sem ID</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Loja
          <select name="loja" defaultValue={loja}>
            <option value="">Todas</option>
            <option value="newstore">New Store</option>
            <option value="ns">NS Relógios</option>
          </select>
        </label>
        {aba === "rastreio" ? (
          <label className="grid gap-1 text-sm">
            Tipo de envio
            <select name="envio" defaultValue={envio}>
              <option value="">Todos</option>
              <option value="nacional">Nacional</option>
              <option value="importacao">Importação</option>
            </select>
          </label>
        ) : null}
        <label className="grid gap-1 text-sm">
          Mês
          <select name="mes" defaultValue={month || "todos"}>
            <option value="todos">Todos</option>
            {Array.from(new Set([month, ...months].filter(Boolean))).map((item) => (
              <option key={item} value={item}>{monthLabel(item)}</option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Por página
          <PageSizeSelect value={pageSize} />
        </label>
        <input type="hidden" name="aba" value={aba} />
        {params.fila ? <input type="hidden" name="fila" value={params.fila} /> : null}
        <div className="flex gap-2">
          <button type="submit">Buscar</button>
          {filtering ? (
            <Link className="button secondary" href={href({ aba, tamanho: pageSize })}>
              Limpar
            </Link>
          ) : null}
        </div>
      </form>
      {aba === "pedidos" && macro ? (
        <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
          <article className="card stat stat-sale">
            <p className="kicker">Venda</p>
            <p className="num mt-2 text-2xl font-medium tracking-tight">{brl(macro.venda)}</p>
          </article>
          <article className="card stat stat-cost">
            <p className="kicker">Compra</p>
            <p className="num mt-2 text-2xl font-medium tracking-tight">{brl(macro.compra)}</p>
          </article>
          <article className="card stat stat-warn">
            <p className="kicker">Alfândega</p>
            <p className="num mt-2 text-2xl font-medium tracking-tight">{brl(macro.alfandega)}</p>
          </article>
          <article className="card stat stat-info">
            <p className="kicker">Frete</p>
            <p className="num mt-2 text-2xl font-medium tracking-tight">{brl(macro.frete)}</p>
          </article>
          <article className="card stat">
            <p className="kicker">Taxa de pagamento</p>
            <p className="num mt-2 text-2xl font-medium tracking-tight">{brl(macro.taxa)}</p>
          </article>
          <article className="card stat">
            <p className="kicker">Lucro</p>
            <p className={`num mt-2 text-2xl font-medium tracking-tight ${Number(macro.lucro) < 0 ? "text-danger" : "text-ok"}`}>{brl(macro.lucro)}</p>
          </article>
        </section>
      ) : null}
      {aba === "pedidos" && !textSearch && !comId ? (
        <details className="card">
          <summary className="section-title">Novo envio</summary>
          <form action={addSheetRow} className="mt-3 grid items-end gap-3 md:grid-cols-[1fr_14rem_1fr_auto]">
            <label className="grid gap-1 text-sm">
              Pedido
              <input name="label" required placeholder="26086 ou 26086 (mido)" />
            </label>
            <label className="grid gap-1 text-sm">
              Origem
              <select name="origin" defaultValue="">
                <option value="">Escolher fornecedor</option>
                {withCurrent(ORIGINS, "").map((origin) => (
                  <option key={origin} value={origin}>{origin}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              Produto
              <input name="product_name" placeholder="opcional" />
            </label>
            <button type="submit">Incluir</button>
          </form>
        </details>
      ) : null}
      <OrderSheet
        rows={rows}
        mode={aba}
        returnTo={href(listQuery)}
        emptyLabel={filtering ? "Nenhum pedido com esses filtros." : undefined}
      />
      {pages > 1 ? (
        <div className="flex gap-3 text-sm">
          {page > 1 ? (
            <Link className="button secondary" href={href({ ...listQuery, page: page - 1 })}>
              Anterior
            </Link>
          ) : null}
          <span className="self-center text-muted">
            {rows.length} nesta página · {count} pedidos
          </span>
          {page < pages ? (
            <Link className="button secondary" href={href({ ...listQuery, page: page + 1 })}>
              Próxima
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type RawOrder = Omit<SheetOrder, "tracking_event_local" | "tracking_checked_local" | "days_open" | "tax_payment"> & {
  tracking_event_at: string | null;
  tracking_checked_at: string | null;
};

function toSheetOrder(order: RawOrder, taxPayment: string | null): SheetOrder {
  return {
    ...order,
    ana_requested: Boolean(order.ana_requested),
    ana_needed: needsAna(order),
    tax_payment: taxPayment,
    tracking_event_local: saoPauloLocal(order.tracking_event_at),
    tracking_checked_local: saoPauloLocal(order.tracking_checked_at),
    days_open: daysSince(order.purchase_date),
  };
}

async function taxPayments(sql: ReturnType<typeof db>, ids: string[]) {
  const payments = new Map<string, string>();
  if (!ids.length) return payments;
  let found: { order_id: string; order_key: string; amount: string | null; linha: string | null }[] = [];
  try {
    found = await sql<{ order_id: string; order_key: string; amount: string | null; linha: string | null }[]>`
    select distinct on (t.order_id)
      t.order_id,
      o.order_key,
      coalesce(b.amount, t.tax_amount) as amount,
      coalesce(nullif(btrim(t.linha_digitavel), ''), b.linha_digitavel) as linha
    from ctl_correios_taxas t
    join ctl_orders o on o.id = t.order_id
    left join lateral (
      select amount, linha_digitavel
      from ctl_correios_boletos
      where tax_id = t.id
      order by downloaded_at desc
      limit 1
    ) b on true
    where t.order_id in ${sql(ids)}
      and not o.tax_paid
      and coalesce(o.commercial_status, '') not ilike '%cancel%'
      and t.payment_status in ('pending', 'awaiting_payment', 'boleto_pending', 'boleto_generated')
      and upper(btrim(t.tracking_code)) = upper(btrim(o.tracking_code))
    order by t.order_id, t.updated_at desc
  `;
  } catch (error) {
    if ((error as { code?: string }).code !== "42P01") throw error;
  }
  for (const row of found) {
    const text = taxPaymentText({ orderKey: row.order_key, amount: row.amount, linha: row.linha });
    if (text) payments.set(row.order_id, text);
  }
  return payments;
}

function filteringForTotals(filters: SheetFilters) {
  return Boolean(filters.textSearch || filters.comId || filters.fila || filters.loja);
}

type SheetFilters = {
  numero: string;
  nome: string;
  idref: string;
  legacy: string;
  numeroLike: string;
  nomeLike: string;
  idLike: string;
  legacyLike: string;
  digits: string;
  comId: "" | "com" | "sem";
  textSearch: boolean;
  aba: SheetMode | "financeiro";
  envio: "" | "nacional" | "importacao";
  fila: string;
  month: string;
  loja: "" | "ns" | "newstore";
};

type SqlTag = ReturnType<typeof db>;

function sheetWhere(sql: SqlTag, filters: SheetFilters) {
  return sql`
    where true
    ${numeroClause(sql, filters)}
    ${nomeClause(sql, filters)}
    ${idClause(sql, filters)}
    ${legacyClause(sql, filters)}
    ${idPresenceClause(sql, filters)}
    ${abaClause(sql, filters)}
    ${approvedClause(sql, filters)}
    ${monthClause(sql, filters)}
    ${filaClause(sql, filters)}
    ${storeClause(sql, filters)}
  `;
}

function numeroClause(sql: SqlTag, filters: SheetFilters) {
  if (!filters.numero) return sql``;
  const folded = sql`translate(lower(coalesce(label, '')), ${ACCENTS}, ${PLAIN}) ilike ${filters.numeroLike}`;
  if (!filters.digits) {
    return sql`and (order_key ilike ${filters.numeroLike} or ${folded})`;
  }
  return sql`and (order_key ilike ${filters.numeroLike} or ${folded} or order_key = ${filters.digits})`;
}

function nomeClause(sql: SqlTag, filters: SheetFilters) {
  if (!filters.nome) return sql``;
  return sql`and translate(lower(coalesce(product_name, '')), ${ACCENTS}, ${PLAIN}) ilike ${filters.nomeLike}`;
}

function idClause(sql: SqlTag, filters: SheetFilters) {
  if (!filters.idref) return sql``;
  return sql`and translate(lower(coalesce(supplier_ref, '')), ${ACCENTS}, ${PLAIN}) ilike ${filters.idLike}`;
}

function legacyClause(sql: SqlTag, filters: SheetFilters) {
  if (!filters.legacy) return sql``;
  return sql`and (
    order_key ilike ${filters.legacyLike}
    or translate(lower(coalesce(label, '')), ${ACCENTS}, ${PLAIN}) ilike ${filters.legacyLike}
    or translate(lower(coalesce(product_name, '')), ${ACCENTS}, ${PLAIN}) ilike ${filters.legacyLike}
    or translate(lower(coalesce(supplier_ref, '')), ${ACCENTS}, ${PLAIN}) ilike ${filters.legacyLike}
    or tracking_code ilike ${filters.legacyLike}
    or translate(lower(coalesce(origin, '')), ${ACCENTS}, ${PLAIN}) ilike ${filters.legacyLike}
  )`;
}

function idPresenceClause(sql: SqlTag, filters: SheetFilters) {
  if (filters.comId === "com") return sql`and nullif(btrim(coalesce(supplier_ref, '')), '') is not null`;
  if (filters.comId === "sem") return sql`and nullif(btrim(coalesce(supplier_ref, '')), '') is null`;
  return sql``;
}

function abaClause(sql: SqlTag, filters: SheetFilters) {
  if (filters.textSearch || filters.fila === "sem_rastreio" || filters.fila === "a_enviar") return sql``;
  if (filters.aba === "financeiro") return sql``;
  if (filters.aba === "pedidos") {
    return sql`and delivered = false and purchased is not true and (origin is not null or tray_modified_at is not null)`;
  }
  if (filters.aba === "acompanhamento") {
    return sql`and delivered = false
    and nullif(btrim(tracking_code), '') is null and (
      commercial_status in ${sql(OPEN_COMMERCIAL_STATUSES)}
      or (
        data_source in ('tray', 'bi')
        and (commercial_status is null or btrim(commercial_status) = '')
      )
    )`;
  }
  if (filters.aba === "rastreio") {
    const national = sql`(coalesce(origin, '') in ('Brasil', 'Pronta entrega')
      or btrim(tracking_code) ~* '^(AD|AE|AB)[0-9]{9}BR$')`;
    const shipment = filters.envio === "nacional" ? sql`and ${national}`
      : filters.envio === "importacao" ? sql`and not ${national}
        and btrim(tracking_code) ~* '^(LX|NN|LA|LW)[0-9]{9}[A-Z]{2}$|^1Z[A-Z0-9]{16}$'`
      : sql``;
    return sql`and delivered = false and nullif(btrim(tracking_code), '') is not null
      and coalesce(commercial_status, '') not ilike '%cancel%' ${shipment}`;
  }
  return sql`and delivered = true`;
}

function approvedClause(sql: SqlTag, filters: SheetFilters) {
  if ((filters.aba !== "pedidos" && filters.aba !== "financeiro") || filters.textSearch) return sql``;
  return sql`and coalesce(commercial_status, '') !~* ${FINANCE_STATUS_OUT}
    and (data_source is distinct from 'tray' or sale_amount is not null or payment_date is not null)`;
}

function monthClause(sql: SqlTag, filters: SheetFilters) {
  if (!filters.month) return sql``;
  const start = `${filters.month}-01`;
  if (filters.aba === "financeiro") return sql`and finance_month = ${start}::date`;
  const next = nextMonth(filters.month);
  return sql`and (
    finance_month = ${start}::date
    or (
      finance_month is null
      and coalesce(payment_date, purchase_date) >= ${start}::date
      and coalesce(payment_date, purchase_date) < ${next}::date
    )
  )`;
}

function storeClause(sql: SqlTag, filters: SheetFilters) {
  if (filters.loja === "ns") {
    return sql`and (order_key like '1490060:%' or coalesce(label, '') ilike '%1490060%')`;
  }
  if (filters.loja === "newstore") {
    return sql`and (
      order_key like '687890:%'
      or (
        data_source in ('tray', 'bi')
        and order_key !~ '^1490060:'
        and coalesce(label, '') not ilike '%1490060%'
      )
    )`;
  }
  return sql``;
}

function filaClause(sql: SqlTag, filters: SheetFilters) {
  if (filters.fila === "devolucao") return sql`and tracking_situation ilike '%DEVOLU%'`;
  if (filters.fila === "alfandega") return sql`and tracking_situation ilike '%ALF%'`;
  if (filters.fila === "sem_retorno") return sql`and tracking_situation ilike '%Sem retorno%'`;
  if (filters.fila === "vindi") return sql`and commercial_status = 'A ENVIAR VINDI'`;
  if (filters.fila === "a_enviar") return sql`and delivered = false and commercial_status = 'A ENVIAR'`;
  if (filters.fila === "sem_rastreio") {
    return sql`and delivered = false
      and nullif(btrim(coalesce(tracking_code, '')), '') is null
      and coalesce(commercial_status, '') !~* ${FINANCE_STATUS_OUT}
      and (sale_amount is not null or payment_date is not null)`;
  }
  return sql``;
}

function sheetOrder(sql: SqlTag, archive: boolean, aba: SheetMode) {
  const missingFirst = aba === "acompanhamento"
    ? sql`case when commercial_status is null or btrim(coalesce(commercial_status, '')) = '' then 0 else 1 end,`
    : sql``;
  if (archive) return sql`order by updated_at desc nulls last, coalesce(label, order_key)`;
  return sql`
    order by
      ${missingFirst}
      case when order_key ~ '^[0-9]+$' then 0 else 1 end,
      case when order_key ~ '^[0-9]+$' then order_key::numeric end desc nulls last,
      coalesce(label, order_key)
  `;
}

function resolveAba(aba: string | undefined, fila: string | undefined): SheetMode {
  if (aba === "pedidos" || aba === "acompanhamento" || aba === "rastreio" || aba === "entregues") return aba;
  if (fila === "vindi" || fila === "a_enviar") return "acompanhamento";
  if (fila === "sem_rastreio") return "pedidos";
  if (fila) return "rastreio";
  return "pedidos";
}

function daysSince(value: string | null) {
  if (!value) return null;
  const start = new Date(`${String(value).slice(0, 10)}T00:00:00-03:00`);
  if (Number.isNaN(start.getTime())) return null;
  const now = new Date();
  const today = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  const startDay = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  const todayDay = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.floor((todayDay - startDay) / 86400000);
}

function saoPauloLocal(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

function filterSummary(filters: {
  numero: string;
  nome: string;
  idref: string;
  comId: string;
  legacy: string;
  fila?: string;
  month?: string;
}) {
  if (filters.fila) return FILAS[filters.fila] || filters.fila;
  const parts = [
    filters.month ? monthLabel(filters.month) : "",
    filters.numero ? `número ${filters.numero}` : "",
    filters.nome ? `nome ${filters.nome}` : "",
    filters.idref ? `ID ${filters.idref}` : "",
    filters.comId === "com" ? "com ID" : "",
    filters.comId === "sem" ? "sem ID" : "",
    filters.legacy ? "busca" : "",
  ].filter(Boolean);
  return parts.join(", ");
}

function href(params: {
  numero?: string;
  nome?: string;
  idref?: string;
  com_id?: string;
  fila?: string;
  aba?: string;
  page?: number;
  tamanho?: number;
  mes?: string;
  loja?: string;
  envio?: string;
}) {
  const search = new URLSearchParams();
  if (params.aba) search.set("aba", params.aba);
  if (params.numero) search.set("numero", params.numero);
  if (params.nome) search.set("nome", params.nome);
  if (params.idref) search.set("idref", params.idref);
  if (params.com_id === "com" || params.com_id === "sem") search.set("com_id", params.com_id);
  if (params.fila) search.set("fila", params.fila);
  if (params.mes) search.set("mes", params.mes);
  if (params.envio) search.set("envio", params.envio);
  if (params.loja === "ns" || params.loja === "newstore") search.set("loja", params.loja);
  if (params.tamanho && params.tamanho !== DEFAULT_PAGE_SIZE) search.set("tamanho", String(params.tamanho));
  if (params.page && params.page > 1) search.set("page", String(params.page));
  const query = search.toString();
  return query ? `/pedidos?${query}` : "/pedidos";
}

function saoPauloMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  return `${year}-${month}`;
}

function nextMonth(month: string) {
  const [year, mon] = month.split("-").map(Number);
  const date = new Date(Date.UTC(year, mon, 1));
  return date.toISOString().slice(0, 10);
}
