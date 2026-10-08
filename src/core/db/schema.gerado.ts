// ARQUIVO GERADO por `pnpm db:pull` — NÃO EDITAR À MÃO.
//
// Foto do banco já migrado, lida por `drizzle-kit pull`. Quem manda no schema é
// `migrations/`; mudança começa por um arquivo SQL novo lá e chega aqui pelo pull.
// Editar este arquivo à mão faz a guarda de drift do CI reprovar — e com razão:
// o tipo diria uma coisa e o banco faria outra.

import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgSequence,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'

export const quote_number_seq = pgSequence('quote_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const order_number_seq = pgSequence('order_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const stock_transfer_number_seq = pgSequence('stock_transfer_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const inventory_count_number_seq = pgSequence('inventory_count_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const delivery_number_seq = pgSequence('delivery_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const sales_return_number_seq = pgSequence('sales_return_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const stock_adjustment_number_seq = pgSequence('stock_adjustment_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const stock_requisition_number_seq = pgSequence('stock_requisition_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const financial_payable_number_seq = pgSequence('financial_payable_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const financial_receivable_number_seq = pgSequence('financial_receivable_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const purchase_request_number_seq = pgSequence('purchase_request_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})
export const purchase_order_number_seq = pgSequence('purchase_order_number_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
})

export const schema_migrations = pgTable('schema_migrations', {
  versao: text().primaryKey().notNull(),
  sha256: text().notNull(),
  aplicada_em: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
})

export const catalog_lookups = pgTable(
  'catalog_lookups',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    kind: varchar({ length: 40 }).notNull(),
    code: varchar({ length: 30 }),
    name: varchar({ length: 160 }).notNull(),
    sort_order: integer().default(0).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_catalog_lookups_kind_nome')
      .using('btree', sql`kind`, sql`sem_acento((name)::text)`)
      .where(sql`active`),
    unique('uq_catalog_lookups_kind_code').on(table.kind, table.code),
  ],
)

export const employees = pgTable(
  'employees',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    email: varchar({ length: 160 }).notNull(),
    name: varchar({ length: 160 }).notNull(),
    password_hash: varchar({ length: 255 }).notNull(),
    must_change_password: boolean().default(false).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    document: varchar({ length: 20 }),
    phone: varchar({ length: 30 }),
    photo_url: varchar({ length: 500 }),
  },
  (_table) => [
    uniqueIndex('uq_employees_email_lower').using('btree', sql`lower((email)::text)`),
    check(
      'ck_employees_document',
      sql`(document IS NULL) OR ((document)::text ~ '^[0-9]{11}$'::text)`,
    ),
  ],
)

export const organizations = pgTable(
  'organizations',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    code: varchar({ length: 20 }).notNull(),
    name: varchar({ length: 160 }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [unique('organizations_code_key').on(table.code)],
)

export const sessions = pgTable(
  'sessions',
  {
    sid: text().primaryKey().notNull(),
    dados: jsonb().notNull(),
    expira_em: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    criada_em: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    tocada_em: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_sessions_expira_em').using(
      'btree',
      table.expira_em.asc().nullsLast().op('timestamptz_ops'),
    ),
  ],
)

export const product_variants = pgTable(
  'product_variants',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    product_id: uuid().notNull(),
    finish: varchar({ length: 60 }).notNull(),
    size: varchar({ length: 60 }).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_product_variants_product').using(
      'btree',
      table.product_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.product_id],
      foreignColumns: [products.id],
      name: 'fk_product_variants_product',
    }).onDelete('cascade'),
    unique('uq_product_variants_produto_acabamento_tamanho').on(
      table.product_id,
      table.finish,
      table.size,
    ),
  ],
)

export const partner_contacts = pgTable(
  'partner_contacts',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    partner_id: uuid().notNull(),
    name: varchar({ length: 160 }).notNull(),
    relationship: varchar({ length: 60 }),
    mobile_phone: varchar({ length: 30 }),
    phone: varchar({ length: 30 }),
    email: varchar({ length: 160 }),
    notes: text(),
    sort_order: integer().default(0).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    fax: varchar({ length: 30 }),
  },
  (table) => [
    index('ix_partner_contacts_partner').using(
      'btree',
      table.partner_id.asc().nullsLast().op('int4_ops'),
      table.sort_order.asc().nullsLast().op('int4_ops'),
    ),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'partner_contacts_partner_id_fkey',
    }).onDelete('cascade'),
  ],
)

export const org_roles = pgTable(
  'org_roles',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    slug: varchar({ length: 50 }).notNull(),
    name: varchar({ length: 80 }).notNull(),
    description: varchar({ length: 300 }),
    kind: varchar({ length: 10 }).notNull(),
    grants_all: boolean().default(false).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    active: boolean().default(true).notNull(),
  },
  (table) => [
    uniqueIndex('ux_org_roles_name').using('btree', sql`lower(btrim((name)::text))`),
    unique('uq_org_roles_slug').on(table.slug),
    check(
      'ck_org_roles_kind',
      sql`(kind)::text = ANY ((ARRAY['system'::character varying, 'factory'::character varying, 'custom'::character varying])::text[])`,
    ),
    check(
      'ck_org_roles_grants_all_so_sistema',
      sql`(NOT grants_all) OR ((kind)::text = 'system'::text)`,
    ),
    check('ck_org_roles_slug_nao_vazio', sql`length(btrim((slug)::text)) > 0`),
    check('ck_org_roles_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
    check('ck_org_roles_sistema_sempre_ativo', sql`active OR ((kind)::text <> 'system'::text)`),
  ],
)

export const installment_policy = pgTable(
  'installment_policy',
  {
    tenant_id: uuid().primaryKey().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    min_total_to_install_cents: bigint({ mode: 'number' }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    min_installment_cents: bigint({ mode: 'number' }).notNull(),
    max_installments: integer().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'installment_policy_tenant_id_fkey',
    }),
    pgPolicy('installment_policy_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('installment_policy_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('installment_policy_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('installment_policy_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_installment_policy_min_total', sql`min_total_to_install_cents >= 0`),
    check('ck_installment_policy_min_parcela', sql`min_installment_cents >= 0`),
    check('ck_installment_policy_teto', sql`max_installments >= 1`),
  ],
)

export const banks = pgTable(
  'banks',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    code: varchar({ length: 8 }).notNull(),
    name: varchar({ length: 80 }).notNull(),
    website: varchar({ length: 120 }),
    phone: varchar({ length: 20 }),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    unique('uq_banks_code').on(table.code),
    check('ck_banks_code_nao_vazio', sql`length(btrim((code)::text)) > 0`),
    check('ck_banks_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const product_suppliers = pgTable(
  'product_suppliers',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    product_id: uuid().notNull(),
    supplier_id: uuid().notNull(),
    supplier_code: varchar({ length: 60 }),
    supplier_description: varchar({ length: 200 }),
    is_default: boolean().default(false).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_product_suppliers_fornecedor').using(
      'btree',
      table.supplier_id.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('uq_product_suppliers_padrao')
      .using('btree', table.product_id.asc().nullsLast().op('uuid_ops'))
      .where(sql`is_default`),
    foreignKey({
      columns: [table.product_id],
      foreignColumns: [products.id],
      name: 'product_suppliers_product_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'product_suppliers_supplier_id_fkey',
    }),
    unique('uq_product_suppliers_produto_fornecedor').on(table.product_id, table.supplier_id),
  ],
)

export const product_related = pgTable(
  'product_related',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    product_id: uuid().notNull(),
    related_product_id: uuid().notNull(),
    quantity: numeric({ precision: 18, scale: 3 }),
    sort_order: integer().default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_product_related_produto').using(
      'btree',
      table.product_id.asc().nullsLast().op('int4_ops'),
      table.sort_order.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.product_id],
      foreignColumns: [products.id],
      name: 'product_related_product_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.related_product_id],
      foreignColumns: [products.id],
      name: 'product_related_related_product_id_fkey',
    }).onDelete('cascade'),
    unique('uq_product_related_par').on(table.product_id, table.related_product_id),
    check('ck_product_related_nao_e_ele_mesmo', sql`product_id <> related_product_id`),
    check(
      'ck_product_related_quantidade_positiva',
      sql`(quantity IS NULL) OR (quantity > (0)::numeric)`,
    ),
  ],
)

export const cities = pgTable(
  'cities',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    ibge_code: varchar({ length: 7 }),
    name: varchar({ length: 80 }).notNull(),
    state: char({ length: 2 }).notNull(),
    zip_start: varchar({ length: 8 }),
    zip_end: varchar({ length: 8 }),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_cities_faixa_cep')
      .using(
        'btree',
        table.zip_start.asc().nullsLast().op('text_ops'),
        table.zip_end.asc().nullsLast().op('text_ops'),
      )
      .where(sql`(zip_start IS NOT NULL)`),
    uniqueIndex('uq_cities_uf_nome')
      .using('btree', sql`state`, sql`sem_acento((name)::text)`)
      .where(sql`active`),
    unique('cities_ibge_code_key').on(table.ibge_code),
    check('ck_cities_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
    check('ck_cities_state', sql`state ~ '^[A-Z]{2}$'::text`),
    check('ck_cities_ibge_code', sql`(ibge_code)::text ~ '^[0-9]{7}$'::text`),
    check(
      'ck_cities_zip_digitos',
      sql`((zip_start IS NULL) OR ((zip_start)::text ~ '^[0-9]{8}$'::text)) AND ((zip_end IS NULL) OR ((zip_end)::text ~ '^[0-9]{8}$'::text))`,
    ),
    check(
      'ck_cities_zip_faixa',
      sql`(zip_start IS NULL) OR (zip_end IS NULL) OR ((zip_end)::text >= (zip_start)::text)`,
    ),
  ],
)

export const products = pgTable(
  'products',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    code: varchar({ length: 30 }).notNull(),
    description: varchar({ length: 200 }).notNull(),
    active: boolean().default(true).notNull(),
    special_code: varchar({ length: 30 }),
    short_code: varchar({ length: 30 }),
    unit_in: varchar({ length: 20 }),
    unit_in_qty: numeric({ precision: 18, scale: 3 }),
    unit_out: varchar({ length: 20 }),
    unit_out_qty: numeric({ precision: 18, scale: 3 }),
    product_type_id: uuid(),
    brand_id: uuid(),
    factory_id: uuid(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    specs: jsonb(),
    discontinued: boolean().default(false).notNull(),
    quote_on_request: boolean().default(false).notNull(),
    made_to_measure: boolean().default(false).notNull(),
    extra_description: text(),
    photo_url: varchar({ length: 300 }),
    line_type_id: uuid(),
    classification_id: uuid(),
    designer_id: uuid(),
  },
  (table) => [
    index('ix_products_code_sem_acento').using('btree', sql`sem_acento((code)::text)`),
    index('ix_products_description').using('btree', sql`sem_acento((description)::text)`),
    foreignKey({
      columns: [table.product_type_id],
      foreignColumns: [catalog_lookups.id],
      name: 'products_product_type_id_fkey',
    }),
    foreignKey({
      columns: [table.brand_id],
      foreignColumns: [catalog_lookups.id],
      name: 'products_brand_id_fkey',
    }),
    foreignKey({
      columns: [table.factory_id],
      foreignColumns: [catalog_lookups.id],
      name: 'products_factory_id_fkey',
    }),
    foreignKey({
      columns: [table.line_type_id],
      foreignColumns: [catalog_lookups.id],
      name: 'products_line_type_id_fkey',
    }),
    foreignKey({
      columns: [table.classification_id],
      foreignColumns: [catalog_lookups.id],
      name: 'products_classification_id_fkey',
    }),
    foreignKey({
      columns: [table.designer_id],
      foreignColumns: [catalog_lookups.id],
      name: 'products_designer_id_fkey',
    }),
    unique('uq_products_code').on(table.code),
  ],
)

export const partners = pgTable(
  'partners',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    document: varchar({ length: 20 }),
    legal_name: varchar({ length: 160 }).notNull(),
    trade_name: varchar({ length: 160 }),
    email: varchar({ length: 160 }),
    is_customer: boolean().default(false).notNull(),
    is_supplier: boolean().default(false).notNull(),
    is_professional: boolean().default(false).notNull(),
    registration: varchar({ length: 40 }),
    payout_bank_number: varchar({ length: 10 }),
    payout_bank_name: varchar({ length: 120 }),
    payout_branch_number: varchar({ length: 20 }),
    payout_account_number: varchar({ length: 30 }),
    parent_id: uuid(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    mobile_phone: varchar({ length: 30 }),
    business_phone: varchar({ length: 30 }),
    home_phone: varchar({ length: 30 }),
    fax: varchar({ length: 30 }),
    address_zip_code: varchar({ length: 9 }),
    address_street: varchar({ length: 160 }),
    address_number: varchar({ length: 20 }),
    address_complement: varchar({ length: 80 }),
    address_district: varchar({ length: 80 }),
    address_city: varchar({ length: 80 }),
    address_state: varchar({ length: 2 }),
    state_registration: varchar({ length: 30 }),
    rural_producer_registration: varchar({ length: 30 }),
    category_id: uuid(),
    specifier_id: uuid(),
    notes: text(),
    facebook: varchar({ length: 120 }),
    instagram: varchar({ length: 120 }),
    billing_address_zip_code: varchar({ length: 9 }),
    billing_address_street: varchar({ length: 160 }),
    billing_address_number: varchar({ length: 20 }),
    billing_address_complement: varchar({ length: 80 }),
    billing_address_district: varchar({ length: 80 }),
    billing_address_city: varchar({ length: 80 }),
    billing_address_state: varchar({ length: 2 }),
    business_address_zip_code: varchar({ length: 9 }),
    business_address_street: varchar({ length: 160 }),
    business_address_number: varchar({ length: 20 }),
    business_address_complement: varchar({ length: 80 }),
    business_address_district: varchar({ length: 80 }),
    business_address_city: varchar({ length: 80 }),
    business_address_state: varchar({ length: 2 }),
    business_name: varchar({ length: 160 }),
    business_role: varchar({ length: 80 }),
    business_document: varchar({ length: 14 }),
    founded_on: date(),
    person_type: varchar({ length: 10 }),
    identity_document: varchar({ length: 20 }),
    identity_issuer: varchar({ length: 60 }),
    identity_issuer_state: varchar({ length: 2 }),
    gender: varchar({ length: 30 }),
    birth_date: date(),
    delivery_days: integer(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    minimum_billing_cents: bigint({ mode: 'number' }),
    website: varchar({ length: 160 }),
    short_name: varchar({ length: 30 }),
    special_name: varchar({ length: 160 }),
    sells_resale: boolean().default(false).notNull(),
    sells_materials: boolean().default(false).notNull(),
  },
  (table) => [
    index('ix_partners_document_sem_acento').using('btree', sql`sem_acento((document)::text)`),
    index('ix_partners_legal_name').using('btree', sql`sem_acento((legal_name)::text)`),
    index('ix_partners_parent')
      .using('btree', table.parent_id.asc().nullsLast().op('uuid_ops'))
      .where(sql`(parent_id IS NOT NULL)`),
    uniqueIndex('uq_partners_document')
      .using('btree', table.document.asc().nullsLast().op('text_ops'))
      .where(sql`(document IS NOT NULL)`),
    foreignKey({
      columns: [table.specifier_id],
      foreignColumns: [table.id],
      name: 'partners_specifier_id_fkey',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.parent_id],
      foreignColumns: [table.id],
      name: 'partners_parent_id_fkey',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.category_id],
      foreignColumns: [catalog_lookups.id],
      name: 'partners_category_id_fkey',
    }),
    check('partners_papel_check', sql`is_customer OR is_supplier OR is_professional`),
    check('ck_partners_pai_nao_e_ele_mesmo', sql`(parent_id IS NULL) OR (parent_id <> id)`),
    check(
      'ck_partners_especificador_nao_e_ele_mesmo',
      sql`(specifier_id IS NULL) OR (specifier_id <> id)`,
    ),
    check(
      'ck_partners_tipo_de_pessoa',
      sql`(person_type IS NULL) OR ((person_type)::text = ANY ((ARRAY['individual'::character varying, 'company'::character varying])::text[]))`,
    ),
    check(
      'ck_partners_prazo_entrega_nao_negativo',
      sql`(delivery_days IS NULL) OR (delivery_days >= 0)`,
    ),
    check(
      'ck_partners_faturamento_minimo_nao_negativo',
      sql`(minimum_billing_cents IS NULL) OR (minimum_billing_cents >= 0)`,
    ),
  ],
)

