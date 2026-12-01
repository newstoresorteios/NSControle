import assert from "node:assert/strict";
import test from "node:test";
import {
  addIsoDays,
  buildTrayDraft,
  cancellationFromTray,
  isSameTrayVersion,
  mergeTrayOrder,
  needsTrayRefresh,
  historicalFeeCursor,
  orderNeedsLoad,
  orderIdFromEvent,
  orderListFilters,
  type StoredOrder,
} from "./tray-map.ts";

const paid = {
  order: {
    id: 1200,
    status: "A ENVIAR",
    status_group: "awaiting_shipment",
    total: "1500.50",
    date: "2026-10-03",
    payment_date: "2026-10-03",
    has_payment: true,
    modified: "2026-10-04 15:00:00",
    discount: "10.00",
    taxes: "0.00",
  },
  payment: { method: "Pix", has_payment: true, payment_date: "2026-10-03" },
  shipping: {
    shipment: "Sedex",
    shipment_value: "40.00",
    sending_code: "AB123456789BR",
    sending_date: "2026-10-05",
  },
  customer: { name: "Ana", phone: "21999999999" },
  address: { city: "Rio de Janeiro", state: "RJ" },
  products: [{ name: "Relógio", quantity: 1, price: "1500.50" }],
};

test("pedido pago da loja vira venda, rastreio e mês financeiro", () => {
  const draft = buildTrayDraft(paid);
  assert.ok(draft);
  assert.equal(draft.order_key, "1200");
  assert.equal(draft.flow, "loja_nova");
  assert.equal(draft.origin, null);
  assert.equal(draft.sale_amount, 1500.5);
  assert.equal(draft.sale_explicit, true);
  assert.equal(draft.finance_month, "2026-10-01");
  assert.equal(draft.payment_date, "2026-10-03");
  assert.equal(draft.commercial_status, "A ENVIAR");
  assert.equal(draft.tracking_code, "AB123456789BR");
  assert.equal(draft.product_name, "Relógio");
  assert.equal(draft.delivered, false);
  assert.match(draft.notes_tray, /Pix/);
  assert.match(draft.notes_tray, /frete 40.00/);
  assert.doesNotMatch(draft.notes_tray, /impostos/);
  const inserted = mergeTrayOrder(null, draft).row;
  assert.equal(draft.payment_fee, null);
  assert.equal(inserted.shipping_cost, 40);
  assert.equal(inserted.payment_fee, null);
  assert.equal(inserted.purchase_amount, undefined);
  assert.equal(inserted.import_tax, undefined);
  assert.equal(inserted.sale_amount, 1500.5);
});

test("taxa do meio de pagamento vira tarifa e não substitui valor já lançado", () => {
  const draft = buildTrayDraft({
    ...paid,
    order: { ...paid.order, taxes: "18.90" },
    payment: {
      ...paid.payment,
      payment_method_rate: "30.52",
      records: [{ method: "Pix - Vindi", value: "6752.47", note: "77787465 || 18/11/2026 14:01:04 || 296385036" }],
      transactions: [{ transaction_id: "296385036", url_payment: null }],
    },
  });
  assert.ok(draft);
  assert.equal(draft.payment_fee, 30.52);
  assert.match(draft.notes_tray, /impostos 18.90/);
  assert.match(draft.notes_tray, /tarifa 30.52/);
  assert.match(draft.notes_tray, /pagamento 6752.47/);
  assert.match(draft.notes_tray, /transação 296385036/);
  const inserted = mergeTrayOrder(null, draft).row;
  assert.equal(inserted.payment_fee, 30.52);
  const discountOnly = buildTrayDraft({
    ...paid,
    order: { ...paid.order, taxes: "18.90" },
    payment: { ...paid.payment, payment_method_rate: "-90.00" },
  });
  assert.equal(discountOnly?.payment_fee, null);
  assert.doesNotMatch(discountOnly?.notes_tray ?? "", /tarifa/);
  const checked = buildTrayDraft({
    ...paid,
    payment: { ...paid.payment, payment_method_rate: null },
  });
  assert.equal(checked?.payment_fee, null);
  const orderFee = buildTrayDraft({
    ...paid,
    order: { ...paid.order, payment_method_rate: "19.75" },
  });
  assert.equal(orderFee?.payment_fee, 19.75);
  const kept = mergeTrayOrder(
    {
      id: "abc",
      order_key: "1200",
      flow: "loja_nova",
      finance_month: "2026-10-01",
      label: "Pedido 1200",
      origin: null,
      product_name: "Relógio",
      reference: "Relógio",
      commercial_status: "A ENVIAR",
      sale_amount: 1500.5,
      payment_date: "2026-10-03",
      purchase_date: "2026-10-03",
      tracking_code: "AB123456789BR",
      delivered: false,
      data_source: "tray",
      tray_modified_at: null,
      payment_fee: 9,
    },
    draft,
  );
  assert.equal(kept.row.payment_fee, undefined);
  const zero = mergeTrayOrder(
    {
      id: "abc",
      order_key: "1200",
      flow: "loja_nova",
      finance_month: "2026-10-01",
      label: "Pedido 1200",
      origin: null,
      product_name: "Relógio",
      reference: "Relógio",
      commercial_status: "A ENVIAR",
      sale_amount: 1500.5,
      payment_date: "2026-10-03",
      purchase_date: "2026-10-03",
      tracking_code: "AB123456789BR",
      delivered: false,
      data_source: "tray",
      tray_modified_at: null,
      payment_fee: 0,
    },
    draft,
  );
  assert.equal(zero.row.payment_fee, 30.52);
});

