import Link from "next/link";
import { deleteNote, saveNote } from "./actions";
import { ConfirmDelete } from "@/components/confirm-delete";
import { requireTeam } from "@/lib/auth";
import { db } from "@/lib/db";
import { asNumber, brl } from "@/lib/format";

type NoteRow = {
  id: string;
  line_no: number;
  order_key: string;
  label: string | null;
  platform: string | null;
  purchased: boolean;
  tracking_code: string | null;
  purchase_amount: string | null;
  payment_fee: string | null;
  shipping_cost: string | null;
  settled: boolean | null;
  purchase_done: boolean;
  order_id: string | null;
  order_label: string | null;
  sale_amount: string | null;
};

function noteGain(note: NoteRow) {
  const sale = asNumber(note.sale_amount);
  const purchase = asNumber(note.purchase_amount);
  if (note.settled === false || sale == null || purchase == null) return null;
  return sale - purchase - (asNumber(note.payment_fee) ?? 0) - (asNumber(note.shipping_cost) ?? 0);
}

function purchaseCell(note: NoteRow) {
  if (asNumber(note.purchase_amount) != null) return brl(note.purchase_amount);
  if (note.purchase_done) return "Feito";
  return "—";
}

function settledCell(settled: boolean | null) {
  if (settled == null) return "—";
  return settled ? "Sim" : "Não";
}

function monthRef(month: string) {
  return `Mês ${Number(month.slice(5, 7))}`;
}

function moneyValue(value: string | null) {
  const amount = asNumber(value);
  return amount == null ? "" : amount.toFixed(2).replace(".", ",");
}

