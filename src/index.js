import 'dotenv/config';
import { canUseRole, validatePricing, quoteDelivery, calculateCharges, settleQuoted, resolveCommission, settlement } from './order-policy.js';
import { randomInt, timingSafeEqual, randomBytes, createHash, createSign } from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { Bot } from 'grammy';
import pkg from 'pg';
import { validate } from '@telegram-apps/init-data-node';
const { Pool } = pkg;

const app = express();

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://telegram.org", "https://unpkg.com"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "https://delivery-dragon.vercel.app", "https://delivery-mini-app.manhal-almasriiii199119.workers.dev", "https://router.project-osrm.org", "https://nominatim.openstreetmap.org"]
    }
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

const allowedOrigins = [
  'https://f8d8f121.delivery-mini-app.pages.dev',
  'https://delivery-mini-app.pages.dev',
  'https://72cdd4ae.delivery-mini-app.pages.dev',
  'https://delivery-mini-app.manhal-almasriiii199119.workers.dev',
  'https://delivery-dragon.vercel.app',
  ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean) : []),
  ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:3000', 'http://127.0.0.1:3000'] : [])
];
app.use(cors({
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));
app.use(express.json({ limit: '5mb' }));
app.use('/mini-app', express.static(new URL('./mini-app', import.meta.url).pathname, {
  etag: false,
  lastModified: false,
  setHeaders: (res) => { res.setHeader('Cache-Control', 'no-store, max-age=0'); }
}));

const rateBuckets = new Map();
function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  return (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) || req.ip || 'unknown';
}
function createRateLimit(bucket, max, windowMs, matcher = () => true) {
  return (req, res, next) => {
    if (!matcher(req)) return next();
    const now = Date.now();
    if (rateBuckets.size > 5000) {
      for (const [key, value] of rateBuckets) if (value.resetAt <= now) rateBuckets.delete(key);
    }
    const key = `${bucket}:${clientIp(req)}`;
    let entry = rateBuckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      rateBuckets.set(key, entry);
    }
    entry.count++;
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'محاولات كثيرة، حاول لاحقاً' });
    }
    next();
  };
}
app.use('/api/webhook', createRateLimit('webhook', 3000, 60 * 1000));
app.use('/api/orders', createRateLimit('orders', 30, 60 * 1000, req => req.method === 'POST' && (req.path === '/' || req.path === '/quote')));
app.use('/api/register', createRateLimit('register', 20, 10 * 60 * 1000));
app.use('/api/distance', createRateLimit('distance', 60, 60 * 1000));
app.use('/api/mobile/auth', createRateLimit('mobile-auth', 120, 60 * 1000));
app.use('/api/geo', createRateLimit('geo', 60, 60 * 1000));
app.use('/api/support/messages', createRateLimit('support', 30, 60 * 1000, req => req.method === 'POST'));

const SHAM_CASH_NAME = process.env.SHAM_CASH_NAME || null;
const SHAM_CASH_WALLET = process.env.SHAM_CASH_WALLET || null;
const PRICE_PER_KM = parseFloat(process.env.PRICE_PER_KM || '2000');

function verifyInitData(initData) {
  if (!initData) return { valid: false, error: 'Missing init data' };
  try {
    validate(initData, process.env.BOT_TOKEN);
    return { valid: true };
  } catch (e) {
    return { valid: false, error: e.message };
  }
}

function extractTgUser(initData) {
  const params = new URLSearchParams(initData);
  const userString = params.get('user');
  if (!userString) return null;
  return JSON.parse(userString);
}

function hashSessionToken(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers['authorization'];
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (!token) return res.status(401).json({ error: 'Unauthorized' });
      const tokenHash = hashSessionToken(token);
      const sessionUser = await pool.query(
        `SELECT u.* FROM mobile_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
        [tokenHash]
      );
      if (!sessionUser.rows[0]) return res.status(401).json({ error: 'Unauthorized' });
      const user = sessionUser.rows[0];
      req.mobileSession = { userId: user.id, tokenHash };
      req.tgUser = { id: user.telegram_id, first_name: user.name || 'User' };
      pool.query('UPDATE mobile_sessions SET last_used_at=now() WHERE token_hash=$1', [tokenHash]).catch(() => {});
      return next();
    }
    const initData = req.headers['x-telegram-init-data'];
    const verification = verifyInitData(initData);
    if (!verification.valid) {
      return res.status(401).json({ error: 'Unauthorized', details: verification.error });
    }
    req.tgUser = extractTgUser(initData);
    if (!req.tgUser) {
      return res.status(401).json({ error: 'Invalid user data' });
    }
    next();
  } catch (error) {
    return res.status(503).json({ error: 'تعذر التحقق من الحساب' });
  }
}

function optionalAuth(req, res, next) {
  const initData = req.headers['x-telegram-init-data'];
  if (initData) {
    const verification = verifyInitData(initData);
    if (verification.valid) {
      req.tgUser = extractTgUser(initData);
    }
  }
  next();
}

const DATABASE_URL = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;
if (!DATABASE_URL) console.warn('⚠️ DATABASE_URL / SUPABASE_DB_URL is not set');
function normalizeDbUrl(rawUrl) {
  if (!rawUrl) return rawUrl;
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete('sslmode');
    u.searchParams.delete('ssl');
    return u.toString();
  } catch { return rawUrl; }
}
const isLocalDb = /localhost|127\.0\.0\.1/.test(DATABASE_URL || '');
const pool = new Pool({
  connectionString: normalizeDbUrl(DATABASE_URL),
  ssl: isLocalDb ? undefined : (process.env.DB_SSL_CA
    ? { ca: process.env.DB_SSL_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true }
    : { rejectUnauthorized: false }),
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});
pool.on('error', (err) => console.error('Unexpected PG pool error:', err));
const bot = new Bot(process.env.BOT_TOKEN || '0:placeholder');
const MINI_APP_URL = process.env.MINI_APP_URL || 'https://delivery-mini-app.manhal-almasriiii199119.workers.dev';
const ADMIN_ID = process.env.ADMIN_ID;
const PLATFORM_FIXED_FEE = parseFloat(process.env.PLATFORM_FIXED_FEE || '5000');
const CRON_SECRET = (process.env.CRON_SECRET && process.env.CRON_SECRET !== 'change-me') ? process.env.CRON_SECRET : null;
function serverError(res, error) {
  console.error('API error:', error);
  return res.status(500).json({ error: 'حدث خطأ داخلي، حاول لاحقاً' });
}
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || null;
const REFUNDABLE_STATUSES = ['paid', 'preparing', 'ready_for_pickup'];
function isRefundableOrder(order) {
  return REFUNDABLE_STATUSES.includes(order.status)
    || (order.status === 'delivering' && !order.pickup_verified && !order.code_verified);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && timingSafeEqual(left, right);
}
function escapeMarkdown(value) {
  return String(value ?? '').replace(/([\\_*`\[\]])/g, '\\$1');
}

async function checkOtpRateLimit(key, maxAttempts = 5, windowMinutes = 15) {
  const result = await pool.query(
    `INSERT INTO otp_attempts (key, attempts, window_start) VALUES ($1, 1, now())
     ON CONFLICT (key) DO UPDATE SET
       attempts = CASE WHEN otp_attempts.window_start < now() - make_interval(mins => $2::int) THEN 1 ELSE otp_attempts.attempts + 1 END,
       window_start = CASE WHEN otp_attempts.window_start < now() - make_interval(mins => $2::int) THEN now() ELSE otp_attempts.window_start END
     RETURNING attempts <= $3 AS allowed`,
    [key, windowMinutes, maxAttempts]
  );
  return result.rows[0].allowed;
}
async function clearOtpAttempts(key) {
  await pool.query('DELETE FROM otp_attempts WHERE key=$1', [key]);
}

let botInitialized = false;
async function ensureBotInitialized() { if (!botInitialized) { await bot.init(); botInitialized = true; console.log('✅ Bot initialized'); } }
async function getDbUser(telegramId) { const res = await pool.query('SELECT * FROM users WHERE telegram_id = $1', [telegramId.toString()]); return res.rows[0]; }
async function canAccessOrder(userId, orderId) {
  if (!userId || !orderId) return false;
  const r = await pool.query(
    `SELECT 1 FROM orders o JOIN shops s ON o.shop_id = s.id
     WHERE o.id = $1 AND (
       o.customer_id = $2 OR o.rider_id = $2 OR s.owner_id = $2
       OR EXISTS (SELECT 1 FROM users WHERE id = $2 AND role = 'admin')
     ) LIMIT 1`,
    [orderId, userId]
  );
  return r.rowCount > 0;
}
function damascusToday() { return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Damascus' }); }
async function logOrderEvent(orderId, event, actorId = null, details = null) {
  try {
    await pool.query(
      'INSERT INTO order_events (order_id, event, actor_id, details) VALUES ($1,$2,$3,$4)',
      [orderId, event, actorId, details ? JSON.stringify(details) : null]
    );
  } catch (error) { console.error('Order event log error:', error.message); }
}

async function createNotification(userId, kind, title, body, data = null, priority = 'normal') {
  if (!userId) return;
  try {
    await pool.query(
      `INSERT INTO notification_events (user_id, kind, title, body, data, priority)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [userId, kind, String(title).slice(0, 200), String(body).slice(0, 1000), data ? JSON.stringify(data) : null, priority]
    );
  } catch (error) { console.error('Create notification error:', error.message); }
}

async function createAdminNotifications(kind, title, body, data = null, priority = 'normal') {
  try {
    const admins = await pool.query(`SELECT id FROM users WHERE role='admin'`);
    for (const admin of admins.rows) await createNotification(admin.id, kind, title, body, data, priority);
  } catch (error) { console.error('Create admin notifications error:', error.message); }
}

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || null;
const FIREBASE_CLIENT_EMAIL = process.env.FIREBASE_CLIENT_EMAIL || null;
const FIREBASE_PRIVATE_KEY = process.env.FIREBASE_PRIVATE_KEY || null;
let cachedGoogleToken = null;

function base64Url(value) {
  return Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function getGoogleAccessToken() {
  if (cachedGoogleToken && cachedGoogleToken.expiresAt > Date.now()) return cachedGoogleToken.token;
  if (!FIREBASE_PROJECT_ID || !FIREBASE_CLIENT_EMAIL || !FIREBASE_PRIVATE_KEY) throw new Error('Firebase credentials are not configured');
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64Url(JSON.stringify({
    iss: FIREBASE_CLIENT_EMAIL,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));
  const unsigned = `${header}.${claims}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const privateKey = FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n');
  const signature = base64Url(signer.sign(privateKey));
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString(),
    signal: AbortSignal.timeout(10000)
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) throw new Error(`Google token failed: ${response.status}`);
  cachedGoogleToken = { token: data.access_token, expiresAt: Date.now() + Math.max(60, (data.expires_in || 3600) - 60) * 1000 };
  return cachedGoogleToken.token;
}
async function sendFcmMessage(accessToken, deviceToken, event) {
  const payload = {
    message: {
      token: deviceToken,
      notification: { title: event.title, body: event.body },
      data: {
        kind: String(event.kind || ''),
        event_id: String(event.id),
        order_id: String(event.data?.order_id || ''),
        status: String(event.data?.status || '')
      },
      android: { priority: event.priority === 'high' ? 'high' : 'normal', notification: { tag: `shahin_${event.kind}_${event.data?.order_id || event.id}` } }
    }
  };
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(FIREBASE_PROJECT_ID)}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000)
  });
  const text = await response.text();
  if (response.ok) return { ok: true, unregistered: false };
  let unregistered = response.status === 404;
  try {
    const data = JSON.parse(text);
    if (data?.error?.details?.some(d => d.errorCode === 'UNREGISTERED')) unregistered = true;
  } catch {}
  return { ok: false, unregistered, error: `${response.status} ${text.slice(0, 200)}` };
}
function notificationCategory(kind) {
  if (kind === 'payment_review' || kind.startsWith('payment')) return 'payment_updates';
  if (kind === 'support') return 'support_updates';
  return 'order_updates';
}
async function processNotificationQueue() {
  if (!FIREBASE_PROJECT_ID || !FIREBASE_CLIENT_EMAIL || !FIREBASE_PRIVATE_KEY) return { skipped: 'firebase-not-configured' };
  const eventsRes = await pool.query(
    `SELECT * FROM notification_events
     WHERE processed_at IS NULL AND expires_at > now()
     ORDER BY created_at ASC LIMIT 50`
  );
  let sent = 0, failed = 0, processed = 0;
  for (const event of eventsRes.rows) {
    try {
      const prefsRes = await pool.query('SELECT * FROM notification_preferences WHERE user_id=$1', [event.user_id]);
      const prefs = prefsRes.rows[0];
      let disabled = false;
      if (prefs) {
        const category = notificationCategory(event.kind);
        if (prefs.enabled === false || prefs[category] === false) disabled = true;
        if (prefs.quiet_hours_enabled) {
          const localHour = new Date(Date.now() + Number(prefs.timezone_offset_minutes || 0) * 60000).getUTCHours();
          const start = Number(prefs.quiet_start ?? 22), end = Number(prefs.quiet_end ?? 8);
          if (start < end ? localHour >= start && localHour < end : localHour >= start || localHour < end) disabled = true;
        }
      }
      if (disabled) {
        await pool.query('UPDATE notification_events SET processed_at=now() WHERE id=$1', [event.id]);
        processed++;
        continue;
      }
      const tokensRes = await pool.query('SELECT token FROM device_tokens WHERE user_id=$1', [event.user_id]);
      if (!tokensRes.rows.length) {
        await pool.query('UPDATE notification_events SET processed_at=now() WHERE id=$1', [event.id]);
        processed++;
        continue;
      }
      const accessToken = await getGoogleAccessToken();
      let anyOk = false;
      let lastError = null;
      for (const row of tokensRes.rows) {
        const result = await sendFcmMessage(accessToken, row.token, event);
        if (result.ok) { anyOk = true; sent++; }
        else {
          failed++;
          lastError = result.error || 'FCM error';
          if (result.unregistered) await pool.query('DELETE FROM device_tokens WHERE token=$1', [row.token]);
        }
      }
      if (anyOk) {
        await pool.query('UPDATE notification_events SET processed_at=now(), attempts=attempts+1 WHERE id=$1', [event.id]);
      } else {
        const attempts = Number(event.attempts || 0) + 1;
        await pool.query(
          `UPDATE notification_events SET attempts=$1, last_error=$2,
             processed_at=CASE WHEN $1 >= 5 THEN now() ELSE processed_at END WHERE id=$3`,
          [attempts, lastError, event.id]
        );
      }
      processed++;
    } catch (error) {
      failed++;
      const attempts = Number(event.attempts || 0) + 1;
      await pool.query(
        `UPDATE notification_events SET attempts=$1, last_error=$2,
           processed_at=CASE WHEN $1 >= 5 THEN now() ELSE processed_at END WHERE id=$3`,
        [attempts, String(error.message || error).slice(0, 500), event.id]
      ).catch(() => {});
    }
  }
  return { processed, sent, failed };
}