export const units_of_measure = pgTable(
  'units_of_measure',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    code: varchar({ length: 10 }).notNull(),
    name: varchar({ length: 50 }).notNull(),
    is_length: boolean().default(false).notNull(),
    sped_code: varchar({ length: 6 }),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    unique('uq_units_of_measure_code').on(table.code),
    check('ck_units_of_measure_code_nao_vazio', sql`length(btrim((code)::text)) > 0`),
    check('ck_units_of_measure_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const finishes = pgTable(
  'finishes',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    code: varchar({ length: 20 }).notNull(),
    name: varchar({ length: 70 }).notNull(),
    name_secondary: varchar({ length: 35 }),
    application: varchar({ length: 20 }),
    application_secondary: varchar({ length: 20 }),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_finishes_nome')
      .using('btree', sql`sem_acento((name)::text)`)
      .where(sql`active`),
    unique('uq_finishes_code').on(table.code),
    check('ck_finishes_code_nao_vazio', sql`length(btrim((code)::text)) > 0`),
    check('ck_finishes_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
    check(
      'ck_finishes_application',
      sql`(application IS NULL) OR ((application)::text = ANY ((ARRAY['internal'::character varying, 'external'::character varying, 'both'::character varying])::text[]))`,
    ),
    check(
      'ck_finishes_application_secondary',
      sql`(application_secondary IS NULL) OR ((application_secondary)::text = ANY ((ARRAY['internal'::character varying, 'external'::character varying, 'both'::character varying])::text[]))`,
    ),
    check(
      'ck_finishes_secundario_completo',
      sql`(application_secondary IS NULL) OR (name_secondary IS NOT NULL)`,
    ),
  ],
)

export const bank_branches = pgTable(
  'bank_branches',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    bank_id: uuid().notNull(),
    number: varchar({ length: 10 }).notNull(),
    digit: varchar({ length: 2 }),
    name: varchar({ length: 120 }).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_bank_branches_banco').using('btree', table.bank_id.asc().nullsLast().op('uuid_ops')),
    foreignKey({
      columns: [table.bank_id],
      foreignColumns: [banks.id],
      name: 'bank_branches_bank_id_fkey',
    }),
    unique('uq_bank_branches_numero').on(table.bank_id, table.number),
    check('ck_bank_branches_numero_nao_vazio', sql`length(btrim((number)::text)) > 0`),
    check('ck_bank_branches_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const tenants = pgTable(
  'tenants',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    code: varchar({ length: 20 }).notNull(),
    name: varchar({ length: 160 }).notNull(),
    cnpj: varchar({ length: 14 }),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    organization_id: uuid().notNull(),
    features: text().array().default(['']).notNull(),
    legal_name: varchar({ length: 160 }),
    state_registration: varchar({ length: 30 }),
    address_zip_code: varchar({ length: 9 }),
    address_street: varchar({ length: 160 }),
    address_number: varchar({ length: 20 }),
    address_complement: varchar({ length: 80 }),
    address_district: varchar({ length: 80 }),
    address_city: varchar({ length: 80 }),
    address_state: varchar({ length: 2 }),
    phone: varchar({ length: 30 }),
    email: varchar({ length: 160 }),
    logo_url: text(),
  },
  (table) => [
    index('ix_tenants_organization').using(
      'btree',
      table.organization_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.organization_id],
      foreignColumns: [organizations.id],
      name: 'tenants_organization_id_fkey',
    }),
    unique('tenants_code_key').on(table.code),
    check(
      'ck_tenants_features',
      sql`features <@ ARRAY['suppliers'::text, 'professionals'::text, 'employees'::text]`,
    ),
  ],
)

export const cfop = pgTable(
  'cfop',
  {
    code: varchar({ length: 4 }).primaryKey().notNull(),
    description: varchar({ length: 300 }).notNull(),
    direction: varchar({ length: 3 }).notNull(),
    scope: varchar({ length: 10 }).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_cfop_direction_scope')
      .using(
        'btree',
        table.direction.asc().nullsLast().op('text_ops'),
        table.scope.asc().nullsLast().op('text_ops'),
      )
      .where(sql`active`),
    check('ck_cfop_code', sql`(code)::text ~ '^[1-7][0-9]{3}$'::text`),
    check(
      'ck_cfop_direction',
      sql`(direction)::text = ANY ((ARRAY['in'::character varying, 'out'::character varying])::text[])`,
    ),
    check(
      'ck_cfop_scope',
      sql`(scope)::text = ANY ((ARRAY['internal'::character varying, 'interstate'::character varying, 'foreign'::character varying])::text[])`,
    ),
    check(
      'ck_cfop_digito_bate_com_sentido',
      sql`(("left"((code)::text, 1) = ANY (ARRAY['1'::text, '2'::text, '3'::text])) AND ((direction)::text = 'in'::text)) OR (("left"((code)::text, 1) = ANY (ARRAY['5'::text, '6'::text, '7'::text])) AND ((direction)::text = 'out'::text))`,
    ),
    check(
      'ck_cfop_digito_bate_com_ambito',
      sql`(("left"((code)::text, 1) = ANY (ARRAY['1'::text, '5'::text])) AND ((scope)::text = 'internal'::text)) OR (("left"((code)::text, 1) = ANY (ARRAY['2'::text, '6'::text])) AND ((scope)::text = 'interstate'::text)) OR (("left"((code)::text, 1) = ANY (ARRAY['3'::text, '7'::text])) AND ((scope)::text = 'foreign'::text))`,
    ),
  ],
)

export const print_settings = pgTable(
  'print_settings',
  {
    tenant_id: uuid().primaryKey().notNull(),
    quote_title: varchar({ length: 200 }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'print_settings_tenant_id_fkey',
    }),
    pgPolicy('print_settings_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('print_settings_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('print_settings_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('print_settings_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const org_role_permissions = pgTable(
  'org_role_permissions',
  {
    role_id: uuid().notNull(),
    permission: varchar({ length: 60 }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.role_id],
      foreignColumns: [org_roles.id],
      name: 'org_role_permissions_role_id_fkey',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.role_id, table.permission], name: 'pk_org_role_permissions' }),
    check(
      'ck_org_role_permissions_formato',
      sql`(permission)::text ~ '^[a-z]+:[a-z]+(-[a-z]+)*$'::text`,
    ),
  ],
)

export const partner_group_minimum = pgTable(
  'partner_group_minimum',
  {
    partner_id: uuid().notNull(),
    product_group_id: uuid().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    minimum_billing_cents: bigint({ mode: 'number' }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'partner_group_minimum_partner_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.product_group_id],
      foreignColumns: [catalog_lookups.id],
      name: 'partner_group_minimum_product_group_id_fkey',
    }),
    primaryKey({
      columns: [table.partner_id, table.product_group_id],
      name: 'pk_partner_group_minimum',
    }),
    check('ck_partner_group_minimum_nao_negativo', sql`minimum_billing_cents >= 0`),
  ],
)

export const partner_buying_company = pgTable(
  'partner_buying_company',
  {
    partner_id: uuid().notNull(),
    buying_tenant_id: uuid().notNull(),
    valid_from: date().notNull(),
    valid_to: date(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_partner_buying_company_tenant').using(
      'btree',
      table.buying_tenant_id.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('uq_partner_buying_company_vigente')
      .using('btree', table.partner_id.asc().nullsLast().op('uuid_ops'))
      .where(sql`(valid_to IS NULL)`),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'partner_buying_company_partner_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.buying_tenant_id],
      foreignColumns: [tenants.id],
      name: 'partner_buying_company_buying_tenant_id_fkey',
    }),
    primaryKey({
      columns: [table.partner_id, table.buying_tenant_id, table.valid_from],
      name: 'pk_partner_buying_company',
    }),
    check(
      'ck_partner_buying_company_vigencia',
      sql`(valid_to IS NULL) OR (valid_to >= valid_from)`,
    ),
  ],
)

export const stock_transfer_items = pgTable(
  'stock_transfer_items',
  {
    tenant_id: uuid().notNull(),
    transfer_id: uuid().notNull(),
    line_number: integer().notNull(),
    variant_id: uuid().notNull(),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
  },
  (table) => [
    index('ix_stock_transfer_items_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id, table.transfer_id],
      foreignColumns: [stock_transfers.id, stock_transfers.tenant_id],
      name: 'fk_stock_transfer_items_transfer',
    }),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_transfer_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'stock_transfer_items_variant_id_fkey',
    }),
    primaryKey({
      columns: [table.tenant_id, table.transfer_id, table.line_number],
      name: 'pk_stock_transfer_items',
    }),
    pgPolicy('stock_transfer_items_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_transfer_items_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('stock_transfer_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_transfer_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check('ck_stock_transfer_items_quantidade_positiva', sql`quantity > (0)::numeric`),
  ],
)

export const stock_adjustment_items = pgTable(
  'stock_adjustment_items',
  {
    tenant_id: uuid().notNull(),
    adjustment_id: uuid().notNull(),
    line_number: integer().notNull(),
    variant_id: uuid().notNull(),
    delta: numeric({ precision: 18, scale: 3 }).notNull(),
  },
  (table) => [
    index('ix_stock_adjustment_items_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_adjustment_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'stock_adjustment_items_variant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.adjustment_id],
      foreignColumns: [stock_adjustments.id, stock_adjustments.tenant_id],
      name: 'fk_stock_adjustment_items_adjustment',
    }),
    primaryKey({
      columns: [table.tenant_id, table.adjustment_id, table.line_number],
      name: 'pk_stock_adjustment_items',
    }),
    pgPolicy('stock_adjustment_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_adjustment_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_adjustment_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('stock_adjustment_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const stock_requisition_items = pgTable(
  'stock_requisition_items',
  {
    tenant_id: uuid().notNull(),
    requisition_id: uuid().notNull(),
    line_number: integer().notNull(),
    variant_id: uuid().notNull(),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
  },
  (table) => [
    index('ix_stock_requisition_items_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_requisition_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'stock_requisition_items_variant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.requisition_id],
      foreignColumns: [stock_requisitions.id, stock_requisitions.tenant_id],
      name: 'fk_stock_requisition_items_requisition',
    }),
    primaryKey({
      columns: [table.tenant_id, table.requisition_id, table.line_number],
      name: 'pk_stock_requisition_items',
    }),
    pgPolicy('stock_requisition_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_requisition_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_requisition_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('stock_requisition_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_stock_requisition_items_quantidade_positiva', sql`quantity > (0)::numeric`),
  ],
)