test("pedido sem pagamento não entra no financeiro", () => {
  const draft = buildTrayDraft({
    order: { id: "88", status: "AGUARDANDO PAGAMENTO", total: "900.00", date: "2026-10-01", has_payment: false },
    payment: { has_payment: false, method: "Pix" },
    products: [{ name: "Pulseira", quantity: 2 }],
  });
  assert.ok(draft);
  assert.equal(draft.sale_amount, null);
  assert.equal(draft.sale_explicit, true);
  assert.equal(draft.product_name, "2x Pulseira");
  assert.equal(draft.finance_month, "2026-10-01");
});

test("cancelamento zera a venda e gera estorno", () => {
  const draft = buildTrayDraft({
    order: { id: 50, status: "CANCELADO", total: "200.00", date: "2026-09-02", has_payment: true },
    payment: { has_payment: true, method: "Cartão", payment_date: "2026-09-02" },
    products: [{ name: "Caneta" }],
  });
  assert.ok(draft);
  assert.equal(draft.cancelled, true);
  assert.equal(draft.sale_amount, null);
  assert.equal(draft.delivered, false);
  const cancel = cancellationFromTray(draft, "order-id");
  assert.equal(cancel?.amount, null);
  assert.equal(cancel?.order_key, "50");
  assert.equal(cancel?.model, "Caneta");
  assert.equal(cancel?.gateway, "Cartão");
});

test("atualização da loja não apaga custo nem origem já preenchidos", () => {
  const draft = buildTrayDraft(paid);
  assert.ok(draft);
  const existing: StoredOrder = {
    id: "abc",
    order_key: "1200",
    flow: "loja_nova",
    finance_month: "2026-09-01",
    label: "Pedido especial",
    origin: "Japão",
    product_name: null,
    reference: null,
    commercial_status: null,
    sale_amount: 100,
    payment_date: null,
    purchase_date: "2026-09-01",
    tracking_code: null,
    delivered: false,
    data_source: "planilha",
    tray_modified_at: null,
  };
  const merged = mergeTrayOrder(existing, draft);
  assert.equal(merged.mode, "update");
  assert.equal(merged.row.sale_amount, 1500.5);
  assert.equal(merged.row.origin, undefined);
  assert.equal(merged.row.label, undefined);
  assert.equal(merged.row.purchase_amount, undefined);
  assert.equal(merged.row.shipping_cost, 40);
  assert.equal(merged.row.finance_month, undefined);
  assert.equal(merged.row.data_source, undefined);
  assert.equal(merged.row.commercial_status, "A ENVIAR");
  assert.equal(merged.row.product_name, "Relógio");
  assert.equal(merged.row.purchase_date, undefined);
});

test("a carga relê pedido sem tarifa positiva do gateway", () => {
  const stored = { tray_modified_at: "2026-11-20T12:00:00.000Z", origin: "Tray", payment_fee: 0 };
  assert.equal(orderNeedsLoad(stored, { modified: "2026-11-20T12:00:00.000Z", payment_method_rate: "0.00" }), true);
  assert.equal(orderNeedsLoad(stored, { modified: "2026-11-20T12:00:00.000Z" }), true);
  assert.equal(orderNeedsLoad(stored, { modified: "2026-11-20T12:00:00.000Z", payment_method_rate: "30.52" }), false);
  assert.equal(
    orderNeedsLoad(
      { ...stored, payment_fee: 30.52 },
      { modified: "2026-11-20T12:00:00.000Z" },
    ),
    false,
  );
  assert.equal(orderNeedsLoad(stored, { modified: "2026-11-21T12:00:00.000Z", payment_method_rate: "30.52" }), true);
});

test("o cursor da taxa histórica guarda mês e pedido", () => {
  assert.equal(historicalFeeCursor("2024-03-01|14022"), "2024-03-01|14022");
  assert.equal(historicalFeeCursor("9999-12-31|1490060:475"), "9999-12-31|1490060:475");
  assert.equal(historicalFeeCursor("26726"), null);
  assert.equal(historicalFeeCursor(null), null);
});

