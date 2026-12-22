export function canUseRole(user, role) {
  return user?.role === role && user.is_approved === true;
}

export function validatePricing(value) {
  const keys = ['price_per_km', 'minimum_delivery_fee', 'platform_fee'];
  if (!value || keys.some(key => typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] < 0 || value[key] > 10000000)) {
    throw new Error('أدخل مبالغ صحيحة غير سالبة');
  }
  if (value.platform_fee > value.minimum_delivery_fee) {
    throw new Error('عمولة المنصة يجب ألا تتجاوز الحد الأدنى للتوصيل');
  }
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

export function quoteDelivery(distance, pricing) {
  validatePricing(pricing);
  if (!Number.isFinite(distance) || distance < 0) throw new Error('مسافة غير صالحة');
  return Math.ceil(Math.max(distance * pricing.price_per_km, pricing.minimum_delivery_fee));
}

export function resolveCommission(quotedCommission, deliveryFee, fallbackCommission) {
  const fee = Number(deliveryFee);
  if (!Number.isFinite(fee) || fee < 0) throw new Error('أجرة توصيل غير صالحة');
  if (quotedCommission === null || quotedCommission === undefined) {
    const fallback = Number(fallbackCommission);
    if (!Number.isFinite(fallback) || fallback < 0) throw new Error('عمولة غير صالحة');
    return Math.min(fallback, fee);
  }
  return Number(quotedCommission);
}

export function settlement(subtotal, deliveryFee, commission) {
  const amounts = [subtotal, deliveryFee, commission].map(Number);
  if (amounts.some(n => !Number.isFinite(n) || n < 0) || amounts[2] > amounts[1]) {
    throw new Error('تعذر التسوية: العمولة أو مبالغ الطلب غير صحيحة');
  }
  return { shopNet: amounts[0], platformCommission: amounts[2], riderFee: amounts[1] - amounts[2] };
}