async function notifyShop(orderId) {
  try {
    const order = await pool.query(`SELECT o.*, u.id as owner_id, u.chat_id as owner_chat_id FROM orders o JOIN shops s ON o.shop_id=s.id JOIN users u ON s.owner_id=u.id WHERE o.id=$1`,[orderId]);
    const row = order.rows[0];
    if (!row) return;
    await createNotification(row.owner_id, 'new_order', 'طلب جديد', `وصلك طلب جديد #${orderId} بقيمة ${row.total_price} ل.س. يرجى بدء التحضير.`, { order_id: orderId, status: 'paid' }, 'high');
    if (row.owner_chat_id) await bot.api.sendMessage(row.owner_chat_id, `🛎 *طلب جديد!*\n\nرقم الطلب: #${orderId}\nالمبلغ: ${escapeMarkdown(row.total_price)} ل.س\nالعنوان: ${escapeMarkdown(row.address)}\n\n_يرجى الدخول للوحة التحكم لبدء التحضير._`,{parse_mode:'Markdown'});
  } catch(e){ console.error('Notify shop error:',e); }
}
async function notifyCustomer(orderId, status) {
  try {
    const order = await pool.query(`SELECT o.*, u.chat_id as customer_chat_id FROM orders o JOIN users u ON o.customer_id=u.id WHERE o.id=$1`,[orderId]);
    const row = order.rows[0];
    if (!row) return;
    const messages = { paid:'💰 تم تأكيد الدفع! جاري تجهيز طلبك.', preparing:'👨‍🍳 المطعم بدأ بتحضير طلبك!', ready_for_pickup:'📦 طلبك جاهز! جاري البحث عن سائق...', delivering:'🛵 السائق في الطريق إليك!', completed:'✅ تم توصيل طلبك. شكراً لثقتك!', rejected:'❌ تم رفض طلبك. يرجى التواصل مع الدعم.', refunded:'↩️ تم إلغاء الطلب وسيتم استرداد المبلغ. يرجى التواصل مع الدعم عند الحاجة.' };
    const body = messages[status] || status;
    const priority = ['completed', 'rejected', 'refunded', 'delivering'].includes(status) ? 'high' : 'normal';
    const kind = ['paid', 'rejected', 'refunded'].includes(status) ? 'payment' : 'order';
    await createNotification(row.customer_id, kind, `تحديث الطلب #${orderId}`, body, { order_id: orderId, status }, priority);
    if (row.customer_chat_id) {
      await bot.api.sendMessage(row.customer_chat_id, `📢 *تحديث الطلب #${orderId}*\n\n${body}`,{parse_mode:'Markdown'});
    }
  } catch(e){ console.error('Notify customer error:',e); }
}
async function notifyRiders(orderId) {
  try {
    const order = await pool.query(`SELECT o.*, s.shop_name, s.address as shop_address, s.latitude as shop_lat, s.longitude as shop_lng FROM orders o JOIN shops s ON o.shop_id=s.id WHERE o.id=$1`,[orderId]);
    const o = order.rows[0]; if (!o) return;
    const riders = await pool.query(`SELECT u.id, u.chat_id, u.name FROM users u WHERE u.role='rider' AND u.is_approved=true AND u.chat_id IS NOT NULL`);
    const msg = `🚨 *طلب توصيل جديد!*\n\n🆔 #${orderId}\n🏪 ${escapeMarkdown(o.shop_name)} - ${escapeMarkdown(o.shop_address)}\n📍 إلى: ${escapeMarkdown(o.address)}\n💵 الأجرة: ${escapeMarkdown(o.delivery_fee)} ل.س\n\n_اضغط لفتح لوحة السائق لقبول الطلب._`;
    for (const r of riders.rows) {
      await createNotification(r.id, 'new_order', 'طلب توصيل جديد', `طلب #${orderId} من ${o.shop_name} — الأجرة ${o.delivery_fee} ل.س`, { order_id: orderId, status: 'ready_for_pickup' }, 'high');
      try { await bot.api.sendMessage(r.chat_id, msg, {parse_mode:'Markdown'}); } catch(e){}
    }
  } catch(e){ console.error('Notify riders error:',e); }
}

// إشعار الأدمن عند اكتمال الطلب
async function notifyAdmin(orderId, status) {
  try {
    const order = await pool.query(
      `SELECT o.*, u_customer.name as customer_name, s.shop_name, u_rider.name as rider_name
       FROM orders o
       JOIN users u_customer ON o.customer_id = u_customer.id
       JOIN shops s ON o.shop_id = s.id
       LEFT JOIN users u_rider ON o.rider_id = u_rider.id
       WHERE o.id = $1`,
      [orderId]
    );
    const o = order.rows[0];
    if (!o) return;

    const messages = {
      completed: `✅ *طلب مكتمل #${orderId}*\n\n👤 العميل: ${escapeMarkdown(o.customer_name)}\n🏪 المتجر: ${escapeMarkdown(o.shop_name)}\n🛵 السائق: ${escapeMarkdown(o.rider_name || 'غير محدد')}\n💰 الإجمالي: ${escapeMarkdown(o.total_price)} ل.س\n📅 التاريخ: ${new Date(o.created_at).toLocaleString('ar-SY')}`
    };
    if (messages[status]) {
      await createAdminNotifications('admin_order', `طلب مكتمل #${orderId}`, `العميل ${o.customer_name} — المتجر ${o.shop_name} — الإجمالي ${o.total_price} ل.س`, { order_id: orderId, status }, 'normal');
      if (ADMIN_ID) await bot.api.sendMessage(ADMIN_ID, messages[status], { parse_mode: 'Markdown' });
    }
  } catch (e) {
    console.error('Notify admin error:', e);
  }
}

async function notifyShopCancelled(orderId, reason = '') {
  try {
    const order = await pool.query(
      `SELECT u.id as owner_id, u.chat_id FROM orders o JOIN shops s ON s.id=o.shop_id JOIN users u ON u.id=s.owner_id WHERE o.id=$1`,
      [orderId]
    );
    if (order.rows[0]?.owner_id) {
      await createNotification(order.rows[0].owner_id, 'order_cancelled', `تم إلغاء الطلب #${orderId}`, reason ? `تم إلغاء الطلب واسترداد المبلغ. السبب: ${reason}` : 'تم إلغاء الطلب واسترداد المبلغ للعميل.', { order_id: orderId, status: 'refunded' }, 'high');
    }
    if (order.rows[0]?.chat_id) {
      await bot.api.sendMessage(
        order.rows[0].chat_id,
        `❌ *تم إلغاء الطلب #${orderId}*

تم إلغاء الطلب واسترداد المبلغ للعميل. يرجى إيقاف التحضير إن كان جارياً.
${reason ? `السبب: ${escapeMarkdown(reason)}` : ''}`,
        { parse_mode: 'Markdown' }
      );
    }
  } catch (e) { console.error('Notify shop cancellation error:', e); }
}
// إشعار السائق إذا ألغي الطلب من قبل الأدمن أو المتجر
async function notifyRiderIfCancelled(orderId, reason = '') {
  try {
    const order = await pool.query(
      `SELECT o.rider_id, o.status, u.chat_id FROM orders o
       JOIN users u ON o.rider_id = u.id
       WHERE o.id = $1 AND o.rider_id IS NOT NULL`,
      [orderId]
    );
    const o = order.rows[0];
    if (!o) return;

    let message = '';
    if (o.status === 'rejected' || o.status === 'refunded') {
      message = `❌ *تم إلغاء الطلب #${orderId}*\n\n${o.status === 'refunded' ? 'تم إلغاء الطلب واسترداد المبلغ للعميل.' : 'تم إلغاء الطلب من قبل الإدارة أو المتجر.'}\n${reason ? `السبب: ${escapeMarkdown(reason)}` : ''}`;
    } else if (o.status === 'ready_for_pickup') {
      message = `🔄 *الطلب #${orderId} عاد متاحاً*\n\nقام السائق السابق بإلغاء الطلب. يمكنك قبوله من جديد.`;
    }

    if (message) {
      await createNotification(o.rider_id, 'order_cancelled', `تحديث الطلب #${orderId}`, message.replace(/[*_`]/g, ''), { order_id: orderId, status: o.status }, 'high');
      if (o.chat_id) await bot.api.sendMessage(o.chat_id, message, { parse_mode: 'Markdown' });
    }
  } catch (e) {
    console.error('Notify rider cancellation error:', e);
  }
}

bot.command('start', async (ctx) => {
  const telegramId = ctx.from.id; const chatId = ctx.chat.id.toString(); const name = ctx.from.first_name + (ctx.from.last_name ? ' ' + ctx.from.last_name : '');
  const payload = typeof ctx.match === 'string' ? ctx.match.trim() : '';
  const userRes = await pool.query(`INSERT INTO users (telegram_id, name, role, is_approved, chat_id) VALUES ($1,$2,'customer',true,$3) ON CONFLICT(telegram_id) DO UPDATE SET chat_id=EXCLUDED.chat_id, name=EXCLUDED.name RETURNING id`,[telegramId.toString(), name, chatId]);
  if (ADMIN_ID && String(telegramId) === String(ADMIN_ID)) {
    await pool.query(`UPDATE users SET role='admin', is_approved=true WHERE telegram_id=$1`, [telegramId.toString()]);
  }
  if (payload.startsWith('login_')) {
    const rawToken = payload.slice('login_'.length);
    const tokenHash = hashSessionToken(rawToken);
    const confirmed = await pool.query(
      `UPDATE mobile_login_requests
       SET status='confirmed', user_id=$1, telegram_id=$2, confirmed_at=now()
       WHERE token_hash=$3 AND status='pending' AND expires_at > now()
       RETURNING token_hash`,
      [userRes.rows[0].id, telegramId.toString(), tokenHash]
    );
    if (confirmed.rowCount) {
      await ctx.reply('✅ تم تأكيد تسجيل الدخول إلى تطبيق شاهين بنجاح. يمكنك العودة إلى التطبيق الآن.');
    } else {
      await ctx.reply('⚠️ رمز تسجيل الدخول غير صالح أو انتهت صلاحيته. اطلب رمزاً جديداً من التطبيق.');
    }
    return;
  }
  ctx.reply('🦅 أهلاً بك في *شاهين - نحن أسرع إليك*! اضغط الزر لفتح التطبيق:', { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🚀 افتح شاهين', web_app: { url: MINI_APP_URL } }]] } });
});
bot.command('menu', (ctx) => ctx.reply('اضغط الزر أدناه لتصفح المطاعم:', { reply_markup: { inline_keyboard: [[{ text: '🍔 تصفح المطاعم', web_app: { url: MINI_APP_URL } }]] } }));
bot.command('track', async (ctx) => { const dbUser = await getDbUser(ctx.from.id); if (dbUser?.role !== 'rider') return ctx.reply('❌ هذا الأمر للسائقين فقط.'); ctx.reply('📍 الرجاء مشاركة موقعك المباشر (Live Location) من قائمة المرفقات 📎', { reply_markup: { keyboard: [[{ text: '📍 مشاركة الموقع', request_location: true }]], one_time_keyboard: true, resize_keyboard: true } }); });
bot.on(':location', async (ctx) => {
  const dbUser = await getDbUser(ctx.from.id);
  if (dbUser?.role !== 'rider') return;
  const { latitude, longitude } = ctx.message.location;
  const activeOrder = await pool.query(`SELECT id FROM orders WHERE rider_id=$1 AND status='delivering' ORDER BY created_at DESC LIMIT 1`,[dbUser.id]);
  if (activeOrder.rows[0]) {
    await pool.query(`INSERT INTO rider_locations (order_id, latitude, longitude) VALUES ($1,$2,$3)`,[activeOrder.rows[0].id, latitude, longitude]);
    await pool.query(`UPDATE rider_details SET current_lat=$1, current_lng=$2 WHERE user_id=$3`,[latitude, longitude, dbUser.id]);
    ctx.reply('✅ تم تحديث موقعك.');
  } else {
    ctx.reply('⚠️ لا يوجد طلب نشط مرتبط بك حاليًا.');
  }
});
bot.on('edited_message', async (ctx) => {
  const msg = ctx.editedMessage;
  if (!msg.location) return;
  const dbUser = await getDbUser(msg.from.id);
  if (dbUser?.role !== 'rider') return;
  const { latitude, longitude } = msg.location;
  const activeOrder = await pool.query(`SELECT id FROM orders WHERE rider_id=$1 AND status='delivering' ORDER BY created_at DESC LIMIT 1`,[dbUser.id]);
  if (activeOrder.rows[0]) {
    await pool.query(`INSERT INTO rider_locations (order_id, latitude, longitude) VALUES ($1, $2, $3)`,[activeOrder.rows[0].id, latitude, longitude]);
    await pool.query(`UPDATE rider_details SET current_lat=$1, current_lng=$2 WHERE user_id=$3`,[latitude, longitude, dbUser.id]);
  }
});
bot.on(':photo', async (ctx) => {
  const userId = ctx.from.id;
  try {
    const dbUser = await getDbUser(userId);
    if (!dbUser) return ctx.reply('❌ لم يتم العثور على حسابك. أرسل /start أولاً.');
    const order = await pool.query(
      `SELECT o.id, o.total_price FROM orders o JOIN users u ON u.id=o.customer_id
       WHERE u.id=$1 AND o.status='verifying'
       ORDER BY (o.id = u.pending_payment_order_id) DESC NULLS LAST, o.created_at DESC LIMIT 1`,
      [dbUser.id]
    );
    if (!order.rows[0]) return ctx.reply('❌ لا يوجد طلب معلق بانتظار الدفع. قم بإنشاء طلب أولاً من التطبيق.');
    const orderId = order.rows[0].id;
    const fileId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
    await pool.query(`UPDATE orders SET screenshot_file_id=$1, status=$2 WHERE id=$3 AND status='verifying'`, [fileId, 'pending', orderId]);
    await pool.query(`UPDATE users SET pending_payment_order_id=NULL WHERE id=$1 AND pending_payment_order_id=$2`, [dbUser.id, orderId]);
    await logOrderEvent(orderId, 'payment_submitted', dbUser.id);
    await createAdminNotifications('payment_review', 'طلب جديد للمراجعة', `طلب #${orderId} من ${dbUser.name || ctx.from.first_name} بمبلغ ${order.rows[0].total_price} ل.س`, { order_id: orderId, status: 'pending' }, 'high');
    if (ADMIN_ID) {
      await bot.api.sendMessage(ADMIN_ID, `🛡 *طلب جديد للمراجعة*\n\nرقم الطلب: #${orderId}\nالزبون: ${dbUser.name || ctx.from.first_name}\nالمبلغ: ${order.rows[0].total_price} ل.س\n\n[اضغط لمراجعة الطلب](${MINI_APP_URL}/admin-dashboard.html)`, { parse_mode: 'Markdown' });
    }
    ctx.reply('✅ تم استلام لقطة الشاشة. سيقوم الأدمن بمراجعة طلبك قريباً.');
  } catch (error) {
    console.error('Photo error:', error);
    ctx.reply('❌ حدث خطأ. حاول مرة أخرى.');
  }
});

async function calculateDistance(originLat, originLng, destLat, destLng) {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${originLng},${originLat};${destLng},${destLat}?overview=false`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const data = await response.json();
    if (data.code !== 'Ok' || !data.routes?.[0]) return null;
    return data.routes[0].distance / 1000;
  } catch (error) {
    console.error('OSRM distance error:', error);
    return null;
  }
}

async function calculateETA(originLat, originLng, destLat, destLng) {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${originLng},${originLat};${destLng},${destLat}?overview=false`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const data = await response.json();
    if (data.code !== 'Ok' || !data.routes?.[0]) return { distance: null, duration: null };
    const route = data.routes[0];
    return { distance: route.distance / 1000, duration: Math.ceil(route.duration / 60) };
  } catch (error) {
    console.error('OSRM error:', error);
    return { distance: null, duration: null };
  }
}

// ========== PUBLIC ROUTES ==========
app.get('/api/categories', optionalAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM shop_categories');
    res.json(result.rows);
  } catch (error) {
    console.error('Categories error:', error);
    res.status(503).json({ error: 'قاعدة البيانات غير متاحة مؤقتاً' });
  }
});
app.get('/api/cities', optionalAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT * FROM cities WHERE is_active = true ORDER BY CASE WHEN name = 'درعا' THEN 0 ELSE 1 END, name`);
    res.json(result.rows);
  } catch (error) {
    console.error('Cities error:', error);
    res.status(503).json({ error: 'قاعدة البيانات غير متاحة مؤقتاً' });
  }
});
app.get('/api/zones', optionalAuth, async (req, res) => {
  try {
    const { city_id } = req.query;
    let query = 'SELECT * FROM delivery_zones WHERE is_active = true';
    const params = [];
    if (city_id) { query += ' AND city_id = $1'; params.push(city_id); }
    query += ' ORDER BY zone_name';
    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    console.error('Zones error:', error);
    res.status(503).json({ error: 'قاعدة البيانات غير متاحة مؤقتاً' });
  }
});
app.get('/api/shops', optionalAuth, async (req, res) => { try { const { city_id, category_id } = req.query; const page = Math.max(1, parseInt(req.query.page, 10) || 1); const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20)); const offset = (page-1)*limit; let query = `SELECT s.*, c.name as category_name, c.icon FROM shops s JOIN users u ON u.id=s.owner_id LEFT JOIN shop_categories c ON s.category_id=c.id WHERE s.is_open=true AND u.role='shop' AND u.is_approved=true`; const params = []; if (city_id) { query += ' AND s.city_id = $1'; params.push(city_id); } if (category_id) { query += ` AND s.category_id = $${params.length+1}`; params.push(category_id); } query += ` ORDER BY s.created_at DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`; params.push(limit, offset); const result = await pool.query(query, params); res.json(result.rows); } catch(error) { serverError(res, error); } });
app.get('/api/shops/:shopId/products', optionalAuth, async (req, res) => { try { const { shopId } = req.params; const result = await pool.query(`SELECT p.*, pc.name as category_name FROM products p JOIN shops s ON s.id=p.shop_id JOIN users u ON u.id=s.owner_id LEFT JOIN product_categories pc ON p.category_id=pc.id WHERE p.shop_id=$1 AND p.is_available=true AND u.role='shop' AND u.is_approved=true ORDER BY pc.display_order, p.name`,[shopId]); const categories = {}; result.rows.forEach(p => { const cat = p.category_name || 'أخرى'; if (!categories[cat]) categories[cat] = []; categories[cat].push(p); }); res.json({ categories }); } catch(error) { serverError(res, error); } });
app.get('/api/orders/:orderId/status', requireAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser || !(await canAccessOrder(dbUser.id, orderId))) return res.status(403).json({ error: 'Forbidden' });
    const order = await pool.query(
      `SELECT o.status, o.code_verified, u_rider.name as rider_name, u_rider.phone as rider_phone
       FROM orders o
       LEFT JOIN users u_rider ON o.rider_id = u_rider.id
       WHERE o.id = $1`,
      [orderId]
    );
    if (!order.rows[0]) return res.status(404).json({ error: 'Order not found' });
    res.json(order.rows[0]);
  } catch (error) {
    serverError(res, error);
  }
});
app.get('/api/orders/:orderId/location', requireAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser || !(await canAccessOrder(dbUser.id, orderId))) return res.status(403).json({ error: 'Forbidden' });
    const result = await pool.query(`SELECT latitude, longitude, updated_at FROM rider_locations WHERE order_id=$1 ORDER BY updated_at DESC LIMIT 1`, [orderId]);
    res.json(result.rows[0] || {});
  } catch(error) { serverError(res, error); }
});
app.get('/api/orders/:orderId/eta', requireAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser || !(await canAccessOrder(dbUser.id, orderId))) return res.status(403).json({ error: 'Forbidden' });
    const order = await pool.query(`SELECT o.delivery_latitude, o.delivery_longitude, o.rider_id FROM orders o WHERE o.id = $1 AND o.status = 'delivering'`, [orderId]);
    if (!order.rows[0] || !order.rows[0].rider_id) return res.json({ eta: null, message: 'الطلب غير متاح للتتبع حاليًا' });
    const rider = await pool.query(`SELECT current_lat, current_lng FROM rider_details WHERE user_id = $1`, [order.rows[0].rider_id]);
    if (!rider.rows[0]?.current_lat || !rider.rows[0]?.current_lng) return res.json({ eta: null, message: 'لم يقم السائق بمشاركة موقعه بعد' });
    const { delivery_latitude, delivery_longitude } = order.rows[0];
    if (!delivery_latitude || !delivery_longitude) return res.json({ eta: null, message: 'عنوان التسليم غير محدد بالإحداثيات' });
    const { distance, duration } = await calculateETA(rider.rows[0].current_lat, rider.rows[0].current_lng, delivery_latitude, delivery_longitude);
    res.json({ distance_km: distance, eta_minutes: duration });
  } catch (error) { serverError(res, error); }
});

app.post('/api/orders/:orderId/verify-code', requireAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: 'الكود مطلوب' });
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const order = await pool.query(`SELECT confirmation_code, status, customer_id FROM orders WHERE id = $1`, [orderId]);
    if (!order.rows[0]) return res.status(404).json({ error: 'الطلب غير موجود' });
    if (order.rows[0].customer_id !== dbUser.id) return res.status(403).json({ error: 'Forbidden' });
    if (order.rows[0].status !== 'delivering') return res.status(400).json({ error: 'الطلب ليس قيد التوصيل' });
    if (!(await checkOtpRateLimit(`code:${orderId}`))) return res.status(429).json({ error: 'محاولات كثيرة، حاول لاحقاً' });
    if (String(order.rows[0].confirmation_code) !== String(code)) return res.status(400).json({ error: 'الكود غير صحيح' });
    await pool.query(`UPDATE orders SET code_verified = true WHERE id = $1`, [orderId]);
    await clearOtpAttempts(`code:${orderId}`);
    await logOrderEvent(orderId, 'delivery_code_verified', dbUser.id);
    res.json({ valid: true });
  } catch (error) {
    serverError(res, error);
  }
});

app.get('/api/distance', optionalAuth, async (req, res) => {
  try {
    const { lat1, lng1, lat2, lng2 } = req.query;
    if (!lat1 || !lng1 || !lat2 || !lng2) return res.status(400).json({ error: 'Missing coordinates' });
    const distance = await calculateDistance(parseFloat(lat1), parseFloat(lng1), parseFloat(lat2), parseFloat(lng2));
    const eta = distance ? Math.ceil(distance * 3) : null;
    res.json({ distance_km: distance, eta_minutes: eta });
  } catch (error) { serverError(res, error); }
});

// ========== WEBHOOK ==========
app.post('/api/webhook', async (req, res) => {
  if (!TELEGRAM_WEBHOOK_SECRET) {
    console.error('Webhook rejected: TELEGRAM_WEBHOOK_SECRET is not configured');
    return res.status(503).send('Webhook not configured');
  }
  const receivedSecret = req.headers['x-telegram-bot-api-secret-token'];
  if (!safeEqual(receivedSecret, TELEGRAM_WEBHOOK_SECRET)) {
    return res.status(401).send('Unauthorized');
  }
  const updateId = req.body?.update_id;
  try {
    if (Number.isInteger(updateId)) {
      const inserted = await pool.query(
        'INSERT INTO telegram_updates (update_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING update_id',
        [updateId]
      );
      if (!inserted.rowCount) return res.status(200).send('OK');
    }
    try {
      await ensureBotInitialized();
      await bot.handleUpdate(req.body);
    } catch (updateError) {
      if (Number.isInteger(updateId)) {
        await pool.query('DELETE FROM telegram_updates WHERE update_id=$1', [updateId]).catch(() => {});
      }
      throw updateError;
    }
    res.status(200).send('OK');
  } catch(err) {
    console.error('Webhook error:', err);
    res.status(500).send('Error');
  }
});

app.get('/api/products/:productId', optionalAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM products WHERE id=$1 AND is_available=true', [req.params.productId]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(result.rows[0]);
  } catch (error) { serverError(res, error); }
});
app.get('/api/shops/:shopId/ratings', optionalAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT AVG(rating) as average, COUNT(*) as count FROM ratings WHERE to_user_id = (SELECT owner_id FROM shops WHERE id = $1)`, [req.params.shopId]);
    res.json({ average: parseFloat(result.rows[0].average) || 0, count: parseInt(result.rows[0].count) || 0 });
  } catch (error) { serverError(res, error); }
});

