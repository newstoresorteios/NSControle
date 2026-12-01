-- Controle tables on Neon. Login stays on Supabase Auth; this database
-- is reached only from the server with DATABASE_URL.

create or replace function public.ctl_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table if not exists public.ctl_allowed_emails (
  email text primary key,
  created_at timestamptz not null default now()
);

create table if not exists public.ctl_team_members (
  user_id uuid primary key,
  email text not null unique,
  username text unique,
  display_name text,
  role text not null default 'membro' check (role in ('admin', 'membro')),
  password_hash text,
  created_at timestamptz not null default now()
);

create table if not exists public.ctl_orders (
  id uuid primary key default gen_random_uuid(),
  order_key text not null,
  label text,
  flow text not null check (flow in ('encomenda', 'loja_nova', 'ns_creditos')),
  origin text,
  reference text,
  product_name text,
  commercial_status text,
  sourcing_status text,
  purchased boolean not null default false,
  cpf_linked boolean not null default false,
  tax_paid boolean not null default false,
  delivered boolean not null default false,
  tracking_code text,
  tracking_situation text,
  tracking_alert text,
  tracking_correios text,
  tracking_event_at timestamptz,
  tracking_checked_at timestamptz,
  purchase_date date,
  payment_date date,
  sale_amount numeric(14,2),
  purchase_amount numeric(14,2),
  payment_fee numeric(14,2),
  payment_fee_checked_at timestamptz,
  payment_fee_check_status text,
  shipping_cost numeric(14,2),
  import_tax numeric(14,2),
  gain_amount numeric(14,2) generated always as (
    case
      when sale_amount is null then null
      else sale_amount
        - coalesce(purchase_amount, 0)
        - coalesce(payment_fee, 0)
        - coalesce(shipping_cost, 0)
        - coalesce(import_tax, 0)
    end
  ) stored,
  supplier_days integer,
  supplier_ref text,
  supplier_name text,
  supplier_purchase_date date,
  tax_identified_at timestamptz,
  tax_paid_date date,
  notes_internal text,
  notes_robot text,
  notes_human text,
  finance_month date,
  finance_month_key date not null,
  data_source text not null default 'planilha' check (data_source in ('planilha', 'manual', 'tray', 'bi')),
  tray_modified_at timestamptz,
  notes_tray text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ctl_orders_month_key_chk check (
    finance_month_key = coalesce(finance_month, date '0001-01-01')
  ),
  constraint ctl_orders_identity unique (order_key, flow, finance_month_key)
);

create index if not exists ctl_orders_pending_gateway_check_idx
  on public.ctl_orders (finance_month, payment_fee_checked_at)
  where sale_amount > 0 and coalesce(payment_fee, 0) = 0;
create index if not exists ctl_orders_month_idx on public.ctl_orders (finance_month);
create index if not exists ctl_orders_commercial_idx on public.ctl_orders (commercial_status);
create index if not exists ctl_orders_situation_idx on public.ctl_orders (tracking_situation);
create index if not exists ctl_orders_tray_modified_idx on public.ctl_orders (tray_modified_at) where tray_modified_at is not null;
create index if not exists ctl_orders_tax_identified_idx on public.ctl_orders (tax_identified_at desc) where tax_identified_at is not null;

drop trigger if exists ctl_orders_touch on public.ctl_orders;
create trigger ctl_orders_touch
before update on public.ctl_orders
for each row execute function public.ctl_touch_updated_at();

create or replace function public.ctl_block_enviado_without_tracking()
returns trigger
language plpgsql
as $$
begin
  if upper(btrim(coalesce(new.commercial_status, ''))) = 'ENVIADO'
     and coalesce(btrim(new.tracking_code), '') = ''
     and coalesce(new.delivered, false) = false
  then
    if tg_op = 'UPDATE' then
      new.commercial_status := old.commercial_status;
    else
      new.commercial_status := null;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists ctl_orders_block_enviado on public.ctl_orders;
