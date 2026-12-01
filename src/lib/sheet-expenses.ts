import { db } from "@/lib/db";
import { asNumber } from "@/lib/format";

export async function readSheetExpenses(monthDate: string) {
  const [row] = await db()<{
    payment_fee: string | null;
    shipping_cost: string | null;
    import_tax: string | null;
    import_tax_entries: number;
    source: string;
  }[]>`
    select payment_fee, shipping_cost, import_tax, import_tax_entries, source
    from ctl_monthly_sheet_expenses where month = ${monthDate}::date
  `;
  if (!row) return null;
  const paymentFee = asNumber(row.payment_fee);
  const shipping = asNumber(row.shipping_cost);
  const customs = asNumber(row.import_tax);
  return {
    paymentFee,
    shipping,
    customs,
    customsEntries: row.import_tax_entries,
    total: Number(((paymentFee ?? 0) + (shipping ?? 0) + (customs ?? 0)).toFixed(2)),
    source: row.source,
  };
}
