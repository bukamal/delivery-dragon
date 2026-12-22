ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check
  CHECK (status IN ('verifying','pending','paid','preparing','ready_for_pickup','delivering','completed','rejected','refunded'));

ALTER TABLE public.financial_transactions DROP CONSTRAINT IF EXISTS financial_transactions_transaction_type_check;
ALTER TABLE public.financial_transactions ADD CONSTRAINT financial_transactions_transaction_type_check
  CHECK (transaction_type IN ('shop_payout','rider_payout','platform_fee','refund'));
