import Link from "next/link";
import { refreshMonthPaymentFees, saveGoal } from "@/app/(painel)/financeiro/actions";
import { SyncButton } from "@/components/sync-button";
import { requireTeam } from "@/lib/auth";
import { db } from "@/lib/db";
import { FINANCE_STATUS_OUT, financeSlices, isSheetLojaNova, marginOnComplete, monthSummary, needsImportTaxAmount } from "@/lib/finance";
import { estimateLucroReal } from "@/lib/finance-lucro-real";
import { refundTotal } from "@/lib/refunds";
import { readSheetExpenses } from "@/lib/sheet-expenses";
import { TaxQueue } from "./tax-queue";
import { FLOW_LABEL, asNumber, brl, monthLabel, percent } from "@/lib/format";

function pedidos(count: number) {
  return `${count} ${count === 1 ? "pedido" : "pedidos"}`;
}

type Gap = "compra" | "alfandega" | "envio";

function gapOf(value: string | undefined): Gap | null {
  if (value === "compra" || value === "alfandega" || value === "envio") return value;
  return null;
}

function missingGaps(order: {
  sale_amount: unknown;
  purchase_amount: unknown;
  import_tax: unknown;
  delivered?: boolean;
  tracking_code?: string | null;
  tracking_situation?: string | null;
  tax_identified_at?: string | null;
  shipping_cost: unknown;
  origin?: string | null;
  label?: string | null;
}): Gap[] {
  if (asNumber(order.sale_amount) == null) return [];
  const gaps: Gap[] = [];
  if (asNumber(order.purchase_amount) == null) gaps.push("compra");
  if (asNumber(order.import_tax) == null && needsImportTaxAmount(order)) gaps.push("alfandega");
  if (asNumber(order.shipping_cost) == null) gaps.push("envio");
  return gaps;
}

function gapLabel(gap: Gap) {
  if (gap === "compra") return "compra";
  if (gap === "alfandega") return "alfândega";
  return "envio";
}

function gapHref(month: string, current: Gap | null, gap: Gap, view: string) {
  const base = view === "pendencias" ? `/financeiro?month=${month}&aba=pendencias` : `/financeiro?month=${month}`;
  if (current === gap) return base;
  return `${base}&falta=${gap}#faltas`;
}