export const projects = pgTable(
  'projects',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    name: varchar({ length: 160 }).notNull(),
    status: varchar({ length: 20 }).default('proposed').notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_projects_tenant_status').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.status.asc().nullsLast().op('text_ops'),
      table.name.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'projects_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_projects' }),
    pgPolicy('projects_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('projects_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('projects_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('projects_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check(
      'ck_projects_status',
      sql`(status)::text = ANY ((ARRAY['active'::character varying, 'proposed'::character varying, 'closed'::character varying])::text[])`,
    ),
    check('ck_projects_nome_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const quote_environments = pgTable(
  'quote_environments',
  {
    tenant_id: uuid().notNull(),
    quote_id: uuid().notNull(),
    code: uuid().notNull(),
    name: varchar({ length: 80 }).notNull(),
    sort_order: integer().default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'quote_environments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.quote_id],
      foreignColumns: [quotes.id, quotes.tenant_id],
      name: 'fk_quote_environments_quote',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.quote_id, table.code],
      name: 'pk_quote_environments',
    }),
    pgPolicy('quote_environments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('quote_environments_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('quote_environments_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('quote_environments_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const todos = pgTable(
  'todos',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    title: varchar({ length: 200 }).notNull(),
    done: boolean().default(false).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_todos_tenant_criacao').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('timestamptz_ops'),
      table.created_at.asc().nullsLast().op('timestamptz_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'todos_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_todos' }),
    pgPolicy('todos_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('todos_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('todos_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('todos_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_todos_title_nao_vazio', sql`length(btrim((title)::text)) > 0`),
  ],
)

export const crm_lost_reasons = pgTable(
  'crm_lost_reasons',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    name: varchar({ length: 120 }).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_crm_lost_reasons_tenant_nome').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.name.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'crm_lost_reasons_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_crm_lost_reasons' }),
    pgPolicy('crm_lost_reasons_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('crm_lost_reasons_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('crm_lost_reasons_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('crm_lost_reasons_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check('ck_crm_lost_reasons_nome_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const stock_balances = pgTable(
  'stock_balances',
  {
    tenant_id: uuid().notNull(),
    location_id: uuid().notNull(),
    variant_id: uuid().notNull(),
    qty: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    quantity_allocated: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
  },
  (table) => [
    index('ix_stock_balances_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_balances_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'stock_balances_variant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_stock_balances_location',
    }),
    primaryKey({
      columns: [table.tenant_id, table.location_id, table.variant_id],
      name: 'pk_stock_balances',
    }),
    pgPolicy('stock_balances_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_balances_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_balances_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('stock_balances_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_stock_balances_reserva_nao_negativa', sql`quantity_allocated >= (0)::numeric`),
  ],
)

export const inventory_count_items = pgTable(
  'inventory_count_items',
  {
    tenant_id: uuid().notNull(),
    count_id: uuid().notNull(),
    variant_id: uuid().notNull(),
    expected_qty: numeric({ precision: 18, scale: 3 }).notNull(),
    counted_qty: numeric({ precision: 18, scale: 3 }),
    counted_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  (table) => [
    index('ix_inventory_count_items_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id, table.count_id],
      foreignColumns: [inventory_counts.id, inventory_counts.tenant_id],
      name: 'fk_inventory_count_items_count',
    }),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'inventory_count_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'inventory_count_items_variant_id_fkey',
    }),
    primaryKey({
      columns: [table.tenant_id, table.count_id, table.variant_id],
      name: 'pk_inventory_count_items',
    }),
    pgPolicy('inventory_count_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('inventory_count_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('inventory_count_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('inventory_count_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_inventory_count_items_contagem_nao_negativa',
      sql`(counted_qty IS NULL) OR (counted_qty >= (0)::numeric)`,
    ),
    check(
      'ck_inventory_count_items_contagem_datada',
      sql`(counted_qty IS NULL) = (counted_at IS NULL)`,
    ),
  ],
)

export const payment_terms = pgTable(
  'payment_terms',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    name: varchar({ length: 100 }).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_payment_terms_nome')
      .using('btree', sql`tenant_id`, sql`sem_acento((name)::text)`)
      .where(sql`active`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'payment_terms_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_payment_terms' }),
    pgPolicy('payment_terms_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('payment_terms_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('payment_terms_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('payment_terms_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_payment_terms_nome_nao_vazio', sql`btrim((name)::text) <> ''::text`),
  ],
)

export const payment_term_installments = pgTable(
  'payment_term_installments',
  {
    tenant_id: uuid().notNull(),
    payment_term_id: uuid().notNull(),
    number: integer().notNull(),
    days_after_issue: integer().notNull(),
    percent: integer(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    amount_cents: bigint({ mode: 'number' }),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'payment_term_installments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.payment_term_id],
      foreignColumns: [payment_terms.id, payment_terms.tenant_id],
      name: 'fk_payment_term_installments_term',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.payment_term_id, table.number],
      name: 'pk_payment_term_installments',
    }),
    pgPolicy('payment_term_installments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('payment_term_installments_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('payment_term_installments_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('payment_term_installments_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_payment_term_installments_numero', sql`number >= 1`),
    check('ck_payment_term_installments_dias', sql`days_after_issue >= 0`),
    check(
      'ck_payment_term_installments_percent',
      sql`(percent IS NULL) OR ((percent >= 0) AND (percent <= 1000000))`,
    ),
    check('ck_payment_term_installments_valor', sql`(amount_cents IS NULL) OR (amount_cents >= 0)`),
    check('ck_payment_term_installments_um_modo', sql`(percent IS NULL) <> (amount_cents IS NULL)`),
  ],
)

export const quote_installments = pgTable(
  'quote_installments',
  {
    tenant_id: uuid().notNull(),
    quote_id: uuid().notNull(),
    number: integer().notNull(),
    due_date: date().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    amount_cents: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'quote_installments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.quote_id],
      foreignColumns: [quotes.id, quotes.tenant_id],
      name: 'fk_quote_installments_quote',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.quote_id, table.number],
      name: 'pk_quote_installments',
    }),
    pgPolicy('quote_installments_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('quote_installments_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('quote_installments_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('quote_installments_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check('ck_quote_installments_numero', sql`number >= 1`),
    check('ck_quote_installments_valor_positivo', sql`amount_cents > 0`),
  ],
)

export const order_installments = pgTable(
  'order_installments',
  {
    tenant_id: uuid().notNull(),
    order_id: uuid().notNull(),
    number: integer().notNull(),
    due_date: date().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    amount_cents: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_installments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_order_installments_order',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.order_id, table.number],
      name: 'pk_order_installments',
    }),
    pgPolicy('order_installments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_installments_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('order_installments_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('order_installments_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_order_installments_numero', sql`number >= 1`),
    check('ck_order_installments_valor_positivo', sql`amount_cents > 0`),
  ],
)

export const variant_table_prices = pgTable(
  'variant_table_prices',
  {
    tenant_id: uuid().notNull(),
    variant_id: uuid().notNull(),
    supplier_id: uuid().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    table_price_cents: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_variant_table_prices_supplier').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.supplier_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'variant_table_prices_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'variant_table_prices_variant_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'variant_table_prices_supplier_id_fkey',
    }),
    primaryKey({
      columns: [table.tenant_id, table.variant_id, table.supplier_id],
      name: 'pk_variant_table_prices',
    }),
    pgPolicy('variant_table_prices_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('variant_table_prices_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('variant_table_prices_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('variant_table_prices_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_variant_table_prices_nao_negativo', sql`table_price_cents >= 0`),
  ],
)

export const partner_tenant = pgTable(
  'partner_tenant',
  {
    tenant_id: uuid().notNull(),
    partner_id: uuid().notNull(),
    code: varchar({ length: 30 }),
    payment_terms: varchar({ length: 60 }),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_partner_tenant_code').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.code.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'partner_tenant_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'partner_tenant_partner_id_fkey',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.tenant_id, table.partner_id], name: 'pk_partner_tenant' }),
    pgPolicy('partner_tenant_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('partner_tenant_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('partner_tenant_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('partner_tenant_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const order_environments = pgTable(
  'order_environments',
  {
    tenant_id: uuid().notNull(),
    order_id: uuid().notNull(),
    code: uuid().notNull(),
    name: varchar({ length: 80 }).notNull(),
    sort_order: integer().default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    scheduled_delivery_at: date(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_environments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_order_environments_order',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.order_id, table.code],
      name: 'pk_order_environments',
    }),
    pgPolicy('order_environments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_environments_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('order_environments_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('order_environments_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const order_participant_tiers = pgTable(
  'order_participant_tiers',
  {
    tenant_id: uuid().notNull(),
    participant_id: uuid().notNull(),
    product_group: varchar({ length: 60 }).notNull(),
    operator: varchar({ length: 2 }).notNull(),
    discount_percent: integer().notNull(),
    percent: integer().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_order_participant_tiers_participante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.participant_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_participant_tiers_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.participant_id],
      foreignColumns: [order_participants.id, order_participants.tenant_id],
      name: 'fk_order_participant_tiers_participant',
    }).onDelete('cascade'),
    primaryKey({
      columns: [
        table.tenant_id,
        table.participant_id,
        table.product_group,
        table.operator,
        table.discount_percent,
      ],
      name: 'pk_order_participant_tiers',
    }),
    pgPolicy('order_participant_tiers_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_participant_tiers_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('order_participant_tiers_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('order_participant_tiers_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_order_participant_tiers_operator',
      sql`(operator)::text = ANY ((ARRAY['>='::character varying, '<='::character varying, '>'::character varying, '<'::character varying, '='::character varying])::text[])`,
    ),
    check('ck_order_participant_tiers_percent', sql`(percent >= 0) AND (percent <= 1000000)`),
    check(
      'ck_order_participant_tiers_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
  ],
)

export const sales_return_group_rebates = pgTable(
  'sales_return_group_rebates',
  {
    tenant_id: uuid().notNull(),
    return_id: uuid().notNull(),
    product_group: varchar({ length: 60 }).notNull(),
    rebate_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    base_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    rebate_cents: bigint({ mode: 'number' }).default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'sales_return_group_rebates_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.return_id],
      foreignColumns: [sales_returns.id, sales_returns.tenant_id],
      name: 'fk_sales_return_group_rebates_return',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.return_id, table.product_group],
      name: 'pk_sales_return_group_rebates',
    }),
    pgPolicy('sales_return_group_rebates_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('sales_return_group_rebates_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('sales_return_group_rebates_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('sales_return_group_rebates_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_sales_return_group_rebates_percentual',
      sql`(rebate_percent >= 0) AND (rebate_percent <= 1000000)`,
    ),
    check(
      'ck_sales_return_group_rebates_valores',
      sql`(base_cents >= 0) AND (rebate_cents >= 0) AND (rebate_cents <= base_cents)`,
    ),
  ],
)

export const cash_transfers = pgTable(
  'cash_transfers',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    occurred_on: date().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    amount_cents: bigint({ mode: 'number' }).notNull(),
    description: varchar({ length: 200 }).notNull(),
    employee_id: uuid(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_cash_transfers_data').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('date_ops'),
      table.occurred_on.asc().nullsLast().op('date_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'cash_transfers_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'cash_transfers_employee_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_cash_transfers' }),
    pgPolicy('cash_transfers_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('cash_transfers_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('cash_transfers_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('cash_transfers_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_cash_transfers_valor', sql`amount_cents > 0`),
  ],
)

export const treasury_closings = pgTable(
  'treasury_closings',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    bank_account_id: uuid(),
    cash_register_id: uuid(),
    closed_through: date().notNull(),
    closed_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    employee_id: uuid(),
  },
  (table) => [
    index('ix_treasury_closings_caixa')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.cash_register_id.asc().nullsLast().op('date_ops'),
        table.closed_through.desc().nullsFirst().op('uuid_ops'),
      )
      .where(sql`(cash_register_id IS NOT NULL)`),
    index('ix_treasury_closings_conta')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.bank_account_id.asc().nullsLast().op('date_ops'),
        table.closed_through.desc().nullsFirst().op('uuid_ops'),
      )
      .where(sql`(bank_account_id IS NOT NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'treasury_closings_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'treasury_closings_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.bank_account_id],
      foreignColumns: [bank_accounts.id, bank_accounts.tenant_id],
      name: 'fk_treasury_closings_conta',
    }),
    foreignKey({
      columns: [table.tenant_id, table.cash_register_id],
      foreignColumns: [cash_registers.id, cash_registers.tenant_id],
      name: 'fk_treasury_closings_caixa',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_treasury_closings' }),
    pgPolicy('treasury_closings_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('treasury_closings_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('treasury_closings_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('treasury_closings_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_treasury_closings_uma_conta',
      sql`(bank_account_id IS NULL) <> (cash_register_id IS NULL)`,
    ),
  ],
)

export const document_types = pgTable(
  'document_types',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    code: varchar({ length: 20 }).notNull(),
    name: varchar({ length: 120 }).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'document_types_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_document_types' }),
    unique('uq_document_types_code').on(table.tenant_id, table.code),
    pgPolicy('document_types_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('document_types_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('document_types_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('document_types_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const payment_term_group_adjustments = pgTable(
  'payment_term_group_adjustments',
  {
    tenant_id: uuid().notNull(),
    payment_term_id: uuid().notNull(),
    product_group_id: uuid().notNull(),
    discount_percent: integer().default(0).notNull(),
    surcharge_percent: integer().default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id, table.payment_term_id],
      foreignColumns: [payment_terms.id, payment_terms.tenant_id],
      name: 'fk_payment_term_group_adjustments_term',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'payment_term_group_adjustments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.product_group_id],
      foreignColumns: [catalog_lookups.id],
      name: 'payment_term_group_adjustments_product_group_id_fkey',
    }),
    primaryKey({
      columns: [table.tenant_id, table.payment_term_id, table.product_group_id],
      name: 'pk_payment_term_group_adjustments',
    }),
    pgPolicy('payment_term_group_adjustments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('payment_term_group_adjustments_ins', {
      as: 'permissive',
      for: 'insert',
      to: ['public'],
    }),
    pgPolicy('payment_term_group_adjustments_upd', {
      as: 'permissive',
      for: 'update',
      to: ['public'],
    }),
    pgPolicy('payment_term_group_adjustments_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
    }),
    check(
      'ck_payment_term_group_adjustments_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_payment_term_group_adjustments_acrescimo', sql`surcharge_percent >= 0`),
    check(
      'ck_payment_term_group_adjustments_um_lado',
      sql`(discount_percent = 0) OR (surcharge_percent = 0)`,
    ),
  ],
)

export const audit_log = pgTable(
  'audit_log',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    employee_id: uuid(),
    table_name: varchar({ length: 63 }).notNull(),
    row_id: uuid(),
    action: varchar({ length: 20 }).notNull(),
    payload: jsonb(),
  },
  (table) => [
    index('ix_audit_log_tenant_at').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('timestamptz_ops'),
      table.at.desc().nullsFirst().op('timestamptz_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'audit_log_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'audit_log_employee_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_audit_log' }),
    pgPolicy('audit_log_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('audit_log_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('audit_log_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('audit_log_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const crm_pipelines = pgTable(
  'crm_pipelines',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    name: varchar({ length: 80 }).notNull(),
    sort: integer().default(0).notNull(),
    is_default: boolean().default(false).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_crm_pipelines_nome').using('btree', sql`tenant_id`, sql`sem_acento((name)::text)`),
    index('ix_crm_pipelines_tenant_sort').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int4_ops'),
      table.sort.asc().nullsLast().op('uuid_ops'),
      table.name.asc().nullsLast().op('text_ops'),
    ),
    uniqueIndex('uq_crm_pipelines_padrao')
      .using('btree', table.tenant_id.asc().nullsLast().op('uuid_ops'))
      .where(sql`is_default`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'crm_pipelines_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_crm_pipelines' }),
    pgPolicy('crm_pipelines_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('crm_pipelines_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('crm_pipelines_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('crm_pipelines_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_crm_pipelines_nome_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const cost_centers = pgTable(
  'cost_centers',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    name: varchar({ length: 60 }).notNull(),
    nickname: varchar({ length: 15 }),
    notes: text(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_cost_centers_nome')
      .using('btree', sql`tenant_id`, sql`sem_acento((name)::text)`)
      .where(sql`active`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'cost_centers_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_cost_centers' }),
    pgPolicy('cost_centers_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('cost_centers_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('cost_centers_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('cost_centers_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_cost_centers_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const cash_registers = pgTable(
  'cash_registers',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    code: varchar({ length: 20 }).notNull(),
    name: varchar({ length: 120 }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    opening_balance_cents: bigint({ mode: 'number' }).default(0).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_cash_registers_ativos').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.active.asc().nullsLast().op('uuid_ops'),
      table.name.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'cash_registers_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_cash_registers' }),
    unique('uq_cash_registers_code').on(table.tenant_id, table.code),
    pgPolicy('cash_registers_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('cash_registers_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('cash_registers_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('cash_registers_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_cash_registers_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const stock_adjustments = pgTable(
  'stock_adjustments',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' })
      .default(sql`nextval('stock_adjustment_number_seq'::regclass)`)
      .notNull(),
    location_id: uuid().notNull(),
    reason: varchar({ length: 160 }).notNull(),
    employee_id: uuid(),
    occurred_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_stock_adjustments_local').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.location_id.asc().nullsLast().op('uuid_ops'),
      table.occurred_at.desc().nullsFirst().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_adjustments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'stock_adjustments_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_stock_adjustments_location',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_stock_adjustments' }),
    unique('uq_stock_adjustments_number').on(table.number),
    pgPolicy('stock_adjustments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_adjustments_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_adjustments_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('stock_adjustments_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const stock_requisitions = pgTable(
  'stock_requisitions',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' })
      .default(sql`nextval('stock_requisition_number_seq'::regclass)`)
      .notNull(),
    location_id: uuid().notNull(),
    purpose: varchar({ length: 160 }).notNull(),
    employee_id: uuid(),
    occurred_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_stock_requisitions_local').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.location_id.asc().nullsLast().op('uuid_ops'),
      table.occurred_at.desc().nullsFirst().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_requisitions_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'stock_requisitions_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_stock_requisitions_location',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_stock_requisitions' }),
    unique('uq_stock_requisitions_number').on(table.number),
    pgPolicy('stock_requisitions_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_requisitions_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_requisitions_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('stock_requisitions_del', { as: 'permissive', for: 'delete', to: ['public'] }),
  ],
)

export const price_indexes = pgTable(
  'price_indexes',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    supplier_id: uuid().notNull(),
    cost_profile_id: uuid(),
    index_value: integer().notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'price_indexes_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'price_indexes_supplier_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.cost_profile_id],
      foreignColumns: [cost_profiles.id, cost_profiles.tenant_id],
      name: 'fk_price_indexes_cost_profile',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_price_indexes' }),
    unique('uq_price_indexes_supplier').on(table.tenant_id, table.supplier_id),
    pgPolicy('price_indexes_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('price_indexes_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('price_indexes_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('price_indexes_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_price_indexes_valor_positivo', sql`index_value > 0`),
  ],
)

export const print_clauses = pgTable(
  'print_clauses',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    document: varchar({ length: 20 }).notNull(),
    line_number: integer().notNull(),
    text: text().notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_print_clauses_documento').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.document.asc().nullsLast().op('int4_ops'),
      table.active.asc().nullsLast().op('text_ops'),
      table.line_number.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'print_clauses_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_print_clauses' }),
    unique('uq_print_clauses_line').on(table.tenant_id, table.document, table.line_number),
    pgPolicy('print_clauses_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('print_clauses_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('print_clauses_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('print_clauses_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_print_clauses_document', sql`(document)::text = 'QUOTE'::text`),
    check('ck_print_clauses_line_number', sql`line_number > 0`),
    check('ck_print_clauses_text', sql`btrim(text) <> ''::text`),
  ],
)

export const plan_phases = pgTable(
  'plan_phases',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    project_id: uuid().notNull(),
    name: varchar({ length: 120 }).notNull(),
    starts_on: date().notNull(),
    ends_on: date().notNull(),
    sort: integer().default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_plan_phases_tenant_project').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int4_ops'),
      table.project_id.asc().nullsLast().op('date_ops'),
      table.sort.asc().nullsLast().op('int4_ops'),
      table.starts_on.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id, table.project_id],
      foreignColumns: [projects.id, projects.tenant_id],
      name: 'fk_plan_phases_project',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_plan_phases' }),
    pgPolicy('plan_phases_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('plan_phases_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('plan_phases_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('plan_phases_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_plan_phases_nome_nao_vazio', sql`length(btrim((name)::text)) > 0`),
    check('ck_plan_phases_periodo', sql`ends_on >= starts_on`),
  ],
)

export const tasks = pgTable(
  'tasks',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    title: varchar({ length: 200 }).notNull(),
    description: text(),
    status: varchar({ length: 10 }).default('todo').notNull(),
    priority: varchar({ length: 10 }).default('medium').notNull(),
    due_on: date(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_tasks_tenant_status').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.status.asc().nullsLast().op('timestamptz_ops'),
      table.created_at.desc().nullsFirst().op('uuid_ops'),
    ),
    index('ix_tasks_titulo').using('btree', sql`tenant_id`, sql`sem_acento((title)::text)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'tasks_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_tasks' }),
    pgPolicy('tasks_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('tasks_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('tasks_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('tasks_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_tasks_status',
      sql`(status)::text = ANY ((ARRAY['todo'::character varying, 'doing'::character varying, 'review'::character varying, 'done'::character varying])::text[])`,
    ),
    check(
      'ck_tasks_priority',
      sql`(priority)::text = ANY ((ARRAY['high'::character varying, 'medium'::character varying, 'low'::character varying])::text[])`,
    ),
    check('ck_tasks_title_nao_vazio', sql`length(btrim((title)::text)) > 0`),
  ],
)

export const stock_locations = pgTable(
  'stock_locations',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    parent_id: uuid(),
    code: varchar({ length: 40 }).notNull(),
    name: varchar({ length: 120 }).notNull(),
    is_default: boolean().default(false).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_stock_locations_pai').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.parent_id.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('ux_stock_locations_default')
      .using('btree', table.tenant_id.asc().nullsLast().op('uuid_ops'))
      .where(sql`is_default`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_locations_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.parent_id],
      foreignColumns: [table.id, table.tenant_id],
      name: 'fk_stock_locations_parent',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_stock_locations' }),
    unique('uq_stock_locations_code').on(table.tenant_id, table.code),
    pgPolicy('stock_locations_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_locations_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_locations_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('stock_locations_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_stock_locations_pai', sql`(parent_id IS NULL) OR (parent_id <> id)`),
  ],
)

export const purchase_requests = pgTable(
  'purchase_requests',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    number: varchar({ length: 30 }).notNull(),
    status: varchar({ length: 20 }).default('open').notNull(),
    issued_at: date().notNull(),
    order_id: uuid(),
    notes: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_purchase_requests_order').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.order_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_purchase_requests_status').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.status.asc().nullsLast().op('date_ops'),
      table.issued_at.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('uq_purchase_requests_numero').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.number.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'purchase_requests_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_purchase_requests_order',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_purchase_requests' }),
    pgPolicy('purchase_requests_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('purchase_requests_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('purchase_requests_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('purchase_requests_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_purchase_requests_status',
      sql`(status)::text = ANY ((ARRAY['open'::character varying, 'partially_ordered'::character varying, 'ordered'::character varying, 'cancelled'::character varying])::text[])`,
    ),
  ],
)

export const stock_transfers = pgTable(
  'stock_transfers',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' })
      .default(sql`nextval('stock_transfer_number_seq'::regclass)`)
      .notNull(),
    origin_location_id: uuid().notNull(),
    destination_location_id: uuid().notNull(),
    reason: varchar({ length: 160 }).notNull(),
    employee_id: uuid(),
    occurred_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_stock_transfers_destino').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.destination_location_id.asc().nullsLast().op('timestamptz_ops'),
      table.occurred_at.desc().nullsFirst().op('timestamptz_ops'),
    ),
    index('ix_stock_transfers_ocorrencia').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.occurred_at.desc().nullsFirst().op('uuid_ops'),
    ),
    index('ix_stock_transfers_origem').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.origin_location_id.asc().nullsLast().op('timestamptz_ops'),
      table.occurred_at.desc().nullsFirst().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_transfers_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'stock_transfers_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.origin_location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_stock_transfers_origem',
    }),
    foreignKey({
      columns: [table.tenant_id, table.destination_location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_stock_transfers_destino',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_stock_transfers' }),
    unique('uq_stock_transfers_number').on(table.number),
    pgPolicy('stock_transfers_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_transfers_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_transfers_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('stock_transfers_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_stock_transfers_locais_distintos',
      sql`origin_location_id <> destination_location_id`,
    ),
  ],
)

export const commission_closings = pgTable(
  'commission_closings',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    period_start: date().notNull(),
    period_end: date().notNull(),
    status: varchar({ length: 10 }).default('open').notNull(),
    closed_at: timestamp({ withTimezone: true, mode: 'string' }),
    closed_by: uuid(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_commission_closings_situacao').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('date_ops'),
      table.status.asc().nullsLast().op('uuid_ops'),
      table.period_end.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('ux_commission_closings_periodo').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.period_start.asc().nullsLast().op('uuid_ops'),
      table.period_end.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'commission_closings_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.closed_by],
      foreignColumns: [employees.id],
      name: 'commission_closings_closed_by_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_commission_closings' }),
    pgPolicy('commission_closings_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('commission_closings_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('commission_closings_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('commission_closings_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check(
      'ck_commission_closings_status',
      sql`(status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying])::text[])`,
    ),
    check('ck_commission_closings_periodo', sql`period_end >= period_start`),
    check(
      'ck_commission_closings_carimbo',
      sql`((status)::text = 'closed'::text) = (closed_at IS NOT NULL)`,
    ),
  ],
)

export const order_professional_assignments = pgTable(
  'order_professional_assignments',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    order_id: uuid().notNull(),
    professional_id: uuid(),
    started_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    ended_at: timestamp({ withTimezone: true, mode: 'string' }),
    changed_by_employee_id: uuid(),
    note: varchar({ length: 200 }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_order_professional_assignments_ordem').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('timestamptz_ops'),
      table.order_id.asc().nullsLast().op('uuid_ops'),
      table.started_at.desc().nullsFirst().op('uuid_ops'),
    ),
    uniqueIndex('uq_order_professional_assignments_corrente')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.order_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(ended_at IS NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_professional_assignments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.professional_id],
      foreignColumns: [partners.id],
      name: 'order_professional_assignments_professional_id_fkey',
    }),
    foreignKey({
      columns: [table.changed_by_employee_id],
      foreignColumns: [employees.id],
      name: 'order_professional_assignments_changed_by_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_order_professional_assignments_order',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_order_professional_assignments' }),
    pgPolicy('order_professional_assignments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_professional_assignments_ins', {
      as: 'permissive',
      for: 'insert',
      to: ['public'],
    }),
    pgPolicy('order_professional_assignments_upd', {
      as: 'permissive',
      for: 'update',
      to: ['public'],
    }),
    pgPolicy('order_professional_assignments_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
    }),
    check(
      'ck_order_professional_assignments_vigencia',
      sql`(ended_at IS NULL) OR (ended_at >= started_at)`,
    ),
  ],
)