create trigger ctl_orders_block_enviado
before insert or update on public.ctl_orders
for each row execute function public.ctl_block_enviado_without_tracking();

create table if not exists public.ctl_monthly_sheet_expenses (
  month date primary key check (extract(day from month) = 1),
  payment_fee numeric(14,2),
  shipping_cost numeric(14,2),
  import_tax numeric(14,2),
  import_tax_entries integer not null check (import_tax_entries >= 0),
  source text not null
);

alter table public.ctl_monthly_sheet_expenses enable row level security;

create table if not exists public.ctl_monthly_goals (
  month date primary key,
  target_amount numeric(14,2) not null,
  updated_at timestamptz not null default now()
);

drop trigger if exists ctl_monthly_goals_touch on public.ctl_monthly_goals;
create trigger ctl_monthly_goals_touch
before update on public.ctl_monthly_goals
for each row execute function public.ctl_touch_updated_at();

create table if not exists public.ctl_intermediation_notes (
  id uuid primary key default gen_random_uuid(),
  month date not null,
  line_no integer not null,
  order_key text not null,
  label text,
  platform text,
  purchased boolean not null default false,
  tracking_code text,
  purchase_amount numeric(14,2),
  payment_fee numeric(14,2), -- coluna Taxa da planilha: é a alfândega, não a taxa da máquina
  shipping_cost numeric(14,2),
  gain_amount numeric(14,2),
  settled boolean,
  sale_amount numeric(14,2),
  purchase_done boolean not null default false,
  order_id uuid references public.ctl_orders(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (month, line_no)
);

create index if not exists ctl_intermediation_notes_month_idx on public.ctl_intermediation_notes (month);
create index if not exists ctl_intermediation_notes_order_idx on public.ctl_intermediation_notes (order_id);

drop trigger if exists ctl_intermediation_notes_touch on public.ctl_intermediation_notes;
create trigger ctl_intermediation_notes_touch
before update on public.ctl_intermediation_notes
for each row execute function public.ctl_touch_updated_at();

create table if not exists public.ctl_inventory_items (
  id uuid primary key default gen_random_uuid(),
  purchased_at date,
  brand text,
  model text not null,
  origin text,
  tracking_code text,
  sale_price numeric(14,2),
  sale_price_note text,
  cost numeric(14,2),
  cost_note text,
  location text,
  notes text,
  status text,
  order_id uuid references public.ctl_orders (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists ctl_inventory_touch on public.ctl_inventory_items;
create trigger ctl_inventory_touch
before update on public.ctl_inventory_items
for each row execute function public.ctl_touch_updated_at();

create table if not exists public.ctl_trade_ins (
  id uuid primary key default gen_random_uuid(),
  client_name text not null,
  phone text,
  cpf text,
  code text,
  model text,
  condition text,
  address text,
  cost numeric(14,2),
  invoice_received boolean not null default false,
  delivered boolean not null default false,
  order_id uuid references public.ctl_orders (id) on delete set null,
  inventory_item_id uuid references public.ctl_inventory_items (id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.ctl_cancellations (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references public.ctl_orders (id) on delete set null,
  order_key text,
  model text,
  refund_method text,
  bank_details text,
  amount numeric(14,2),
  due_date date,
  done_date date,
  reason text,
  window_note text,
  status text,
  gateway text,
  source text,
  source_occurrence text,
  created_at timestamptz not null default now()
);

create table if not exists public.ctl_redirect_addresses (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  cpf text,
  phone text,
  email text,
  street text,
  street_number text,
  complement text,
  district text,
  city text,
  state text,
  zip_code text,
  use_us text,
  use_eu text,
  use_jp text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists ctl_cancellations_source_occurrence_uidx
  on public.ctl_cancellations (source, source_occurrence)
  where source is not null and source_occurrence is not null;

create table if not exists public.ctl_tray_sync (
  id text primary key,
  cursor_page integer not null default 1,
  watermark date,
  backfill_done boolean not null default false,
  last_event_id bigint not null default 0,
  last_run_at timestamptz,
  last_status text,
  last_error text,
  last_report jsonb,
  updated_at timestamptz not null default now()
);

drop trigger if exists ctl_tray_sync_touch on public.ctl_tray_sync;
create trigger ctl_tray_sync_touch
before update on public.ctl_tray_sync
for each row execute function public.ctl_touch_updated_at();

insert into public.ctl_tray_sync (id) values ('orders') on conflict (id) do nothing;
insert into public.ctl_allowed_emails (email) values ('newstoresorteios@gmail.com') on conflict (email) do nothing;

create or replace function public.ctl_orders_reuse_sheet_row()
returns trigger
language plpgsql
as $$
declare
  existing_id uuid;
begin
  if new.data_source is distinct from 'tray' or new.flow is distinct from 'loja_nova' then
    return new;
  end if;

  select id into existing_id
  from public.ctl_orders
  where order_key = new.order_key
    and flow <> 'loja_nova'
  order by finance_month desc nulls last
  limit 1;

  if existing_id is null then
    return new;
  end if;

  update public.ctl_orders set
    tray_modified_at = coalesce(new.tray_modified_at, tray_modified_at),
    notes_tray = coalesce(new.notes_tray, notes_tray),
    product_name = coalesce(product_name, new.product_name),
    tracking_code = coalesce(tracking_code, new.tracking_code),
    sale_amount = coalesce(sale_amount, new.sale_amount),
    payment_date = coalesce(payment_date, new.payment_date),
    purchase_date = coalesce(purchase_date, new.purchase_date),
    finance_month = coalesce(finance_month, new.finance_month),
    finance_month_key = case
      when finance_month is null and new.finance_month is not null then new.finance_month
      else finance_month_key
    end
  where id = existing_id;

  return null;
end;
$$;

drop trigger if exists ctl_orders_reuse_sheet_row on public.ctl_orders;
create trigger ctl_orders_reuse_sheet_row
before insert on public.ctl_orders
for each row execute function public.ctl_orders_reuse_sheet_row();

-- Supplier invoices uploaded in Pagamentos. Confirming a link writes the
-- PTAX conversion into purchase_amount and keeps the foreign amount beside it.

create table if not exists public.ctl_supplier_invoices (
  id uuid primary key default gen_random_uuid(),
  supplier_name text,
  bill_to text,
  invoice_number text,
  invoice_date date,
  currency text not null default 'EUR',
  total_amount numeric(14,2),
  payment_method text,
  bank_name text,
  iban text,
  swift text,
  beneficiary text,
  due_date date,
  due_amount numeric(14,2),
  template text not null,
  status text not null default 'rascunho' check (status in ('rascunho', 'confirmado')),
  draft_document boolean not null default false,
  source_filename text,
  raw_text text,
  warning text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.ctl_supplier_invoice_lines (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.ctl_supplier_invoices (id) on delete cascade,
  line_no integer not null,
  kind text not null check (kind in ('produto', 'taxa')),
  description text,
  reference text,
  order_key text,
  quantity numeric(14,2),
  unit_amount numeric(14,2),
  line_amount numeric(14,2),
  created_at timestamptz not null default now(),
  unique (invoice_id, line_no)
);

create table if not exists public.ctl_supplier_invoice_links (
  id uuid primary key default gen_random_uuid(),
  line_id uuid not null references public.ctl_supplier_invoice_lines (id) on delete cascade,
  order_id uuid references public.ctl_orders (id) on delete set null,
  reason text,
  created_at timestamptz not null default now(),
  unique (line_id, order_id)
);

create index if not exists ctl_supplier_invoices_number_idx
  on public.ctl_supplier_invoices (invoice_number);

create index if not exists ctl_supplier_invoice_lines_invoice_idx
  on public.ctl_supplier_invoice_lines (invoice_id);

create index if not exists ctl_supplier_invoice_links_order_idx
  on public.ctl_supplier_invoice_links (order_id);

drop trigger if exists ctl_supplier_invoices_touch on public.ctl_supplier_invoices;
create trigger ctl_supplier_invoices_touch
before update on public.ctl_supplier_invoices
for each row execute function public.ctl_touch_updated_at();

alter table public.ctl_supplier_invoices
  add column if not exists fx_rate numeric(18,6),
  add column if not exists fx_date date,
  add column if not exists fx_source text;

alter table public.ctl_orders
  add column if not exists purchase_currency text,
  add column if not exists purchase_foreign_amount numeric(14,2),
  add column if not exists purchase_fx_rate numeric(18,6),
  add column if not exists purchase_fx_date date;

alter table public.ctl_supplier_invoices
  add column if not exists document bytea,
  add column if not exists document_type text;

-- Correios Portal Importador (taxas / boletos)

-- Correios Portal Importador: taxas alfandegárias e boletos.
-- Linked to ctl_orders (pedido). There is no separate inbound "envio" table;
-- tracking_code lives on ctl_orders. Idempotent / additive only.

create table if not exists public.ctl_correios_scrape_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running'
    check (status in ('running', 'success', 'partial', 'failed')),
  items_seen integer not null default 0,
  items_upserted integer not null default 0,
  boletos_saved integer not null default 0,
  error_summary text,
  created_at timestamptz not null default now()
);

create table if not exists public.ctl_correios_taxas (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references public.ctl_orders (id) on delete set null,
  tracking_code text not null,
  portal_order_id text,
  tax_amount numeric(14,2),
  payment_status text not null default 'pending'
    check (payment_status in (
      'pending',
      'awaiting_payment',
      'boleto_generated',
      'paid',
      'overdue',
      'not_found',
      'no_action',
      'error'
    )),
  due_date date,
  linha_digitavel text,
  pdf_path text,
  raw_payload jsonb,
  scrape_run_id uuid references public.ctl_correios_scrape_runs (id) on delete set null,
  first_seen_at timestamptz not null default now(),
  last_scraped_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ctl_correios_taxas_tracking_uidx unique (tracking_code)
);

create unique index if not exists ctl_correios_taxas_portal_order_uidx
  on public.ctl_correios_taxas (portal_order_id)
  where portal_order_id is not null;

create unique index if not exists ctl_correios_taxas_linha_uidx
  on public.ctl_correios_taxas (linha_digitavel)
  where linha_digitavel is not null;

create index if not exists ctl_correios_taxas_order_idx
  on public.ctl_correios_taxas (order_id)
  where order_id is not null;

create index if not exists ctl_correios_taxas_status_idx
  on public.ctl_correios_taxas (payment_status);

drop trigger if exists ctl_correios_taxas_touch on public.ctl_correios_taxas;
create trigger ctl_correios_taxas_touch
before update on public.ctl_correios_taxas
for each row execute function public.ctl_touch_updated_at();

create table if not exists public.ctl_correios_boletos (
  id uuid primary key default gen_random_uuid(),
  tax_id uuid not null references public.ctl_correios_taxas (id) on delete cascade,
  order_id uuid references public.ctl_orders (id) on delete set null,
  tracking_code text not null,
  linha_digitavel text,
  barcode text,
  amount numeric(14,2),
  due_date date,
  pdf_path text,
  pdf_sha256 text,
  downloaded_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create unique index if not exists ctl_correios_boletos_linha_uidx
  on public.ctl_correios_boletos (linha_digitavel)
  where linha_digitavel is not null;

create unique index if not exists ctl_correios_boletos_sha_uidx
  on public.ctl_correios_boletos (tax_id, pdf_sha256)
  where pdf_sha256 is not null;

create index if not exists ctl_correios_boletos_tax_idx
  on public.ctl_correios_boletos (tax_id);

create index if not exists ctl_correios_boletos_order_idx
  on public.ctl_correios_boletos (order_id)
  where order_id is not null;
create table if not exists public.ctl_vault_entries (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('login', 'link')),
  name text not null,
  url text,
  account text,
  secret text,
  note text,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists ctl_vault_entries_kind_idx
  on public.ctl_vault_entries (kind, position, name);