test("sincronização preserva produto, referência, pagamento e rastreio preenchidos manualmente", () => {
  const draft = buildTrayDraft(paid);
  assert.ok(draft);
  const existing: StoredOrder = {
    id: "abc", order_key: "1200", flow: "loja_nova", finance_month: "2026-10-01",
    label: "Pedido 1200", origin: "Europa", product_name: "Produto corrigido",
    reference: "REF-MANUAL", commercial_status: null, sale_amount: 1500.5,
    payment_date: "2026-10-02", purchase_date: null,
    tracking_code: "RASTREIO-MANUAL", delivered: false,
    data_source: "manual", tray_modified_at: null,
  };
  const row = mergeTrayOrder(existing, draft).row;
  for (const field of ["product_name", "reference", "payment_date", "tracking_code"]) {
    assert.equal(row[field], undefined, `${field} não deve ser substituído`);
  }
});

test("edição do produto em pedido criado pela Tray persiste após sincronização", () => {
  const draft = buildTrayDraft(paid);
  assert.ok(draft);
  const existing: StoredOrder = {
    id: "abc", order_key: "1200", flow: "loja_nova", finance_month: "2026-10-01",
    label: "Pedido 1200", origin: "Loja", product_name: "Produto corrigido pela equipe",
    reference: "Relógio", commercial_status: "A ENVIAR", sale_amount: 1500.5,
    payment_date: "2026-10-03", purchase_date: "2026-10-03",
    tracking_code: "AB123456789BR", delivered: false,
    data_source: "tray", tray_modified_at: null,
  };
  const row = mergeTrayOrder(existing, draft).row;
  assert.equal(row.product_name, undefined);
});

test("sincronização da loja não regride data de evento já acompanhada", () => {
  const draft = buildTrayDraft(paid);
  assert.ok(draft);
  const existing: StoredOrder = {
    id: "abc", order_key: "1200", flow: "loja_nova", finance_month: "2026-09-01",
    label: null, origin: "Loja", product_name: null, reference: null,
    commercial_status: null, sale_amount: null, payment_date: null, purchase_date: null,
    tracking_code: "AB123456789BR", tracking_event_at: "2026-10-16T15:00:00.000Z",
    delivered: false, data_source: "tray", tray_modified_at: null,
  };
  assert.equal(mergeTrayOrder(existing, draft).row.tracking_event_at, undefined);
});

test("frete da loja preenche custo vazio e preserva o da planilha", () => {
  const draft = buildTrayDraft(paid);
  assert.ok(draft);
  const sheet: StoredOrder = {
    id: "abc",
    order_key: "1200",
    flow: "encomenda",
    finance_month: "2026-10-01",
    label: "Pedido 1200",
    origin: "Europa",
    product_name: null,
    reference: null,
    commercial_status: null,
    sale_amount: 1500.5,
    payment_date: null,
    purchase_date: null,
    tracking_code: null,
    delivered: false,
    data_source: "planilha",
    tray_modified_at: null,
    shipping_cost: "18.00",
  };
  assert.equal(mergeTrayOrder(sheet, draft).row.shipping_cost, undefined);
  const fromTray: StoredOrder = { ...sheet, data_source: "tray", shipping_cost: "10.00" };
  assert.equal(mergeTrayOrder(fromTray, draft).row.shipping_cost, undefined);
  const empty: StoredOrder = { ...fromTray, shipping_cost: null };
  assert.equal(mergeTrayOrder(empty, draft).row.shipping_cost, 40);
});

test("planilha com status preenchido não volta para o status da loja", () => {
  const draft = buildTrayDraft(paid);
  assert.ok(draft);
  const existing: StoredOrder = {
    id: "abc",
    order_key: "1200",
    flow: "encomenda",
    finance_month: "2026-10-01",
    label: "Pedido 1200",
    origin: "Europa",
    product_name: "Relógio",
    reference: null,
    commercial_status: "ENVIADO",
    sale_amount: 1500.5,
    payment_date: "2026-10-03",
    purchase_date: "2026-10-03",
    tracking_code: "AB123456789BR",
    delivered: false,
    data_source: "planilha",
    tray_modified_at: null,
  };
  const merged = mergeTrayOrder(existing, draft);
  assert.equal(merged.row.commercial_status, undefined);
  assert.equal(merged.row.data_source, undefined);
  assert.equal(merged.row.finance_month, undefined);
  assert.equal(merged.row.tray_modified_at, draft.tray_modified_at);
});

