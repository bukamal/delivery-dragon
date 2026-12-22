window.SHAHIN_API = window.SHAHIN_API || 'https://delivery-dragon.vercel.app';

window.confirmAction = function (message, callback) {
  const webApp = window.Telegram?.WebApp;
  if (webApp && typeof webApp.showConfirm === 'function') {
    try { webApp.showConfirm(message, callback); return; } catch {}
  }
  callback(window.confirm(message));
};

window.escapeHtml = function (value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
};

// pg returns JSONB as arrays; older responses may contain serialized JSON.
window.parseOrderItems = function (value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  return Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
};

window.requestJson = async function (url, options) {
  const response = await fetch(url, options);
  let data;
  try { data = await response.json(); } catch {
    throw new Error('تعذر قراءة استجابة الخادم، حاول لاحقاً');
  }
  if (!response.ok) throw new Error(data?.error || 'تعذر تنفيذ العملية');
  return data;
};
