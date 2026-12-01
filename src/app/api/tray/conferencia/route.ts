import { claudePanelAllowed } from "@/lib/claude-api";
import { db } from "@/lib/db";
import { TrayRequestError, trayGet } from "@/lib/tray-client";
import { buildTrayDraft, statusGroupOf, type TrayComplete } from "@/lib/tray-map";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

function result(body: Record<string, unknown>, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request: Request) {
  if (!(await claudePanelAllowed())) return result({ erro: "nao_autorizado" }, 401);

  const key = new URL(request.url).searchParams.get("pedido")?.trim() ?? "";
  const match = /^(?:(687890|1490060):)?([1-9]\d{0,9})$/.exec(key);
  if (!match) return result({ erro: "pedido_invalido" }, 400);

  const [, explicitStore, number] = match;
  const store = explicitStore ?? "687890";
  const localKey = store === "687890" ? number : key;
  const [local] = await db()`
    select id from ctl_orders where order_key in (${localKey}, ${key}) limit 1
  `;
  if (!local) return result({ erro: "pedido_nao_encontrado" }, 404);

  try {
    const raw = await trayGet(`/internal/orders/${number}/complete`, { store });
    const complete = raw as TrayComplete;
    const order = complete.order ?? {};
    const draft = buildTrayDraft(complete, store);
    if (!draft || draft.order_key !== `${store}:${number}`) {
      return result({ erro: "pedido_incompativel" }, 502);
    }

    const paymentFlag = complete.payment?.has_payment ?? order.has_payment;
    return result({
      pedido: draft.order_key,
      status: draft.commercial_status,
      grupo: statusGroupOf(draft.commercial_status, order.status_group),
      cancelado: draft.cancelled,
      pagamento_confirmado: typeof paymentFlag === "boolean" ? paymentFlag : null,
      valor_pedido: draft.cancel_amount,
      venda_apurada: draft.sale_amount,
      data_pagamento: draft.payment_date,
      atualizado_em: draft.tray_modified_at,
      taxa_pagamento: draft.payment_fee,
    });
  } catch (error) {
    if (error instanceof TrayRequestError && error.status === 429) return result({ erro: "limite_tray" }, 429);
    if (error instanceof TrayRequestError && error.code === "nao_configurado") {
      return result({ erro: "tray_nao_configurada" }, 503);
    }
    return result({ erro: "consulta_tray_indisponivel" }, 502);
  }
}
