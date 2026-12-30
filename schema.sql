-- مخطط قاعدة البيانات الموحّد (مطابق للترحيلات 001-010)
-- ملاحظة: يُفضّل تطبيق الترحيلات عبر npm run db:migrate بدلاً من تشغيل هذا الملف يدوياً.

-- المستخدمين
CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    telegram_id TEXT UNIQUE NOT NULL,
    role TEXT DEFAULT 'customer' CHECK(role IN ('customer', 'shop', 'rider', 'admin')),
    name TEXT,
    phone TEXT,
    is_approved BOOLEAN DEFAULT false,
    chat_id TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- فئات المحلات
CREATE TABLE IF NOT EXISTS shop_categories (
    id SERIAL PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    icon TEXT
);
INSERT INTO shop_categories (name, icon) VALUES ('مطعم','🍔'),('سوبرماركت','🛒'),('صيدلية','💊'),('مخبز','🥖') ON CONFLICT (name) DO NOTHING;

-- المدن
CREATE TABLE IF NOT EXISTS cities (
    id SERIAL PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW()
);
INSERT INTO cities (name, is_active) VALUES
  ('دمشق', true),('ريف دمشق', true),('حلب', true),('حمص', true),('حماة', true),
  ('اللاذقية', true),('طرطوس', true),('إدلب', true),('دير الزور', true),('الرقة', true),
  ('الحسكة', true),('درعا', true),('السويداء', true),('القنيطرة', true)
ON CONFLICT (name) DO NOTHING;