app.get('/api/cron/cleanup-stuck-orders', async (req, res) => {
  try {
    const auth = req.headers['authorization'];
    if (!CRON_SECRET || !safeEqual(auth, `Bearer ${CRON_SECRET}`)) return res.status(401).json({ error: 'Unauthorized' });
    const result = await pool.query(`SELECT count(*) FROM orders WHERE status = 'ready_for_pickup' AND created_at < NOW() - INTERVAL '30 minutes'`);
    await pool.query(`DELETE FROM telegram_updates WHERE received_at < NOW() - INTERVAL '7 days'`);
    await pool.query(`DELETE FROM otp_attempts WHERE window_start < NOW() - INTERVAL '1 day'`);
    await pool.query(`DELETE FROM order_requests WHERE created_at < NOW() - INTERVAL '7 days'`).catch(() => {});
    await pool.query(`DELETE FROM notification_events WHERE expires_at < NOW()`).catch(() => {});
    await pool.query(`DELETE FROM device_tokens WHERE last_seen_at < NOW() - INTERVAL '180 days'`).catch(() => {});
    const pushResult = await processNotificationQueue().catch(error => ({ error: error.message }));
    res.json({ success: true, updated: 0, awaiting_rider: Number(result.rows[0].count), push: pushResult });
  } catch (error) { serverError(res, error); }
});

app.get('/api/cron/process-notifications', async (req, res) => {
  try {
    const auth = req.headers['authorization'];
    if (!CRON_SECRET || !safeEqual(auth, `Bearer ${CRON_SECRET}`)) return res.status(401).json({ error: 'Unauthorized' });
    const result = await processNotificationQueue();
    res.json({ success: true, ...result });
  } catch (error) { serverError(res, error); }
});
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, db: 'up', time: new Date().toISOString() });
  } catch (error) {
    console.error('Database health check failed:', error.code);
    res.status(503).json({ ok: false, db: 'down' });
  }
});

// ========== MOBILE AUTH & GEO (PUBLIC) ==========
app.post('/api/mobile/auth/start', async (req, res) => {
  try {
    await ensureBotInitialized();
    const rawToken = randomBytes(24).toString('hex');
    const tokenHash = hashSessionToken(rawToken);
    const expiresIn = 600;
    const deviceName = typeof req.body?.device_name === 'string' ? req.body.device_name.trim().slice(0, 100) : null;
    await pool.query(`DELETE FROM mobile_login_requests WHERE expires_at < now() - interval '1 day'`).catch(() => {});
    await pool.query(
      `INSERT INTO mobile_login_requests (token_hash, status, device_name, expires_at) VALUES ($1,'pending',$2, now() + interval '10 minutes')`,
      [tokenHash, deviceName]
    );
    const username = process.env.BOT_USERNAME || bot.botInfo?.username;
    if (!username) return res.status(503).json({ error: 'تعذر تحديد اسم البوت' });
    res.json({
      status: 'pending',
      token: rawToken,
      deep_link: `https://t.me/${username}?start=login_${rawToken}`,
      expires_in: expiresIn
    });
  } catch (error) { serverError(res, error); }
});
app.get('/api/mobile/auth/poll', async (req, res) => {
  const rawToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (!rawToken) return res.status(400).json({ error: 'الرمز مطلوب' });
  const tokenHash = hashSessionToken(rawToken);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const requestRes = await client.query('SELECT * FROM mobile_login_requests WHERE token_hash=$1 FOR UPDATE', [tokenHash]);
    const loginRequest = requestRes.rows[0];
    if (!loginRequest) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'طلب الدخول غير موجود' }); }
    if (loginRequest.status === 'pending' && new Date(loginRequest.expires_at).getTime() <= Date.now()) {
      await client.query(`UPDATE mobile_login_requests SET status='expired' WHERE token_hash=$1`, [tokenHash]);
      await client.query('COMMIT');
      return res.json({ status: 'expired' });
    }
    if (loginRequest.status === 'pending') {
      await client.query('COMMIT');
      return res.json({ status: 'pending' });
    }
    if (loginRequest.status === 'expired') {
      await client.query('COMMIT');
      return res.json({ status: 'expired' });
    }
    if (loginRequest.status === 'consumed') {
      await client.query('COMMIT');
      return res.status(409).json({ error: 'تم استخدام رمز الدخول مسبقاً' });
    }
    if (loginRequest.status !== 'confirmed' || !loginRequest.user_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'حالة الدخول غير صالحة' });
    }
    const sessionToken = randomBytes(32).toString('hex');
    const sessionHash = hashSessionToken(sessionToken);
    const expiresDays = 30;
    await client.query(
      `INSERT INTO mobile_sessions (user_id, token_hash, device_name, expires_at)
       VALUES ($1,$2,$3, now() + interval '30 days')`,
      [loginRequest.user_id, sessionHash, loginRequest.device_name || null]
    );
    await client.query(`UPDATE mobile_login_requests SET status='consumed', consumed_at=now() WHERE token_hash=$1`, [tokenHash]);
    const userRes = await client.query('SELECT id, telegram_id, role, name, phone, is_approved FROM users WHERE id=$1', [loginRequest.user_id]);
    await client.query('COMMIT');
    res.json({
      status: 'confirmed',
      token: sessionToken,
      expires_in: expiresDays * 24 * 3600,
      user: userRes.rows[0]
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    serverError(res, error);
  } finally { client.release(); }
});
app.get('/api/geo/forward', optionalAuth, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (query.length < 3) return res.status(400).json({ error: 'أدخل عنواناً أوضح (3 أحرف على الأقل)' });
  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', '1');
    url.searchParams.set('accept-language', 'ar');
    url.searchParams.set('q', query);
    const response = await fetch(url, { headers: { 'User-Agent': 'ShahinDelivery/1.0' }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) return res.status(502).json({ error: 'تعذر الاتصال بخدمة العناوين' });
    const results = await response.json();
    if (!Array.isArray(results) || !results[0]) return res.status(404).json({ error: 'لم يتم العثور على العنوان' });
    const item = results[0];
    const addr = item.address || {};
    res.json({
      latitude: Number(item.lat),
      longitude: Number(item.lon),
      display_name: item.display_name,
      city: addr.city || addr.town || addr.village || addr.state || null
    });
  } catch (error) {
    console.error('Geocode error:', error.message);
    res.status(503).json({ error: 'تعذر تحديد العنوان حالياً' });
  }
});

// ========== PROTECTED ROUTES ==========
app.use('/api', requireAuth);

function requireRole(role) {
  return async (req, res, next) => {
    try {
      const user = await getDbUser(req.tgUser.id);
      if (!canUseRole(user, role)) return res.status(403).json({ error: 'الحساب غير مخول أو بانتظار الموافقة' });
      req.dbUser = user;
      next();
    } catch (error) { res.status(503).json({ error: 'تعذر التحقق من الحساب' }); }
  };
}
app.use('/api/admin', requireRole('admin'));
app.use('/api/shop', requireRole('shop'));
app.use('/api/rider', requireRole('rider'));

