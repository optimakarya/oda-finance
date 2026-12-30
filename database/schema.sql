-- ============================================================================
-- ODA MULTI-CHANNEL PROFIT & FINANCE SYNC — POSTGRESQL SCHEMA
-- Direct PostgreSQL Master Database (with 1-Way Google Sheets Live Backup)
-- ============================================================================

CREATE TABLE IF NOT EXISTS users_access (
    id UUID PRIMARY KEY,
    username VARCHAR(60) UNIQUE NOT NULL,
    display_name VARCHAR(120) NOT NULL,
    role VARCHAR(30) NOT NULL, -- owner, finance, advertiser, cs
    password_hash TEXT NOT NULL,
    admin_code VARCHAR(40),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    custom_permissions JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sales_channels (
    code VARCHAR(30) PRIMARY KEY,
    parent_channel VARCHAR(30) NOT NULL, -- WHATSAPP, SHOPEE, TIKTOK, OTHER
    name VARCHAR(100) NOT NULL,
    default_fee_pct NUMERIC(6,2) NOT NULL DEFAULT 0,
    default_flat_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS products_sku (
    id UUID PRIMARY KEY,
    sku_code VARCHAR(60) UNIQUE NOT NULL,
    variant_name VARCHAR(100) NOT NULL,
    pack_size VARCHAR(20) NOT NULL,
    weight_kg NUMERIC(8,3) NOT NULL DEFAULT 0.250,
    default_price NUMERIC(15,2) NOT NULL DEFAULT 0,
    hpp_product NUMERIC(15,2) NOT NULL DEFAULT 0,
    hpp_packaging NUMERIC(15,2) NOT NULL DEFAULT 0,
    effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_settings (
    setting_key VARCHAR(80) PRIMARY KEY,
    setting_value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
    id UUID PRIMARY KEY,
    external_order_id VARCHAR(100) UNIQUE NOT NULL,
    channel_code VARCHAR(30) NOT NULL,
    parent_channel VARCHAR(30) NOT NULL,
    order_date DATE NOT NULL,
    source_order_date DATE, -- tanggal asli dari file batch upload (tidak ditampilkan di live/rekap)
    customer_name VARCHAR(150) NOT NULL,
    customer_wa VARCHAR(40),
    customer_address TEXT,
    payment_method VARCHAR(40) NOT NULL, -- COD, BANK_TRANSFER, ONLINE_PAYMENT
    aggregator VARCHAR(50),
    courier VARCHAR(50),
    resi_number VARCHAR(100),
    mengantar_order_id VARCHAR(100),
    tracking_status_raw VARCHAR(80),
    delivered_at TIMESTAMPTZ,
    tracking_updated_at TIMESTAMPTZ,
    items_summary TEXT,
    items_json JSONB,
    total_weight_kg NUMERIC(10,3) NOT NULL DEFAULT 0,
    gross_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    shipping_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    platform_or_cod_fee NUMERIC(15,2) NOT NULL DEFAULT 0,
    other_deductions NUMERIC(15,2) NOT NULL DEFAULT 0,
    estimated_net_payout NUMERIC(15,2) NOT NULL DEFAULT 0,
    actual_net_payout NUMERIC(15,2),
    total_hpp_product NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_hpp_bonus NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_packing_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    cs_commission NUMERIC(15,2) NOT NULL DEFAULT 0,
    delivery_status VARCHAR(30) NOT NULL DEFAULT 'PROCESSING', -- PROCESSING, DELIVERED, RTS, CANCELLED
    finance_status VARCHAR(30) NOT NULL DEFAULT 'ESTIMATED',   -- ESTIMATED, UNVERIFIED_TF, SETTLED, VOID
    settled_date DATE,
    settlement_ref VARCHAR(120),
    admin_code VARCHAR(50),
    notes TEXT,
    sheets_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(order_date);
CREATE INDEX IF NOT EXISTS idx_orders_settled_date ON orders(settled_date);
CREATE INDEX IF NOT EXISTS idx_orders_channel ON orders(parent_channel, channel_code);
CREATE INDEX IF NOT EXISTS idx_orders_finance_status ON orders(finance_status);
CREATE INDEX IF NOT EXISTS idx_orders_wa ON orders(customer_wa);
CREATE INDEX IF NOT EXISTS idx_orders_resi ON orders(resi_number);

CREATE TABLE IF NOT EXISTS order_items (
    id UUID PRIMARY KEY,
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    sku_code VARCHAR(60) NOT NULL,
    item_label VARCHAR(120) NOT NULL,
    qty INTEGER NOT NULL DEFAULT 1,
    is_bonus_or_ng BOOLEAN NOT NULL DEFAULT FALSE,
    bonus_type VARCHAR(20) NOT NULL DEFAULT 'REGULAR',
    weight_kg_unit NUMERIC(8,3) NOT NULL DEFAULT 0,
    unit_hpp_snapshot NUMERIC(15,2) NOT NULL DEFAULT 0,
    unit_packing_snapshot NUMERIC(15,2) NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS ad_spends (
    id UUID PRIMARY KEY,
    spend_date DATE NOT NULL,
    end_date DATE NOT NULL,
    platform VARCHAR(30) NOT NULL,       -- META, GOOGLE, SHOPEE_ADS, TIKTOK_ADS, OTHER
    target_channel VARCHAR(30) NOT NULL, -- WHATSAPP, SHOPEE, TIKTOK, OTHER
    placement_detail VARCHAR(80),        -- LPWA, CTWA, CPAS Shopee, LP Shopee, GMV Max, dll
    ad_account_id VARCHAR(80) NOT NULL DEFAULT '',
    campaign_id VARCHAR(80) NOT NULL DEFAULT '',
    campaign_name VARCHAR(200) NOT NULL DEFAULT '',
    raw_spend NUMERIC(15,2) NOT NULL DEFAULT 0,
    tax_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
    tax_ppn_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_spend NUMERIC(15,2) NOT NULL DEFAULT 0,
    source_type VARCHAR(30) NOT NULL DEFAULT 'MANUAL', -- API_AUTO, MANUAL, BANK_ADJUSTMENT
    notes TEXT,
    admin_code VARCHAR(50),
    sheets_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ad_spends_date ON ad_spends(spend_date);
CREATE INDEX IF NOT EXISTS idx_ad_spends_channel ON ad_spends(target_channel, platform);

CREATE TABLE IF NOT EXISTS returns_rts (
    id UUID PRIMARY KEY,
    order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
    external_order_id VARCHAR(100),
    return_date DATE NOT NULL,
    channel_code VARCHAR(30) NOT NULL,
    parent_channel VARCHAR(30) NOT NULL,
    aggregator VARCHAR(50),
    courier VARCHAR(50),
    customer_name VARCHAR(150),
    customer_wa VARCHAR(40),
    weight_kg NUMERIC(10,3) NOT NULL DEFAULT 0,
    lost_gross_omzet NUMERIC(15,2) NOT NULL DEFAULT 0,
    outbound_shipping_loss NUMERIC(15,2) NOT NULL DEFAULT 0,
    return_shipping_loss NUMERIC(15,2) NOT NULL DEFAULT 0,
    damaged_packing_loss NUMERIC(15,2) NOT NULL DEFAULT 0,
    damaged_product_hpp_loss NUMERIC(15,2) NOT NULL DEFAULT 0,
    is_restocked BOOLEAN NOT NULL DEFAULT TRUE,
    total_real_loss NUMERIC(15,2) NOT NULL DEFAULT 0,
    notes TEXT,
    admin_code VARCHAR(50),
    sheets_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_returns_date ON returns_rts(return_date);
CREATE INDEX IF NOT EXISTS idx_returns_channel ON returns_rts(parent_channel);
CREATE UNIQUE INDEX IF NOT EXISTS uq_returns_order ON returns_rts(order_id) WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS opex_recurring_rules (
    id UUID PRIMARY KEY,
    title VARCHAR(120) NOT NULL,
    category VARCHAR(60) NOT NULL,
    allocated_channel VARCHAR(30) NOT NULL DEFAULT 'GENERAL',
    monthly_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    payment_account VARCHAR(80),
    description TEXT,
    start_month VARCHAR(7) NOT NULL DEFAULT '2020-01',
    end_month VARCHAR(7),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    admin_code VARCHAR(50),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS opex_expenses (
    id UUID PRIMARY KEY,
    expense_date DATE NOT NULL,
    end_date DATE,
    category VARCHAR(60) NOT NULL,
    allocated_channel VARCHAR(30) NOT NULL DEFAULT 'GENERAL', -- GENERAL, WHATSAPP, SHOPEE, TIKTOK, OTHER
    amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    payment_account VARCHAR(80),
    description TEXT,
    recurring_rule_id UUID,
    recurring_month VARCHAR(7),
    is_auto_recurring BOOLEAN NOT NULL DEFAULT FALSE,
    is_manual_override BOOLEAN NOT NULL DEFAULT FALSE,
    admin_code VARCHAR(50),
    sheets_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_opex_date ON opex_expenses(expense_date);

CREATE TABLE IF NOT EXISTS audit_logs (
    id UUID PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor_username VARCHAR(60) NOT NULL,
    actor_role VARCHAR(30) NOT NULL,
    action_type VARCHAR(40) NOT NULL, -- CREATE, UPDATE, DELETE, SETTLE, VERIFY_TF, META_SYNC, FULL_RESYNC
    entity_table VARCHAR(50) NOT NULL,
    entity_id VARCHAR(100) NOT NULL,
    change_summary TEXT NOT NULL,
    before_data JSONB,
    after_data JSONB,
    sheets_synced BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS ingredient_hpp_logs (
    id UUID PRIMARY KEY,
    effective_date DATE UNIQUE NOT NULL,
    input_prices JSONB NOT NULL,
    resolved_prices JSONB NOT NULL,
    recipe_snapshot JSONB NOT NULL,
    processing_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_batch_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    yield_kg NUMERIC(10,3) NOT NULL DEFAULT 18.000,
    hpp_per_kg NUMERIC(15,2) NOT NULL DEFAULT 0,
    hpp_500g NUMERIC(15,2) NOT NULL DEFAULT 0,
    hpp_250g NUMERIC(15,2) NOT NULL DEFAULT 0,
    hpp_100g NUMERIC(15,2) NOT NULL DEFAULT 0,
    changed_fields TEXT,
    notes TEXT,
    admin_code VARCHAR(60),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ingredient_hpp_date ON ingredient_hpp_logs(effective_date DESC);

CREATE TABLE IF NOT EXISTS cod_unmatched_shipments (
    id UUID PRIMARY KEY,
    source VARCHAR(40) NOT NULL DEFAULT 'MENGANTAR',
    external_order_id VARCHAR(100),
    resi_number VARCHAR(100),
    courier VARCHAR(50),
    service_code VARCHAR(30),
    receiver_name VARCHAR(150),
    raw_phone VARCHAR(60),
    normalized_wa VARCHAR(40),
    receiver_address TEXT,
    goods_desc TEXT,
    weight_kg NUMERIC(10,3) NOT NULL DEFAULT 0,
    cod_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    goods_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    shipping_price NUMERIC(15,2) NOT NULL DEFAULT 0,
    estimated_price NUMERIC(15,2) NOT NULL DEFAULT 0,
    raw_status VARCHAR(80),
    mapped_status VARCHAR(30) NOT NULL DEFAULT 'ON_GOING', -- ON_GOING, DELIVERED, RTS
    order_created_at TIMESTAMPTZ,
    last_status_change TIMESTAMPTZ,
    resolution_status VARCHAR(20) NOT NULL DEFAULT 'OPEN', -- OPEN, RESOLVED, IGNORED
    resolved_order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
    resolved_order_ext_id VARCHAR(100),
    resolved_at TIMESTAMPTZ,
    resolved_by VARCHAR(60),
    hit_count INTEGER NOT NULL DEFAULT 1,
    raw_payload JSONB,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_unmatched_status ON cod_unmatched_shipments(resolution_status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_unmatched_wa ON cod_unmatched_shipments(normalized_wa);
CREATE INDEX IF NOT EXISTS idx_unmatched_resi ON cod_unmatched_shipments(resi_number);
CREATE INDEX IF NOT EXISTS idx_unmatched_ext ON cod_unmatched_shipments(external_order_id);

CREATE TABLE IF NOT EXISTS webhook_logs (
    id UUID PRIMARY KEY,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    source VARCHAR(40) NOT NULL DEFAULT 'N8N_WEBHOOK',
    external_order_id VARCHAR(100),
    resi_number VARCHAR(100),
    courier VARCHAR(50),
    receiver_name VARCHAR(150),
    raw_phone VARCHAR(60),
    normalized_wa VARCHAR(40),
    raw_status VARCHAR(80),
    mapped_status VARCHAR(30),
    cod_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    shipping_price NUMERIC(15,2) NOT NULL DEFAULT 0,
    estimated_price NUMERIC(15,2) NOT NULL DEFAULT 0,
    matched_order_id UUID,
    matched_order_ext_id VARCHAR(100),
    match_method VARCHAR(40),
    process_status VARCHAR(30) NOT NULL, -- MATCHED_UPDATED, MATCHED_NOOP, UNMATCHED, ERROR
    repeat_count INTEGER NOT NULL DEFAULT 1,
    summary TEXT,
    raw_payload JSONB
);

CREATE INDEX IF NOT EXISTS idx_webhook_logs_received ON webhook_logs(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_logs_status ON webhook_logs(process_status, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_logs_wa ON webhook_logs(normalized_wa);
