CREATE TABLE IF NOT EXISTS public.mobile_login_requests (
  token_hash TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','consumed','expired')),
  user_id INTEGER REFERENCES public.users(id) ON DELETE CASCADE,
  telegram_id TEXT,
  device_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_mobile_login_requests_expires_at ON public.mobile_login_requests(expires_at);

CREATE TABLE IF NOT EXISTS public.mobile_sessions (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  device_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_mobile_sessions_user_id ON public.mobile_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_mobile_sessions_expires_at ON public.mobile_sessions(expires_at);

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS screenshot_data TEXT,
  ADD COLUMN IF NOT EXISTS screenshot_mime TEXT;

ALTER TABLE public.mobile_login_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mobile_sessions ENABLE ROW LEVEL SECURITY;