export default async function IntermediacaoPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string; historico?: string; nota?: string; ok?: string; erro?: string }>;
}) {
  const params = await searchParams;
  await requireTeam();
  const sql = db();
  const monthRows = await sql<{ month: string }[]>`
    select distinct to_char(month, 'YYYY-MM') as month
    from ctl_intermediation_notes
    order by month desc
  `;
  const months = monthRows.map((row) => row.month);
  const selected = params.month && months.includes(params.month) ? params.month : months[0];
  if (!selected) {
    return (
      <div className="grid gap-4">
        <h1 className="page-title">Notas de intermediação</h1>
        <p className="text-muted">Nenhuma nota importada.</p>
      </div>
    );
  }

  const notes = await sql<NoteRow[]>`
    select
      n.id, n.line_no, n.order_key, n.label, n.platform, n.purchased, n.tracking_code,
      n.purchase_amount, n.payment_fee, n.shipping_cost, n.settled, n.purchase_done,
      n.order_id, o.label as order_label, n.sale_amount as sale_amount
    from ctl_intermediation_notes n
    left join ctl_orders o on o.id = n.order_id
    where n.month = ${`${selected}-01`}
    order by (n.purchase_amount is null and n.payment_fee is null and n.shipping_cost is null), n.line_no
  `;
  const withMoney = notes.filter((note) => noteGain(note) != null);
  const archived = notes.filter((note) => note.purchase_done && note.sale_amount == null && asNumber(note.purchase_amount) == null && asNumber(note.payment_fee) == null && asNumber(note.shipping_cost) == null);
  const historico = params.historico === "1";
  const shown = historico ? notes : notes.filter((note) => !archived.includes(note));
  const editing = params.nota ? notes.find((note) => note.id === params.nota) ?? null : null;
  const purchaseTotal = withMoney.reduce((sum, note) => sum + (asNumber(note.purchase_amount) ?? 0), 0);
  const feeTotal = withMoney.reduce((sum, note) => sum + (asNumber(note.payment_fee) ?? 0), 0);
  const freightTotal = withMoney.reduce((sum, note) => sum + (asNumber(note.shipping_cost) ?? 0), 0);
  const saleTotal = withMoney.reduce((sum, note) => sum + (asNumber(note.sale_amount) ?? 0), 0);
  const gainTotal = withMoney.reduce((sum, note) => sum + (noteGain(note) ?? 0), 0);

  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Notas de intermediação · {monthRef(selected)}</h1>
          <p className="max-w-3xl text-sm text-muted">
            Informe a venda da pe?a intermediada. O ganho é a venda menos a compra, a alfândega e o frete. {shown.length} {shown.length === 1 ? "linha" : "linhas"} neste mês{withMoney.length ? `, ${withMoney.length} com venda e compra v?lidas` : ""}.
          </p>
        </div>
        <nav className="flex flex-wrap gap-2">
          {months.map((month) => (
            <Link key={month} className={month === selected ? "button" : "button secondary"} href={`/intermediacao?month=${month}`}>
              {monthRef(month)}
            </Link>
          ))}
        </nav>
      </div>
      {params.erro ? <p role="alert" className="text-danger">{params.erro}</p> : null}
      {params.ok === "excluida" ? <p role="status" className="text-ok">Nota excluída.</p> : null}
      {params.ok && params.ok !== "excluida" ? <p role="status" className="text-ok">Nota atualizada.</p> : null}
      <form action={saveNote} className="card grid gap-3 md:grid-cols-4">
        <h2 className="section-title md:col-span-4">{editing ? `Alterar nota ${editing.label || editing.order_key}` : `Nova nota · ${monthRef(selected)}`}</h2>
        <input type="hidden" name="month" value={`${selected}-01`} />
        {editing ? <input type="hidden" name="id" value={editing.id} /> : null}
        <label>Pedido<input name="order_key" required defaultValue={editing?.label || editing?.order_key || ""} /></label>
        <label>Plataforma<input name="platform" defaultValue={editing?.platform || ""} /></label>
        <label>Rastreio<input name="tracking_code" defaultValue={editing?.tracking_code || ""} /></label>
        <label className="flex items-end gap-2 normal-case tracking-normal">
          <input name="purchased" type="checkbox" defaultChecked={editing?.purchased ?? false} />
          Comprado
        </label>
        <label>Venda da pe?a<input name="sale_amount" inputMode="decimal" defaultValue={moneyValue(editing?.sale_amount ?? null)} /></label>
        <label>Valor comprado<input name="purchase_amount" inputMode="decimal" defaultValue={moneyValue(editing?.purchase_amount ?? null)} /></label>
        <label>Taxa / alfândega<input name="payment_fee" inputMode="decimal" defaultValue={moneyValue(editing?.payment_fee ?? null)} /></label>
        <label>Frete<input name="shipping_cost" inputMode="decimal" defaultValue={moneyValue(editing?.shipping_cost ?? null)} /></label>
        <div className="flex flex-wrap items-end gap-2">
          <button type="submit">{editing ? "Salvar alteração" : "Cadastrar nota"}</button>
          {editing ? <Link className="button secondary" href={`/intermediacao?month=${selected}`}>Cancelar</Link> : null}
          {editing ? (
            <ConfirmDelete
              action={deleteNote}
              fields={{ month: `${selected}-01`, id: editing.id }}
              title="Excluir nota"
              message={`Excluir a nota ${editing.label || editing.order_key}?`}
            />
          ) : null}
        </div>
      </form>
      {archived.length ? (
        <p className="text-sm text-muted">
          {historico
            ? <Link className="underline" href={`/intermediacao?month=${selected}`}>Ver só as notas do mês</Link>
            : <Link className="underline" href={`/intermediacao?month=${selected}&historico=1`}>Ver histórico ({archived.length} marcadas como feito)</Link>}
        </p>
      ) : null}

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <article className="card stat stat-cost">
          <p className="kicker">Valor comprado</p>
          <p className="num mt-2 text-3xl font-medium tracking-tight">{brl(purchaseTotal)}</p>
          <p className="mt-1 text-sm text-muted">{withMoney.length} {withMoney.length === 1 ? "nota com venda e compra v?lidas" : "notas com venda e compra v?lidas"}</p>
        </article>
        <article className="card stat stat-warn">
          <p className="kicker">Alfândega</p>
          <p className="num mt-2 text-3xl font-medium tracking-tight">{brl(feeTotal)}</p>
          <p className="mt-1 text-sm text-muted">Taxa da nota, gravada como alfândega</p>
        </article>
        <article className="card stat stat-info">
          <p className="kicker">Frete</p>
          <p className="num mt-2 text-3xl font-medium tracking-tight">{brl(freightTotal)}</p>
          <p className="mt-1 text-sm text-muted">Custo de envio na ficha</p>
        </article>
        <article className="card stat stat-sale">
          <p className="kicker">Venda</p>
          <p className="num mt-2 text-3xl font-medium tracking-tight">{brl(saleTotal)}</p>
          <p className="mt-1 text-sm text-muted">Valor das peças intermediadas</p>
        </article>
        <article className="card stat stat-profit">
          <p className="kicker">Ganho</p>
          <p className="num mt-2 text-3xl font-medium tracking-tight">{brl(gainTotal)}</p>
          <p className="mt-1 text-sm text-muted">Venda menos compra, alfândega e frete</p>
        </article>
      </section>

      <div className="card overflow-x-auto">
        <table>
          <thead>
            <tr>
              <th>Pedido</th>
              <th>Plataforma</th>
              <th>Comprado</th>
              <th>Rastreio</th>
              <th>Venda</th>
              <th>Valor comprado</th>
              <th>Alfândega</th>
              <th>Frete</th>
              <th>Ganho</th>
              <th>Realizada</th>
              <th>Ficha</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {shown.map((note) => (
              <tr key={note.id}>
                <td>{note.order_label || note.label || note.order_key}</td>
                <td>{note.platform || "—"}</td>
                <td>{note.purchased ? "Sim" : "Não"}</td>
                <td className="num">{note.tracking_code || "—"}</td>
                <td className="num">{brl(note.settled === false ? null : note.sale_amount)}</td>
                <td className="num">{purchaseCell(note)}</td>
                <td className="num">{brl(note.payment_fee)}</td>
                <td className="num">{brl(note.shipping_cost)}</td>
                <td className="num">{brl(noteGain(note))}</td>
                <td>{settledCell(note.settled)}</td>
                <td>
                  {note.order_id ? (
                    <Link className="underline" href={`/pedidos/${note.order_id}`}>Abrir</Link>
                  ) : (
                    "Sem pedido"
                  )}
                </td>
                <td>
                  <div className="flex flex-wrap gap-2">
                    <Link className="underline" href={`/intermediacao?month=${selected}&nota=${note.id}${historico ? "&historico=1" : ""}`}>Alterar</Link>
                    <ConfirmDelete
                      action={deleteNote}
                      fields={{ month: `${selected}-01`, id: note.id }}
                      title="Excluir nota"
                      message={`Excluir a nota ${note.label || note.order_key}?`}
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