async function getPricing() {
  const result = await pool.query('SELECT * FROM pricing_settings WHERE id=1');
  const row = result.rows[0];
  if (!row) {
    return {
      price_per_km: PRICE_PER_KM,
      minimum_delivery_fee: 3000,
      shop_commission_rate: 0,
      rider_commission_rate: 0,
      max_shop_commission: null,
      min_rider_fee: 0
    };
  }
  return {
    price_per_km: Number(row.price_per_km),
    minimum_delivery_fee: Number(row.minimum_delivery_fee),
    shop_commission_rate: Number(row.shop_commission_rate ?? 0),
    rider_commission_rate: Number(row.rider_commission_rate ?? 0),
    max_shop_commission: row.max_shop_commission === null || row.max_shop_commission === undefined ? null : Number(row.max_shop_commission),
    min_rider_fee: Number(row.min_rider_fee ?? 0)
  };
}
app.get('/api/admin/pricing', async (req, res) => {
  try { res.json(await getPricing()); }
  catch (error) { res.status(503).json({ error: 'تعذر تحميل التسعير' }); }
});
app.put('/api/admin/pricing', async (req, res) => {
  let pricing;
  try { pricing = validatePricing(req.body); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  try {
    await pool.query(`INSERT INTO pricing_settings
      (id,price_per_km,minimum_delivery_fee,platform_fee,shop_commission_rate,rider_commission_rate,max_shop_commission,min_rider_fee,updated_by)
      VALUES (1,$1,$2,0,$3,$4,$5,$6,$7)
      ON CONFLICT (id) DO UPDATE SET
        price_per_km=$1, minimum_delivery_fee=$2, platform_fee=0,
        shop_commission_rate=$3, rider_commission_rate=$4,
        max_shop_commission=$5, min_rider_fee=$6,
        updated_by=$7, updated_at=now()`,
      [pricing.price_per_km, pricing.minimum_delivery_fee, pricing.shop_commission_rate, pricing.rider_commission_rate, pricing.max_shop_commission, pricing.min_rider_fee, req.dbUser.id]);
    res.json({ success: true });
  } catch (error) { res.status(503).json({ error: 'تعذر حفظ التسعير' }); }
});

app.post('/api/mobile/auth/logout', async (req, res) => {
  try {
    if (req.mobileSession?.tokenHash) {
      await pool.query('UPDATE mobile_sessions SET revoked_at=now() WHERE token_hash=$1', [req.mobileSession.tokenHash]);
    }
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.get('/api/me', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const isAdmin = ADMIN_ID && String(tgUser.id) === String(ADMIN_ID);
    const result = await pool.query(
      `INSERT INTO users (telegram_id, name, role, is_approved)
       VALUES ($1, $2, $3, true)
       ON CONFLICT(telegram_id) DO UPDATE SET
         name = COALESCE(NULLIF(users.name, ''), EXCLUDED.name),
         role = CASE WHEN EXCLUDED.role = 'admin' THEN 'admin' ELSE users.role END,
         is_approved = CASE WHEN EXCLUDED.role = 'admin' THEN true ELSE users.is_approved END
       RETURNING *`,
      [tgUser.id.toString(), tgUser.first_name || 'User', isAdmin ? 'admin' : 'customer']
    );
    res.json(result.rows[0] || { role: 'customer' });
  } catch(error) { serverError(res, error); }
});
app.put('/api/me/update', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const { name, phone } = req.body;
    await pool.query(`UPDATE users SET name=$1, phone=$2 WHERE telegram_id=$3`, [name, phone, tgUser.id.toString()]);
    res.json({ success: true });
  } catch(error) { serverError(res, error); }
});
app.get('/api/notifications', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const items = await pool.query(
      `SELECT id, kind, title, body, data, priority, created_at, read_at
       FROM notification_events
       WHERE user_id=$1 AND expires_at > now()
       ORDER BY created_at DESC, id DESC LIMIT $2`,
      [dbUser.id, limit]
    );
    const unread = await pool.query(
      `SELECT count(*)::int AS count FROM notification_events WHERE user_id=$1 AND read_at IS NULL AND expires_at > now()`,
      [dbUser.id]
    );
    res.json({ items: items.rows, unread: unread.rows[0].count });
  } catch (error) { serverError(res, error); }
});
app.post('/api/notifications/mark-read', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const id = req.body?.id ? parseInt(req.body.id, 10) : null;
    if (id) await pool.query('UPDATE notification_events SET read_at=now() WHERE id=$1 AND user_id=$2 AND read_at IS NULL', [id, dbUser.id]);
    else await pool.query('UPDATE notification_events SET read_at=now() WHERE user_id=$1 AND read_at IS NULL', [dbUser.id]);
    const unread = await pool.query(`SELECT count(*)::int AS count FROM notification_events WHERE user_id=$1 AND read_at IS NULL AND expires_at > now()`, [dbUser.id]);
    res.json({ success: true, unread: unread.rows[0].count });
  } catch (error) { serverError(res, error); }
});
app.post('/api/notifications/clear', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    await pool.query('DELETE FROM notification_events WHERE user_id=$1 AND read_at IS NOT NULL', [dbUser.id]);
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.get('/api/notifications/preferences', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const result = await pool.query(
      `INSERT INTO notification_preferences (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO UPDATE SET updated_at=notification_preferences.updated_at
       RETURNING enabled, order_updates, payment_updates, support_updates,
                 quiet_hours_enabled, quiet_start, quiet_end, timezone_offset_minutes`,
      [dbUser.id]
    );
    res.json(result.rows[0]);
  } catch (error) { serverError(res, error); }
});
app.put('/api/notifications/preferences', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const b = req.body || {};
    const bool = value => value === true;
    const quietStart = Number.isInteger(Number(b.quiet_start)) ? Math.min(23, Math.max(0, Number(b.quiet_start))) : 22;
    const quietEnd = Number.isInteger(Number(b.quiet_end)) ? Math.min(23, Math.max(0, Number(b.quiet_end))) : 8;
    const tz = Number.isInteger(Number(b.timezone_offset_minutes)) ? Math.min(840, Math.max(-840, Number(b.timezone_offset_minutes))) : 0;
    const result = await pool.query(
      `INSERT INTO notification_preferences
        (user_id, enabled, order_updates, payment_updates, support_updates, quiet_hours_enabled, quiet_start, quiet_end, timezone_offset_minutes, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
       ON CONFLICT (user_id) DO UPDATE SET
         enabled=$2, order_updates=$3, payment_updates=$4, support_updates=$5,
         quiet_hours_enabled=$6, quiet_start=$7, quiet_end=$8, timezone_offset_minutes=$9, updated_at=now()
       RETURNING enabled, order_updates, payment_updates, support_updates,
                 quiet_hours_enabled, quiet_start, quiet_end, timezone_offset_minutes`,
      [dbUser.id, bool(b.enabled), bool(b.order_updates), bool(b.payment_updates), bool(b.support_updates), bool(b.quiet_hours_enabled), quietStart, quietEnd, tz]
    );
    res.json(result.rows[0]);
  } catch (error) { serverError(res, error); }
});
app.post('/api/notifications/device-token', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const platform = ['android', 'ios', 'web'].includes(req.body?.platform) ? req.body.platform : 'android';
    if (token.length < 20 || token.length > 4096) return res.status(400).json({ error: 'رمز الجهاز غير صالح' });
    await pool.query(
      `INSERT INTO device_tokens (user_id, token, platform) VALUES ($1,$2,$3)
       ON CONFLICT (token) DO UPDATE SET user_id=$1, platform=$3, updated_at=now(), last_seen_at=now()`,
      [dbUser.id, token, platform]
    );
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.delete('/api/notifications/device-token', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : (typeof req.query.token === 'string' ? req.query.token.trim() : '');
    if (token) await pool.query('DELETE FROM device_tokens WHERE user_id=$1 AND token=$2', [dbUser.id, token]);
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.post('/api/register/shop', async (req, res) => {
  const client = await pool.connect();
  try {
    const tgUser = req.tgUser;
    const { name, shop_name, category_id, phone, address, city_id, latitude, longitude } = req.body;
    if (!shop_name || !shop_name.trim()) return res.status(400).json({ error: 'اسم المتجر مطلوب' });
    const parseCoord = value => {
      if (value === '' || value === null || value === undefined) return null;
      const num = Number(value);
      return Number.isFinite(num) ? num : NaN;
    };
    const shopLat = parseCoord(latitude);
    const shopLng = parseCoord(longitude);
    if (Number.isNaN(shopLat) || Number.isNaN(shopLng) || (shopLat !== null && Math.abs(shopLat) > 90) || (shopLng !== null && Math.abs(shopLng) > 180)) {
      return res.status(400).json({ error: 'إحداثيات الموقع غير صالحة' });
    }
    await client.query('BEGIN');
    const existingUser = (await client.query('SELECT * FROM users WHERE telegram_id=$1', [tgUser.id.toString()])).rows[0];
    if (existingUser && !['customer', 'shop'].includes(existingUser.role)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'تغيير الدور يتطلب مراجعة الإدارة' });
    }
    const userRes = await client.query(
      `INSERT INTO users (telegram_id, name, phone, role, is_approved) VALUES ($1,$2,$3,'shop',false)
       ON CONFLICT(telegram_id) DO UPDATE SET
         name=EXCLUDED.name, phone=EXCLUDED.phone,
         is_approved = CASE WHEN users.role = 'shop' THEN users.is_approved ELSE false END,
         role='shop'
       RETURNING id`,
      [tgUser.id.toString(), name, phone]
    );
    await client.query(
      `INSERT INTO shops (owner_id, shop_name, category_id, phone, address, city_id, latitude, longitude)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(owner_id) DO UPDATE SET
         shop_name=EXCLUDED.shop_name, category_id=EXCLUDED.category_id, phone=EXCLUDED.phone,
         address=EXCLUDED.address, city_id=EXCLUDED.city_id,
         latitude=COALESCE(EXCLUDED.latitude, shops.latitude),
         longitude=COALESCE(EXCLUDED.longitude, shops.longitude)`,
      [userRes.rows[0].id, shop_name.trim(), category_id || null, phone, address, city_id || null, shopLat, shopLng]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true });
  } catch(error) {
    await client.query('ROLLBACK').catch(() => {});
    serverError(res, error);
  } finally { client.release(); }
});
app.post('/api/register/rider', async (req, res) => {
  const client = await pool.connect();
  try {
    const tgUser = req.tgUser;
    const { name, phone, vehicle_type, vehicle_number } = req.body;
    await client.query('BEGIN');
    const existingUser = (await client.query('SELECT * FROM users WHERE telegram_id=$1', [tgUser.id.toString()])).rows[0];
    if (existingUser && !['customer', 'rider'].includes(existingUser.role)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'تغيير الدور يتطلب مراجعة الإدارة' });
    }
    const userRes = await client.query(
      `INSERT INTO users (telegram_id, name, phone, role, is_approved) VALUES ($1,$2,$3,'rider',false)
       ON CONFLICT(telegram_id) DO UPDATE SET
         name=EXCLUDED.name, phone=EXCLUDED.phone,
         is_approved = CASE WHEN users.role = 'rider' THEN users.is_approved ELSE false END,
         role='rider'
       RETURNING id`,
      [tgUser.id.toString(), name, phone]
    );
    await client.query(
      `INSERT INTO rider_details (user_id, vehicle_type, vehicle_number) VALUES ($1,$2,$3)
       ON CONFLICT(user_id) DO UPDATE SET
         vehicle_type=EXCLUDED.vehicle_type,
         vehicle_number=COALESCE(EXCLUDED.vehicle_number, rider_details.vehicle_number)`,
      [userRes.rows[0].id, vehicle_type || 'دراجة', (typeof vehicle_number === 'string' ? vehicle_number.trim().slice(0, 30) : null) || null]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true });
  } catch(error) {
    await client.query('ROLLBACK').catch(() => {});
    serverError(res, error);
  } finally { client.release(); }
});
app.post('/api/orders/quote', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const { shop_id, items, delivery_latitude, delivery_longitude } = req.body;
    if (!shop_id || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'الطلب غير مكتمل' });
    }
    const normalizedItems = [];
    for (const item of items) {
      const qty = Number(item?.quantity);
      if (!item || !Number.isInteger(Number(item.id)) || !Number.isInteger(qty) || qty < 1 || qty > 100) {
        return res.status(400).json({ error: 'كمية أو منتج غير صالح' });
      }
      normalizedItems.push({ id: Number(item.id), quantity: qty });
    }
    const shopQuery = await pool.query(`SELECT s.latitude, s.longitude, s.is_open FROM shops s JOIN users u ON u.id=s.owner_id WHERE s.id=$1 AND u.role='shop' AND u.is_approved=true`, [shop_id]);
    if (!shopQuery.rows[0] || !shopQuery.rows[0].is_open) return res.status(400).json({ error: 'المتجر غير متاح حالياً' });
    if (!shopQuery.rows[0].latitude || !shopQuery.rows[0].longitude) return res.status(400).json({ error: 'موقع المتجر غير محدد' });
    const destLat = Number(delivery_latitude), destLng = Number(delivery_longitude);
    if (!Number.isFinite(destLat) || !Number.isFinite(destLng) || Math.abs(destLat) > 90 || Math.abs(destLng) > 180) {
      return res.status(400).json({ error: 'يرجى تحديد موقع التسليم بإحداثيات صالحة' });
    }
    const distanceKm = await calculateDistance(shopQuery.rows[0].latitude, shopQuery.rows[0].longitude, destLat, destLng);
    if (distanceKm === null) return res.status(500).json({ error: 'تعذر حساب المسافة' });
    if (distanceKm > 300) return res.status(400).json({ error: 'موقع التسليم بعيد جداً عن المتجر' });
    const pricing = await getPricing();
    let deliveryFee;
    try { deliveryFee = quoteDelivery(distanceKm, pricing); }
    catch { return res.status(409).json({ error: 'يلزم ضبط تسعير التوصيل من لوحة الإدارة' }); }
    const productIds = normalizedItems.map(i => i.id);
    const productsResult = await pool.query(`SELECT id, name, price FROM products WHERE id = ANY($1::int[]) AND shop_id=$2 AND is_available=true`, [productIds, shop_id]);
    const productsMap = new Map(productsResult.rows.map(p => [p.id, p]));
    if (productsMap.size !== new Set(productIds).size) return res.status(400).json({ error: 'أحد المنتجات غير متاح' });
    const subtotal = normalizedItems.reduce((sum, item) => {
      const product = productsMap.get(item.id);
      return sum + Number(product.price) * item.quantity;
    }, 0);
    const roundedSubtotal = Math.round(subtotal * 100) / 100;
    res.json({
      shop_id: Number(shop_id),
      subtotal: roundedSubtotal,
      distance_km: Math.round(distanceKm * 100) / 100,
      delivery_fee: deliveryFee,
      eta_minutes: Math.max(1, Math.ceil(distanceKm * 3)),
      total: Math.round((roundedSubtotal + deliveryFee) * 100) / 100
    });
  } catch (error) { console.error('/api/orders/quote error:', error); serverError(res, error); }
});
app.post('/api/orders', async (req, res) => {
  let client;
  try {
    const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const { shop_id, items, zone_id, address, city_name, delivery_latitude, delivery_longitude } = req.body;

    if (!shop_id || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'الطلب غير مكتمل' });
    }
    for (const item of items) {
      const qty = Number(item?.quantity);
      if (!item || !Number.isInteger(Number(item.id)) || !Number.isInteger(qty) || qty < 1 || qty > 100) {
        return res.status(400).json({ error: 'كمية أو منتج غير صالح' });
      }
      item.quantity = qty;
      item.id = Number(item.id);
    }

    const rawIdempotencyKey = req.headers['idempotency-key'];
    const idempotencyKey = typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.trim()
      ? rawIdempotencyKey.trim().slice(0, 120) : null;
    const paymentInfo = (SHAM_CASH_NAME && SHAM_CASH_WALLET) ? {
      name: SHAM_CASH_NAME,
      wallet: SHAM_CASH_WALLET,
      instructions: 'يرجى تحويل المبلغ إلى محفظة شام كاش أعلاه، ثم إرسال لقطة شاشة الإشعار في البوت.'
    } : null;

    if (idempotencyKey) {
      const existing = await pool.query(
        `SELECT o.id, o.total_price FROM order_requests r JOIN orders o ON o.id=r.order_id
         WHERE r.user_id=$1 AND r.request_key=$2`,
        [dbUser.id, idempotencyKey]
      );
      if (existing.rows[0]) {
        return res.status(200).json({ order_id: existing.rows[0].id, total: Number(existing.rows[0].total_price), payment: paymentInfo, idempotent: true });
      }
    }

    const shopQuery = await pool.query(`SELECT s.latitude, s.longitude, s.is_open FROM shops s JOIN users u ON u.id=s.owner_id WHERE s.id=$1 AND u.role='shop' AND u.is_approved=true`, [shop_id]);
    if (!shopQuery.rows[0] || !shopQuery.rows[0].is_open) {
      return res.status(400).json({ error: 'المتجر غير متاح حالياً' });
    }
    if (!shopQuery.rows[0].latitude || !shopQuery.rows[0].longitude) {
      return res.status(400).json({ error: 'موقع المتجر غير محدد' });
    }
    const { latitude: shopLat, longitude: shopLng } = shopQuery.rows[0];

    const destLat = Number(delivery_latitude);
    const destLng = Number(delivery_longitude);
    if (!Number.isFinite(destLat) || !Number.isFinite(destLng) || Math.abs(destLat) > 90 || Math.abs(destLng) > 180) {
      return res.status(400).json({ error: 'يرجى تحديد موقع التسليم بإحداثيات صالحة' });
    }

    const distanceKm = await calculateDistance(shopLat, shopLng, destLat, destLng);
    if (distanceKm === null) return res.status(500).json({ error: 'تعذر حساب المسافة' });
    if (distanceKm > 300) return res.status(400).json({ error: 'موقع التسليم بعيد جداً عن المتجر' });

    const pricing = await getPricing();
    let calculatedDeliveryFee;
    try { calculatedDeliveryFee = quoteDelivery(distanceKm, pricing); }
    catch { return res.status(409).json({ error: 'يلزم ضبط تسعير التوصيل من لوحة الإدارة قبل إنشاء الطلب' }); }

    const validZoneId = (zone_id && !isNaN(parseInt(zone_id))) ? parseInt(zone_id) : null;

    const productIds = items.map(i => i.id);
    const productsResult = await pool.query(`SELECT id, name, price FROM products WHERE id = ANY($1::int[]) AND shop_id=$2 AND is_available=true`,[productIds, shop_id]);
    const productsMap = new Map(productsResult.rows.map(p=>[p.id, p]));
    if (productsMap.size !== new Set(productIds).size) return res.status(400).json({ error: 'أحد المنتجات غير متاح' });
    const frozenItems = items.map(item => { const p = productsMap.get(item.id); if (!p) throw new Error(`المنتج ${item.id} غير موجود`); return { id: p.id, name: p.name, price: Number(p.price), quantity: item.quantity }; });
    const subtotal = frozenItems.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const total = subtotal + calculatedDeliveryFee;
    let charges;
    try { charges = calculateCharges(subtotal, calculatedDeliveryFee, pricing); }
    catch (error) { return res.status(409).json({ error: error.message }); }

    client = await pool.connect();
    await client.query('BEGIN');
    if (idempotencyKey) {
      const claimed = await client.query(
        `INSERT INTO order_requests (user_id, request_key) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING request_key`,
        [dbUser.id, idempotencyKey]
      );
      if (!claimed.rowCount) {
        const existing = await client.query(
          `SELECT o.id, o.total_price FROM order_requests r JOIN orders o ON o.id=r.order_id
           WHERE r.user_id=$1 AND r.request_key=$2`,
          [dbUser.id, idempotencyKey]
        );
        await client.query('ROLLBACK');
        if (existing.rows[0]) {
          return res.status(200).json({ order_id: existing.rows[0].id, total: Number(existing.rows[0].total_price), payment: paymentInfo, idempotent: true });
        }
        return res.status(409).json({ error: 'الطلب قيد الإنشاء، حاول مرة أخرى بعد لحظات' });
      }
    }

    let validCityId = null;
    if (city_name && String(city_name).trim() !== '' && city_name !== 'غير معروفة') {
      const cityName = String(city_name).trim();
      let cityQuery = await client.query('SELECT id FROM cities WHERE name = $1', [cityName]);
      if (!cityQuery.rows[0]) {
        cityQuery = await client.query('INSERT INTO cities (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id', [cityName]);
      }
      if (cityQuery.rows[0]) validCityId = cityQuery.rows[0].id;
      else validCityId = (await client.query('SELECT id FROM cities WHERE name = $1', [cityName])).rows[0]?.id || null;
    }

    const orderResult = await client.query(
      `INSERT INTO orders (customer_id, shop_id, zone_id, items, subtotal, delivery_fee, total_price, address, city_id, delivery_latitude, delivery_longitude, status,
        quoted_platform_fee, quoted_shop_commission, quoted_rider_commission,
        quoted_shop_commission_rate, quoted_rider_commission_rate, quoted_max_shop_commission, quoted_min_rider_fee)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'verifying',$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [dbUser.id, shop_id, validZoneId, JSON.stringify(frozenItems), subtotal, calculatedDeliveryFee, total, address, validCityId, destLat, destLng,
        charges.platformCommission, charges.shopCommission, charges.riderCommission,
        pricing.shop_commission_rate, pricing.rider_commission_rate, pricing.max_shop_commission, pricing.min_rider_fee]
    );
    const orderId = orderResult.rows[0].id;
    await client.query(`UPDATE users SET pending_payment_order_id=$1 WHERE id=$2`, [orderId, dbUser.id]);
    await client.query(
      'INSERT INTO order_events (order_id, event, actor_id, details) VALUES ($1,$2,$3,$4)',
      [orderId, 'created', dbUser.id, JSON.stringify({
        subtotal, delivery_fee: calculatedDeliveryFee, total,
        commission: charges.platformCommission,
        shop_commission: charges.shopCommission,
        rider_commission: charges.riderCommission
      })]
    );
    if (idempotencyKey) {
      await client.query('UPDATE order_requests SET order_id=$1 WHERE user_id=$2 AND request_key=$3', [orderId, dbUser.id, idempotencyKey]);
    }
    await client.query('COMMIT');
    client.release(); client = null;

    if (dbUser.chat_id) await bot.api.sendMessage(dbUser.chat_id, `📸 *تم إنشاء الطلب #${orderId}*\n\nالمبلغ الإجمالي: ${total} ل.س (توصيل: ${calculatedDeliveryFee} ل.س)\n\nالرجاء إرسال لقطة شاشة عملية الدفع الآن (كصورة) لتأكيد الطلب.`, { parse_mode: 'Markdown' }).catch(e => console.error('Order notify error:', e));

    res.status(201).json({ order_id: orderId, total, payment: paymentInfo });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('/api/orders error:', error); serverError(res, error);
  } finally {
    if (client) client.release();
  }
});
app.post('/api/orders/:orderId/receipt', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const rawImage = typeof req.body?.image === 'string' ? req.body.image.trim() : '';
    if (!rawImage) return res.status(400).json({ error: 'صورة الإيصال مطلوبة' });
    let mime = 'image/jpeg';
    let base64 = rawImage;
    const dataUrl = rawImage.match(/^data:(image\/(?:png|jpe?g|webp));base64,(.+)$/i);
    if (dataUrl) { mime = dataUrl[1].toLowerCase(); base64 = dataUrl[2]; }
    base64 = base64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return res.status(400).json({ error: 'صيغة الصورة غير صالحة' });
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length || buffer.length > 3.5 * 1024 * 1024) return res.status(400).json({ error: 'حجم الصورة يجب ألا يتجاوز 3.5MB' });
    const isJpeg = buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47;
    const isWebp = buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!isJpeg && !isPng && !isWebp) return res.status(400).json({ error: 'الملف ليس صورة صالحة' });
    if (isPng) mime = 'image/png'; else if (isWebp) mime = 'image/webp'; else mime = 'image/jpeg';
    const orderId = req.params.orderId;
    const updated = await pool.query(
      `UPDATE orders SET screenshot_data=$1, screenshot_mime=$2, screenshot_file_id=NULL, status='pending'
       WHERE id=$3 AND customer_id=$4 AND status='verifying' RETURNING id, total_price`,
      [buffer.toString('base64'), mime, orderId, dbUser.id]
    );
    if (!updated.rowCount) return res.status(409).json({ error: 'الطلب ليس بانتظار الدفع أو تمت معالجته' });
    await pool.query('UPDATE users SET pending_payment_order_id=NULL WHERE id=$1 AND pending_payment_order_id=$2', [dbUser.id, orderId]);
    await logOrderEvent(orderId, 'payment_submitted', dbUser.id, { source: 'android' });
    await createAdminNotifications('payment_review', 'طلب جديد للمراجعة', `طلب #${orderId} من ${dbUser.name || 'عميل'} بمبلغ ${updated.rows[0].total_price} ل.س`, { order_id: orderId, status: 'pending' }, 'high');
    if (ADMIN_ID) {
      await bot.api.sendMessage(ADMIN_ID, `🛡 *طلب جديد للمراجعة*\n\nرقم الطلب: #${orderId}\nالزبون: ${escapeMarkdown(dbUser.name || 'عميل')}\nالمبلغ: ${escapeMarkdown(updated.rows[0].total_price)} ل.س\n\nتم إرسال الإيصال من تطبيق Android.`, { parse_mode: 'Markdown' }).catch(() => {});
    }
    res.json({ success: true });
  } catch (error) { console.error('/api/orders/:orderId/receipt error:', error); serverError(res, error); }
});
app.get('/api/me/orders', async (req, res) => {
  try {
    const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const orders = await pool.query(
      `SELECT o.id, o.customer_id, o.shop_id, o.zone_id, o.rider_id, o.status, o.items, o.subtotal,
              o.delivery_fee, o.total_price, o.address, o.city_id, o.delivery_latitude, o.delivery_longitude,
              o.code_verified, o.pickup_verified, o.created_at, s.shop_name
       FROM orders o JOIN shops s ON o.shop_id=s.id
       WHERE o.customer_id=$1 ORDER BY o.created_at DESC`,
      [dbUser.id]
    );
    res.json(orders.rows);
  } catch(error) { serverError(res, error); }
});
app.get('/api/shop/orders', async (req, res) => {
  try {
    const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'shop' || !dbUser?.is_approved) return res.status(403).json({ error: 'Forbidden' });
    const shop = await pool.query('SELECT id FROM shops WHERE owner_id=$1',[dbUser.id]);
    if (!shop.rows[0]) return res.json([]);
    const shopId = shop.rows[0].id;
    const { archived } = req.query;
    let statusCondition = archived === 'true'
      ? `o.status IN ('completed', 'rejected', 'refunded')`
      : `o.status IN ('paid', 'preparing', 'ready_for_pickup', 'delivering')`;
    const orders = await pool.query(
      `SELECT o.id, o.customer_id, o.shop_id, o.zone_id, o.rider_id, o.status, o.items, o.subtotal,
              o.delivery_fee, o.total_price, o.shop_net, o.platform_commission, o.quoted_shop_commission,
              o.quoted_rider_commission, o.address, o.city_id, o.delivery_latitude, o.delivery_longitude,
              o.code_verified, o.pickup_verified, o.cancel_reason, o.rider_accepted_at, o.created_at,
              u_customer.name as customer_name, u_customer.phone as customer_phone, u_rider.name as rider_name, u_rider.phone as rider_phone
       FROM orders o
       JOIN users u_customer ON o.customer_id = u_customer.id
       LEFT JOIN users u_rider ON o.rider_id = u_rider.id
       WHERE o.shop_id = $1 AND ${statusCondition}
       ORDER BY o.created_at DESC`,
      [shopId]
    );
    res.json(orders.rows);
  } catch(error) { serverError(res, error); }
});