test("pedido já lido na mesma versão não precisa de nova consulta", () => {
  const draft = buildTrayDraft(paid);
  assert.ok(draft);
  assert.equal(isSameTrayVersion(draft.tray_modified_at, "2026-10-04 15:00:00"), true);
  assert.equal(isSameTrayVersion(draft.tray_modified_at, "2026-10-04 16:00:00"), false);
  assert.equal(isSameTrayVersion(null, "2026-10-04 15:00:00"), false);
  assert.equal(isSameTrayVersion("2026-10-04 15:00:00+00", "2026-10-04 15:00:00"), true);
  assert.equal(isSameTrayVersion("2026-10-04 15:00:00+00", "2026-10-04 16:00:00"), false);
  assert.equal(needsTrayRefresh(null, "2026-10-04 15:00:00"), true);
  assert.equal(
    needsTrayRefresh({ tray_modified_at: "2026-10-04T15:00:00.000Z", origin: null }, "2026-10-04 15:00:00"),
    true,
  );
  assert.equal(
    needsTrayRefresh({ tray_modified_at: "2026-10-04T15:00:00.000Z", origin: "Loja" }, "2026-10-04 15:00:00"),
    false,
  );
});

test("filtros e eventos de pedido", () => {
  assert.deepEqual(orderListFilters({ backfillDone: false, watermark: null, today: "2026-10-05" }), {
    date: `${addIsoDays("2026-10-05", -120)},2026-10-05`,
  });
  assert.deepEqual(orderListFilters({ backfillDone: true, watermark: "2026-10-03", today: "2026-10-05" }), {
    lastModifiedStart: "2026-10-03",
  });
  assert.equal(orderIdFromEvent({ scope_name: "order", scope_id: "44" }), "44");
  assert.equal(orderIdFromEvent({ scope_name: "product", scope_id: "44" }), null);
});

test("status ENVIADO da loja não entra na ficha nem substitui o status escolhido", () => {
  const draft = buildTrayDraft({
    order: { id: "26850", status: "ENVIADO", status_group: "shipped", total: "10.00", has_payment: true, date: "2026-11-11" },
  });
  assert.ok(draft);
  assert.equal(draft.commercial_status, "ENVIADO");
  assert.equal(mergeTrayOrder(null, draft).row.commercial_status, null);
  const existing: StoredOrder = {
    id: "abc",
    order_key: "26850",
    flow: "loja_nova",
    finance_month: "2026-11-01",
    label: "Pedido 26850",
    origin: null,
    product_name: null,
    reference: null,
    commercial_status: "A ENVIAR VINDI",
    sale_amount: 10,
    payment_date: null,
    purchase_date: null,
    tracking_code: null,
    delivered: false,
    data_source: "bi",
    tray_modified_at: null,
  };
  assert.equal(mergeTrayOrder(existing, draft).row.commercial_status, undefined);
});

test("a carga da segunda loja preserva a chave e limpa a quebra HTML", () => {
  const draft = buildTrayDraft({
    order: { id: 531, status: "A ENVIAR", total: "120.00", has_payment: true },
    products: [{ name: "Relógio<br />", quantity: 1 }],
  }, "1490060");
  assert.equal(draft?.order_key, "1490060:531");
  assert.equal(draft?.label, "Pedido 531 · 1490060");
  assert.equal(draft?.product_name, "Relógio");
});

test("cancelamento da Tray prevalece sobre o rótulo comercial retornado", () => {
  const draft = buildTrayDraft({
    order: { id: 27008, status: "A ENVIAR VINDI", status_group: "cancelled", total: "781.39" },
  });
  assert.ok(draft);
  assert.equal(draft.sale_amount, null);
  assert.equal(mergeTrayOrder(null, draft).row.commercial_status, "CANCELADO");
});

test("preserva a venda paga e enviada quando a Tray omite a confirmação do pagamento", () => {
  const paidDraft = buildTrayDraft(paid);
  const conflicting = buildTrayDraft({
    order: { id: 1200, status: "AGUARDANDO PAGAMENTO", total: 100, has_payment: false, date: "2026-12-01" },
  });
  assert.ok(paidDraft);
  assert.ok(conflicting);
  const existing = {
    ...mergeTrayOrder(null, paidDraft).row,
    id: "row",
    commercial_status: "ENVIADO",
    sale_amount: 100,
    payment_date: "2026-11-01",
    finance_month: "2026-11-01",
  } as StoredOrder;

  const merged = mergeTrayOrder(existing, conflicting).row;
  assert.equal(merged.sale_amount, undefined);
  assert.equal(merged.commercial_status, undefined);
  assert.equal(merged.finance_month, undefined);

  const cancelled = { ...conflicting, cancelled: true, commercial_status: "CANCELADO" };
  const removed = mergeTrayOrder(existing, cancelled).row;
  assert.equal(removed.sale_amount, null);
  assert.equal(removed.commercial_status, "CANCELADO");
});
