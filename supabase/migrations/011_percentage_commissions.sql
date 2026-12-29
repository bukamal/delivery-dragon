ALTER TABLE public.pricing_settings
  ADD COLUMN IF NOT EXISTS shop_commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (shop_commission_rate >= 0 AND shop_commission_rate <= 100),
  ADD COLUMN IF NOT EXISTS rider_commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (rider_commission_rate >= 0 AND rider_commission_rate <= 100),
  ADD COLUMN IF NOT EXISTS max_shop_commission NUMERIC(14,2) CHECK (max_shop_commission IS NULL OR max_shop_commission >= 0),
  ADD COLUMN IF NOT EXISTS min_rider_fee NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (min_rider_fee >= 0);

UPDATE public.pricing_settings
SET rider_commission_rate = ROUND(
  LEAST(100, GREATEST(0, (platform_fee * 100.0) / NULLIF(minimum_delivery_fee, 0))),
  2
)
WHERE id = 1 AND platform_fee > 0 AND minimum_delivery_fee > 0 AND rider_commission_rate = 0;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS quoted_shop_commission NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS quoted_rider_commission NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS quoted_shop_commission_rate NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS quoted_rider_commission_rate NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS quoted_max_shop_commission NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS quoted_min_rider_fee NUMERIC(14,2);