// مسار التحقق من كود استلام المتجر (مع إشعار للسائق)
app.post('/api/shop/orders/:orderId/verify-pickup', requireAuth, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' });
    
    const { orderId } = req.params;
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: 'الكود مطلوب' });
    if (!(await checkOtpRateLimit(`pickup:${orderId}`))) return res.status(429).json({ error: 'محاولات كثيرة، حاول لاحقاً' });
    
    const shopCheck = await pool.query(
      `SELECT o.id FROM orders o 
       JOIN shops s ON o.shop_id = s.id 
       WHERE o.id = $1 AND s.owner_id = $2`,
      [orderId, dbUser.id]
    );
    if (!shopCheck.rows[0]) return res.status(403).json({ error: 'الطلب لا يخص متجرك' });
    
    const order = await pool.query(
      `SELECT pickup_code, pickup_verified, status, rider_id FROM orders WHERE id = $1`,
      [orderId]
    );
    const o = order.rows[0];
    if (!o) return res.status(404).json({ error: 'الطلب غير موجود' });
    if (o.status !== 'delivering') {
      return res.status(400).json({ error: 'الطلب ليس قيد التوصيل' });
    }
    if (o.pickup_verified) {
      return res.status(400).json({ error: 'تم التحقق من الكود مسبقاً' });
    }
    if (o.pickup_code !== code) {
      return res.status(400).json({ error: 'الكود غير صحيح' });
    }
    
    await pool.query(`UPDATE orders SET pickup_verified = true WHERE id = $1`, [orderId]);
    await clearOtpAttempts(`pickup:${orderId}`);
    await logOrderEvent(orderId, 'pickup_verified', dbUser.id);
    
    // إشعار السائق بأنه تم تأكيد الاستلام
    if (o.rider_id) {
      const rider = await pool.query('SELECT chat_id FROM users WHERE id = $1', [o.rider_id]);
      if (rider.rows[0]?.chat_id) {
        await bot.api.sendMessage(
          rider.rows[0].chat_id,
          `✅ *تم تأكيد استلامك للطلب #${orderId}*\n\n` +
          `تم تأكيد الكود من قبل المتجر. يمكنك الآن التوجه إلى العميل.`,
          { parse_mode: 'Markdown' }
        );
      }
    }
    
    res.json({ success: true });
  } catch (error) {
    serverError(res, error);
  }
});

app.post('/api/shop/orders/:orderId/status', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'shop' || !dbUser?.is_approved) return res.status(403).json({ error: 'Forbidden' });
    const { status } = req.body;
    const { orderId } = req.params;
    if (!['preparing', 'ready_for_pickup'].includes(status)) {
      return res.status(400).json({ error: 'حالة الطلب غير صالحة' });
    }

    const allowedFrom = status === 'preparing' ? ['paid', 'preparing'] : ['paid', 'preparing', 'ready_for_pickup'];
    const result = await pool.query(
      `UPDATE orders SET status=$1
       WHERE id=$2 AND shop_id=(SELECT id FROM shops WHERE owner_id=$3) AND status = ANY($4::text[])`,
      [status, orderId, dbUser.id, allowedFrom]
    );
    if (result.rowCount === 0) return res.status(409).json({ error: 'لا يمكن تحديث الطلب في حالته الحالية' });
    await logOrderEvent(orderId, 'shop_status_updated', dbUser.id, { status });

    if (status === 'ready_for_pickup') {
      await notifyRiders(orderId);
    }
    await notifyCustomer(orderId, status);
    res.json({ success: true });
  } catch (error) {
    serverError(res, error);
  }
});

// ========== PRODUCT CATEGORIES ==========
app.get('/api/shop/product-categories', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' });
    const shop = await pool.query('SELECT id FROM shops WHERE owner_id=$1', [dbUser.id]);
    if (!shop.rows[0]) return res.json([]);
    const categories = await pool.query(`SELECT * FROM product_categories WHERE shop_id=$1 ORDER BY display_order, name`, [shop.rows[0].id]);
    res.json(categories.rows);
  } catch (error) { serverError(res, error); }
});
app.post('/api/shop/product-categories', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' }); const { name, display_order } = req.body; if (!name || !name.trim()) return res.status(400).json({ error: 'اسم التصنيف مطلوب' }); const shop = await pool.query('SELECT id FROM shops WHERE owner_id=$1', [dbUser.id]); if (!shop.rows[0]) return res.status(404).json({ error: 'المتجر غير موجود' }); await pool.query(`INSERT INTO product_categories (shop_id, name, display_order) VALUES ($1, $2, $3)`, [shop.rows[0].id, name.trim(), display_order || 0]); res.status(201).json({ success: true }); } catch (error) { serverError(res, error); } });
app.put('/api/shop/product-categories/:id', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' }); const { id } = req.params; const { name, display_order } = req.body; const shop = await pool.query('SELECT id FROM shops WHERE owner_id=$1', [dbUser.id]); if (!shop.rows[0]) return res.status(404).json({ error: 'المتجر غير موجود' }); const result = await pool.query(`UPDATE product_categories SET name=$1, display_order=$2 WHERE id=$3 AND shop_id=$4`, [name?.trim(), display_order || 0, id, shop.rows[0].id]); if (result.rowCount === 0) return res.status(404).json({ error: 'التصنيف غير موجود' }); res.json({ success: true }); } catch (error) { serverError(res, error); } });
app.delete('/api/shop/product-categories/:id', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' }); const { id } = req.params; const shop = await pool.query('SELECT id FROM shops WHERE owner_id=$1', [dbUser.id]); if (!shop.rows[0]) return res.status(404).json({ error: 'المتجر غير موجود' }); await pool.query(`UPDATE products SET category_id = NULL WHERE category_id = $1 AND shop_id = $2`, [id, shop.rows[0].id]); const result = await pool.query(`DELETE FROM product_categories WHERE id=$1 AND shop_id=$2`, [id, shop.rows[0].id]); if (result.rowCount === 0) return res.status(404).json({ error: 'التصنيف غير موجود' }); res.json({ success: true }); } catch (error) { serverError(res, error); } });
app.get('/api/shop/products', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' }); const products = await pool.query(`SELECT * FROM products WHERE shop_id=(SELECT id FROM shops WHERE owner_id=$1) ORDER BY name`,[dbUser.id]); res.json(products.rows); } catch(error) { serverError(res, error); } });
app.post('/api/shop/products', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' }); const { name, price, category_id, image, options } = req.body; const validCategoryId = (category_id && !isNaN(parseInt(category_id))) ? parseInt(category_id) : null; await pool.query(`INSERT INTO products (shop_id, name, price, category_id, image_url, options) VALUES ((SELECT id FROM shops WHERE owner_id=$1), $2, $3, $4, $5, $6)`,[dbUser.id, name, price, validCategoryId, image || null, options || null]); res.status(201).json({ success: true }); } catch(error) { console.error('Add product error:', error); serverError(res, error); } });
app.get('/api/shop/products/:productId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' }); const { productId } = req.params; const result = await pool.query(`SELECT * FROM products WHERE id=$1 AND shop_id=(SELECT id FROM shops WHERE owner_id=$2)`,[productId, dbUser.id]); if (!result.rows[0]) return res.status(404).json({ error: 'Not found' }); res.json(result.rows[0]); } catch(error) { serverError(res, error); } });
app.put('/api/shop/products/:productId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' }); const { productId } = req.params; const { name, price, category_id, image, options } = req.body; await pool.query(`UPDATE products SET name=$1, price=$2, category_id=$3, image_url=$4, options=$5 WHERE id=$6 AND shop_id=(SELECT id FROM shops WHERE owner_id=$7)`,[name, price, category_id || null, image || null, options || null, productId, dbUser.id]); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.delete('/api/shop/products/:productId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' }); await pool.query(`DELETE FROM products WHERE id=$1 AND shop_id=(SELECT id FROM shops WHERE owner_id=$2)`,[req.params.productId, dbUser.id]); res.json({ success: true }); } catch(error) { serverError(res, error); } });

