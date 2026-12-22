ALTER TABLE public.users ADD COLUMN IF NOT EXISTS pending_payment_order_id INTEGER REFERENCES public.orders(id) ON DELETE SET NULL;
ALTER TABLE public.financial_transactions ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
ALTER TABLE public.financial_transactions ADD COLUMN IF NOT EXISTS payout_reference TEXT;
