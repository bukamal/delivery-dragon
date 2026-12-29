CREATE TABLE IF NOT EXISTS public.order_requests (
  user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  request_key TEXT NOT NULL,
  order_id INTEGER REFERENCES public.orders(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_key)
);
CREATE INDEX IF NOT EXISTS idx_order_requests_order_id ON public.order_requests(order_id);
ALTER TABLE public.order_requests ENABLE ROW LEVEL SECURITY;

DELETE FROM public.ratings a
USING public.ratings b
WHERE a.id > b.id
  AND a.order_id = b.order_id
  AND a.from_user_id = b.from_user_id
  AND a.to_user_id = b.to_user_id;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ratings_unique_order_from_to
  ON public.ratings(order_id, from_user_id, to_user_id);