// ========== SHOP PROFILE & LOCATION ==========
app.get('/api/shop/profile', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' });
    const shop = await pool.query('SELECT * FROM shops WHERE owner_id=$1', [dbUser.id]);
    res.json(shop.rows[0] || {});
  } catch (error) {
    serverError(res, error);
  }
});
app.put('/api/shop/location', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' });
    const { latitude, longitude } = req.body;
    const lat = Number(latitude), lng = Number(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: 'الإحداثيات غير صالحة' });
    await pool.query(`UPDATE shops SET latitude=$1, longitude=$2 WHERE owner_id=$3`, [lat, lng, dbUser.id]);
    res.json({ success: true });
  } catch (error) {
    serverError(res, error);
  }
});
app.post('/api/shop/toggle-open', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (dbUser?.role !== 'shop' || !dbUser?.is_approved) return res.status(403).json({ error: 'Forbidden' });
    const updated = await pool.query('UPDATE shops SET is_open = NOT is_open WHERE owner_id=$1 RETURNING is_open', [dbUser.id]);
    if (!updated.rowCount) return res.status(404).json({ error: 'المتجر غير موجود' });
    res.json({ success: true, is_open: updated.rows[0].is_open });
  } catch (error) { serverError(res, error); }
});
app.get('/api/shop/stats', requireAuth, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'shop') return res.status(403).json({ error: 'Forbidden' });
    const shop = await pool.query('SELECT id FROM shops WHERE owner_id=$1', [dbUser.id]);
    if (!shop.rows[0]) return res.json({ today_orders: 0, today_revenue: 0, active_orders: 0 });
    const shopId = shop.rows[0].id;
    const today = damascusToday();
    const stats = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM orders WHERE shop_id=$1 AND (created_at AT TIME ZONE 'Asia/Damascus')::date=$2::date) as today_orders,
        (SELECT COALESCE(SUM(shop_net),0) FROM orders WHERE shop_id=$1 AND (created_at AT TIME ZONE 'Asia/Damascus')::date=$2::date AND status='completed') as today_revenue,
        (SELECT COUNT(*) FROM orders WHERE shop_id=$1 AND status IN ('paid','preparing','ready_for_pickup','delivering')) as active_orders
    `, [shopId, today]);
    res.json(stats.rows[0]);
  } catch(error) { serverError(res, error); }
});

// ========== RIDER ==========
app.get('/api/rider/stats', requireAuth, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'rider') return res.status(403).json({ error: 'Forbidden' });
    const today = damascusToday();
    const stats = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM orders WHERE rider_id=$1 AND (created_at AT TIME ZONE 'Asia/Damascus')::date=$2::date AND status='completed') as today_orders,
        (SELECT COALESCE(SUM(rider_fee),0) FROM orders WHERE rider_id=$1 AND (created_at AT TIME ZONE 'Asia/Damascus')::date=$2::date AND status='completed') as today_earnings,
        (SELECT AVG(rating) FROM ratings WHERE to_user_id=$1) as rating
    `, [dbUser.id, today]);
    res.json(stats.rows[0] || { today_orders: 0, today_earnings: 0, rating: null });
  } catch (error) { serverError(res, error); }
});
app.get('/api/rider/history', requireAuth, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'rider') return res.status(403).json({ error: 'Forbidden' });
    const orders = await pool.query(`SELECT o.*, s.shop_name FROM orders o JOIN shops s ON o.shop_id=s.id WHERE o.rider_id=$1 AND o.status='completed' ORDER BY o.created_at DESC LIMIT 50`, [dbUser.id]);
    res.json(orders.rows);
  } catch (error) { serverError(res, error); }
});
app.post('/api/rider/online-status', requireAuth, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'rider') return res.status(403).json({ error: 'Forbidden' });
    const { is_online } = req.body;
    await pool.query(`UPDATE rider_details SET is_online=$1 WHERE user_id=$2`, [is_online, dbUser.id]);
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.get('/api/rider/available-orders', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'rider' || !dbUser?.is_approved) return res.status(403).json({ error: 'Forbidden' });

    const rider = await pool.query('SELECT is_online FROM rider_details WHERE user_id=$1', [dbUser.id]);
    const isOnline = rider.rows[0]?.is_online ?? true;

    if (!isOnline) return res.json([]);

    const orders = await pool.query(
      `SELECT o.id, o.shop_id, o.status, o.items, o.subtotal, o.delivery_fee, o.total_price, o.quoted_rider_commission, o.quoted_platform_fee,
              o.address, o.city_id, o.delivery_latitude, o.delivery_longitude, o.created_at,
              s.shop_name, s.address as shop_address, s.latitude as shop_lat, s.longitude as shop_lng, c.name as category
       FROM orders o
       JOIN shops s ON o.shop_id = s.id
       LEFT JOIN shop_categories c ON s.category_id = c.id
       WHERE o.status = 'ready_for_pickup' AND o.rider_id IS NULL
         AND o.id IS DISTINCT FROM (SELECT last_rejected_order FROM rider_details WHERE user_id=$1)`
      , [dbUser.id]
    );
    res.json(orders.rows);
  } catch(error) { serverError(res, error); }
});

app.post('/api/rider/accept-order', async (req, res) => {
  let client;
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'rider' || !dbUser?.is_approved) return res.status(403).json({ error: 'Forbidden' });
    const { order_id } = req.body;

    const customerCode = randomInt(1000, 10000).toString();
    const pickupCode = randomInt(1000, 10000).toString();

    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [dbUser.id]);
    const active = await client.query(
      `SELECT id FROM orders WHERE rider_id=$1 AND status='delivering' LIMIT 1`,
      [dbUser.id]
    );
    if (active.rowCount) {
      await client.query('ROLLBACK');
      client.release(); client = null;
      return res.status(409).json({ error: 'لديك طلب قيد التوصيل بالفعل، أكمل طلبك الحالي أولاً' });
    }
    const result = await client.query(
      `UPDATE orders SET
        rider_id = $1,
        status = 'delivering',
        rider_accepted_at = NOW(),
        confirmation_code = $2,
        code_verified = false,
        pickup_code = $3,
        pickup_verified = false
       WHERE id = $4 AND rider_id IS NULL AND status = 'ready_for_pickup'`,
      [dbUser.id, customerCode, pickupCode, order_id]
    );
    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      client.release(); client = null;
      return res.status(409).json({ error: 'Order already taken' });
    }
    await client.query(
      'INSERT INTO order_events (order_id, event, actor_id) VALUES ($1,$2,$3)',
      [order_id, 'rider_accepted', dbUser.id]
    );
    await client.query('COMMIT');
    client.release(); client = null;

    await notifyCustomer(order_id, 'delivering');

    const shopOwner = await pool.query(
      `SELECT u.id as owner_id, u.chat_id, u.name FROM users u
       JOIN shops s ON u.id = s.owner_id
       WHERE s.id = (SELECT shop_id FROM orders WHERE id = $1)`,
      [order_id]
    );
    if (shopOwner.rows[0]?.owner_id) {
      await createNotification(shopOwner.rows[0].owner_id, 'rider_assigned', `السائق قبل الطلب #${order_id}`, `السائق ${dbUser.name || ''} في طريقه إلى متجرك لاستلام الطلب.`, { order_id, status: 'delivering' }, 'high');
    }
    if (shopOwner.rows[0]?.chat_id) {
      await bot.api.sendMessage(
        shopOwner.rows[0].chat_id,
        `🛵 *السائق ${escapeMarkdown(dbUser.name)} قبل طلبك #${order_id}*\n` +
        `سيصل إلى المتجر قريباً لاستلام الطلب.\n\n` +
        `🔐 *كود تأكيد الاستلام (للمتجر):* \`${pickupCode}\`\n\n` +
        `⚠️ *لا تعطِ الكود للسائق إلا بعد أن تستلم الطلب فعلياً.*`,
        { parse_mode: 'Markdown' }
      ).catch(e => console.error('Shop owner notify error:', e));
    }

    if (dbUser.chat_id) {
      await bot.api.sendMessage(
        dbUser.chat_id,
        `✅ *تم قبول الطلب #${order_id}*\n\n` +
        `🔐 *كود التأكيد (للعميل):* \`${customerCode}\`\n\n` +
        `📍 الرجاء مشاركة موقعك المباشر.\n\n` +
        `⚠️ *لا تشارك الكود مع العميل قبل استلام الطلب.*`,
        { parse_mode: 'Markdown' }
      ).catch(e => console.error('Rider notify error:', e));
    }

    res.json({ success: true, confirmation_code: customerCode });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    serverError(res, error);
  } finally {
    if (client) client.release();
  }
});

app.post('/api/rider/reject-order', requireAuth, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'rider') return res.status(403).json({ error: 'Forbidden' });
    const { order_id } = req.body;
    await pool.query(`UPDATE rider_details SET last_rejected_order=$1 WHERE user_id=$2`, [order_id, dbUser.id]);
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.get('/api/rider/active-order', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'rider' || !dbUser?.is_approved) return res.status(403).json({ error: 'Forbidden' }); const activeOrder = await pool.query(`SELECT o.*, s.shop_name, s.address as shop_address, s.phone as shop_phone, s.latitude as shop_lat, s.longitude as shop_lng, cu.name as customer_name, cu.phone as customer_phone FROM orders o JOIN shops s ON o.shop_id = s.id JOIN users cu ON cu.id = o.customer_id WHERE o.rider_id = $1 AND o.status = 'delivering' ORDER BY o.created_at DESC LIMIT 1`, [dbUser.id]); res.json(activeOrder.rows[0] || null); } catch(error) { serverError(res, error); } });
app.post('/api/rider/complete-order', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'rider') return res.status(403).json({ error: 'Forbidden' });
    const { order_id } = req.body;
    const order = await pool.query('SELECT * FROM orders WHERE id=$1 AND rider_id=$2 AND status=$3', [order_id, dbUser.id, 'delivering']);
    if (order.rowCount === 0) return res.status(400).json({ error: 'Invalid order' });
    const o = order.rows[0];
    if (!o.code_verified) return res.status(400).json({ error: 'لم يتم تأكيد الكود من قبل الزبون بعد' });
    if (!o.pickup_verified) return res.status(400).json({ error: 'لم يتم تأكيد استلام الطلب من المتجر بعد' });
    let platformCommission, shopNet, riderFee;
    if (o.quoted_shop_commission === null || o.quoted_shop_commission === undefined || o.quoted_rider_commission === null || o.quoted_rider_commission === undefined) {
      platformCommission = resolveCommission(o.quoted_platform_fee, o.delivery_fee, PLATFORM_FIXED_FEE);
      ({ shopNet, riderFee } = settlement(o.subtotal, o.delivery_fee, platformCommission));
    } else {
      ({ platformCommission, shopNet, riderFee } = settleQuoted(o.subtotal, o.delivery_fee, o.quoted_shop_commission, o.quoted_rider_commission));
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE orders SET status='completed', platform_commission=$1, shop_net=$2, rider_fee=$3
         WHERE id=$4 AND rider_id=$5 AND status='delivering' AND code_verified=true AND pickup_verified=true RETURNING id`,
        [platformCommission, shopNet, riderFee, order_id, dbUser.id]
      );
      if (updated.rowCount === 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'تم تحديث الطلب مسبقاً' }); }
      await client.query(
        `INSERT INTO financial_transactions (order_id, transaction_type, amount) VALUES ($1,'platform_fee',$2),($1,'shop_payout',$3),($1,'rider_payout',$4)`,
        [order_id, platformCommission, shopNet, riderFee]
      );
      await client.query('COMMIT');
    } catch (txError) {
      await client.query('ROLLBACK');
      throw txError;
    } finally { client.release(); }
    await logOrderEvent(order_id, 'completed', dbUser.id, { platformCommission, shopNet, riderFee });
    await notifyCustomer(order_id, 'completed');
    await notifyAdmin(order_id, 'completed');
    const shopOwner = await pool.query(`SELECT u.id as owner_id, u.chat_id FROM users u JOIN shops s ON u.id = s.owner_id WHERE s.id = (SELECT shop_id FROM orders WHERE id = $1)`, [order_id]);
    if (shopOwner.rows[0]?.owner_id) {
      await createNotification(shopOwner.rows[0].owner_id, 'order_completed', `تم توصيل الطلب #${order_id}`, `صافي المبلغ المستحق لك: ${shopNet} ل.س`, { order_id, status: 'completed' }, 'normal');
    }
    if (shopOwner.rows[0]?.chat_id) { await bot.api.sendMessage(shopOwner.rows[0].chat_id, `✅ *تم توصيل الطلب #${order_id} بنجاح*\nصافي المبلغ المستحق لك: ${shopNet} ل.س`, { parse_mode: 'Markdown' }).catch(e => console.error('Shop complete notify error:', e)); }
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.post('/api/rider/location', async (req, res) => {
  try {
    const dbUser = await getDbUser(req.tgUser.id);
    if (dbUser?.role !== 'rider' || !dbUser?.is_approved) return res.status(403).json({ error: 'Forbidden' });
    const latitude = Number(req.body?.latitude);
    const longitude = Number(req.body?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return res.status(400).json({ error: 'إحداثيات الموقع غير صالحة' });
    }
    const activeOrder = await pool.query(
      `SELECT id FROM orders WHERE rider_id=$1 AND status='delivering' ORDER BY created_at DESC LIMIT 1`,
      [dbUser.id]
    );
    if (!activeOrder.rows[0]) return res.status(400).json({ error: 'لا يوجد طلب نشط مرتبط بك حالياً' });
    await pool.query('INSERT INTO rider_locations (order_id, latitude, longitude) VALUES ($1,$2,$3)', [activeOrder.rows[0].id, latitude, longitude]);
    await pool.query('UPDATE rider_details SET current_lat=$1, current_lng=$2 WHERE user_id=$3', [latitude, longitude, dbUser.id]);
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.post('/api/rider/cancel-order', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'rider') return res.status(403).json({ error: 'Forbidden' });
    const { order_id, reason } = req.body;
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 300) : null;
    const result = await pool.query(
      `UPDATE orders SET rider_id = NULL, status = 'ready_for_pickup',
        confirmation_code = NULL, code_verified = false,
        pickup_code = NULL, pickup_verified = false,
        rider_accepted_at = NULL, cancel_reason = $3
       WHERE id = $1 AND rider_id = $2 AND status = 'delivering'
         AND pickup_verified = false AND code_verified = false`,
      [order_id, dbUser.id, cleanReason]
    );
    if (result.rowCount === 0) {
      const own = await pool.query(`SELECT pickup_verified, code_verified FROM orders WHERE id=$1 AND rider_id=$2 AND status='delivering'`, [order_id, dbUser.id]);
      if (own.rows[0]) return res.status(409).json({ error: 'لا يمكن إلغاء الطلب بعد تأكيد الاستلام أو التسليم' });
      return res.status(400).json({ error: 'Order not found or not yours' });
    }
    await logOrderEvent(order_id, 'rider_cancelled', dbUser.id, { reason: cleanReason });
    await notifyCustomer(order_id, 'ready_for_pickup');
    await notifyRiders(order_id);
    res.json({ success: true });
  } catch(error) { serverError(res, error); }
});