export const goods_receipt_items = pgTable(
  'goods_receipt_items',
  {
    tenant_id: uuid().notNull(),
    receipt_id: uuid().notNull(),
    line_number: integer().notNull(),
    variant_id: uuid().notNull(),
    description: varchar({ length: 200 }).notNull(),
    quantity_ordered: numeric({ precision: 18, scale: 3 }),
    quantity_received: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    divergence_reason: varchar({ length: 160 }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_goods_receipt_items_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'goods_receipt_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'goods_receipt_items_variant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.receipt_id],
      foreignColumns: [goods_receipts.id, goods_receipts.tenant_id],
      name: 'fk_goods_receipt_items_receipt',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.receipt_id, table.line_number],
      name: 'pk_goods_receipt_items',
    }),
    pgPolicy('goods_receipt_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('goods_receipt_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('goods_receipt_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('goods_receipt_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_goods_receipt_items_recebido', sql`quantity_received >= (0)::numeric`),
    check(
      'ck_goods_receipt_items_pedido',
      sql`(quantity_ordered IS NULL) OR (quantity_ordered > (0)::numeric)`,
    ),
  ],
)

export const product_tenant = pgTable(
  'product_tenant',
  {
    tenant_id: uuid().notNull(),
    variant_id: uuid().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    price_cents: bigint({ mode: 'number' }),
    stock_qty: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    min_stock: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    origin: smallint(),
    ncm: varchar({ length: 8 }),
    cest: varchar({ length: 7 }),
  },
  (table) => [
    index('ix_product_tenant_ncm').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.ncm.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'product_tenant_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'fk_product_tenant_variant',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.tenant_id, table.variant_id], name: 'pk_product_tenant' }),
    pgPolicy('product_tenant_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('product_tenant_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('product_tenant_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('product_tenant_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_product_tenant_price_nao_negativo', sql`(price_cents IS NULL) OR (price_cents >= 0)`),
    check('ck_product_tenant_origin', sql`(origin IS NULL) OR ((origin >= 0) AND (origin <= 8))`),
    check('ck_product_tenant_ncm', sql`(ncm IS NULL) OR ((ncm)::text ~ '^[0-9]{8}$'::text)`),
    check('ck_product_tenant_cest', sql`(cest IS NULL) OR ((cest)::text ~ '^[0-9]{7}$'::text)`),
  ],
)

export const quote_group_discounts = pgTable(
  'quote_group_discounts',
  {
    tenant_id: uuid().notNull(),
    quote_id: uuid().notNull(),
    product_group_id: uuid().notNull(),
    product_group_name: varchar({ length: 160 }).notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    subtotal_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    discount_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    quantity: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_quote_group_discounts_grupo').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.product_group_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'quote_group_discounts_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.product_group_id],
      foreignColumns: [catalog_lookups.id],
      name: 'quote_group_discounts_product_group_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.quote_id],
      foreignColumns: [quotes.id, quotes.tenant_id],
      name: 'fk_quote_group_discounts_quote',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.quote_id, table.product_group_id],
      name: 'pk_quote_group_discounts',
    }),
    pgPolicy('quote_group_discounts_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('quote_group_discounts_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('quote_group_discounts_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('quote_group_discounts_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_quote_group_discounts_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_quote_group_discounts_subtotal_nao_negativo', sql`subtotal_cents >= 0`),
    check('ck_quote_group_discounts_desconto_nao_negativo', sql`discount_cents >= 0`),
    check('ck_quote_group_discounts_total_nao_negativo', sql`total_cents >= 0`),
    check('ck_quote_group_discounts_fecha', sql`subtotal_cents = (total_cents + discount_cents)`),
    check('ck_quote_group_discounts_quantidade_nao_negativa', sql`quantity >= (0)::numeric`),
  ],
)

export const order_group_discounts = pgTable(
  'order_group_discounts',
  {
    tenant_id: uuid().notNull(),
    order_id: uuid().notNull(),
    product_group_id: uuid().notNull(),
    product_group_name: varchar({ length: 160 }).notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    subtotal_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    discount_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    quantity: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_order_group_discounts_grupo').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.product_group_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_group_discounts_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.product_group_id],
      foreignColumns: [catalog_lookups.id],
      name: 'order_group_discounts_product_group_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_order_group_discounts_order',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.order_id, table.product_group_id],
      name: 'pk_order_group_discounts',
    }),
    pgPolicy('order_group_discounts_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_group_discounts_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('order_group_discounts_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('order_group_discounts_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check(
      'ck_order_group_discounts_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_order_group_discounts_subtotal_nao_negativo', sql`subtotal_cents >= 0`),
    check('ck_order_group_discounts_desconto_nao_negativo', sql`discount_cents >= 0`),
    check('ck_order_group_discounts_total_nao_negativo', sql`total_cents >= 0`),
    check('ck_order_group_discounts_fecha', sql`subtotal_cents = (total_cents + discount_cents)`),
    check('ck_order_group_discounts_quantidade_nao_negativa', sql`quantity >= (0)::numeric`),
  ],
)

export const plan_items = pgTable(
  'plan_items',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    phase_id: uuid().notNull(),
    label: varchar({ length: 160 }).notNull(),
    kind: varchar({ length: 20 }).notNull(),
    starts_on: date().notNull(),
    ends_on: date().notNull(),
    progress_percent: integer().default(0).notNull(),
    sort: integer().default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_plan_items_tenant_phase').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int4_ops'),
      table.phase_id.asc().nullsLast().op('date_ops'),
      table.sort.asc().nullsLast().op('int4_ops'),
      table.starts_on.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id, table.phase_id],
      foreignColumns: [plan_phases.id, plan_phases.tenant_id],
      name: 'fk_plan_items_phase',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_plan_items' }),
    pgPolicy('plan_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('plan_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('plan_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('plan_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_plan_items_kind',
      sql`(kind)::text = ANY ((ARRAY['task'::character varying, 'order'::character varying, 'delivery'::character varying])::text[])`,
    ),
    check('ck_plan_items_label_nao_vazio', sql`length(btrim((label)::text)) > 0`),
    check('ck_plan_items_periodo', sql`ends_on >= starts_on`),
    check('ck_plan_items_progresso', sql`(progress_percent >= 0) AND (progress_percent <= 100)`),
  ],
)

export const crm_stages = pgTable(
  'crm_stages',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    pipeline_id: uuid().notNull(),
    name: varchar({ length: 80 }).notNull(),
    sort: integer().default(0).notNull(),
    probability: integer().default(0).notNull(),
    is_won: boolean().default(false).notNull(),
    is_lost: boolean().default(false).notNull(),
    rot_days: integer(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_crm_stages_tenant_pipeline').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int4_ops'),
      table.pipeline_id.asc().nullsLast().op('int4_ops'),
      table.sort.asc().nullsLast().op('int4_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'crm_stages_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.pipeline_id],
      foreignColumns: [crm_pipelines.id, crm_pipelines.tenant_id],
      name: 'fk_crm_stages_pipeline',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_crm_stages' }),
    unique('uq_crm_stages_funil_estagio').on(table.tenant_id, table.id, table.pipeline_id),
    pgPolicy('crm_stages_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('crm_stages_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('crm_stages_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('crm_stages_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_crm_stages_nome_nao_vazio', sql`length(btrim((name)::text)) > 0`),
    check('ck_crm_stages_probabilidade', sql`(probability >= 0) AND (probability <= 1000000)`),
    check('ck_crm_stages_ganho_ou_perda', sql`NOT (is_won AND is_lost)`),
    check('ck_crm_stages_apodrecimento', sql`(rot_days IS NULL) OR (rot_days > 0)`),
  ],
)

export const employee_company = pgTable(
  'employee_company',
  {
    tenant_id: uuid().notNull(),
    employee_id: uuid().notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    sector_id: uuid(),
    job_title_id: uuid(),
    hired_at: date(),
    dismissed_at: date(),
    customer_facing: boolean().default(false).notNull(),
    role_id: uuid().notNull(),
  },
  (table) => [
    index('ix_employee_company_atendimento')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.employee_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(customer_facing AND active)`),
    index('ix_employee_company_role_id').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.role_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'employee_company_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'employee_company_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.sector_id],
      foreignColumns: [catalog_lookups.id],
      name: 'employee_company_sector_id_fkey',
    }),
    foreignKey({
      columns: [table.job_title_id],
      foreignColumns: [catalog_lookups.id],
      name: 'employee_company_job_title_id_fkey',
    }),
    foreignKey({
      columns: [table.role_id],
      foreignColumns: [org_roles.id],
      name: 'employee_company_role_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.employee_id], name: 'pk_employee_company' }),
    pgPolicy('employee_company_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('employee_company_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('employee_company_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('employee_company_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_employee_company_datas',
      sql`(dismissed_at IS NULL) OR (hired_at IS NULL) OR (dismissed_at >= hired_at)`,
    ),
  ],
)

export const commission_tiers = pgTable(
  'commission_tiers',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    employee_id: uuid(),
    partner_id: uuid(),
    product_group: varchar({ length: 60 }),
    percent: integer().notNull(),
    discount_percent: integer().default(0).notNull(),
    operator: varchar({ length: 2 }).default('<=').notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_commission_tiers_colaborador')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.employee_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(employee_id IS NOT NULL)`),
    index('ix_commission_tiers_profissional')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.partner_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(partner_id IS NOT NULL)`),
    uniqueIndex('ux_commission_tiers_condicao').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int4_ops'),
      table.employee_id.asc().nullsLast().op('int4_ops'),
      table.partner_id.asc().nullsLast().op('text_ops'),
      table.product_group.asc().nullsLast().op('text_ops'),
      table.operator.asc().nullsLast().op('int4_ops'),
      table.discount_percent.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'commission_tiers_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'commission_tiers_employee_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'commission_tiers_partner_id_fkey',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_commission_tiers' }),
    pgPolicy('commission_tiers_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('commission_tiers_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('commission_tiers_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('commission_tiers_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_commission_tiers_uma_pessoa', sql`num_nonnulls(employee_id, partner_id) = 1`),
    check('ck_commission_tiers_percent', sql`(percent >= 0) AND (percent <= 1000000)`),
    check(
      'ck_commission_tiers_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check(
      'ck_commission_tiers_operator',
      sql`(operator)::text = ANY ((ARRAY['>='::character varying, '<='::character varying, '>'::character varying, '<'::character varying, '='::character varying])::text[])`,
    ),
  ],
)

export const order_participants = pgTable(
  'order_participants',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    order_id: uuid().notNull(),
    role: varchar({ length: 12 }).notNull(),
    employee_id: uuid(),
    partner_id: uuid(),
    percent: integer().notNull(),
    is_principal: boolean().default(false).notNull(),
    valid_from: date(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_order_participants_colaborador')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.employee_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(employee_id IS NOT NULL)`),
    index('ix_order_participants_documento').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.order_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_order_participants_profissional')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.partner_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(partner_id IS NOT NULL)`),
    uniqueIndex('ux_order_participants_pessoa').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.order_id.asc().nullsLast().op('uuid_ops'),
      table.role.asc().nullsLast().op('uuid_ops'),
      table.employee_id.asc().nullsLast().op('text_ops'),
      table.partner_id.asc().nullsLast().op('text_ops'),
    ),
    uniqueIndex('ux_order_participants_principal')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.order_id.asc().nullsLast().op('uuid_ops'),
        table.role.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`is_principal`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_participants_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'order_participants_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'order_participants_partner_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_order_participants_order',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_order_participants' }),
    pgPolicy('order_participants_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_participants_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('order_participants_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('order_participants_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_order_participants_role',
      sql`(role)::text = ANY ((ARRAY['attendant'::character varying, 'professional'::character varying])::text[])`,
    ),
    check(
      'ck_order_participants_pessoa_do_papel',
      sql`(((role)::text = 'attendant'::text) AND (employee_id IS NOT NULL) AND (partner_id IS NULL)) OR (((role)::text = 'professional'::text) AND (partner_id IS NOT NULL) AND (employee_id IS NULL))`,
    ),
    check('ck_order_participants_percent', sql`(percent >= 0) AND (percent <= 1000000)`),
  ],
)

export const commission_closing_entries = pgTable(
  'commission_closing_entries',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    closing_id: uuid().notNull(),
    employee_id: uuid(),
    partner_id: uuid(),
    source_type: varchar({ length: 20 }).notNull(),
    source_id: uuid().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    base_cents: bigint({ mode: 'number' }).notNull(),
    percent: integer().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    amount_cents: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_commission_closing_entries_fechamento').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.closing_id.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('ux_commission_closing_entries_origem').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.source_type.asc().nullsLast().op('uuid_ops'),
      table.source_id.asc().nullsLast().op('text_ops'),
      table.employee_id.asc().nullsLast().op('uuid_ops'),
      table.partner_id.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'commission_closing_entries_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'commission_closing_entries_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'commission_closing_entries_partner_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.closing_id],
      foreignColumns: [commission_closings.id, commission_closings.tenant_id],
      name: 'fk_commission_closing_entries_closing',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_commission_closing_entries' }),
    pgPolicy('commission_closing_entries_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('commission_closing_entries_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('commission_closing_entries_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('commission_closing_entries_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_commission_closing_entries_uma_pessoa',
      sql`num_nonnulls(employee_id, partner_id) = 1`,
    ),
    check(
      'ck_commission_closing_entries_source',
      sql`(source_type)::text = ANY ((ARRAY['order'::character varying, 'technical_reserve'::character varying])::text[])`,
    ),
    check(
      'ck_commission_closing_entries_valores',
      sql`(base_cents >= 0) AND (amount_cents >= 0) AND ((percent >= 0) AND (percent <= 1000000))`,
    ),
  ],
)

export const stock_movements = pgTable(
  'stock_movements',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    variant_id: uuid().notNull(),
    delta: numeric({ precision: 14, scale: 3 }).notNull(),
    balance_after: numeric({ precision: 14, scale: 3 }).notNull(),
    reason: varchar({ length: 160 }).notNull(),
    employee_id: uuid(),
    occurred_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    location_id: uuid().notNull(),
    source_type: varchar({ length: 20 }).default('manual').notNull(),
    source_id: uuid(),
  },
  (table) => [
    index('ix_stock_movements_local').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('timestamptz_ops'),
      table.location_id.asc().nullsLast().op('uuid_ops'),
      table.variant_id.asc().nullsLast().op('timestamptz_ops'),
      table.occurred_at.asc().nullsLast().op('timestamptz_ops'),
    ),
    index('ix_stock_movements_origem')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('text_ops'),
        table.source_type.asc().nullsLast().op('uuid_ops'),
        table.source_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(source_id IS NOT NULL)`),
    index('ix_stock_movements_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('timestamptz_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
      table.occurred_at.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'stock_movements_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'stock_movements_variant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'stock_movements_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_stock_movements_location',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_stock_movements' }),
    pgPolicy('stock_movements_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('stock_movements_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('stock_movements_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('stock_movements_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_stock_movements_origem_completa',
      sql`((source_type)::text = 'manual'::text) = (source_id IS NULL)`,
    ),
    check(
      'ck_stock_movements_source_type',
      sql`(source_type)::text = ANY ((ARRAY['manual'::character varying, 'sale'::character varying, 'purchase'::character varying, 'transfer'::character varying, 'return'::character varying, 'inventory'::character varying, 'demo'::character varying, 'adjustment'::character varying, 'requisition'::character varying])::text[])`,
    ),
  ],
)

export const bank_accounts = pgTable(
  'bank_accounts',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    branch_id: uuid().notNull(),
    number: varchar({ length: 20 }).notNull(),
    digit: varchar({ length: 2 }),
    name: varchar({ length: 120 }).notNull(),
    kind: varchar({ length: 10 }).default('checking').notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    opening_balance_cents: bigint({ mode: 'number' }).default(0).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_bank_accounts_ativas').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.active.asc().nullsLast().op('uuid_ops'),
      table.name.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'bank_accounts_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.branch_id],
      foreignColumns: [bank_branches.id],
      name: 'bank_accounts_branch_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_bank_accounts' }),
    unique('uq_bank_accounts_numero').on(table.tenant_id, table.branch_id, table.number),
    pgPolicy('bank_accounts_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('bank_accounts_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('bank_accounts_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('bank_accounts_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_bank_accounts_kind',
      sql`(kind)::text = ANY ((ARRAY['checking'::character varying, 'savings'::character varying, 'investment'::character varying, 'payment'::character varying])::text[])`,
    ),
    check('ck_bank_accounts_name_nao_vazio', sql`length(btrim((name)::text)) > 0`),
  ],
)

export const payment_modes = pgTable(
  'payment_modes',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    code: varchar({ length: 20 }).notNull(),
    name: varchar({ length: 120 }).notNull(),
    admin_fee_percent: integer().default(0).notNull(),
    term_days: integer().default(0).notNull(),
    fixed_day: smallint(),
    usable_in_settlement: boolean().default(true).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'payment_modes_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_payment_modes' }),
    unique('uq_payment_modes_code').on(table.tenant_id, table.code),
    pgPolicy('payment_modes_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('payment_modes_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('payment_modes_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('payment_modes_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_payment_modes_fee', sql`admin_fee_percent >= 0`),
    check('ck_payment_modes_term', sql`term_days >= 0`),
    check(
      'ck_payment_modes_dia',
      sql`(fixed_day IS NULL) OR ((fixed_day >= 1) AND (fixed_day <= 31))`,
    ),
  ],
)

export const activities = pgTable(
  'activities',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    entity_type: varchar({ length: 20 }).notNull(),
    entity_id: uuid().notNull(),
    kind: varchar({ length: 10 }).notNull(),
    title: varchar({ length: 200 }).notNull(),
    due_date: date(),
    assignee_employee_id: uuid(),
    done_at: timestamp({ withTimezone: true, mode: 'string' }),
    notes: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_activities_alvo').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.entity_type.asc().nullsLast().op('text_ops'),
      table.entity_id.asc().nullsLast().op('text_ops'),
    ),
    index('ix_activities_painel')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.due_date.asc().nullsLast().op('date_ops'),
      )
      .where(sql`(done_at IS NULL)`),
    index('ix_activities_titulo').using('btree', sql`tenant_id`, sql`sem_acento((title)::text)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'activities_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.assignee_employee_id],
      foreignColumns: [employees.id],
      name: 'activities_assignee_employee_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_activities' }),
    pgPolicy('activities_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('activities_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('activities_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('activities_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_activities_entity_type',
      sql`(entity_type)::text = ANY ((ARRAY['opportunity'::character varying, 'partner'::character varying, 'quote'::character varying, 'purchaseOrder'::character varying])::text[])`,
    ),
    check(
      'ck_activities_kind',
      sql`(kind)::text = ANY ((ARRAY['call'::character varying, 'meeting'::character varying, 'email'::character varying, 'task'::character varying])::text[])`,
    ),
    check('ck_activities_title_nao_vazio', sql`length(btrim((title)::text)) > 0`),
  ],
)

