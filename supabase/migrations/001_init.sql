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
    price REAL NOT NULL,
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
    base_fee REAL NOT NULL,
    is_active BOOLEAN DEFAULT true
);

-- الطلبات
CREATE TABLE IF NOT EXISTS orders (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES users(id),
    shop_id INTEGER NOT NULL REFERENCES shops(id),
    zone_id INTEGER REFERENCES delivery_zones(id),
    rider_id INTEGER REFERENCES users(id),
    status TEXT DEFAULT 'verifying' CHECK(status IN ('verifying','pending','paid','preparing','ready_for_pickup','delivering','completed','rejected')),
    items JSONB NOT NULL,
    subtotal REAL NOT NULL,
    delivery_fee REAL NOT NULL,
    total_price REAL NOT NULL,
    platform_commission REAL DEFAULT 0,
    rider_fee REAL DEFAULT 0,
    shop_net REAL DEFAULT 0,
    address TEXT,
    city_id INTEGER REFERENCES cities(id) ON DELETE SET NULL,
    delivery_latitude REAL,
    delivery_longitude REAL,
    screenshot_file_id TEXT,
    confirmation_code TEXT,
    code_verified BOOLEAN DEFAULT false,
    pickup_code TEXT,
    pickup_verified BOOLEAN DEFAULT false,
    cancel_reason TEXT,
    rider_accepted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ترحيل الأعمدة المفقودة في قواعد البيانات القائمة
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_code TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_verified BOOLEAN DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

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

ALTER TABLE rider_details ADD COLUMN IF NOT EXISTS last_rejected_order INTEGER;

-- المعاملات المالية
CREATE TABLE IF NOT EXISTS financial_transactions (
    id SERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    transaction_type TEXT CHECK(transaction_type IN ('shop_payout','rider_payout','platform_fee')),
    amount REAL NOT NULL,
    status TEXT DEFAULT 'pending',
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

-- فهارس لتحسين الأداء
CREATE INDEX IF NOT EXISTS idx_users_telegram_id ON users(telegram_id);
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
CREATE INDEX IF NOT EXISTS idx_shops_owner_id ON shops(owner_id);
CREATE INDEX IF NOT EXISTS idx_rider_locations_order_id ON rider_locations(order_id);
CREATE INDEX IF NOT EXISTS idx_financial_transactions_order_id ON financial_transactions(order_id);
CREATE INDEX IF NOT EXISTS idx_ratings_to_user_id ON ratings(to_user_id);
CREATE INDEX IF NOT EXISTS idx_ratings_order_id ON ratings(order_id);
CREATE INDEX IF NOT EXISTS idx_support_messages_user_id ON support_messages(user_id);
CREATE INDEX IF NOT EXISTS idx_support_messages_unread ON support_messages(user_id, is_read) WHERE is_from_admin = false;

-- Supabase: تفعيل RLS على جميع الجداول (الباك-إند يتصل مباشرة كمالك الجداول فيتجاوز RLS)
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE cities ENABLE ROW LEVEL SECURITY;
ALTER TABLE shops ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_zones ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ratings ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_messages ENABLE ROW LEVEL SECURITY;
