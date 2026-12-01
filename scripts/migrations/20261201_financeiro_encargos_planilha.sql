begin;

create table if not exists public.ctl_monthly_sheet_expenses (
  month date primary key check (extract(day from month) = 1),
  payment_fee numeric(14,2),
  shipping_cost numeric(14,2),
  import_tax numeric(14,2),
  import_tax_entries integer not null check (import_tax_entries >= 0),
  source text not null
);

alter table public.ctl_monthly_sheet_expenses enable row level security;

-- Financeiro 1126, F5 = SUM(G15:I80559), export from 2026-11-30.
-- G and H contain no numeric amounts. The 130 amounts in I are in TAXAS.
insert into public.ctl_monthly_sheet_expenses
  (month, payment_fee, shipping_cost, import_tax, import_tax_entries, source)
values
  (date '2026-11-01', null, null, 38319.45, 130, 'Financeiro 1126 · F5 · exportação de 30/11/2026')
on conflict (month) do nothing;

commit;
