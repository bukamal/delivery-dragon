ALTER TABLE public.products ALTER COLUMN price TYPE NUMERIC(14,2) USING price::numeric(14,2);
ALTER TABLE public.delivery_zones ALTER COLUMN base_fee TYPE NUMERIC(14,2) USING base_fee::numeric(14,2);
ALTER TABLE public.orders
  ALTER COLUMN subtotal TYPE NUMERIC(14,2) USING subtotal::numeric(14,2),
  ALTER COLUMN delivery_fee TYPE NUMERIC(14,2) USING delivery_fee::numeric(14,2),
  ALTER COLUMN total_price TYPE NUMERIC(14,2) USING total_price::numeric(14,2),
  ALTER COLUMN platform_commission TYPE NUMERIC(14,2) USING platform_commission::numeric(14,2),
  ALTER COLUMN rider_fee TYPE NUMERIC(14,2) USING rider_fee::numeric(14,2),
  ALTER COLUMN shop_net TYPE NUMERIC(14,2) USING shop_net::numeric(14,2);
ALTER TABLE public.financial_transactions ALTER COLUMN amount TYPE NUMERIC(14,2) USING amount::numeric(14,2);