// ========== ADMIN ==========
app.get('/api/admin/stats', requireAuth, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    const today = damascusToday();
    const stats = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM orders WHERE (created_at AT TIME ZONE 'Asia/Damascus')::date = $1::date) as today_orders,
        (SELECT COALESCE(SUM(total_price),0) FROM orders WHERE (created_at AT TIME ZONE 'Asia/Damascus')::date = $1::date AND status = 'completed') as today_revenue,
        (SELECT COUNT(*) FROM users WHERE role = 'shop' AND is_approved = false) as pending_shops,
        (SELECT COUNT(*) FROM users WHERE role = 'rider' AND is_approved = false) as pending_riders
    `, [today]);
    res.json(stats.rows[0]);
  } catch(error) { serverError(res, error); }
});
app.get('/api/admin/pending', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const pending = await pool.query(`SELECT id, telegram_id, name, phone, role, created_at FROM users WHERE is_approved=false AND role IN ('shop','rider') ORDER BY created_at DESC`); res.json(pending.rows); } catch(error) { serverError(res, error); } });
app.post('/api/admin/approve', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { user_id } = req.body; const updated = await pool.query(`UPDATE users SET is_approved=true WHERE id=$1 AND role IN ('shop','rider') RETURNING id`,[user_id]); if (!updated.rowCount) return res.status(404).json({ error: 'الحساب غير موجود' }); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.get('/api/admin/orders/pending', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const page = Math.max(1, parseInt(req.query.page, 10) || 1); const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10)); const offset = (page-1)*limit; const orders = await pool.query(`SELECT o.*, u.name as customer_name, s.shop_name FROM orders o JOIN users u ON o.customer_id = u.id JOIN shops s ON o.shop_id = s.id WHERE o.status = 'pending' ORDER BY o.created_at DESC LIMIT $1 OFFSET $2`, [limit, offset]); res.json(orders.rows); } catch(error) { serverError(res, error); } });
app.post('/api/admin/orders/:orderId/approve', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { orderId } = req.params; const updated = await pool.query(`UPDATE orders SET status='paid' WHERE id=$1 AND status='pending' AND screenshot_file_id IS NOT NULL`,[orderId]);     if (!updated.rowCount) return res.status(409).json({ error: 'الطلب ليس بانتظار مراجعة الدفع أو تمت معالجته' }); await pool.query(`UPDATE users SET pending_payment_order_id=NULL WHERE pending_payment_order_id=$1`, [orderId]); await logOrderEvent(orderId, 'payment_approved', dbUser.id); await notifyShop(orderId); await notifyCustomer(orderId, 'paid'); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.post('/api/admin/orders/:orderId/reject', async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    const { orderId } = req.params;
    const rejected = await pool.query(`UPDATE orders SET status='rejected' WHERE id=$1 AND status IN ('verifying','pending')`, [orderId]);
    if (!rejected.rowCount) return res.status(409).json({ error: 'لا يمكن رفض طلب مدفوع أو مكتمل؛ يلزم إجراء استرداد مستقل' });
    await pool.query(`UPDATE users SET pending_payment_order_id=NULL WHERE pending_payment_order_id=$1`, [orderId]);
    await logOrderEvent(orderId, 'payment_rejected', dbUser.id);
    await notifyCustomer(orderId, 'rejected');
    await notifyRiderIfCancelled(orderId, 'تم رفض الطلب من قبل الإدارة');
    res.json({ success: true });
  } catch(error) { serverError(res, error); }
});
app.get('/api/admin/orders/:orderId/screenshot', requireAuth, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });

    const { orderId } = req.params;
    const order = await pool.query('SELECT screenshot_file_id, screenshot_data, screenshot_mime FROM orders WHERE id = $1', [orderId]);
    if (!order.rows[0]) return res.status(404).json({ error: 'No screenshot found' });
    if (order.rows[0].screenshot_data) {
      const buffer = Buffer.from(order.rows[0].screenshot_data, 'base64');
      res.setHeader('Content-Type', order.rows[0].screenshot_mime || 'image/jpeg');
      res.setHeader('Content-Length', buffer.length);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.send(buffer);
    }
    if (!order.rows[0].screenshot_file_id) {
      return res.status(404).json({ error: 'No screenshot found' });
    }

    const fileId = order.rows[0].screenshot_file_id;
    await ensureBotInitialized();
    const file = await bot.api.getFile(fileId);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;

    const response = await fetch(fileUrl);
    if (!response.ok) {
      return res.status(502).json({ error: 'Failed to fetch image from Telegram' });
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') || 'image/jpeg';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  } catch (error) {
    console.error('Screenshot fetch error:', error);
    serverError(res, error);
  }
});
app.get('/api/admin/finance', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const summary = await pool.query(`SELECT (SELECT COALESCE(SUM(platform_commission),0) FROM orders WHERE status='completed') as total_platform_fees, (SELECT COALESCE(SUM(quoted_shop_commission),0) FROM orders WHERE status='completed') as total_shop_commissions, (SELECT COALESCE(SUM(quoted_rider_commission),0) FROM orders WHERE status='completed') as total_delivery_commissions, (SELECT COALESCE(SUM(amount),0) FROM financial_transactions WHERE transaction_type='shop_payout' AND status='pending') as pending_shop_payouts, (SELECT COALESCE(SUM(amount),0) FROM financial_transactions WHERE transaction_type='rider_payout' AND status='pending') as pending_rider_payouts, (SELECT COALESCE(SUM(amount),0) FROM financial_transactions WHERE transaction_type IN ('shop_payout','rider_payout') AND status='paid') as paid_payouts`); res.json(summary.rows[0]); } catch(error) { serverError(res, error); } });
app.get('/api/admin/payouts', async (req, res) => {
  try {
    const status = req.query.status === 'paid' ? 'paid' : 'pending';
    const rows = await pool.query(
      `SELECT ft.id, ft.order_id, ft.transaction_type, ft.amount, ft.status, ft.paid_at, ft.payout_reference,
              CASE WHEN ft.transaction_type='shop_payout' THEN s.shop_name ELSE u.name END as payee_name
       FROM financial_transactions ft
       JOIN orders o ON o.id = ft.order_id
       LEFT JOIN shops s ON s.id = o.shop_id
       LEFT JOIN users u ON u.id = o.rider_id
       WHERE ft.transaction_type IN ('shop_payout','rider_payout') AND ft.status = $1
       ORDER BY ft.created_at DESC LIMIT 100`,
      [status]
    );
    res.json(rows.rows);
  } catch (error) { serverError(res, error); }
});
app.get('/api/admin/refunds/orders', async (req, res) => {
  try {
    const rows = await pool.query(
      `SELECT o.id, o.status, o.subtotal, o.delivery_fee, o.total_price, o.address, o.created_at,
              u.name as customer_name, u.phone as customer_phone, s.shop_name
       FROM orders o JOIN users u ON u.id = o.customer_id JOIN shops s ON s.id = o.shop_id
       WHERE o.status = ANY($1::text[])
          OR (o.status = 'delivering' AND o.pickup_verified = false AND o.code_verified = false)
       ORDER BY o.created_at DESC LIMIT 100`,
      [REFUNDABLE_STATUSES]
    );
    res.json(rows.rows);
  } catch (error) { serverError(res, error); }
});
app.get('/api/admin/refunds', async (req, res) => {
  try {
    const status = req.query.status === 'paid' ? 'paid' : 'pending';
    const rows = await pool.query(
      `SELECT ft.id, ft.order_id, ft.amount, ft.status, ft.paid_at, ft.payout_reference, ft.created_at,
              o.cancel_reason, o.total_price, u.name as customer_name, u.phone as customer_phone, s.shop_name
       FROM financial_transactions ft
       JOIN orders o ON o.id = ft.order_id
       JOIN users u ON u.id = o.customer_id
       JOIN shops s ON s.id = o.shop_id
       WHERE ft.transaction_type = 'refund' AND ft.status = $1
       ORDER BY ft.created_at DESC LIMIT 100`,
      [status]
    );
    res.json(rows.rows);
  } catch (error) { serverError(res, error); }
});
app.post('/api/admin/orders/:orderId/refund', async (req, res) => {
  const client = await pool.connect();
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : null;
    await client.query('BEGIN');
    const orderRes = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.orderId]);
    const order = orderRes.rows[0];
    if (!order) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'الطلب غير موجود' }); }
    if (!isRefundableOrder(order)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'لا يمكن استرداد الطلب في حالته الحالية' });
    }
    await client.query(
      `UPDATE orders SET status='refunded', cancel_reason=$1 WHERE id=$2
         AND (status = ANY($3::text[]) OR (status='delivering' AND pickup_verified=false AND code_verified=false))`,
      [reason, order.id, REFUNDABLE_STATUSES]
    );
    const refund = await client.query(
      `INSERT INTO financial_transactions (order_id, transaction_type, amount, status)
       VALUES ($1, 'refund', $2, 'pending') RETURNING id`,
      [order.id, order.total_price]
    );
    await client.query('COMMIT');
    await logOrderEvent(order.id, 'refund_requested', req.dbUser.id, {
      amount: Number(order.total_price), reason: reason || null, transaction_id: refund.rows[0].id
    });
    await notifyCustomer(order.id, 'refunded');
    await notifyShopCancelled(order.id, reason || '');
    await notifyRiderIfCancelled(order.id, reason || '');
    res.json({ success: true, refund_id: refund.rows[0].id });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    serverError(res, error);
  } finally { client.release(); }
});
app.post('/api/admin/refunds/:transactionId/mark-paid', async (req, res) => {
  try {
    const reference = typeof req.body?.reference === 'string' ? req.body.reference.trim().slice(0, 200) : null;
    const updated = await pool.query(
      `UPDATE financial_transactions SET status='paid', paid_at=now(), payout_reference=$1
       WHERE id=$2 AND transaction_type='refund' AND status='pending'
       RETURNING order_id, amount`,
      [reference || null, req.params.transactionId]
    );
    if (!updated.rowCount) return res.status(409).json({ error: 'الاسترداد غير موجود أو تم صرفه مسبقاً' });
    await logOrderEvent(updated.rows[0].order_id, 'refund_paid', req.dbUser.id, {
      transaction_id: Number(req.params.transactionId), amount: updated.rows[0].amount, reference: reference || null
    });
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.post('/api/admin/payouts/:transactionId/mark-paid', async (req, res) => {
  try {
    const { transactionId } = req.params;
    const reference = typeof req.body?.reference === 'string' ? req.body.reference.trim().slice(0, 200) : null;
    const updated = await pool.query(
      `UPDATE financial_transactions SET status='paid', paid_at=now(), payout_reference=$1
       WHERE id=$2 AND status='pending' AND transaction_type IN ('shop_payout','rider_payout')
       RETURNING order_id, amount, transaction_type`,
      [reference || null, transactionId]
    );
    if (!updated.rowCount) return res.status(409).json({ error: 'المستحق غير موجود أو تم صرفه مسبقاً' });
    await logOrderEvent(updated.rows[0].order_id, 'payout_paid', req.dbUser.id, {
      transaction_id: Number(transactionId), amount: updated.rows[0].amount,
      type: updated.rows[0].transaction_type, reference: reference || null
    });
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.get('/api/admin/admins', async (req, res) => {
  try {
    const rows = await pool.query(
      `SELECT id, telegram_id, name, phone, is_approved, created_at
       FROM users WHERE role='admin' ORDER BY created_at ASC`
    );
    res.json(rows.rows.map(row => ({
      ...row,
      is_primary: ADMIN_ID ? String(row.telegram_id) === String(ADMIN_ID) : false
    })));
  } catch (error) { serverError(res, error); }
});
app.post('/api/admin/admins', async (req, res) => {
  try {
    const telegramId = String(req.body?.telegram_id ?? '').trim();
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 100) : '';
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim().slice(0, 30) : '';
    if (!/^\d{5,20}$/.test(telegramId)) {
      return res.status(400).json({ error: 'أدخل معرف Telegram رقمياً صحيحاً' });
    }
    const existing = await pool.query('SELECT id, role FROM users WHERE telegram_id=$1', [telegramId]);
    if (existing.rows[0]) {
      if (existing.rows[0].role === 'admin') {
        return res.status(409).json({ error: 'هذا الحساب أدمن بالفعل' });
      }
      const updated = await pool.query(
        `UPDATE users SET role='admin', is_approved=true,
           name=COALESCE(NULLIF($2,''), name), phone=COALESCE(NULLIF($3,''), phone)
         WHERE id=$1 RETURNING id`,
        [existing.rows[0].id, name, phone]
      );
      return res.status(200).json({ success: true, user_id: updated.rows[0].id, promoted: true });
    }
    const inserted = await pool.query(
      `INSERT INTO users (telegram_id, name, phone, role, is_approved)
       VALUES ($1, COALESCE(NULLIF($2,''), 'أدمن'), NULLIF($3,''), 'admin', true) RETURNING id`,
      [telegramId, name, phone]
    );
    res.status(201).json({ success: true, user_id: inserted.rows[0].id });
  } catch (error) { serverError(res, error); }
});
app.delete('/api/admin/admins/:userId', async (req, res) => {
  try {
    const target = await pool.query(`SELECT id, telegram_id FROM users WHERE id=$1 AND role='admin'`, [req.params.userId]);
    if (!target.rows[0]) return res.status(404).json({ error: 'الأدمن غير موجود' });
    if (ADMIN_ID && String(target.rows[0].telegram_id) === String(ADMIN_ID)) {
      return res.status(403).json({ error: 'لا يمكن سحب صلاحية الأدمن الرئيسي' });
    }
    if (req.dbUser && target.rows[0].id === req.dbUser.id) {
      return res.status(403).json({ error: 'لا يمكنك سحب صلاحيتك بنفسك' });
    }
    const count = await pool.query(`SELECT count(*)::int AS total FROM users WHERE role='admin'`);
    if (count.rows[0].total <= 1) return res.status(409).json({ error: 'يجب أن يبقى أدمن واحد على الأقل' });
    await pool.query(`UPDATE users SET role='customer', is_approved=true WHERE id=$1`, [target.rows[0].id]);
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.get('/api/admin/shop-categories', async (req, res) => {
  try {
    const rows = await pool.query('SELECT * FROM shop_categories ORDER BY name');
    res.json(rows.rows);
  } catch (error) { serverError(res, error); }
});
app.post('/api/admin/shop-categories', async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    const icon = typeof req.body?.icon === 'string' ? req.body.icon.trim().slice(0, 16) : null;
    if (!name) return res.status(400).json({ error: 'اسم الفئة مطلوب' });
    const inserted = await pool.query('INSERT INTO shop_categories (name, icon) VALUES ($1,$2) RETURNING *', [name, icon || null]);
    res.status(201).json({ success: true, category: inserted.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'هذه الفئة موجودة بالفعل' });
    serverError(res, error);
  }
});
app.put('/api/admin/shop-categories/:id', async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    const icon = typeof req.body?.icon === 'string' ? req.body.icon.trim().slice(0, 16) : null;
    if (!name) return res.status(400).json({ error: 'اسم الفئة مطلوب' });
    const updated = await pool.query('UPDATE shop_categories SET name=$1, icon=$2 WHERE id=$3 RETURNING *', [name, icon || null, req.params.id]);
    if (!updated.rowCount) return res.status(404).json({ error: 'الفئة غير موجودة' });
    res.json({ success: true, category: updated.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'هذه الفئة موجودة بالفعل' });
    serverError(res, error);
  }
});
app.delete('/api/admin/shop-categories/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT id FROM shop_categories WHERE id=$1', [req.params.id]);
    if (!found.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'الفئة غير موجودة' }); }
    await client.query('UPDATE shops SET category_id=NULL WHERE category_id=$1', [req.params.id]);
    await client.query('DELETE FROM shop_categories WHERE id=$1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    serverError(res, error);
  } finally { client.release(); }
});
app.get('/api/admin/shops', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const shops = await pool.query(`SELECT s.*, u.name as owner_name, u.phone as owner_phone, u.is_approved as owner_approved, c.name as category_name, ct.name as city_name FROM shops s JOIN users u ON s.owner_id=u.id LEFT JOIN shop_categories c ON s.category_id=c.id LEFT JOIN cities ct ON s.city_id=ct.id ORDER BY s.created_at DESC`); res.json(shops.rows); } catch(error) { serverError(res, error); } });
app.post('/api/admin/users/:userId/set-approval', async (req, res) => {
  try {
    const is_approved = req.body?.is_approved === true;
    const updated = await pool.query(
      `UPDATE users SET is_approved=$1 WHERE id=$2 AND role IN ('shop','rider') RETURNING id, role, is_approved`,
      [is_approved, req.params.userId]
    );
    if (!updated.rowCount) return res.status(404).json({ error: 'الحساب غير موجود' });
    res.json({ success: true, is_approved });
  } catch (error) { serverError(res, error); }
});
app.post('/api/admin/users/:userId/reject', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = (await client.query('SELECT id, role FROM users WHERE id=$1', [req.params.userId])).rows[0];
    if (!user || !['shop', 'rider'].includes(user.role)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }
    if (user.role === 'shop') {
      const shop = (await client.query('SELECT id FROM shops WHERE owner_id=$1 LIMIT 1', [user.id])).rows[0];
      if (shop && (await client.query('SELECT 1 FROM orders WHERE shop_id=$1 LIMIT 1', [shop.id])).rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'للمتجر سجل طلبات؛ لا يمكن حذف طلبه' });
      }
      if (shop) await client.query('DELETE FROM shops WHERE id=$1', [shop.id]);
    } else {
      if ((await client.query('SELECT 1 FROM orders WHERE rider_id=$1 LIMIT 1', [user.id])).rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'للسائق سجل طلبات؛ لا يمكن حذف طلبه' });
      }
      await client.query('DELETE FROM rider_details WHERE user_id=$1', [user.id]);
    }
    await client.query("UPDATE users SET role='customer', is_approved=true WHERE id=$1", [user.id]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    serverError(res, error);
  } finally { client.release(); }
});
app.post('/api/admin/shops/:shopId/toggle-open', async (req, res) => {
  try {
    const updated = await pool.query('UPDATE shops SET is_open = NOT is_open WHERE id=$1 RETURNING is_open', [req.params.shopId]);
    if (!updated.rowCount) return res.status(404).json({ error: 'المتجر غير موجود' });
    res.json({ success: true, is_open: updated.rows[0].is_open });
  } catch (error) { serverError(res, error); }
});
app.put('/api/admin/shops/:shopId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { shopId } = req.params; const { shop_name, phone, address, is_open, category_id, city_id } = req.body; await pool.query(`UPDATE shops SET shop_name=$1, phone=$2, address=$3, is_open=$4, category_id=$5, city_id=$6 WHERE id=$7`,[shop_name, phone, address, is_open, category_id, city_id, shopId]); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.delete('/api/admin/shops/:shopId', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    const { shopId } = req.params;

    await client.query('BEGIN');
    const shop = await client.query('SELECT owner_id FROM shops WHERE id = $1', [shopId]);
    if (!shop.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'المتجر غير موجود' }); }
    const ownerId = shop.rows[0].owner_id;

    const history = await client.query('SELECT 1 FROM orders WHERE shop_id=$1 LIMIT 1', [shopId]);
    if (history.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'للمتجر سجل طلبات؛ أغلقه بدلاً من حذفه' }); }
    await client.query('DELETE FROM shops WHERE id = $1', [shopId]);
    await client.query(`UPDATE users SET role = 'customer', is_approved = true WHERE id = $1`, [ownerId]);

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    serverError(res, error);
  } finally { client.release(); }
});
app.get('/api/admin/riders', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const riders = await pool.query(`SELECT u.id, u.telegram_id, u.name, u.phone, u.is_approved, rd.vehicle_type, rd.vehicle_number FROM users u LEFT JOIN rider_details rd ON u.id=rd.user_id WHERE u.role='rider' ORDER BY u.created_at DESC`); res.json(riders.rows); } catch(error) { serverError(res, error); } });
app.put('/api/admin/riders/:userId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { userId } = req.params; const { name, phone, is_approved, vehicle_type, vehicle_number } = req.body; const updated = await pool.query(`UPDATE users SET name=$1, phone=$2, is_approved=$3 WHERE id=$4 AND role='rider' RETURNING id`,[name, phone, is_approved, userId]); if (!updated.rowCount) return res.status(404).json({ error: 'السائق غير موجود' }); await pool.query(`UPDATE rider_details SET vehicle_type=$1, vehicle_number=$2 WHERE user_id=$3`,[vehicle_type, vehicle_number, userId]); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.delete('/api/admin/riders/:userId', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id);
    if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    const { userId } = req.params;

    await client.query('BEGIN');
    const target = await client.query(`SELECT id FROM users WHERE id=$1 AND role='rider'`, [userId]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'السائق غير موجود' }); }
    const history = await client.query('SELECT 1 FROM orders WHERE rider_id=$1 LIMIT 1', [userId]);
    if (history.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'للسائق سجل طلبات؛ أوقف موافقته بدلاً من حذفه' }); }
    await client.query('DELETE FROM rider_details WHERE user_id = $1', [userId]);
    await client.query(`UPDATE users SET role = 'customer', is_approved = true WHERE id = $1`, [userId]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch(error) {
    await client.query('ROLLBACK');
    serverError(res, error);
  } finally { client.release(); }
});
app.get('/api/admin/cities', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const cities = await pool.query('SELECT * FROM cities ORDER BY name'); res.json(cities.rows); } catch(error) { serverError(res, error); } });
app.post('/api/admin/cities', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { name } = req.body; await pool.query('INSERT INTO cities (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]); res.status(201).json({ success: true }); } catch(error) { serverError(res, error); } });
app.put('/api/admin/cities/:cityId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { cityId } = req.params; const { name, is_active } = req.body; await pool.query('UPDATE cities SET name=$1, is_active=$2 WHERE id=$3', [name, is_active, cityId]); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.delete('/api/admin/cities/:cityId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { cityId } = req.params; await pool.query('DELETE FROM cities WHERE id=$1', [cityId]); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.get('/api/admin/zones', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const zones = await pool.query('SELECT z.*, c.name as city_name FROM delivery_zones z JOIN cities c ON z.city_id = c.id ORDER BY c.name, z.zone_name'); res.json(zones.rows); } catch(error) { serverError(res, error); } });
app.post('/api/admin/zones', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { city_id, zone_name, base_fee } = req.body; await pool.query('INSERT INTO delivery_zones (city_id, zone_name, base_fee, is_active) VALUES ($1, $2, $3, true)', [city_id, zone_name, base_fee]); res.status(201).json({ success: true }); } catch(error) { serverError(res, error); } });
app.put('/api/admin/zones/:zoneId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { zoneId } = req.params; const { city_id, zone_name, base_fee, is_active } = req.body; await pool.query('UPDATE delivery_zones SET city_id=$1, zone_name=$2, base_fee=$3, is_active=$4 WHERE id=$5', [city_id, zone_name, base_fee, is_active, zoneId]); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.delete('/api/admin/zones/:zoneId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { zoneId } = req.params; await pool.query('DELETE FROM delivery_zones WHERE id=$1', [zoneId]); res.json({ success: true }); } catch(error) { serverError(res, error); } });
app.get('/api/admin/orders/:orderId/events', async (req, res) => {
  try {
    const events = await pool.query(
      `SELECT e.id, e.event, e.details, e.created_at, u.name as actor_name
       FROM order_events e LEFT JOIN users u ON u.id = e.actor_id
       WHERE e.order_id = $1 ORDER BY e.created_at ASC, e.id ASC`,
      [req.params.orderId]
    );
    res.json(events.rows);
  } catch (error) { serverError(res, error); }
});
app.get('/api/admin/completed-orders', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { startDate, endDate, city_id } = req.query; let query = `SELECT o.id, o.total_price, o.platform_commission, o.shop_net, o.rider_fee, u_customer.name as customer_name, u_shop.name as shop_name, u_rider.name as rider_name, o.created_at FROM orders o JOIN users u_customer ON o.customer_id = u_customer.id JOIN shops s ON o.shop_id = s.id JOIN users u_shop ON s.owner_id = u_shop.id LEFT JOIN users u_rider ON o.rider_id = u_rider.id WHERE o.status = 'completed'`; const params = []; let paramIndex = 1; if (startDate && endDate) { query += ` AND o.created_at >= $${paramIndex} AND o.created_at <= $${paramIndex+1}`; params.push(startDate, endDate); paramIndex += 2; } if (city_id) { query += ` AND o.city_id = $${paramIndex}`; params.push(city_id); } query += ` ORDER BY o.created_at DESC`; const result = await pool.query(query, params); res.json(result.rows); } catch(error) { serverError(res, error); } });
app.post('/api/orders/:orderId/rate', async (req, res) => {
  try {
    const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id);
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const { orderId } = req.params; const { rating, target } = req.body;
    const comment = typeof req.body.comment === 'string' ? req.body.comment.slice(0, 500) : null;
    const ratingNum = Number(rating);
    if (!Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5) return res.status(400).json({ error: 'التقييم يجب أن يكون من 1 إلى 5' });
    const order = await pool.query('SELECT shop_id, rider_id, status FROM orders WHERE id = $1 AND customer_id = $2', [orderId, dbUser.id]);
    if (!order.rows[0]) return res.status(403).json({ error: 'Order not found or not yours' });
    if (order.rows[0].status !== 'completed') return res.status(400).json({ error: 'يمكن التقييم بعد اكتمال الطلب فقط' });
    let toUserId = null;
    if (target === 'shop') { const shop = await pool.query('SELECT owner_id FROM shops WHERE id = $1', [order.rows[0].shop_id]); toUserId = shop.rows[0]?.owner_id; }
    else if (target === 'rider') { toUserId = order.rows[0].rider_id; }
    if (!toUserId) return res.status(400).json({ error: 'Invalid target' });
    const existing = await pool.query('SELECT id FROM ratings WHERE order_id=$1 AND from_user_id=$2 AND to_user_id=$3', [orderId, dbUser.id, toUserId]);
    if (existing.rows[0]) return res.status(409).json({ error: 'تم تقييم هذا الطلب مسبقاً' });
    try {
      await pool.query(`INSERT INTO ratings (order_id, from_user_id, to_user_id, rating, comment) VALUES ($1, $2, $3, $4, $5)`, [orderId, dbUser.id, toUserId, ratingNum, comment]);
    } catch (insertError) {
      if (insertError.code === '23505') return res.status(409).json({ error: 'تم تقييم هذا الطلب مسبقاً' });
      throw insertError;
    }
    res.json({ success: true });
  } catch (error) { serverError(res, error); }
});
app.get('/api/admin/ratings', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const ratings = await pool.query(`SELECT r.*, u_from.name as from_name, u_to.name as to_name, o.id as order_id FROM ratings r JOIN users u_from ON r.from_user_id = u_from.id JOIN users u_to ON r.to_user_id = u_to.id JOIN orders o ON r.order_id = o.id ORDER BY r.created_at DESC`); res.json(ratings.rows); } catch (error) { serverError(res, error); } });
app.delete('/api/admin/ratings/:ratingId', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { ratingId } = req.params; await pool.query('DELETE FROM ratings WHERE id = $1', [ratingId]); res.json({ success: true }); } catch (error) { serverError(res, error); } });
app.post('/api/orders/:orderId/cancel', async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (!dbUser) return res.status(401).json({ error: 'User not found' }); const { orderId } = req.params; const order = await pool.query('SELECT status FROM orders WHERE id=$1 AND customer_id=$2', [orderId, dbUser.id]); if (!order.rows[0]) return res.status(404).json({ error: 'Order not found' }); if (!['verifying', 'pending'].includes(order.rows[0].status)) { return res.status(400).json({ error: 'لا يمكن إلغاء الطلب في هذه المرحلة' }); } const updated = await pool.query("UPDATE orders SET status='rejected' WHERE id=$1 AND customer_id=$2 AND status IN ('verifying','pending')", [orderId, dbUser.id]); if (!updated.rowCount) return res.status(409).json({ error: 'تغيرت حالة الطلب؛ لا يمكن إلغاؤه' }); await pool.query(`UPDATE users SET pending_payment_order_id=NULL WHERE pending_payment_order_id=$1`, [orderId]); await logOrderEvent(orderId, 'cancelled_by_customer', dbUser.id); res.json({ success: true }); } catch(error) { serverError(res, error); } });
// ========== SUPPORT CHAT ==========
app.post('/api/support/messages', requireAuth, async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (!dbUser) return res.status(401).json({ error: 'User not found' }); const { message } = req.body; if (!message || !String(message).trim()) return res.status(400).json({ error: 'Message required' }); const text = String(message).trim(); if (text.length > 4000) return res.status(400).json({ error: 'الرسالة طويلة جداً' }); await pool.query(`INSERT INTO support_messages (user_id, message, is_from_admin) VALUES ($1, $2, false)`, [dbUser.id, text]); await createAdminNotifications('support', 'رسالة دعم جديدة', `${dbUser.name || 'مستخدم'}: ${text.slice(0, 120)}`, { user_id: dbUser.id }); res.status(201).json({ success: true }); } catch (error) { serverError(res, error); } });
app.get('/api/support/messages', requireAuth, async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (!dbUser) return res.status(401).json({ error: 'User not found' }); const messages = await pool.query(`SELECT m.*, u.name as user_name, u.role as user_role, a.name as admin_name FROM support_messages m JOIN users u ON m.user_id = u.id LEFT JOIN users a ON m.admin_id = a.id WHERE m.user_id = $1 ORDER BY m.created_at ASC`, [dbUser.id]); res.json(messages.rows); } catch (error) { serverError(res, error); } });
app.get('/api/admin/support/users', requireAuth, async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const users = await pool.query(`SELECT DISTINCT u.id, u.name, u.role, u.phone, (SELECT COUNT(*) FROM support_messages WHERE user_id = u.id AND is_from_admin = false AND is_read = false) as unread_count, (SELECT created_at FROM support_messages WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) as last_message_time FROM support_messages m JOIN users u ON m.user_id = u.id ORDER BY last_message_time DESC`); res.json(users.rows); } catch (error) { serverError(res, error); } });
app.get('/api/admin/support/messages/:userId', requireAuth, async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { userId } = req.params; const messages = await pool.query(`SELECT m.*, u.name as user_name, u.role as user_role, a.name as admin_name FROM support_messages m JOIN users u ON m.user_id = u.id LEFT JOIN users a ON m.admin_id = a.id WHERE m.user_id = $1 ORDER BY m.created_at ASC`, [userId]); await pool.query(`UPDATE support_messages SET is_read = true WHERE user_id = $1 AND is_from_admin = false`, [userId]); res.json(messages.rows); } catch (error) { serverError(res, error); } });
app.post('/api/admin/support/messages/:userId', requireAuth, async (req, res) => { try { const tgUser = req.tgUser; const dbUser = await getDbUser(tgUser.id); if (dbUser?.role !== 'admin') return res.status(403).json({ error: 'Forbidden' }); const { userId } = req.params; const { message } = req.body; if (!message || !String(message).trim()) return res.status(400).json({ error: 'Message required' }); const text = String(message).trim(); if (text.length > 4000) return res.status(400).json({ error: 'الرسالة طويلة جداً' }); await pool.query(`INSERT INTO support_messages (user_id, admin_id, message, is_from_admin) VALUES ($1, $2, $3, true)`, [userId, dbUser.id, text]); await createNotification(Number(userId), 'support', 'رد من الدعم الفني', text, { type: 'support' }, 'high'); res.status(201).json({ success: true }); } catch (error) { serverError(res, error); } });

app.get('/', (req, res) => res.send('🦅 شاهين API is running.'));
export default app;

const PORT = process.env.PORT || 3000;
if (!process.env.VERCEL) {
  app.listen(PORT, () => console.log(`🦅 شغّال على المنفذ ${PORT}`));
}