export const order_fulfillments = pgTable(
  'order_fulfillments',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    order_id: uuid().notNull(),
    line_number: integer().notNull(),
    kind: varchar({ length: 10 }).notNull(),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    delivery_id: uuid(),
    location_id: uuid(),
    stock_movement_id: uuid(),
    employee_id: uuid(),
    occurred_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    notes: varchar({ length: 200 }),
  },
  (table) => [
    index('ix_order_fulfillments_linha').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int4_ops'),
      table.order_id.asc().nullsLast().op('timestamptz_ops'),
      table.line_number.asc().nullsLast().op('int4_ops'),
      table.occurred_at.asc().nullsLast().op('timestamptz_ops'),
    ),
    index('ix_order_fulfillments_romaneio')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.delivery_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(delivery_id IS NOT NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_fulfillments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'order_fulfillments_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id, table.line_number],
      foreignColumns: [order_items.line_number, order_items.order_id, order_items.tenant_id],
      name: 'fk_order_fulfillments_item',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id, table.delivery_id],
      foreignColumns: [deliveries.id, deliveries.tenant_id],
      name: 'fk_order_fulfillments_delivery',
    }),
    foreignKey({
      columns: [table.tenant_id, table.stock_movement_id],
      foreignColumns: [stock_movements.id, stock_movements.tenant_id],
      name: 'fk_order_fulfillments_movement',
    }),
    foreignKey({
      columns: [table.tenant_id, table.location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_order_fulfillments_location',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_order_fulfillments' }),
    pgPolicy('order_fulfillments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_fulfillments_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('order_fulfillments_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('order_fulfillments_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_order_fulfillments_kind',
      sql`(kind)::text = ANY ((ARRAY['release'::character varying, 'pick'::character varying, 'deliver'::character varying])::text[])`,
    ),
    check('ck_order_fulfillments_quantidade_positiva', sql`quantity > (0)::numeric`),
    check(
      'ck_order_fulfillments_entrega_tem_romaneio',
      sql`((kind)::text = 'deliver'::text) = (delivery_id IS NOT NULL)`,
    ),
    check(
      'ck_order_fulfillments_baixa_e_da_separacao',
      sql`(stock_movement_id IS NULL) OR ((kind)::text = 'pick'::text)`,
    ),
  ],
)

export const chart_of_accounts = pgTable(
  'chart_of_accounts',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    parent_id: uuid(),
    code: varchar({ length: 30 }).notNull(),
    name: varchar({ length: 160 }).notNull(),
    kind: varchar({ length: 10 }).default('analytical').notNull(),
    nature: varchar({ length: 10 }).default('both').notNull(),
    behavior: varchar({ length: 10 }),
    in_dre: boolean().default(false).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_chart_of_accounts_pai').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.parent_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'chart_of_accounts_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.parent_id],
      foreignColumns: [table.id, table.tenant_id],
      name: 'fk_chart_of_accounts_parent',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_chart_of_accounts' }),
    unique('uq_chart_of_accounts_code').on(table.tenant_id, table.code),
    pgPolicy('chart_of_accounts_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('chart_of_accounts_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('chart_of_accounts_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('chart_of_accounts_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check('ck_chart_of_accounts_pai', sql`(parent_id IS NULL) OR (parent_id <> id)`),
    check(
      'ck_chart_of_accounts_kind',
      sql`(kind)::text = ANY ((ARRAY['analytical'::character varying, 'synthetic'::character varying])::text[])`,
    ),
    check(
      'ck_chart_of_accounts_nature',
      sql`(nature)::text = ANY ((ARRAY['credit'::character varying, 'debit'::character varying, 'both'::character varying])::text[])`,
    ),
    check(
      'ck_chart_of_accounts_behavior',
      sql`(behavior IS NULL) OR ((behavior)::text = ANY ((ARRAY['fixed'::character varying, 'variable'::character varying])::text[]))`,
    ),
  ],
)

export const financial_installments = pgTable(
  'financial_installments',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    title_id: uuid().notNull(),
    sequence: smallint().notNull(),
    due_date: date().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    amount_cents: bigint({ mode: 'number' }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    settled_cents: bigint({ mode: 'number' }).default(0).notNull(),
    payment_mode_id: uuid(),
    document_number: varchar({ length: 40 }),
    status: varchar({ length: 10 }).generatedAlwaysAs(sql`
CASE
    WHEN (settled_cents >= amount_cents) THEN 'settled'::text
    ELSE 'open'::text
END`),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_financial_installments_titulo').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int2_ops'),
      table.title_id.asc().nullsLast().op('uuid_ops'),
      table.sequence.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_financial_installments_vencimento').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('date_ops'),
      table.due_date.asc().nullsLast().op('date_ops'),
      table.status.asc().nullsLast().op('date_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'financial_installments_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.title_id],
      foreignColumns: [financial_titles.id, financial_titles.tenant_id],
      name: 'fk_financial_installments_title',
    }),
    foreignKey({
      columns: [table.tenant_id, table.payment_mode_id],
      foreignColumns: [payment_modes.id, payment_modes.tenant_id],
      name: 'fk_financial_installments_mode',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_financial_installments' }),
    unique('uq_financial_installments_seq').on(table.tenant_id, table.title_id, table.sequence),
    pgPolicy('financial_installments_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('financial_installments_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('financial_installments_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('financial_installments_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_financial_installments_seq', sql`sequence >= 1`),
    check('ck_financial_installments_valor', sql`amount_cents > 0`),
    check(
      'ck_financial_installments_baixado',
      sql`(settled_cents >= 0) AND (settled_cents <= amount_cents)`,
    ),
  ],
)

export const inventory_counts = pgTable(
  'inventory_counts',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' })
      .default(sql`nextval('inventory_count_number_seq'::regclass)`)
      .notNull(),
    location_id: uuid().notNull(),
    status: varchar({ length: 10 }).default('open').notNull(),
    notes: varchar({ length: 160 }),
    employee_id: uuid(),
    opened_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    frozen_at: timestamp({ withTimezone: true, mode: 'string' }),
    posted_at: timestamp({ withTimezone: true, mode: 'string' }),
    closed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_inventory_counts_abertas')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.location_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(
        sql`((status)::text = ANY ((ARRAY['open'::character varying, 'frozen'::character varying])::text[]))`,
      ),
    index('ix_inventory_counts_local').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.location_id.asc().nullsLast().op('timestamptz_ops'),
      table.opened_at.desc().nullsFirst().op('timestamptz_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'inventory_counts_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'inventory_counts_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_inventory_counts_location',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_inventory_counts' }),
    unique('uq_inventory_counts_number').on(table.number),
    pgPolicy('inventory_counts_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('inventory_counts_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('inventory_counts_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('inventory_counts_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_inventory_counts_status',
      sql`(status)::text = ANY ((ARRAY['open'::character varying, 'frozen'::character varying, 'posted'::character varying, 'closed'::character varying])::text[])`,
    ),
    check(
      'ck_inventory_counts_congelada',
      sql`((status)::text = 'open'::text) = (frozen_at IS NULL)`,
    ),
    check(
      'ck_inventory_counts_lancada',
      sql`((status)::text = ANY ((ARRAY['posted'::character varying, 'closed'::character varying])::text[])) = (posted_at IS NOT NULL)`,
    ),
    check(
      'ck_inventory_counts_fechada',
      sql`((status)::text = 'closed'::text) = (closed_at IS NOT NULL)`,
    ),
  ],
)

export const technical_reserves = pgTable(
  'technical_reserves',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    order_id: uuid().notNull(),
    partner_id: uuid().notNull(),
    kind: varchar({ length: 12 }).default('project').notNull(),
    status: varchar({ length: 10 }).default('active').notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    product_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    service_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    issued_at: date().default(sql`CURRENT_DATE`).notNull(),
    note: varchar({ length: 200 }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_technical_reserves_documento').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.order_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_technical_reserves_profissional').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.partner_id.asc().nullsLast().op('uuid_ops'),
      table.issued_at.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('ux_technical_reserves_ativa')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.order_id.asc().nullsLast().op('uuid_ops'),
        table.partner_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`((status)::text = 'active'::text)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'technical_reserves_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'technical_reserves_partner_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_technical_reserves_order',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_technical_reserves' }),
    pgPolicy('technical_reserves_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('technical_reserves_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('technical_reserves_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('technical_reserves_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_technical_reserves_kind',
      sql`(kind)::text = ANY ((ARRAY['project'::character varying, 'standalone'::character varying])::text[])`,
    ),
    check(
      'ck_technical_reserves_status',
      sql`(status)::text = ANY ((ARRAY['active'::character varying, 'cancelled'::character varying])::text[])`,
    ),
    check(
      'ck_technical_reserves_nao_negativo',
      sql`(product_cents >= 0) AND (service_cents >= 0) AND (total_cents >= 0)`,
    ),
    check('ck_technical_reserves_total', sql`total_cents = (product_cents + service_cents)`),
  ],
)

export const sales_return_service_items = pgTable(
  'sales_return_service_items',
  {
    tenant_id: uuid().notNull(),
    return_id: uuid().notNull(),
    line_number: integer().notNull(),
    service_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    unit: varchar({ length: 20 }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    unit_price_cents: bigint({ mode: 'number' }).notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    credit_cents: bigint({ mode: 'number' }).default(0).notNull(),
    reason_id: uuid(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'sales_return_service_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.reason_id],
      foreignColumns: [catalog_lookups.id],
      name: 'sales_return_service_items_reason_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.return_id],
      foreignColumns: [sales_returns.id, sales_returns.tenant_id],
      name: 'fk_sales_return_service_items_return',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id, table.service_id],
      foreignColumns: [services.id, services.tenant_id],
      name: 'fk_sales_return_service_items_service',
    }).onDelete('set null'),
    primaryKey({
      columns: [table.tenant_id, table.return_id, table.line_number],
      name: 'pk_sales_return_service_items',
    }),
    pgPolicy('sales_return_service_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('sales_return_service_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('sales_return_service_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('sales_return_service_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_sales_return_service_items_quantidade_positiva', sql`quantity > (0)::numeric`),
    check('ck_sales_return_service_items_preco_nao_negativo', sql`unit_price_cents >= 0`),
    check(
      'ck_sales_return_service_items_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check(
      'ck_sales_return_service_items_valores_nao_negativos',
      sql`(total_cents >= 0) AND (credit_cents >= 0)`,
    ),
  ],
)

export const financial_settlements = pgTable(
  'financial_settlements',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    installment_id: uuid().notNull(),
    settled_on: date().default(sql`CURRENT_DATE`).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    amount_cents: bigint({ mode: 'number' }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    interest_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    fine_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    discount_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    paid_cents: bigint({ mode: 'number' }).generatedAlwaysAs(
      sql`(((amount_cents + interest_cents) + fine_cents) - discount_cents)`,
    ),
    payment_mode_id: uuid().notNull(),
    batch_id: uuid(),
    notes: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_financial_settlements_data').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('date_ops'),
      table.settled_on.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_financial_settlements_lote')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.batch_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(batch_id IS NOT NULL)`),
    index('ix_financial_settlements_parcela').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.installment_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'financial_settlements_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.installment_id],
      foreignColumns: [financial_installments.id, financial_installments.tenant_id],
      name: 'fk_financial_settlements_installment',
    }),
    foreignKey({
      columns: [table.tenant_id, table.payment_mode_id],
      foreignColumns: [payment_modes.id, payment_modes.tenant_id],
      name: 'fk_financial_settlements_mode',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_financial_settlements' }),
    pgPolicy('financial_settlements_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('financial_settlements_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('financial_settlements_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('financial_settlements_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_financial_settlements_valor', sql`amount_cents > 0`),
    check(
      'ck_financial_settlements_encargos',
      sql`(interest_cents >= 0) AND (fine_cents >= 0) AND (discount_cents >= 0)`,
    ),
  ],
)

export const quote_service_items = pgTable(
  'quote_service_items',
  {
    tenant_id: uuid().notNull(),
    quote_id: uuid().notNull(),
    line_number: integer().notNull(),
    service_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    unit: varchar({ length: 20 }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    unit_price_cents: bigint({ mode: 'number' }).notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    environment_code: uuid(),
    electrician_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    electrician_amount_cents: bigint({ mode: 'number' }).default(0).notNull(),
  },
  (table) => [
    index('ix_quote_service_items_service').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.service_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'quote_service_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.quote_id],
      foreignColumns: [quotes.id, quotes.tenant_id],
      name: 'fk_quote_service_items_quote',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id, table.quote_id, table.environment_code],
      foreignColumns: [
        quote_environments.code,
        quote_environments.quote_id,
        quote_environments.tenant_id,
      ],
      name: 'fk_quote_service_items_environment',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.tenant_id, table.service_id],
      foreignColumns: [services.id, services.tenant_id],
      name: 'fk_quote_service_items_service',
    }).onDelete('set null'),
    primaryKey({
      columns: [table.tenant_id, table.quote_id, table.line_number],
      name: 'pk_quote_service_items',
    }),
    pgPolicy('quote_service_items_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('quote_service_items_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('quote_service_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('quote_service_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check('ck_quote_service_items_quantidade_positiva', sql`quantity > (0)::numeric`),
    check('ck_quote_service_items_preco_nao_negativo', sql`unit_price_cents >= 0`),
    check(
      'ck_quote_service_items_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_quote_service_items_total_nao_negativo', sql`total_cents >= 0`),
    check(
      'ck_quote_service_items_eletricista',
      sql`(electrician_percent >= 0) AND (electrician_percent <= 1000000)`,
    ),
    check('ck_quote_service_items_eletricista_nao_negativo', sql`electrician_amount_cents >= 0`),
  ],
)

export const order_service_items = pgTable(
  'order_service_items',
  {
    tenant_id: uuid().notNull(),
    order_id: uuid().notNull(),
    line_number: integer().notNull(),
    service_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    unit: varchar({ length: 20 }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    unit_price_cents: bigint({ mode: 'number' }).notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    environment_code: uuid(),
    electrician_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    electrician_amount_cents: bigint({ mode: 'number' }).default(0).notNull(),
  },
  (table) => [
    index('ix_order_service_items_service').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.service_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_service_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_order_service_items_order',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id, table.order_id, table.environment_code],
      foreignColumns: [
        order_environments.code,
        order_environments.order_id,
        order_environments.tenant_id,
      ],
      name: 'fk_order_service_items_environment',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.tenant_id, table.service_id],
      foreignColumns: [services.id, services.tenant_id],
      name: 'fk_order_service_items_service',
    }).onDelete('set null'),
    primaryKey({
      columns: [table.tenant_id, table.order_id, table.line_number],
      name: 'pk_order_service_items',
    }),
    pgPolicy('order_service_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_service_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('order_service_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('order_service_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_order_service_items_quantidade_positiva', sql`quantity > (0)::numeric`),
    check('ck_order_service_items_preco_nao_negativo', sql`unit_price_cents >= 0`),
    check(
      'ck_order_service_items_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_order_service_items_total_nao_negativo', sql`total_cents >= 0`),
    check(
      'ck_order_service_items_eletricista',
      sql`(electrician_percent >= 0) AND (electrician_percent <= 1000000)`,
    ),
    check('ck_order_service_items_eletricista_nao_negativo', sql`electrician_amount_cents >= 0`),
  ],
)

