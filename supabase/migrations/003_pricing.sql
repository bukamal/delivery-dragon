CREATE TABLE IF NOT EXISTS public.pricing_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  price_per_km NUMERIC(14,2) NOT NULL CHECK (price_per_km >= 0),
  minimum_delivery_fee NUMERIC(14,2) NOT NULL CHECK (minimum_delivery_fee >= 0),
  platform_fee NUMERIC(14,2) NOT NULL CHECK (platform_fee >= 0 AND platform_fee <= minimum_delivery_fee),
  updated_by INTEGER REFERENCES public.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.pricing_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS quoted_platform_fee NUMERIC(14,2);
