CREATE TABLE IF NOT EXISTS public.order_events (
  id BIGSERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  actor_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON public.order_events(order_id, created_at);
ALTER TABLE public.order_events ENABLE ROW LEVEL SECURITY;