-- المحلات
CREATE TABLE IF NOT EXISTS shops (
    id SERIAL PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    shop_name TEXT NOT NULL,
    category_id INTEGER REFERENCES shop_categories(id),
    description TEXT,
    phone TEXT,
    address TEXT,
    latitude REAL,
    longitude REAL,
    is_open BOOLEAN DEFAULT true,
    city_id INTEGER REFERENCES cities(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- فئات المنتجات (خاصة بالمتجر)
CREATE TABLE IF NOT EXISTS product_categories (
    id SERIAL PRIMARY KEY,
    shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    display_order INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- المنتجات
CREATE TABLE IF NOT EXISTS products (
    id SERIAL PRIMARY KEY,
    shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    category_id INTEGER REFERENCES product_categories(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    description TEXT,
    price NUMERIC(14,2) NOT NULL,
    image_url TEXT,
    is_available BOOLEAN DEFAULT true,
    options JSONB,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- مناطق التوصيل
CREATE TABLE IF NOT EXISTS delivery_zones (
    id SERIAL PRIMARY KEY,
    city_id INTEGER REFERENCES cities(id) ON DELETE CASCADE,
    zone_name TEXT NOT NULL,
    base_fee NUMERIC(14,2) NOT NULL,
    is_active BOOLEAN DEFAULT true
);

-- الطلبات
CREATE TABLE IF NOT EXISTS orders (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES users(id),
    shop_id INTEGER NOT NULL REFERENCES shops(id),
    zone_id INTEGER REFERENCES delivery_zones(id),
    rider_id INTEGER REFERENCES users(id),
    status TEXT DEFAULT 'verifying' CHECK(status IN ('verifying','pending','paid','preparing','ready_for_pickup','delivering','completed','rejected','refunded')),
    items JSONB NOT NULL,
    subtotal NUMERIC(14,2) NOT NULL,
    delivery_fee NUMERIC(14,2) NOT NULL,
    total_price NUMERIC(14,2) NOT NULL,
    platform_commission NUMERIC(14,2) DEFAULT 0,
    rider_fee NUMERIC(14,2) DEFAULT 0,
    shop_net NUMERIC(14,2) DEFAULT 0,
    quoted_platform_fee NUMERIC(14,2),
    quoted_shop_commission NUMERIC(14,2),
    quoted_rider_commission NUMERIC(14,2),
    quoted_shop_commission_rate NUMERIC(5,2),
    quoted_rider_commission_rate NUMERIC(5,2),
    quoted_max_shop_commission NUMERIC(14,2),
    quoted_min_rider_fee NUMERIC(14,2),
    address TEXT,
    city_id INTEGER REFERENCES cities(id) ON DELETE SET NULL,
    delivery_latitude REAL,
    delivery_longitude REAL,
    screenshot_file_id TEXT,
    screenshot_data TEXT,
    screenshot_mime TEXT,
    confirmation_code TEXT,
    code_verified BOOLEAN DEFAULT false,
    pickup_code TEXT,
    pickup_verified BOOLEAN DEFAULT false,
    cancel_reason TEXT,
    rider_accepted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- إعدادات التسعير (سجل واحد)
CREATE TABLE IF NOT EXISTS pricing_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    price_per_km NUMERIC(14,2) NOT NULL CHECK (price_per_km >= 0),
    minimum_delivery_fee NUMERIC(14,2) NOT NULL CHECK (minimum_delivery_fee >= 0),
    platform_fee NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (platform_fee >= 0 AND platform_fee <= minimum_delivery_fee),
    shop_commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (shop_commission_rate >= 0 AND shop_commission_rate <= 100),
    rider_commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (rider_commission_rate >= 0 AND rider_commission_rate <= 100),
    max_shop_commission NUMERIC(14,2) CHECK (max_shop_commission IS NULL OR max_shop_commission >= 0),
    min_rider_fee NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (min_rider_fee >= 0),
    updated_by INTEGER REFERENCES users(id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ربط إشعار الدفع بآخر طلب
ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_payment_order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL;

-- مواقع السائقين
CREATE TABLE IF NOT EXISTS rider_locations (
    id SERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- تفاصيل السائقين
CREATE TABLE IF NOT EXISTS rider_details (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    vehicle_type TEXT,
    vehicle_number TEXT,
    is_online BOOLEAN DEFAULT false,
    current_lat REAL,
    current_lng REAL,
    last_rejected_order INTEGER
);

-- المعاملات المالية
CREATE TABLE IF NOT EXISTS financial_transactions (
    id SERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    transaction_type TEXT CHECK(transaction_type IN ('shop_payout','rider_payout','platform_fee','refund')),
    amount NUMERIC(14,2) NOT NULL,
    status TEXT DEFAULT 'pending',
    paid_at TIMESTAMPTZ,
    payout_reference TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- تقييمات
CREATE TABLE IF NOT EXISTS ratings (
    id SERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    from_user_id INTEGER NOT NULL REFERENCES users(id),
    to_user_id INTEGER NOT NULL REFERENCES users(id),
    rating INTEGER CHECK(rating BETWEEN 1 AND 5),
    comment TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- الدعم الفني
CREATE TABLE IF NOT EXISTS support_messages (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    admin_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    message TEXT NOT NULL,
    is_from_admin BOOLEAN DEFAULT false,
    is_read BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- تكرار تحديثات Telegram
CREATE TABLE IF NOT EXISTS telegram_updates (
    update_id BIGINT PRIMARY KEY,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- محاولات أكواد OTP
CREATE TABLE IF NOT EXISTS otp_attempts (
    key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    window_start TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- سجل تدقيق الطلبات
CREATE TABLE IF NOT EXISTS order_events (
    id BIGSERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    event TEXT NOT NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    details JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- طلبات تسجيل الدخول لتطبيق Android
CREATE TABLE IF NOT EXISTS mobile_login_requests (
    token_hash TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','consumed','expired')),
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    telegram_id TEXT,
    device_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    confirmed_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ
);

-- جلسات تطبيق Android
CREATE TABLE IF NOT EXISTS mobile_sessions (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    device_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_mobile_login_requests_expires_at ON mobile_login_requests(expires_at);
CREATE INDEX IF NOT EXISTS idx_mobile_sessions_user_id ON mobile_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_mobile_sessions_expires_at ON mobile_sessions(expires_at);

-- إشعارات التطبيق وطابور الدفع
CREATE TABLE IF NOT EXISTS notification_events (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    data JSONB,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    read_at TIMESTAMPTZ,
    processed_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '30 days')
);
CREATE INDEX IF NOT EXISTS idx_notification_events_user ON notification_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_events_unread ON notification_events(user_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_notification_events_pending ON notification_events(created_at) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS device_tokens (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    platform TEXT NOT NULL DEFAULT 'android' CHECK (platform IN ('android','ios','web')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_device_tokens_user ON device_tokens(user_id);

CREATE TABLE IF NOT EXISTS notification_preferences (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT true,
    order_updates BOOLEAN NOT NULL DEFAULT true,
    payment_updates BOOLEAN NOT NULL DEFAULT true,
    support_updates BOOLEAN NOT NULL DEFAULT true,
    quiet_hours_enabled BOOLEAN NOT NULL DEFAULT false,
    quiet_start SMALLINT NOT NULL DEFAULT 22 CHECK (quiet_start BETWEEN 0 AND 23),
    quiet_end SMALLINT NOT NULL DEFAULT 8 CHECK (quiet_end BETWEEN 0 AND 23),
    timezone_offset_minutes SMALLINT NOT NULL DEFAULT 0 CHECK (timezone_offset_minutes BETWEEN -840 AND 840),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- مفاتيح منع تكرار إنشاء الطلب
CREATE TABLE IF NOT EXISTS order_requests (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_key TEXT NOT NULL,
    order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, request_key)
);

-- فهارس لتحسين الأداء والقيود الفريدة
CREATE INDEX IF NOT EXISTS idx_users_telegram_id ON users(telegram_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shops_owner_unique ON shops(owner_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_shop_id ON orders(shop_id);
CREATE INDEX IF NOT EXISTS idx_orders_rider_id ON orders(rider_id);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_city_id ON orders(city_id);
CREATE INDEX IF NOT EXISTS idx_products_shop_id ON products(shop_id);
CREATE INDEX IF NOT EXISTS idx_products_category_id ON products(category_id);
CREATE INDEX IF NOT EXISTS idx_product_categories_shop_id ON product_categories(shop_id);
CREATE INDEX IF NOT EXISTS idx_shops_city_id ON shops(city_id);
CREATE INDEX IF NOT EXISTS idx_rider_locations_order_id ON rider_locations(order_id);
CREATE INDEX IF NOT EXISTS idx_financial_transactions_order_id ON financial_transactions(order_id);
CREATE INDEX IF NOT EXISTS idx_ratings_to_user_id ON ratings(to_user_id);
CREATE INDEX IF NOT EXISTS idx_ratings_order_id ON ratings(order_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ratings_unique_order_from_to ON ratings(order_id, from_user_id, to_user_id);
CREATE INDEX IF NOT EXISTS idx_support_messages_user_id ON support_messages(user_id);
CREATE INDEX IF NOT EXISTS idx_support_messages_unread ON support_messages(user_id, is_read) WHERE is_from_admin = false;
CREATE INDEX IF NOT EXISTS idx_telegram_updates_received_at ON telegram_updates(received_at);
CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_order_requests_order_id ON order_requests(order_id);

-- Supabase: تفعيل RLS على جميع الجداول (الباك-إند يتصل مباشرة كمالك الجداول فيتجاوز RLS)
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE cities ENABLE ROW LEVEL SECURITY;
ALTER TABLE shops ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_zones ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ratings ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE otp_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_login_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_preferences ENABLE ROW LEVEL SECURITY;