export const goods_receipts = pgTable(
  'goods_receipts',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    supplier_id: uuid().notNull(),
    carrier_id: uuid(),
    location_id: uuid().notNull(),
    invoice_number: varchar({ length: 60 }),
    issued_at: timestamp({ withTimezone: true, mode: 'string' }),
    received_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    status: varchar({ length: 20 }).default('draft').notNull(),
    posted_at: timestamp({ withTimezone: true, mode: 'string' }),
    notes: text(),
    employee_id: uuid(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_goods_receipts_fornecedor').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('timestamptz_ops'),
      table.supplier_id.asc().nullsLast().op('timestamptz_ops'),
      table.received_at.desc().nullsFirst().op('timestamptz_ops'),
    ),
    index('ix_goods_receipts_status').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.status.asc().nullsLast().op('text_ops'),
      table.received_at.desc().nullsFirst().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'goods_receipts_supplier_id_fkey',
    }),
    foreignKey({
      columns: [table.carrier_id],
      foreignColumns: [partners.id],
      name: 'goods_receipts_carrier_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'goods_receipts_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'goods_receipts_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.location_id],
      foreignColumns: [stock_locations.id, stock_locations.tenant_id],
      name: 'fk_goods_receipts_location',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_goods_receipts' }),
    pgPolicy('goods_receipts_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('goods_receipts_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('goods_receipts_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('goods_receipts_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_goods_receipts_status',
      sql`(status)::text = ANY ((ARRAY['draft'::character varying, 'checked'::character varying, 'posted'::character varying])::text[])`,
    ),
    check(
      'ck_goods_receipts_lancado',
      sql`((status)::text = 'posted'::text) = (posted_at IS NOT NULL)`,
    ),
  ],
)

export const works = pgTable(
  'works',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    customer_id: uuid().notNull(),
    description: varchar({ length: 200 }).notNull(),
    work_type: varchar({ length: 60 }),
    address_zip_code: varchar({ length: 9 }),
    address_street: varchar({ length: 160 }),
    address_number: varchar({ length: 20 }),
    address_complement: varchar({ length: 80 }),
    address_district: varchar({ length: 80 }),
    address_city: varchar({ length: 80 }),
    address_state: varchar({ length: 2 }),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_works_cliente').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.customer_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'works_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.customer_id],
      foreignColumns: [partners.id],
      name: 'works_customer_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_works' }),
    pgPolicy('works_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('works_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('works_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('works_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_works_description_nao_vazia', sql`length(btrim((description)::text)) > 0`),
  ],
)

export const purchase_request_items = pgTable(
  'purchase_request_items',
  {
    tenant_id: uuid().notNull(),
    purchase_request_id: uuid().notNull(),
    line_number: integer().notNull(),
    variant_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    finish: varchar({ length: 60 }),
    size: varchar({ length: 60 }),
    unit: varchar({ length: 10 }),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    destination: varchar({ length: 10 }).notNull(),
    supplier_id: uuid().notNull(),
    source_order_item_line: integer(),
    status: varchar({ length: 20 }).default('open').notNull(),
    notes: text(),
    source_order_id: uuid(),
  },
  (table) => [
    index('ix_purchase_request_items_fornecedor').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.supplier_id.asc().nullsLast().op('uuid_ops'),
      table.status.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_purchase_request_items_origem_venda').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int4_ops'),
      table.source_order_id.asc().nullsLast().op('int4_ops'),
      table.source_order_item_line.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_purchase_request_items_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'purchase_request_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'purchase_request_items_variant_id_fkey',
    }),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'purchase_request_items_supplier_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.purchase_request_id],
      foreignColumns: [purchase_requests.id, purchase_requests.tenant_id],
      name: 'fk_purchase_request_items_pedido',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id, table.source_order_item_line, table.source_order_id],
      foreignColumns: [order_items.line_number, order_items.order_id, order_items.tenant_id],
      name: 'fk_purchase_request_items_origem_venda',
    }),
    primaryKey({
      columns: [table.tenant_id, table.purchase_request_id, table.line_number],
      name: 'pk_purchase_request_items',
    }),
    pgPolicy('purchase_request_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('purchase_request_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('purchase_request_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('purchase_request_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_purchase_request_items_destino',
      sql`(destination)::text = ANY ((ARRAY['stock'::character varying, 'sale'::character varying])::text[])`,
    ),
    check(
      'ck_purchase_request_items_status',
      sql`(status)::text = ANY ((ARRAY['open'::character varying, 'ordered'::character varying, 'cancelled'::character varying])::text[])`,
    ),
    check('ck_purchase_request_items_qtd_positiva', sql`quantity > (0)::numeric`),
    check(
      'ck_purchase_request_items_destino_e_origem',
      sql`(((destination)::text = 'sale'::text) = (source_order_item_line IS NOT NULL)) AND (((destination)::text = 'sale'::text) = (source_order_id IS NOT NULL))`,
    ),
  ],
)

export const services = pgTable(
  'services',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    code: varchar({ length: 30 }).notNull(),
    description: varchar({ length: 200 }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    price_cents: bigint({ mode: 'number' }).default(0).notNull(),
    electrician_percent: integer().default(0).notNull(),
    type: varchar({ length: 12 }),
    installation_minutes: integer(),
    nfse_code: varchar({ length: 20 }),
    product_group: varchar({ length: 60 }),
    price_locked: boolean().default(false).notNull(),
    delivery: boolean().default(false).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_services_description').using(
      'btree',
      sql`tenant_id`,
      sql`sem_acento((description)::text)`,
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'services_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_services' }),
    unique('uq_services_code').on(table.tenant_id, table.code),
    pgPolicy('services_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('services_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('services_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('services_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_services_preco_nao_negativo', sql`price_cents >= 0`),
    check(
      'ck_services_eletricista',
      sql`(electrician_percent >= 0) AND (electrician_percent <= 1000000)`,
    ),
    check(
      'ck_services_instalacao_nao_negativa',
      sql`(installation_minutes IS NULL) OR (installation_minutes >= 0)`,
    ),
  ],
)

export const purchase_order_items = pgTable(
  'purchase_order_items',
  {
    tenant_id: uuid().notNull(),
    purchase_order_id: uuid().notNull(),
    line_number: integer().notNull(),
    source_request_id: uuid().notNull(),
    source_line_number: integer().notNull(),
    variant_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    finish: varchar({ length: 60 }),
    size: varchar({ length: 60 }),
    unit: varchar({ length: 10 }),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    unit_cost_cents: bigint({ mode: 'number' }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).notNull(),
    destination: varchar({ length: 10 }).notNull(),
    product_group_id: uuid(),
    released_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  (table) => [
    index('ix_purchase_order_items_variante').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.variant_id.asc().nullsLast().op('uuid_ops'),
      table.destination.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('uq_purchase_order_items_origem')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.source_request_id.asc().nullsLast().op('int4_ops'),
        table.source_line_number.asc().nullsLast().op('int4_ops'),
      )
      .where(sql`(released_at IS NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'purchase_order_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'purchase_order_items_variant_id_fkey',
    }),
    foreignKey({
      columns: [table.product_group_id],
      foreignColumns: [catalog_lookups.id],
      name: 'purchase_order_items_product_group_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.purchase_order_id],
      foreignColumns: [purchase_orders.id, purchase_orders.tenant_id],
      name: 'fk_purchase_order_items_ordem',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id, table.source_request_id, table.source_line_number],
      foreignColumns: [
        purchase_request_items.line_number,
        purchase_request_items.purchase_request_id,
        purchase_request_items.tenant_id,
      ],
      name: 'fk_purchase_order_items_origem',
    }),
    primaryKey({
      columns: [table.tenant_id, table.purchase_order_id, table.line_number],
      name: 'pk_purchase_order_items',
    }),
    pgPolicy('purchase_order_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('purchase_order_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('purchase_order_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('purchase_order_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_purchase_order_items_destino',
      sql`(destination)::text = ANY ((ARRAY['stock'::character varying, 'sale'::character varying])::text[])`,
    ),
    check('ck_purchase_order_items_qtd_positiva', sql`quantity > (0)::numeric`),
    check('ck_purchase_order_items_custo_nao_negativo', sql`unit_cost_cents >= 0`),
    check('ck_purchase_order_items_total_nao_negativo', sql`total_cents >= 0`),
  ],
)

export const deliveries = pgTable(
  'deliveries',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' })
      .default(sql`nextval('delivery_number_seq'::regclass)`)
      .notNull(),
    order_id: uuid().notNull(),
    status: varchar({ length: 10 }).default('open').notNull(),
    scheduled_for: date(),
    delivered_at: timestamp({ withTimezone: true, mode: 'string' }),
    carrier_id: uuid(),
    carrier_name: varchar({ length: 160 }),
    received_by: varchar({ length: 160 }),
    received_document: varchar({ length: 30 }),
    signature_ref: varchar({ length: 200 }),
    notes: varchar({ length: 200 }),
    closed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_deliveries_tenant_abertas')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.scheduled_for.asc().nullsLast().op('date_ops'),
      )
      .where(sql`((status)::text = 'open'::text)`),
    index('ix_deliveries_tenant_order').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int8_ops'),
      table.order_id.asc().nullsLast().op('uuid_ops'),
      table.number.desc().nullsFirst().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'deliveries_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.carrier_id],
      foreignColumns: [partners.id],
      name: 'deliveries_carrier_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_deliveries_order',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_deliveries' }),
    unique('uq_deliveries_number').on(table.number),
    pgPolicy('deliveries_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('deliveries_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('deliveries_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('deliveries_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_deliveries_status',
      sql`(status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying, 'cancelled'::character varying])::text[])`,
    ),
    check(
      'ck_deliveries_fechamento_completo',
      sql`(((status)::text = 'closed'::text) = (closed_at IS NOT NULL)) AND (((status)::text <> 'closed'::text) OR ((delivered_at IS NOT NULL) AND (received_by IS NOT NULL)))`,
    ),
  ],
)

export const cash_movements = pgTable(
  'cash_movements',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    bank_account_id: uuid(),
    cash_register_id: uuid(),
    direction: varchar({ length: 3 }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    amount_cents: bigint({ mode: 'number' }).notNull(),
    occurred_on: date().notNull(),
    chart_account_id: uuid(),
    cost_center_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    source_type: varchar({ length: 20 }).default('manual').notNull(),
    source_id: uuid(),
    source_number: integer(),
    transfer_id: uuid(),
    reconciled_at: timestamp({ withTimezone: true, mode: 'string' }),
    reconciled_by: uuid(),
    employee_id: uuid(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_cash_movements_a_conciliar')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.occurred_on.asc().nullsLast().op('date_ops'),
      )
      .where(sql`(reconciled_at IS NULL)`),
    index('ix_cash_movements_centro_custo')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.cost_center_id.asc().nullsLast().op('uuid_ops'),
        table.occurred_on.asc().nullsLast().op('date_ops'),
      )
      .where(sql`(cost_center_id IS NOT NULL)`),
    index('ix_cash_movements_extrato_caixa')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.cash_register_id.asc().nullsLast().op('date_ops'),
        table.occurred_on.asc().nullsLast().op('date_ops'),
      )
      .where(sql`(cash_register_id IS NOT NULL)`),
    index('ix_cash_movements_extrato_conta')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.bank_account_id.asc().nullsLast().op('date_ops'),
        table.occurred_on.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(bank_account_id IS NOT NULL)`),
    index('ix_cash_movements_origem')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.source_type.asc().nullsLast().op('text_ops'),
        table.source_id.asc().nullsLast().op('uuid_ops'),
        table.source_number.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(source_id IS NOT NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'cash_movements_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.chart_account_id],
      foreignColumns: [catalog_lookups.id],
      name: 'cash_movements_chart_account_id_fkey',
    }),
    foreignKey({
      columns: [table.reconciled_by],
      foreignColumns: [employees.id],
      name: 'cash_movements_reconciled_by_fkey',
    }),
    foreignKey({
      columns: [table.employee_id],
      foreignColumns: [employees.id],
      name: 'cash_movements_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.bank_account_id],
      foreignColumns: [bank_accounts.id, bank_accounts.tenant_id],
      name: 'fk_cash_movements_conta',
    }),
    foreignKey({
      columns: [table.tenant_id, table.cash_register_id],
      foreignColumns: [cash_registers.id, cash_registers.tenant_id],
      name: 'fk_cash_movements_caixa',
    }),
    foreignKey({
      columns: [table.tenant_id, table.transfer_id],
      foreignColumns: [cash_transfers.id, cash_transfers.tenant_id],
      name: 'fk_cash_movements_transferencia',
    }),
    foreignKey({
      columns: [table.tenant_id, table.cost_center_id],
      foreignColumns: [cost_centers.id, cost_centers.tenant_id],
      name: 'fk_cash_movements_centro_custo',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_cash_movements' }),
    pgPolicy('cash_movements_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('cash_movements_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('cash_movements_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('cash_movements_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check(
      'ck_cash_movements_uma_conta',
      sql`(bank_account_id IS NULL) <> (cash_register_id IS NULL)`,
    ),
    check(
      'ck_cash_movements_direction',
      sql`(direction)::text = ANY ((ARRAY['in'::character varying, 'out'::character varying])::text[])`,
    ),
    check('ck_cash_movements_valor', sql`amount_cents > 0`),
    check(
      'ck_cash_movements_source_type',
      sql`(source_type)::text = ANY ((ARRAY['manual'::character varying, 'transfer'::character varying, 'settlement'::character varying, 'sale'::character varying, 'purchase'::character varying, 'installment'::character varying, 'commission'::character varying])::text[])`,
    ),
    check(
      'ck_cash_movements_origem_completa',
      sql`((source_type)::text = ANY ((ARRAY['manual'::character varying, 'transfer'::character varying])::text[])) = (source_id IS NULL)`,
    ),
    check(
      'ck_cash_movements_parcela',
      sql`(source_number IS NOT NULL) = ((source_type)::text = 'installment'::text)`,
    ),
    check(
      'ck_cash_movements_parcela_positiva',
      sql`(source_number IS NULL) OR (source_number >= 1)`,
    ),
    check(
      'ck_cash_movements_transferencia_completa',
      sql`((source_type)::text = 'transfer'::text) = (transfer_id IS NOT NULL)`,
    ),
    check('ck_cash_movements_conciliacao', sql`(reconciled_at IS NULL) = (reconciled_by IS NULL)`),
  ],
)

export const label_layouts = pgTable(
  'label_layouts',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    name: varchar({ length: 60 }).notNull(),
    target: varchar({ length: 20 }).default('PRODUCT').notNull(),
    page_width_mm: numeric({ precision: 7, scale: 2 }).default('210').notNull(),
    page_height_mm: numeric({ precision: 7, scale: 2 }).default('297').notNull(),
    margin_top_mm: numeric({ precision: 7, scale: 2 }).default('10').notNull(),
    margin_bottom_mm: numeric({ precision: 7, scale: 2 }).default('10').notNull(),
    margin_left_mm: numeric({ precision: 7, scale: 2 }).default('10').notNull(),
    margin_right_mm: numeric({ precision: 7, scale: 2 }).default('10').notNull(),
    columns: integer().default(1).notNull(),
    column_gap_mm: numeric({ precision: 7, scale: 2 }).default('0').notNull(),
    label_height_mm: numeric({ precision: 7, scale: 2 }).default('100').notNull(),
    barcode_field: varchar({ length: 20 }),
    is_default: boolean().default(false).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_label_layouts_nome').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.active.asc().nullsLast().op('uuid_ops'),
      table.name.asc().nullsLast().op('text_ops'),
    ),
    uniqueIndex('uq_label_layouts_padrao')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('text_ops'),
        table.target.asc().nullsLast().op('text_ops'),
      )
      .where(sql`is_default`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'label_layouts_tenant_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_label_layouts' }),
    unique('uq_label_layouts_name').on(table.tenant_id, table.name),
    pgPolicy('label_layouts_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('label_layouts_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('label_layouts_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('label_layouts_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_label_layouts_target', sql`(target)::text = 'PRODUCT'::text`),
    check(
      'ck_label_layouts_barcode_field',
      sql`(barcode_field IS NULL) OR ((barcode_field)::text = ANY ((ARRAY['code'::character varying, 'barcode'::character varying])::text[]))`,
    ),
    check(
      'ck_label_layouts_cabe_na_largura',
      sql`((margin_left_mm + margin_right_mm) + (((columns - 1))::numeric * column_gap_mm)) < page_width_mm`,
    ),
    check(
      'ck_label_layouts_cabe_na_altura',
      sql`((margin_top_mm + margin_bottom_mm) + label_height_mm) <= page_height_mm`,
    ),
    check('ck_label_layouts_columns', sql`(columns >= 1) AND (columns <= 20)`),
    check(
      'ck_label_layouts_medidas_positivas',
      sql`(page_width_mm > (0)::numeric) AND (page_height_mm > (0)::numeric) AND (label_height_mm > (0)::numeric) AND (margin_top_mm >= (0)::numeric) AND (margin_bottom_mm >= (0)::numeric) AND (margin_left_mm >= (0)::numeric) AND (margin_right_mm >= (0)::numeric) AND (column_gap_mm >= (0)::numeric)`,
    ),
  ],
)

