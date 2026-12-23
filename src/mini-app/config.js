window.SHAHIN_API = window.SHAHIN_API || 'https://delivery-dragon.vercel.app';

window.confirmAction = function (message, callback) {
  document.getElementById('shahinConfirmModal')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'shahinConfirmModal';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,30,40,.55);z-index:20000;display:flex;align-items:center;justify-content:center;padding:20px;direction:rtl;';
  const box = document.createElement('div');
  box.style.cssText = 'background:#fff;color:#182c39;border-radius:20px;padding:24px;max-width:380px;width:100%;box-shadow:0 20px 50px rgba(0,0,0,.25);font-family:Tajawal,system-ui,sans-serif;';
  const text = document.createElement('p');
  text.textContent = message;
  text.style.cssText = 'margin:0 0 20px;font-size:1.05rem;line-height:1.7;';
  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:10px;';
  const cancel = document.createElement('button');
  cancel.type = 'button'; cancel.textContent = 'إلغاء';
  cancel.style.cssText = 'flex:1;min-height:46px;border:1px solid #cbd6de;background:#fff;color:#182c39;border-radius:12px;font-weight:700;font-size:1rem;cursor:pointer;';
  const ok = document.createElement('button');
  ok.type = 'button'; ok.textContent = 'تأكيد';
  ok.style.cssText = 'flex:1;min-height:46px;border:none;background:#b84b17;color:#fff;border-radius:12px;font-weight:700;font-size:1rem;cursor:pointer;';
  let settled = false;
  const finish = value => {
    if (settled) return;
    settled = true;
    overlay.remove();
    callback(value);
  };
  ok.onclick = () => finish(true);
  cancel.onclick = () => finish(false);
  overlay.onclick = event => { if (event.target === overlay) finish(false); };
  actions.append(cancel, ok);
  box.append(text, actions);
  overlay.append(box);
  document.body.appendChild(overlay);
  setTimeout(() => ok.focus(), 0);
};

window.statusLabel = function (status) {
  const labels = {
    verifying: 'بانتظار إرسال الدفع', pending: 'بانتظار مراجعة الدفع', paid: 'مدفوع',
    preparing: 'قيد التحضير', ready_for_pickup: 'جاهز للتوصيل', delivering: 'قيد التوصيل',
    completed: 'مكتمل', rejected: 'مرفوض', refunded: 'مسترد'
  };
  return labels[status] || status;
};

window.formatMoney = function (value) {
  const amount = Number(value || 0);
  return (Number.isFinite(amount) ? amount.toLocaleString('ar-SY') : String(value ?? '')) + ' ل.س';
};

window.showToast = function (message, type = '') {
  document.querySelectorAll('.shahin-toast').forEach(el => el.remove());
  const toast = document.createElement('div');
  toast.className = 'shahin-toast ' + type;
  toast.setAttribute('role', 'status');
  toast.textContent = String(message);
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => { toast.classList.remove('show'); setTimeout(() => toast.remove(), 250); }, 2600);
};

window.showAlertMessage = function (message) {
  const webApp = window.Telegram?.WebApp;
  if (webApp && typeof webApp.showAlert === 'function') {
    try { webApp.showAlert(String(message)); return; } catch {}
  }
  window.alert(String(message));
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