function plain(value: string | null) {
  if (!value) return "";
  const text = value.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function GapCard({ href, label, count, active }: { href: string; label: string; count: number; active: boolean }) {
  return (
    <Link href={href} className={`card stat block ${active ? "border-ink" : ""}`}>
      <p className="kicker">{label}</p>
      <p className={`num mt-2 text-4xl font-medium tracking-tight ${count ? "text-danger" : ""}`}>{count}</p>
      <p className="mt-1 text-sm text-muted">{count ? (active ? "Ocultar a lista" : "Ver os pedidos") : "Nada em aberto"}</p>
    </Link>
  );
}

export default async function FinanceiroPage({
  searchParams,
}: {
  searchParams: Promise<{
    month?: string;
    erro?: string;
    falta?: string;
    aba?: string;
    status?: string;
    ok?: string;
    icms?: string;
    tarifas?: string;
  }>;
}) {
  const params = await searchParams;
  await requireTeam();
  if (params.aba === "taxas") {
    return <TaxQueue status={params.status} error={params.erro} ok={params.ok} month={params.month} />;
  }
  const icmsCreditFactor = params.icms === "70" ? 0.7 : 1;
  const sql = db();
  const [goals, monthRows, cashMonths] = await Promise.all([
    sql<{ month: string; target_amount: string }[]>`
      select month, target_amount from ctl_monthly_goals order by month desc
    `,
    sql<{ finance_month: string }[]>`
      select finance_month from ctl_orders
      where finance_month is not null
      order by finance_month desc
      limit 1000
    `,
    sql<{ month: string }[]>`
      select distinct date_trunc('month', done_date)::date as month
      from ctl_cancellations where done_date is not null
        and coalesce(status, '') !~* 'aguard|pendente'
      union
      select distinct date_trunc('month', tax_paid_date)::date from ctl_orders where tax_paid_date is not null
    `,
  ]);
  const months = [
    ...new Set(
      [
        ...goals.map((goal) => String(goal.month).slice(0, 7)),
        ...monthRows.map((row) => String(row.finance_month).slice(0, 7)),
        ...cashMonths.map((row) => String(row.month).slice(0, 7)),
      ].filter((month) => /^\d{4}-\d{2}$/.test(month)),
    ),
  ].sort((a, b) => b.localeCompare(a));
  const selected = params.month && months.includes(params.month) ? params.month : months[0];
  if (!selected) {
    return <div className="grid gap-4"><p>Nenhum mês financeiro importado.</p><Link className="button w-fit" href="/financeiro?aba=taxas">Abrir fila de taxas</Link></div>;
  }
  const monthDate = `${selected}-01`;
  const goal = goals.find((item) => String(item.month).slice(0, 7) === selected);
  const nextMonthDate = new Date(`${monthDate}T00:00:00Z`);
  nextMonthDate.setUTCMonth(nextMonthDate.getUTCMonth() + 1);
  const monthEnd = nextMonthDate.toISOString().slice(0, 10);
  const [orders, refunds, [taxPayments], sheetExpenses] = await Promise.all([sql<
    {
      id: string;
      label: string | null;
      order_key: string;
      flow: string;
      reference: string | null;
      product_name: string | null;
      sourcing_status: string | null;
      origin: string | null;
      purchased: boolean;
      sale_amount: string | null;
      purchase_amount: string | null;
      payment_fee: string | null;
      payment_fee_check_status: string | null;
      shipping_cost: string | null;
      import_tax: string | null;
      delivered: boolean;
      tracking_code: string | null;
      tracking_situation: string | null;
      tax_identified_at: string | null;
      gain_amount: string | null;
    }[]
  >`
    select id, label, order_key, flow, origin, reference, product_name, sourcing_status, purchased,
      sale_amount, purchase_amount, payment_fee, payment_fee_check_status, shipping_cost, import_tax, tax_identified_at, gain_amount, delivered, tracking_code, tracking_situation
    from ctl_orders
    where finance_month = ${monthDate}
      and coalesce(commercial_status, '') !~* ${FINANCE_STATUS_OUT}
      and (
        data_source is distinct from 'tray'
        or sale_amount is not null
        or payment_date is not null
      )
    order by flow, order_key desc
  `, sql<{ done_date: string | null; amount: string | null }[]>`
    select done_date, amount from ctl_cancellations
    where done_date >= ${monthDate} and done_date < ${monthEnd}
      and coalesce(status, '') !~* 'aguard|pendente'
  `, sql<{ total: string; count: number; undated: number }[]>`
    select
      coalesce(sum(import_tax) filter (where tax_paid_date is not null), 0)::text as total,
      count(import_tax) filter (where tax_paid_date is not null)::int as count,
      count(*) filter (where tax_paid_date is null)::int as undated
    from ctl_orders
    where tax_paid and (
      (tax_paid_date >= ${monthDate}::date and tax_paid_date < ${monthEnd}::date)
      or (tax_paid_date is null and finance_month = ${monthDate}::date)
    )
  `, readSheetExpenses(monthDate)]);
  const summary = monthSummary(orders ?? [], asNumber(goal?.target_amount), selected);
  const slices = financeSlices(orders ?? [], selected);
  const storeLine = slices
    .filter((slice) => slice.key === "loja-nova" || slice.key === "loja-antiga")
    .map((slice) => `${slice.label} ${brl(slice.summary.vendas)}`)
    .join(" · ");
  const lucroReal = estimateLucroReal(orders ?? [], { icmsCreditFactor });
  const falta = gapOf(params.falta);
  const view = params.aba === "pedidos" || params.aba === "pendencias" || params.aba === "impostos" ? params.aba : "resumo";
  const complete = marginOnComplete(orders ?? []);
  const incomplete = (orders ?? []).filter((order) => {
    const gaps = missingGaps(order);
    if (!gaps.length) return false;
    if (falta === "compra") return gaps.includes("compra");
    if (falta === "alfandega") return gaps.includes("alfandega");
    if (falta === "envio") return gaps.includes("envio");
    return true;
  });
  const refunded = refundTotal(refunds, selected);
  const refundsWithoutAmount = refunds.filter((refund) => refund.amount == null).length;
  const importTaxesWithoutAmount = orders.filter((order) => order.tax_identified_at && order.import_tax == null).length;
  const negativeCosts = orders.filter((order) =>
    [order.purchase_amount, order.payment_fee, order.shipping_cost, order.import_tax].some((value) => {
      const numeric = asNumber(value);
      return numeric != null && numeric < 0;
    }),
  ).length;
  const ordersWithoutGatewayFee = orders.filter((order) => (asNumber(order.sale_amount) ?? 0) > 0 && !asNumber(order.payment_fee));
  const checkedWithoutFee = ordersWithoutGatewayFee.filter((order) => order.payment_fee_check_status === "sem_tarifa").length;
  const inconclusiveFeeChecks = ordersWithoutGatewayFee.filter((order) => order.payment_fee_check_status === "erro").length;
  const feeNotice = {
    ok: "Consulta do mês concluída.",
    aguardando: "Já há uma sincronização em andamento.",
    limite: "A Tray pausou as consultas por limite de requisições.",
    indisponivel: "Não foi possível consultar a Tray.",
  }[params.tarifas ?? ""];
  const gaps = [
    summary.semCompra ? `custo de compra em ${pedidos(summary.semCompra)}` : null,
    summary.semTaxa ? `taxa da máquina em ${pedidos(summary.semTaxa)}` : null,
    summary.semEnvio ? `envio em ${pedidos(summary.semEnvio)}` : null,
    summary.semAlfandega ? `taxa de importação em ${pedidos(summary.semAlfandega)}` : null,
  ].filter((item): item is string => Boolean(item));

  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Controle financeiro de {monthLabel(selected)}</h1>
          <p className="max-w-3xl text-sm text-muted">
            Vendas e mês vêm das lojas. Frete, produto e rastreio vêm do pedido. Custo de compra, taxa da máquina,
            alfândega e o status da compra ficam na ficha. Pronta entrega e origem Brasil não exigem alfândega.
            Entram os pedidos com venda lançada, inclusive Aguardando Vindi. Fora da conta: cancelado e aguardando pagamento.
            A taxa de pagamento entra quando a Tray informa a taxa do meio de pagamento.
          </p>
        </div>
        <form className="flex flex-wrap items-center gap-2" action="/financeiro">
          <select name="month" defaultValue={selected} style={{ width: "auto" }}>
            {months.map((month) => (
              <option key={month} value={month}>
                {monthLabel(month)}
              </option>
            ))}
          </select>
          <button type="submit">Ver mês</button>
        </form>
      </div>
      {params.erro ? <p className="text-sm text-danger">Não foi possível salvar a meta.</p> : null}

      <FinanceTabs month={selected} view={view} />

      {view === "resumo" ? <>
      <section className="grid gap-3 sm:grid-cols-3">
        <article className="card stat stat-sale">
          <p className="kicker">Venda</p>
          <p className="num mt-2 text-3xl font-medium tracking-tight">{brl(summary.vendasLojas)}</p>
          <p className="mt-1 text-sm text-muted">
            {storeLine ? `${storeLine}. ` : ""}
            Cada pedido entra uma vez no total.
          </p>
        </article>
        <article className="card stat stat-cost">
          <p className="kicker">Custo por pedido</p>
          <p className="num mt-2 text-3xl font-medium tracking-tight text-danger">{brl(summary.custoTotal)}</p>
          <dl className="mt-2 grid gap-1 text-sm">
            <div className="flex justify-between gap-3"><dt>Compra</dt><dd className="num">{brl(summary.custoCompra)}</dd></div>
            <div className="flex justify-between gap-3"><dt>Frete</dt><dd className="num">{brl(summary.frete)}</dd></div>
            <div className="flex justify-between gap-3"><dt>Alfândega</dt><dd className="num">{brl(summary.alfandega)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted">Taxa da máquina</dt><dd className="num text-muted">{summary.taxaMaquina === 0 && summary.semTaxa ? "Sem dados da operadora" : brl(summary.taxaMaquina)}</dd></div>
          </dl>
        </article>
        <article className="card stat stat-profit">
          <p className="kicker">Lucro</p>
          <p className={`num mt-2 text-3xl font-medium tracking-tight ${summary.resultado < 0 ? "text-danger" : "text-ok"}`}>
            {brl(summary.resultado)}
          </p>
          <p className={`mt-1 text-sm ${gaps.length ? "text-warn" : "text-muted"}`}>
            {gaps.length ? `Lucro parcial. Falta lançar ${gaps.join(", ")}. ` : ""}
            Margem dos pedidos completos {percent(complete.margem)}.
          </p>
        </article>
      </section>

      {sheetExpenses ? (
        <section className="card overflow-x-auto">
          <h2 className="section-title">Taxas e envios no critério da planilha</h2>
          <p className="mt-1 text-sm text-muted">{sheetExpenses.source}. A coluna da planilha soma os lançamentos do mês.</p>
          <table className="mt-3">
            <thead><tr><th>Encargo</th><th>Planilha</th><th>Pedidos do mês no sistema</th></tr></thead>
            <tbody>
              <tr>
                <td>Taxa do gateway</td>
                <td className="num">{sheetExpenses.paymentFee == null ? "Sem lançamentos" : brl(sheetExpenses.paymentFee)}</td>
                <td className="num">{summary.semTaxa && summary.taxaMaquina === 0 ? "Sem dados da operadora" : brl(summary.taxaMaquina)}</td>
              </tr>
              <tr>
                <td>Frete</td>
                <td className="num">{sheetExpenses.shipping == null ? "Sem lançamentos" : brl(sheetExpenses.shipping)}</td>
                <td className="num">{brl(summary.frete)}</td>
              </tr>
              <tr>
                <td>Alfândega</td>
                <td className="num">{brl(sheetExpenses.customs)} · {sheetExpenses.customsEntries} lançamentos</td>
                <td className="num">{brl(summary.alfandega)}</td>
              </tr>
              <tr className="font-semibold">
                <td>Total de taxas e envios</td>
                <td className="num">{brl(sheetExpenses.total)}</td>
                <td className="num">{brl(summary.taxas)}</td>
              </tr>
            </tbody>
          </table>
          <p className="mt-3 text-sm text-muted">Diferença de encargos de {brl(sheetExpenses.total - summary.taxas)}. A planilha registra as cobranças de alfândega no bloco TAXAS, inclusive de pedidos anteriores, sem datas de pagamento.</p>
          <p className="mt-2 text-sm">
            Com as vendas e compras registradas no sistema, aplicar os encargos da planilha dá custo de <strong>{brl(summary.custoCompra + sheetExpenses.total)}</strong> e resultado parcial de <strong>{brl(summary.vendas - summary.custoCompra - sheetExpenses.total)}</strong>.
          </p>
        </section>
      ) : null}

      {summary.semTaxa > 0 ? (
        <section className="card flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="section-title">Tarifas do gateway</h2>
            <p className="mt-1 text-sm text-muted">
              {pedidos(summary.semTaxa)} sem tarifa registrada. {checkedWithoutFee} com consulta sem tarifa na Tray.
              {inconclusiveFeeChecks ? ` ${inconclusiveFeeChecks} com consulta inconclusiva.` : ""}
            </p>
            {feeNotice ? <p className="mt-1 text-sm" role="status">{feeNotice}</p> : null}
          </div>
          <form action={refreshMonthPaymentFees}>
            <input type="hidden" name="month" value={selected} />
            <SyncButton idle="Consultar tarifas do mês" pendingLabel="Consultando…" />
          </form>
        </section>
      ) : null}

      {slices.length ? (
        <section className="card overflow-x-auto">
          <h2 className="section-title">Por loja</h2>
          <p className="mt-1 text-sm text-muted">
            O total das lojas soma as vendas de pronta entrega e sob encomenda.
          </p>
          <table className="mt-3">
            <thead>
              <tr>
                <th>Loja</th>
                <th>Venda</th>
                <th>Custo de compra</th>
                <th>Frete</th>
                <th>Taxa de alfândega</th>
                <th>Taxa da máquina</th>
                <th>Custo</th>
                <th>Lucro</th>
              </tr>
            </thead>
            <tbody>
              {slices.map((slice) => (
                <tr key={slice.key}>
                  <td>{slice.label}</td>
                  <td className="num">{brl(slice.summary.vendas)}</td>
                  <td className="num text-danger">{brl(slice.summary.custoCompra)}</td>
                  <td className="num text-danger">{brl(slice.summary.frete)}</td>
                  <td className="num text-danger">{brl(slice.summary.alfandega)}</td>
                  <td className="num text-danger">{slice.summary.taxaMaquina === 0 && slice.summary.semTaxa ? "—" : brl(slice.summary.taxaMaquina)}</td>
                  <td className="num text-danger">{brl(slice.summary.custoTotal)}</td>
                  <td className={`num ${slice.summary.resultado < 0 ? "text-danger" : "text-ok"}`}>
                    {brl(slice.summary.resultado)}
                  </td>
                </tr>
              ))}
              <tr>
                <td>Total (nova + antiga)</td>
                <td className="num">{brl(summary.vendasLojas)}</td>
                <td className="num text-danger">{brl(summary.custoCompra)}</td>
                <td className="num text-danger">{brl(summary.frete)}</td>
                <td className="num text-danger">{brl(summary.alfandega)}</td>
                <td className="num text-danger">{summary.taxaMaquina === 0 && summary.semTaxa ? "—" : brl(summary.taxaMaquina)}</td>
                <td className="num text-danger">{brl(summary.custoTotal)}</td>
                <td className={`num ${summary.resultado < 0 ? "text-danger" : "text-ok"}`}>{brl(summary.resultado)}</td>
              </tr>
            </tbody>
          </table>
        </section>
      ) : null}
      </> : null}

      {view === "resumo" || view === "pendencias" ? (
      <section className="grid gap-3 sm:grid-cols-3">
        <GapCard
          href={gapHref(selected, falta, "compra", view)}
          label="Sem preço de compra"
          count={summary.semCompra}
          active={falta === "compra"}
        />
        <GapCard
          href={gapHref(selected, falta, "alfandega", view)}
          label="Sem taxa alfandegária"
          count={summary.semAlfandega}
          active={falta === "alfandega"}
        />
        <GapCard
          href={gapHref(selected, falta, "envio", view)}
          label="Sem custo de envio"
          count={summary.semEnvio}
          active={falta === "envio"}
        />
      </section>
      ) : null}

      {view === "pendencias" || (view === "resumo" && falta) ? (
      <section id="faltas" className="card overflow-x-auto">
        <h2 className="section-title">
          {falta === "compra"
            ? "Sem preço de compra"
            : falta === "alfandega"
              ? "Sem taxa alfandegária"
              : falta === "envio"
                ? "Sem custo de envio"
                : "Pedidos com lançamento faltando"}
        </h2>
        <p className="mt-1 text-sm text-muted">
          {incomplete.length
            ? `${pedidos(incomplete.length)} com venda e ${falta ? gapLabel(falta) : "pelo menos um desses valores"} em branco.`
            : falta
              ? `Nenhum pedido com venda está sem ${gapLabel(falta)}.`
              : "Nenhum pedido com venda está sem compra, alfândega ou envio."}
        </p>
        {incomplete.length ? (
          <table className="mt-3">
            <thead>
              <tr>
                <th>Pedido</th>
                <th>Venda</th>
                <th>Compra</th>
                <th>Alfândega</th>
                <th>Envio</th>
                <th>Falta</th>
              </tr>
            </thead>
            <tbody>
              {incomplete.map((order) => {
                const pending = missingGaps(order);
                return (
                  <tr key={order.id}>
                    <td>
                      <Link href={`/pedidos/${order.id}`} className="underline">
                        {order.label || order.order_key}
                      </Link>
                      <div className="text-xs text-muted">{plain(order.product_name || order.reference)}</div>
                    </td>
                    <td className="num">{brl(order.sale_amount)}</td>
                    <td className={`num ${pending.includes("compra") ? "text-danger" : ""}`}>{brl(order.purchase_amount)}</td>
                    <td className={`num ${pending.includes("alfandega") ? "text-danger" : ""}`}>{brl(order.import_tax)}</td>
                    <td className={`num ${pending.includes("envio") ? "text-danger" : ""}`}>{brl(order.shipping_cost)}</td>
                    <td>{pending.map(gapLabel).join(", ")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}
      </section>
      ) : null}

      {view === "resumo" ? <>
      <section className="card overflow-x-auto">
        <h2 className="section-title">Resultado financeiro</h2>
        <table className="mt-3">
          <thead>
            <tr>
              <th>Total de vendas loja nova</th>
              <th>Total de vendas loja antiga</th>
              <th>Dedução: compra</th>
              <th>Dedução: frete</th>
              <th>Dedução: alfândega</th>
              <th>Dedução: taxa da máquina</th>
              <th>Deduções totais estimadas</th>
              <th>Resultado estimado</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="num">{brl(summary.vendasLoja)}</td>
              <td className="num">{brl(summary.vendasEncomenda)}</td>
              <td className="num text-danger">{brl(-summary.custoCompra)}</td>
              <td className="num text-danger">{brl(-summary.frete)}</td>
              <td className="num text-danger">{brl(-summary.alfandega)}</td>
              <td className="num text-danger">{brl(-summary.taxaMaquina)}</td>
              <td className="num text-danger">{brl(-summary.custoTotal)}</td>
              <td className="num text-ok">{brl(summary.resultado)}</td>
            </tr>
          </tbody>
        </table>
        <p className="mt-3 text-sm text-muted">
          O resultado desconta compra, frete, alfândega e taxa de pagamento.
          {summary.vendasCreditos ? ` NS Créditos ${brl(summary.vendasCreditos)} entram no resultado e ficam fora da meta.` : ""}
        </p>
        {gaps.length ? (
          <p className="mt-2 text-sm text-danger">
            Falta lançar {gaps.join(", ")}. O resultado está incompleto; valores desconhecidos não são custo zero confirmado.
          </p>
        ) : null}
        {importTaxesWithoutAmount ? <p className="mt-2 text-sm text-danger">Há {pedidos(importTaxesWithoutAmount)} com taxação identificada e valor ainda não informado.</p> : null}
        {negativeCosts ? <p className="mt-2 text-sm text-danger">Há {pedidos(negativeCosts)} com custo negativo registrado. Confira a origem e o sinal antes de validar este resultado.</p> : null}
      </section>
      </> : null}

      {view === "resumo" ? (
        <section className="card">
          <h2 className="section-title">Taxas de importação pagas no mês</h2>
          <p className="num mt-2 text-2xl">{brl(taxPayments.total)}</p>
          <p className="mt-1 text-sm text-muted">{pedidos(taxPayments.count)} com valor e data de pagamento registrada.</p>
          {taxPayments.undated > 0 ? (
            <Link className="mt-2 inline-block text-sm underline" href={`/financeiro?aba=taxas&month=${selected}&status=sem_data`}>
              {pedidos(taxPayments.undated)} deste mês de venda com taxa marcada como paga, sem data
            </Link>
          ) : null}
        </section>
      ) : null}

      {view === "impostos" ? (
      <section className="card overflow-x-auto">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="section-title">Lucro Real estimado (RJ)</h2>
            <p className="mt-1 max-w-3xl text-sm text-muted">
              Estimativa gerencial: compra faltante ≈ 54,34% da venda; taxa de pgto e frete vazios usam médias das
              notas (R$&nbsp;233,47 / R$&nbsp;177). PIS/COFINS 9,25% com crédito sobre CMV; ICMS RJ 20%; IRPJ + CSLL
              sobre a base. Não é apuração contábil.
            </p>
          </div>
          <div className="flex gap-2">
            <Link
              className={`button ${icmsCreditFactor === 1 ? "" : "secondary"}`}
              href={`/financeiro?month=${selected}&aba=impostos&icms=100`}
            >
              ICMS crédito 100%
            </Link>
            <Link
              className={`button ${icmsCreditFactor === 0.7 ? "" : "secondary"}`}
              href={`/financeiro?month=${selected}&aba=impostos&icms=70`}
            >
              ICMS crédito 70%
            </Link>
          </div>
        </div>
        <section className="mt-4 grid gap-3 sm:grid-cols-3">
          <article className="card stat">
            <p className="kicker">Lucro operacional</p>
            <p className={`num mt-2 text-3xl font-medium tracking-tight ${lucroReal.lucroOperacional < 0 ? "text-danger" : ""}`}>
              {brl(lucroReal.lucroOperacional)}
            </p>
            <p className="mt-1 text-sm text-muted">Margem {percent(lucroReal.margemOperacional)}</p>
          </article>
          <article className="card stat">
            <p className="kicker">Carga tributária</p>
            <p className="num mt-2 text-3xl font-medium tracking-tight text-danger">{brl(lucroReal.cargaTributaria)}</p>
            <p className="mt-1 text-sm text-muted">{percent(lucroReal.cargaTributariaPct)} da venda</p>
          </article>
          <article className="card stat">
            <p className="kicker">Lucro líquido</p>
            <p className={`num mt-2 text-3xl font-medium tracking-tight ${lucroReal.lucroLiquido < 0 ? "text-danger" : "text-ok"}`}>
              {brl(lucroReal.lucroLiquido)}
            </p>
            <p className="mt-1 text-sm text-muted">Margem {percent(lucroReal.margemLiquida)}</p>
          </article>
        </section>
        <table className="mt-4">
          <thead>
            <tr>
              <th>Vendas</th>
              <th>CMV (real + estimado)</th>
              <th>Taxa pgto</th>
              <th>Frete</th>
              <th>Importação</th>
              <th>PIS/COFINS líq.</th>
              <th>ICMS líq.</th>
              <th>IRPJ+CSLL</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="num">{brl(lucroReal.vendas)}</td>
              <td className="num text-danger">{brl(-lucroReal.compraTotal)}</td>
              <td className="num text-danger">{brl(-lucroReal.taxaPgtoTotal)}</td>
              <td className="num text-danger">{brl(-lucroReal.freteTotal)}</td>
              <td className="num text-danger">{brl(-lucroReal.taxaImportacao)}</td>
              <td className="num text-danger">{brl(-lucroReal.pisCofinsLiquido)}</td>
              <td className="num text-danger">{brl(-lucroReal.icmsLiquido)}</td>
              <td className="num text-danger">{brl(-lucroReal.irpjCsllTotal)}</td>
            </tr>
          </tbody>
        </table>
        <p className="mt-3 text-sm text-muted">
          Compra estimada em {pedidos(lucroReal.pedidosSemCompra)}: {brl(lucroReal.compraEstimada)}. Crédito ICMS
          aplicado: {Math.round(lucroReal.icmsCreditFactor * 100)}% do ideal sobre o CMV.
        </p>
      </section>
      ) : null}

      {view === "resumo" ? <>
      <section className="card">
        <h2 className="section-title">Reembolsos realizados em {monthLabel(selected)}</h2>
        <p className="mt-2 num text-danger">{brl(refunded)}</p>
        <p className="mt-2 text-sm text-muted">Apurados pela data “Devolvido em”. Exibidos separadamente até definir o regime financeiro; não alteram o resultado estimado acima.</p>
        {refundsWithoutAmount ? <p className="mt-2 text-sm text-danger">Há {pedidos(refundsWithoutAmount)} com devolução datada e valor não informado. O total acima inclui apenas valores conhecidos.</p> : null}
      </section>

      <section className="card grid gap-4 overflow-x-auto lg:grid-cols-[1fr_16rem]">
        <div>
          <h2 className="section-title">Meta</h2>
          <table className="mt-3">
            <thead>
              <tr>
                <th>Total de vendas lojas (nova + antiga)</th>
                <th>Meta</th>
                <th>Falta para a meta</th>
                <th>Percentual concluído</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="num">{brl(summary.vendasLojas)}</td>
                <td className="num">{brl(goal?.target_amount)}</td>
                <td className="num">{brl(summary.falta)}</td>
                <td className="num">{percent(summary.percentual)}</td>
              </tr>
            </tbody>
          </table>
          <p className="mt-3 text-sm text-muted">
            Média diária realizada ({summary.elapsed} dias): {brl(summary.mediaRealizada)}. Média diária da meta:{" "}
            {brl(summary.mediaARealizar)}.
          </p>
        </div>
        <details className="grid content-start gap-2">
          <summary className="cursor-pointer text-sm underline">Alterar meta {goal ? brl(goal.target_amount) : ""}</summary>
          <form action={saveGoal} className="mt-2 grid gap-2">
            <input type="hidden" name="month" value={selected} />
            <label className="grid gap-1 text-sm">
              Meta do mês
              <input name="target_amount" defaultValue={goal?.target_amount ?? ""} required />
            </label>
            <button type="submit">Atualizar meta</button>
          </form>
        </details>
      </section>

      <section className="card overflow-x-auto">
        <h2 className="section-title">Indicadores</h2>
        <table className="mt-3">
          <thead>
            <tr>
              <th>Retorno sobre custo total</th>
              <th>Margem de lucro</th>
              <th>Markup sobre o custo</th>
              <th>Média de ganhos</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="num">{percent(complete.retorno)}</td>
              <td className="num">{percent(complete.margem)}</td>
              <td className="num">{percent(complete.markup)}</td>
              <td className="num">{brl(complete.mediaGanhos)}</td>
            </tr>
          </tbody>
        </table>
        <table className="mt-4">
          <thead>
            <tr>
              <th>Média de preço venda</th>
              <th>Média de preço custo</th>
              <th>Média taxa pgto</th>
              <th>Média envio</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="num">{brl(summary.mediaVenda)}</td>
              <td className="num">{brl(summary.mediaCusto)}</td>
              <td className="num">{brl(summary.mediaTaxa)}</td>
              <td className="num">{brl(summary.mediaEnvio)}</td>
            </tr>
          </tbody>
        </table>
        <p className="mt-3 text-sm text-muted">
          Retorno, margem, markup e média de ganhos usam só os {complete.count} pedidos com venda e compra. Cada média abaixo usa só as linhas em que o valor foi lançado.
        </p>
      </section>
      </> : null}

      {view === "pedidos" ? (
      <div className="card overflow-x-auto">
        <h2 className="section-title">Linhas do mês</h2>
        <table className="mt-3">
          <thead>
            <tr>
              <th>Pedido</th>
              <th>Fluxo</th>
              <th>Referência</th>
              <th>Status</th>
              <th>Valor de venda</th>
              <th>Valor de compra</th>
              <th>Taxas de pgto</th>
              <th>Custo envio</th>
              <th>Importação</th>
              <th>Ganho</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.id}>
                <td>
                  <Link href={`/pedidos/${order.id}`} className="underline">
                    {order.label || order.order_key}
                  </Link>
                </td>
                <td>{["loja_nova", "encomenda"].includes(order.flow) ? (isSheetLojaNova(order) ? "Loja nova" : "Sob encomenda") : (FLOW_LABEL[order.flow] || order.flow)}</td>
                <td>{order.reference || order.product_name || "—"}</td>
                <td>{order.sourcing_status || (order.purchased ? "Comprado" : "—")}</td>
                <td className="num">{brl(order.sale_amount)}</td>
                <td className="num">{brl(order.purchase_amount)}</td>
                <td className="num">{brl(order.payment_fee)}</td>
                <td className="num">{brl(order.shipping_cost)}</td>
                <td className="num">{brl(order.import_tax)}</td>
                <td className={`num ${(asNumber(order.gain_amount) ?? 0) < 0 ? "text-danger font-semibold" : ""}`}>{brl(order.gain_amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      ) : null}
    </div>
  );
}

function FinanceTabs({ month, view }: { month: string; view: string }) {
  const tabs = [
    ["resumo", "Resumo"],
    ["pedidos", "Pedidos do mês"],
    ["pendencias", "Pendências"],
    ["impostos", "Impostos"],
    ["taxas", "Taxas"],
  ] as const;
  return (
    <nav className="flex flex-wrap gap-2">
      {tabs.map(([id, label]) => (
        <Link
          key={id}
          className={view === id ? "button" : "button secondary"}
          href={id === "resumo" ? `/financeiro?month=${month}` : `/financeiro?month=${month}&aba=${id}`}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