export const sales_return_items = pgTable(
  'sales_return_items',
  {
    tenant_id: uuid().notNull(),
    return_id: uuid().notNull(),
    line_number: integer().notNull(),
    order_line_number: integer(),
    variant_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    finish: varchar({ length: 60 }),
    size: varchar({ length: 60 }),
    unit: varchar({ length: 20 }),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    original_quantity: numeric({ precision: 18, scale: 3 }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    unit_price_cents: bigint({ mode: 'number' }).notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    credit_cents: bigint({ mode: 'number' }).default(0).notNull(),
    reason_id: uuid(),
    stock_entry_by: uuid(),
    stock_entry_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_sales_return_items_sem_entrada')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.return_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(stock_entry_at IS NULL)`),
    index('ix_sales_return_items_tenant_variant')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.variant_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(variant_id IS NOT NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'sales_return_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'sales_return_items_variant_id_fkey',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.reason_id],
      foreignColumns: [catalog_lookups.id],
      name: 'sales_return_items_reason_id_fkey',
    }),
    foreignKey({
      columns: [table.stock_entry_by],
      foreignColumns: [employees.id],
      name: 'sales_return_items_stock_entry_by_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.return_id],
      foreignColumns: [sales_returns.id, sales_returns.tenant_id],
      name: 'fk_sales_return_items_return',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.tenant_id, table.return_id, table.line_number],
      name: 'pk_sales_return_items',
    }),
    pgPolicy('sales_return_items_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('sales_return_items_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('sales_return_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('sales_return_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check('ck_sales_return_items_quantidade_positiva', sql`quantity > (0)::numeric`),
    check(
      'ck_sales_return_items_quantidade_original',
      sql`(original_quantity IS NULL) OR ((original_quantity > (0)::numeric) AND (quantity <= original_quantity))`,
    ),
    check('ck_sales_return_items_preco_nao_negativo', sql`unit_price_cents >= 0`),
    check(
      'ck_sales_return_items_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check(
      'ck_sales_return_items_valores_nao_negativos',
      sql`(total_cents >= 0) AND (credit_cents >= 0)`,
    ),
    check(
      'ck_sales_return_items_carimbo_completo',
      sql`(stock_entry_by IS NULL) = (stock_entry_at IS NULL)`,
    ),
  ],
)

export const crm_opportunities = pgTable(
  'crm_opportunities',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    name: varchar({ length: 200 }).notNull(),
    pipeline_id: uuid().notNull(),
    stage_id: uuid().notNull(),
    sort_order: integer().default(0).notNull(),
    partner_id: uuid(),
    contact_name: varchar({ length: 160 }),
    contact_email: varchar({ length: 160 }),
    contact_phone: varchar({ length: 40 }),
    owner_employee_id: uuid(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    expected_value_cents: bigint({ mode: 'number' }),
    expected_close_date: date(),
    source: varchar({ length: 80 }),
    stage_changed_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    lost_reason_id: uuid(),
    quote_id: uuid(),
    closed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_crm_opportunities_nome').using(
      'btree',
      sql`tenant_id`,
      sql`sem_acento((name)::text)`,
    ),
    index('ix_crm_opportunities_perdas')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.closed_at.asc().nullsLast().op('timestamptz_ops'),
        table.lost_reason_id.asc().nullsLast().op('timestamptz_ops'),
      )
      .where(sql`(closed_at IS NOT NULL)`),
    index('ix_crm_opportunities_quadro').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int4_ops'),
      table.stage_id.asc().nullsLast().op('uuid_ops'),
      table.sort_order.asc().nullsLast().op('int4_ops'),
    ),
    index('ix_crm_opportunities_tenant_close').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.expected_close_date.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'crm_opportunities_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'crm_opportunities_partner_id_fkey',
    }),
    foreignKey({
      columns: [table.owner_employee_id],
      foreignColumns: [employees.id],
      name: 'crm_opportunities_owner_employee_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.pipeline_id, table.stage_id],
      foreignColumns: [crm_stages.id, crm_stages.pipeline_id, crm_stages.tenant_id],
      name: 'fk_crm_opportunities_estagio',
    }),
    foreignKey({
      columns: [table.tenant_id, table.pipeline_id],
      foreignColumns: [crm_pipelines.id, crm_pipelines.tenant_id],
      name: 'fk_crm_opportunities_pipeline',
    }),
    foreignKey({
      columns: [table.tenant_id, table.lost_reason_id],
      foreignColumns: [crm_lost_reasons.id, crm_lost_reasons.tenant_id],
      name: 'fk_crm_opportunities_lost_reason',
    }),
    foreignKey({
      columns: [table.tenant_id, table.quote_id],
      foreignColumns: [quotes.id, quotes.tenant_id],
      name: 'fk_crm_opportunities_quote',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_crm_opportunities' }),
    pgPolicy('crm_opportunities_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('crm_opportunities_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('crm_opportunities_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('crm_opportunities_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_crm_opportunities_nome_nao_vazio', sql`length(btrim((name)::text)) > 0`),
    check(
      'ck_crm_opportunities_valor_nao_negativo',
      sql`(expected_value_cents IS NULL) OR (expected_value_cents >= 0)`,
    ),
  ],
)

export const financial_titles = pgTable(
  'financial_titles',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    direction: varchar({ length: 12 }).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' }).notNull(),
    document_number: varchar({ length: 40 }),
    partner_id: uuid().notNull(),
    partner_name: varchar({ length: 160 }).notNull(),
    document_type_id: uuid(),
    chart_account_id: uuid(),
    cost_center_id: uuid(),
    payment_term_id: uuid(),
    source_type: varchar({ length: 20 }).default('manual').notNull(),
    source_id: uuid(),
    issued_at: date().default(sql`CURRENT_DATE`).notNull(),
    competence_month: date(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    status: varchar({ length: 12 }).default('open').notNull(),
    notes: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_financial_titles_direcao').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('date_ops'),
      table.direction.asc().nullsLast().op('uuid_ops'),
      table.status.asc().nullsLast().op('date_ops'),
      table.issued_at.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_financial_titles_parceiro').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.partner_id.asc().nullsLast().op('uuid_ops'),
      table.direction.asc().nullsLast().op('text_ops'),
    ),
    uniqueIndex('ux_financial_titles_origem')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('text_ops'),
        table.source_type.asc().nullsLast().op('text_ops'),
        table.source_id.asc().nullsLast().op('text_ops'),
      )
      .where(sql`((source_id IS NOT NULL) AND ((status)::text <> 'cancelled'::text))`),
    foreignKey({
      columns: [table.tenant_id, table.payment_term_id],
      foreignColumns: [payment_terms.id, payment_terms.tenant_id],
      name: 'fk_financial_titles_payment_term',
    }),
    foreignKey({
      columns: [table.tenant_id, table.document_type_id],
      foreignColumns: [document_types.id, document_types.tenant_id],
      name: 'fk_financial_titles_document_type',
    }),
    foreignKey({
      columns: [table.tenant_id, table.chart_account_id],
      foreignColumns: [chart_of_accounts.id, chart_of_accounts.tenant_id],
      name: 'fk_financial_titles_chart_account',
    }),
    foreignKey({
      columns: [table.tenant_id, table.cost_center_id],
      foreignColumns: [cost_centers.id, cost_centers.tenant_id],
      name: 'fk_financial_titles_cost_center',
    }),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'financial_titles_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.partner_id],
      foreignColumns: [partners.id],
      name: 'financial_titles_partner_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_financial_titles' }),
    unique('uq_financial_titles_number').on(table.direction, table.number),
    pgPolicy('financial_titles_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('financial_titles_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('financial_titles_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('financial_titles_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_financial_titles_direction',
      sql`(direction)::text = ANY ((ARRAY['payable'::character varying, 'receivable'::character varying])::text[])`,
    ),
    check(
      'ck_financial_titles_status',
      sql`(status)::text = ANY ((ARRAY['open'::character varying, 'settled'::character varying, 'cancelled'::character varying])::text[])`,
    ),
    check(
      'ck_financial_titles_source_type',
      sql`(source_type)::text = ANY ((ARRAY['manual'::character varying, 'sale_order'::character varying, 'goods_receipt'::character varying])::text[])`,
    ),
    check(
      'ck_financial_titles_source_id',
      sql`((source_type)::text = 'manual'::text) = (source_id IS NULL)`,
    ),
    check('ck_financial_titles_total', sql`total_cents >= 0`),
    check(
      'ck_financial_titles_competencia',
      sql`(competence_month IS NULL) OR (EXTRACT(day FROM competence_month) = (1)::numeric)`,
    ),
  ],
)

export const purchase_orders = pgTable(
  'purchase_orders',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    number: varchar({ length: 30 }).notNull(),
    status: varchar({ length: 20 }).default('draft').notNull(),
    supplier_id: uuid().notNull(),
    buying_tenant_id: uuid().notNull(),
    ordered_at: date().notNull(),
    sent_at: date(),
    expected_at: date(),
    rescheduled_at: date(),
    reschedule_reason: text(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    minimum_billing_cents: bigint({ mode: 'number' }),
    carrier_id: uuid(),
    payment_term_id: uuid(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    surcharge_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    subtotal_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    notes: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_purchase_orders_fornecedor').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.supplier_id.asc().nullsLast().op('uuid_ops'),
      table.status.asc().nullsLast().op('text_ops'),
    ),
    index('ix_purchase_orders_payment_term').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.payment_term_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_purchase_orders_previsao')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('date_ops'),
        table.expected_at.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`((status)::text = 'sent'::text)`),
    uniqueIndex('uq_purchase_orders_numero').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('text_ops'),
      table.number.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'purchase_orders_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'purchase_orders_supplier_id_fkey',
    }),
    foreignKey({
      columns: [table.buying_tenant_id],
      foreignColumns: [tenants.id],
      name: 'purchase_orders_buying_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.carrier_id],
      foreignColumns: [partners.id],
      name: 'purchase_orders_carrier_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.payment_term_id],
      foreignColumns: [payment_terms.id, payment_terms.tenant_id],
      name: 'fk_purchase_orders_payment_term',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_purchase_orders' }),
    pgPolicy('purchase_orders_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('purchase_orders_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('purchase_orders_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('purchase_orders_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_purchase_orders_status',
      sql`(status)::text = ANY ((ARRAY['draft'::character varying, 'sent'::character varying, 'cancelled'::character varying])::text[])`,
    ),
    check('ck_purchase_orders_acrescimo_nao_negativo', sql`surcharge_cents >= 0`),
    check(
      'ck_purchase_orders_envio_e_estado',
      sql`((status)::text <> 'draft'::text) OR (sent_at IS NULL)`,
    ),
    check(
      'ck_purchase_orders_enviada_tem_data',
      sql`((status)::text <> 'sent'::text) OR (sent_at IS NOT NULL)`,
    ),
    check(
      'ck_purchase_orders_reagendamento',
      sql`(rescheduled_at IS NULL) = (reschedule_reason IS NULL)`,
    ),
    check(
      'ck_purchase_orders_reagenda_o_prometido',
      sql`(rescheduled_at IS NULL) OR (expected_at IS NOT NULL)`,
    ),
    check(
      'ck_purchase_orders_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
  ],
)

export const quote_items = pgTable(
  'quote_items',
  {
    tenant_id: uuid().notNull(),
    quote_id: uuid().notNull(),
    line_number: integer().notNull(),
    environment_code: uuid(),
    variant_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    finish: varchar({ length: 60 }),
    size: varchar({ length: 60 }),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    unit: varchar({ length: 20 }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    unit_price_cents: bigint({ mode: 'number' }).notNull(),
    discount_percent: integer().default(0).notNull(),
    supplier_id: uuid(),
    supplier_name: varchar({ length: 160 }),
    supplier_code: varchar({ length: 60 }),
    supplier_description: varchar({ length: 200 }),
    product_group: varchar({ length: 60 }),
    piece_type: varchar({ length: 60 }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    calculated_unit_price_cents: bigint({ mode: 'number' }),
    product_group_id: uuid(),
  },
  (table) => [
    index('ix_quote_items_product_group').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.product_group_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_quote_items_tenant_variant')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.variant_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(variant_id IS NOT NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'quote_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'quote_items_variant_id_fkey',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'quote_items_supplier_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.quote_id],
      foreignColumns: [quotes.id, quotes.tenant_id],
      name: 'fk_quote_items_quote',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id, table.quote_id, table.environment_code],
      foreignColumns: [
        quote_environments.code,
        quote_environments.quote_id,
        quote_environments.tenant_id,
      ],
      name: 'fk_quote_items_environment',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.product_group_id],
      foreignColumns: [catalog_lookups.id],
      name: 'quote_items_product_group_id_fkey',
    }).onDelete('set null'),
    primaryKey({
      columns: [table.tenant_id, table.quote_id, table.line_number],
      name: 'pk_quote_items',
    }),
    pgPolicy('quote_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('quote_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('quote_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('quote_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_quote_items_preco_nao_negativo', sql`unit_price_cents >= 0`),
    check(
      'ck_quote_items_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_quote_items_quantidade_positiva', sql`quantity > (0)::numeric`),
    check('ck_quote_items_total_nao_negativo', sql`total_cents >= 0`),
    check(
      'ck_quote_items_calculado_nao_negativo',
      sql`(calculated_unit_price_cents IS NULL) OR (calculated_unit_price_cents >= 0)`,
    ),
  ],
)

export const cost_profiles = pgTable(
  'cost_profiles',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    supplier_id: uuid().notNull(),
    name: varchar({ length: 120 }).notNull(),
    discount1_percent: integer().default(0).notNull(),
    discount2_percent: integer().default(0).notNull(),
    discount3_percent: integer().default(0).notNull(),
    discount4_percent: integer().default(0).notNull(),
    icms_credit_percent: integer().default(0).notNull(),
    pis_credit_percent: integer().default(0).notNull(),
    cofins_credit_percent: integer().default(0).notNull(),
    ipi_percent: integer().default(0).notNull(),
    packaging_percent: integer().default(0).notNull(),
    financial_percent: integer().default(0).notNull(),
    freight_percent: integer().default(0).notNull(),
    other_percent: integer().default(0).notNull(),
    simples_percent: integer().default(0).notNull(),
    card_percent: integer().default(0).notNull(),
    fixed_cost_percent: integer().default(0).notNull(),
    cost_discount_percent: integer().default(0).notNull(),
    freight_in_purchase: boolean().default(false).notNull(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_cost_profiles_supplier').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.supplier_id.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'cost_profiles_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'cost_profiles_supplier_id_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_cost_profiles' }),
    unique('uq_cost_profiles_nome').on(table.tenant_id, table.supplier_id, table.name),
    pgPolicy('cost_profiles_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('cost_profiles_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('cost_profiles_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('cost_profiles_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check(
      'ck_cost_profiles_percentuais',
      sql`((discount1_percent >= 0) AND (discount1_percent <= 1000000)) AND ((discount2_percent >= 0) AND (discount2_percent <= 1000000)) AND ((discount3_percent >= 0) AND (discount3_percent <= 1000000)) AND ((discount4_percent >= 0) AND (discount4_percent <= 1000000)) AND ((icms_credit_percent >= 0) AND (icms_credit_percent <= 1000000)) AND ((pis_credit_percent >= 0) AND (pis_credit_percent <= 1000000)) AND ((cofins_credit_percent >= 0) AND (cofins_credit_percent <= 1000000)) AND ((ipi_percent >= 0) AND (ipi_percent <= 1000000)) AND ((packaging_percent >= 0) AND (packaging_percent <= 1000000)) AND ((financial_percent >= 0) AND (financial_percent <= 1000000)) AND ((freight_percent >= 0) AND (freight_percent <= 1000000)) AND ((other_percent >= 0) AND (other_percent <= 1000000)) AND ((simples_percent >= 0) AND (simples_percent <= 1000000)) AND ((card_percent >= 0) AND (card_percent <= 1000000)) AND ((fixed_cost_percent >= 0) AND (fixed_cost_percent <= 1000000)) AND ((cost_discount_percent >= 0) AND (cost_discount_percent <= 1000000))`,
    ),
  ],
)

export const order_items = pgTable(
  'order_items',
  {
    tenant_id: uuid().notNull(),
    order_id: uuid().notNull(),
    line_number: integer().notNull(),
    environment_code: uuid(),
    variant_id: uuid(),
    description: varchar({ length: 200 }).notNull(),
    finish: varchar({ length: 60 }),
    size: varchar({ length: 60 }),
    quantity: numeric({ precision: 18, scale: 3 }).notNull(),
    unit: varchar({ length: 20 }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    unit_price_cents: bigint({ mode: 'number' }).notNull(),
    discount_percent: integer().default(0).notNull(),
    supplier_id: uuid(),
    supplier_name: varchar({ length: 160 }),
    supplier_code: varchar({ length: 60 }),
    supplier_description: varchar({ length: 200 }),
    product_group: varchar({ length: 60 }),
    piece_type: varchar({ length: 60 }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    quantity_released: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    quantity_picked: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    quantity_delivered: numeric({ precision: 18, scale: 3 }).default('0').notNull(),
    scheduled_delivery_at: date(),
    product_group_id: uuid(),
  },
  (table) => [
    index('ix_order_items_product_group').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.product_group_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_order_items_tenant_supplier')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.supplier_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(supplier_id IS NOT NULL)`),
    index('ix_order_items_tenant_variant')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.variant_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(variant_id IS NOT NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'order_items_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.variant_id],
      foreignColumns: [product_variants.id],
      name: 'order_items_variant_id_fkey',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.supplier_id],
      foreignColumns: [partners.id],
      name: 'order_items_supplier_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_order_items_order',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenant_id, table.order_id, table.environment_code],
      foreignColumns: [
        order_environments.code,
        order_environments.order_id,
        order_environments.tenant_id,
      ],
      name: 'fk_order_items_environment',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.product_group_id],
      foreignColumns: [catalog_lookups.id],
      name: 'order_items_product_group_id_fkey',
    }).onDelete('set null'),
    primaryKey({
      columns: [table.tenant_id, table.order_id, table.line_number],
      name: 'pk_order_items',
    }),
    pgPolicy('order_items_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('order_items_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('order_items_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('order_items_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_order_items_quantidade_positiva', sql`quantity > (0)::numeric`),
    check('ck_order_items_preco_nao_negativo', sql`unit_price_cents >= 0`),
    check(
      'ck_order_items_desconto',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_order_items_total_nao_negativo', sql`total_cents >= 0`),
    check(
      'ck_order_items_fisico_monotono',
      sql`(quantity_delivered >= (0)::numeric) AND (quantity_delivered <= quantity_picked) AND (quantity_picked <= quantity_released) AND (quantity_released <= quantity)`,
    ),
  ],
)

export const tax_rules = pgTable(
  'tax_rules',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    ncm: varchar({ length: 8 }).notNull(),
    operation_id: uuid().notNull(),
    cfop: varchar({ length: 4 }).notNull(),
    final_consumer: boolean().notNull(),
    uf: char({ length: 2 }).notNull(),
    icms_cst: varchar({ length: 3 }),
    icms_rate: integer(),
    icms_base_reduction: integer(),
    icms_st_mva: integer(),
    icms_st_rate: integer(),
    ipi_cst: varchar({ length: 3 }),
    ipi_rate: integer(),
    pis_rate: integer(),
    cofins_rate: integer(),
    ibs_cst: varchar({ length: 3 }),
    ibs_rate: integer(),
    ibs_base_reduction: integer(),
    cbs_cst: varchar({ length: 3 }),
    cbs_rate: integer(),
    cbs_base_reduction: integer(),
    valid_from: date().notNull(),
    valid_to: date(),
    active: boolean().default(true).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_tax_rules_resolucao')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('bpchar_ops'),
        table.ncm.asc().nullsLast().op('bpchar_ops'),
        table.uf.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`active`),
    uniqueIndex('ux_tax_rules_chave_vigente')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('bpchar_ops'),
        table.ncm.asc().nullsLast().op('uuid_ops'),
        table.operation_id.asc().nullsLast().op('uuid_ops'),
        table.cfop.asc().nullsLast().op('bpchar_ops'),
        table.final_consumer.asc().nullsLast().op('uuid_ops'),
        table.uf.asc().nullsLast().op('date_ops'),
        table.valid_from.asc().nullsLast().op('bpchar_ops'),
      )
      .where(sql`active`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'tax_rules_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.operation_id],
      foreignColumns: [catalog_lookups.id],
      name: 'tax_rules_operation_id_fkey',
    }),
    foreignKey({
      columns: [table.cfop],
      foreignColumns: [cfop.code],
      name: 'tax_rules_cfop_fkey',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_tax_rules' }),
    pgPolicy('tax_rules_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('tax_rules_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('tax_rules_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('tax_rules_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check('ck_tax_rules_uf', sql`uf ~ '^[A-Z]{2}$'::text`),
    check('ck_tax_rules_ncm', sql`(ncm)::text ~ '^[0-9]{8}$'::text`),
    check('ck_tax_rules_vigencia', sql`(valid_to IS NULL) OR (valid_to >= valid_from)`),
    check(
      'ck_tax_rules_percentuais',
      sql`((COALESCE(icms_rate, 0) >= 0) AND (COALESCE(icms_rate, 0) <= 1000000)) AND ((COALESCE(icms_base_reduction, 0) >= 0) AND (COALESCE(icms_base_reduction, 0) <= 1000000)) AND ((COALESCE(icms_st_rate, 0) >= 0) AND (COALESCE(icms_st_rate, 0) <= 1000000)) AND ((COALESCE(ipi_rate, 0) >= 0) AND (COALESCE(ipi_rate, 0) <= 1000000)) AND ((COALESCE(pis_rate, 0) >= 0) AND (COALESCE(pis_rate, 0) <= 1000000)) AND ((COALESCE(cofins_rate, 0) >= 0) AND (COALESCE(cofins_rate, 0) <= 1000000)) AND ((COALESCE(ibs_rate, 0) >= 0) AND (COALESCE(ibs_rate, 0) <= 1000000)) AND ((COALESCE(ibs_base_reduction, 0) >= 0) AND (COALESCE(ibs_base_reduction, 0) <= 1000000)) AND ((COALESCE(cbs_rate, 0) >= 0) AND (COALESCE(cbs_rate, 0) <= 1000000)) AND ((COALESCE(cbs_base_reduction, 0) >= 0) AND (COALESCE(cbs_base_reduction, 0) <= 1000000))`,
    ),
    check(
      'ck_tax_rules_mva',
      sql`(COALESCE(icms_st_mva, 0) >= 0) AND (COALESCE(icms_st_mva, 0) <= 10000000)`,
    ),
    check(
      'ck_tax_rules_st_completa',
      sql`((icms_st_rate IS NULL) AND (icms_st_mva IS NULL)) OR ((icms_st_rate IS NOT NULL) AND (icms_st_mva IS NOT NULL))`,
    ),
  ],
)

export const quotes = pgTable(
  'quotes',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' })
      .default(sql`nextval('quote_number_seq'::regclass)`)
      .notNull(),
    series: varchar({ length: 10 }),
    issued_at: date(),
    expires_at: date(),
    closed_at: date(),
    customer_id: uuid().notNull(),
    customer_name: varchar({ length: 160 }).notNull(),
    project_name: varchar({ length: 200 }),
    folder_number: varchar({ length: 30 }),
    salesperson_id: uuid(),
    professional_id: uuid(),
    status: varchar({ length: 10 }).default('active').notNull(),
    discount_mode: varchar({ length: 10 }).default('product').notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    payment_term_id: uuid(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    policy_min_total_to_install_cents: bigint({ mode: 'number' }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    policy_min_installment_cents: bigint({ mode: 'number' }),
    policy_max_installments: integer(),
    work_id: uuid(),
    cancelled_at: timestamp({ withTimezone: true, mode: 'string' }),
    cancel_reason_id: uuid(),
    cancel_note: varchar({ length: 200 }),
    revision: integer().default(1).notNull(),
    revision_of_id: uuid(),
  },
  (table) => [
    index('ix_quotes_customer_name').using(
      'btree',
      sql`tenant_id`,
      sql`sem_acento((customer_name)::text)`,
    ),
    index('ix_quotes_payment_term').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.payment_term_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_quotes_tenant_customer').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.customer_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_quotes_tenant_issued_at').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.issued_at.asc().nullsLast().op('date_ops'),
    ),
    index('ix_quotes_tenant_number').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int8_ops'),
      table.number.desc().nullsFirst().op('int8_ops'),
    ),
    index('ix_quotes_tenant_work').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.work_id.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('uq_quotes_revision_of')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.revision_of_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(revision_of_id IS NOT NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'quotes_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.customer_id],
      foreignColumns: [partners.id],
      name: 'quotes_customer_id_fkey',
    }),
    foreignKey({
      columns: [table.salesperson_id],
      foreignColumns: [employees.id],
      name: 'quotes_salesperson_id_fkey',
    }),
    foreignKey({
      columns: [table.professional_id],
      foreignColumns: [partners.id],
      name: 'quotes_professional_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.payment_term_id],
      foreignColumns: [payment_terms.id, payment_terms.tenant_id],
      name: 'fk_quotes_payment_term',
    }),
    foreignKey({
      columns: [table.tenant_id, table.work_id],
      foreignColumns: [works.id, works.tenant_id],
      name: 'fk_quotes_work',
    }),
    foreignKey({
      columns: [table.cancel_reason_id],
      foreignColumns: [catalog_lookups.id],
      name: 'fk_quotes_cancel_reason',
    }),
    foreignKey({
      columns: [table.tenant_id, table.revision_of_id],
      foreignColumns: [table.id, table.tenant_id],
      name: 'fk_quotes_revision_of',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_quotes' }),
    unique('uq_quotes_number').on(table.number),
    pgPolicy('quotes_del', {
      as: 'permissive',
      for: 'delete',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('quotes_sel', { as: 'permissive', for: 'select', to: ['public'] }),
    pgPolicy('quotes_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('quotes_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    check(
      'ck_quotes_status',
      sql`(status)::text = ANY ((ARRAY['active'::character varying, 'cancelled'::character varying])::text[])`,
    ),
    check(
      'ck_quotes_discount_percent',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_quotes_total_nao_negativo', sql`total_cents >= 0`),
    check(
      'ck_quotes_validade_depois_da_emissao',
      sql`(expires_at IS NULL) OR (issued_at IS NULL) OR (expires_at >= issued_at)`,
    ),
    check(
      'ck_quotes_carimbo_inteiro',
      sql`((policy_min_total_to_install_cents IS NULL) = (policy_min_installment_cents IS NULL)) AND ((policy_min_total_to_install_cents IS NULL) = (policy_max_installments IS NULL))`,
    ),
    check(
      'ck_quotes_cancelamento_coerente',
      sql`((status)::text = 'cancelled'::text) OR ((cancelled_at IS NULL) AND (cancel_reason_id IS NULL) AND (cancel_note IS NULL))`,
    ),
    check('ck_quotes_revision', sql`revision >= 1`),
    check(
      'ck_quotes_discount_mode',
      sql`(discount_mode)::text = ANY ((ARRAY['product'::character varying, 'general'::character varying, 'group'::character varying])::text[])`,
    ),
  ],
)

export const orders = pgTable(
  'orders',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' })
      .default(sql`nextval('order_number_seq'::regclass)`)
      .notNull(),
    series: varchar({ length: 10 }),
    issued_at: date(),
    closed_at: date(),
    quote_id: uuid(),
    customer_id: uuid().notNull(),
    customer_name: varchar({ length: 160 }).notNull(),
    project_name: varchar({ length: 200 }),
    folder_number: varchar({ length: 30 }),
    salesperson_id: uuid(),
    professional_id: uuid(),
    status: varchar({ length: 10 }).default('active').notNull(),
    discount_mode: varchar({ length: 10 }).default('product').notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    payment_term_id: uuid(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    policy_min_total_to_install_cents: bigint({ mode: 'number' }),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    policy_min_installment_cents: bigint({ mode: 'number' }),
    policy_max_installments: integer(),
    work_id: uuid(),
    cancelled_at: timestamp({ withTimezone: true, mode: 'string' }),
    cancel_reason_id: uuid(),
    cancel_note: varchar({ length: 200 }),
    type: varchar({ length: 10 }).default('sale').notNull(),
    demo_due_date: date(),
    demo_returned_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  (table) => [
    index('ix_orders_customer_name').using(
      'btree',
      sql`tenant_id`,
      sql`sem_acento((customer_name)::text)`,
    ),
    index('ix_orders_payment_term').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.payment_term_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_orders_tenant_customer').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.customer_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_orders_tenant_demo_em_aberto')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.demo_due_date.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(((type)::text = 'demo'::text) AND (demo_returned_at IS NULL))`),
    index('ix_orders_tenant_issued_at').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.issued_at.asc().nullsLast().op('date_ops'),
    ),
    index('ix_orders_tenant_number').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.number.desc().nullsFirst().op('uuid_ops'),
    ),
    index('ix_orders_tenant_status').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.status.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_orders_tenant_work').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.work_id.asc().nullsLast().op('uuid_ops'),
    ),
    uniqueIndex('uq_orders_quote')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.quote_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(quote_id IS NOT NULL)`),
    foreignKey({
      columns: [table.salesperson_id],
      foreignColumns: [employees.id],
      name: 'orders_salesperson_id_fkey',
    }),
    foreignKey({
      columns: [table.professional_id],
      foreignColumns: [partners.id],
      name: 'orders_professional_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.quote_id],
      foreignColumns: [quotes.id, quotes.tenant_id],
      name: 'fk_orders_quote',
    }),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'orders_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.customer_id],
      foreignColumns: [partners.id],
      name: 'orders_customer_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.payment_term_id],
      foreignColumns: [payment_terms.id, payment_terms.tenant_id],
      name: 'fk_orders_payment_term',
    }),
    foreignKey({
      columns: [table.tenant_id, table.work_id],
      foreignColumns: [works.id, works.tenant_id],
      name: 'fk_orders_work',
    }),
    foreignKey({
      columns: [table.cancel_reason_id],
      foreignColumns: [catalog_lookups.id],
      name: 'fk_orders_cancel_reason',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_orders' }),
    unique('uq_orders_number').on(table.number),
    pgPolicy('orders_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('orders_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('orders_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('orders_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_orders_discount_percent',
      sql`(discount_percent >= 0) AND (discount_percent <= 1000000)`,
    ),
    check('ck_orders_total_nao_negativo', sql`total_cents >= 0`),
    check(
      'ck_orders_carimbo_inteiro',
      sql`((policy_min_total_to_install_cents IS NULL) = (policy_min_installment_cents IS NULL)) AND ((policy_min_total_to_install_cents IS NULL) = (policy_max_installments IS NULL))`,
    ),
    check(
      'ck_orders_status',
      sql`(status)::text = ANY ((ARRAY['active'::character varying, 'concluded'::character varying, 'cancelled'::character varying])::text[])`,
    ),
    check(
      'ck_orders_cancelamento_coerente',
      sql`((status)::text = 'cancelled'::text) OR ((cancelled_at IS NULL) AND (cancel_reason_id IS NULL) AND (cancel_note IS NULL))`,
    ),
    check(
      'ck_orders_type',
      sql`(type)::text = ANY ((ARRAY['sale'::character varying, 'demo'::character varying])::text[])`,
    ),
    check('ck_orders_demo_prazo', sql`((type)::text = 'demo'::text) = (demo_due_date IS NOT NULL)`),
    check(
      'ck_orders_demo_retorno',
      sql`(demo_returned_at IS NULL) OR ((type)::text = 'demo'::text)`,
    ),
    check(
      'ck_orders_discount_mode',
      sql`(discount_mode)::text = ANY ((ARRAY['product'::character varying, 'general'::character varying, 'group'::character varying])::text[])`,
    ),
  ],
)

export const sales_returns = pgTable(
  'sales_returns',
  {
    tenant_id: uuid().notNull(),
    id: uuid().defaultRandom().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    number: bigint({ mode: 'number' })
      .default(sql`nextval('sales_return_number_seq'::regclass)`)
      .notNull(),
    order_id: uuid(),
    customer_id: uuid().notNull(),
    customer_name: varchar({ length: 160 }).notNull(),
    issued_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    description: varchar({ length: 100 }),
    notes: text(),
    status: varchar({ length: 10 }).default('active').notNull(),
    discount_mode: varchar({ length: 10 }).default('product').notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    subtotal_cents: bigint({ mode: 'number' }).default(0).notNull(),
    surcharge_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    surcharge_cents: bigint({ mode: 'number' }).default(0).notNull(),
    discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    discount_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    product_subtotal_cents: bigint({ mode: 'number' }).default(0).notNull(),
    product_surcharge_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    product_surcharge_cents: bigint({ mode: 'number' }).default(0).notNull(),
    product_discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    product_discount_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    product_total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    service_subtotal_cents: bigint({ mode: 'number' }).default(0).notNull(),
    service_surcharge_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    service_surcharge_cents: bigint({ mode: 'number' }).default(0).notNull(),
    service_discount_percent: integer().default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    service_discount_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    service_total_cents: bigint({ mode: 'number' }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    rebate_cents: bigint({ mode: 'number' }).default(0).notNull(),
    rebate_mode: varchar({ length: 10 }),
    create_financial_credit: boolean().default(false).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    index('ix_sales_returns_tenant_customer').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('uuid_ops'),
      table.customer_id.asc().nullsLast().op('uuid_ops'),
    ),
    index('ix_sales_returns_tenant_number').using(
      'btree',
      table.tenant_id.asc().nullsLast().op('int8_ops'),
      table.number.desc().nullsFirst().op('uuid_ops'),
    ),
    index('ix_sales_returns_tenant_order')
      .using(
        'btree',
        table.tenant_id.asc().nullsLast().op('uuid_ops'),
        table.order_id.asc().nullsLast().op('uuid_ops'),
      )
      .where(sql`(order_id IS NOT NULL)`),
    foreignKey({
      columns: [table.tenant_id],
      foreignColumns: [tenants.id],
      name: 'sales_returns_tenant_id_fkey',
    }),
    foreignKey({
      columns: [table.customer_id],
      foreignColumns: [partners.id],
      name: 'sales_returns_customer_id_fkey',
    }),
    foreignKey({
      columns: [table.tenant_id, table.order_id],
      foreignColumns: [orders.id, orders.tenant_id],
      name: 'fk_sales_returns_order',
    }),
    primaryKey({ columns: [table.tenant_id, table.id], name: 'pk_sales_returns' }),
    unique('uq_sales_returns_number').on(table.number),
    pgPolicy('sales_returns_sel', {
      as: 'permissive',
      for: 'select',
      to: ['public'],
      using: sql`(tenant_id = (NULLIF(current_setting('app.current_tenant'::text, true), ''::text))::uuid)`,
    }),
    pgPolicy('sales_returns_ins', { as: 'permissive', for: 'insert', to: ['public'] }),
    pgPolicy('sales_returns_upd', { as: 'permissive', for: 'update', to: ['public'] }),
    pgPolicy('sales_returns_del', { as: 'permissive', for: 'delete', to: ['public'] }),
    check(
      'ck_sales_returns_status',
      sql`(status)::text = ANY ((ARRAY['active'::character varying, 'cancelled'::character varying])::text[])`,
    ),
    check(
      'ck_sales_returns_discount_mode',
      sql`(discount_mode)::text = ANY ((ARRAY['product'::character varying, 'general'::character varying])::text[])`,
    ),
    check(
      'ck_sales_returns_percentuais',
      sql`((surcharge_percent >= 0) AND (surcharge_percent <= 1000000)) AND ((discount_percent >= 0) AND (discount_percent <= 1000000)) AND ((product_surcharge_percent >= 0) AND (product_surcharge_percent <= 1000000)) AND ((product_discount_percent >= 0) AND (product_discount_percent <= 1000000)) AND ((service_surcharge_percent >= 0) AND (service_surcharge_percent <= 1000000)) AND ((service_discount_percent >= 0) AND (service_discount_percent <= 1000000))`,
    ),
    check(
      'ck_sales_returns_valores_nao_negativos',
      sql`(subtotal_cents >= 0) AND (surcharge_cents >= 0) AND (discount_cents >= 0) AND (total_cents >= 0) AND (product_subtotal_cents >= 0) AND (product_surcharge_cents >= 0) AND (product_discount_cents >= 0) AND (product_total_cents >= 0) AND (service_subtotal_cents >= 0) AND (service_surcharge_cents >= 0) AND (service_discount_cents >= 0) AND (service_total_cents >= 0) AND (rebate_cents >= 0)`,
    ),
    check('ck_sales_returns_desagio_completo', sql`(rebate_cents > 0) = (rebate_mode IS NOT NULL)`),
    check(
      'ck_sales_returns_desagio_modo',
      sql`(rebate_mode IS NULL) OR ((rebate_mode)::text = ANY ((ARRAY['percent'::character varying, 'amount'::character varying])::text[]))`,
    ),
  ],
)
