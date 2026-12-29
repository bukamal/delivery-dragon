export function canUseRole(user, role) {
  return user?.role === role && user.is_approved === true;
}

function requireNumber(value, label, max = 10000000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw new Error(label);
  }
  return value;
}

export function validatePricing(value) {
  if (!value) throw new Error('أدخل إعدادات تسعير صحيحة');
  const price_per_km = requireNumber(value.price_per_km, 'أدخل سعر كيلومتر صحيحاً');
  const minimum_delivery_fee = requireNumber(value.minimum_delivery_fee, 'أدخل حداً أدنى للتوصيل صحيحاً');
  const shop_commission_rate = requireNumber(value.shop_commission_rate ?? 0, 'نسبة عمولة المتجر يجب أن تكون بين 0 و 100', 100);
  const rider_commission_rate = requireNumber(value.rider_commission_rate ?? 0, 'نسبة عمولة التوصيل يجب أن تكون بين 0 و 100', 100);
  const min_rider_fee = requireNumber(value.min_rider_fee ?? 0, 'أدخل حداً أدنى لربح السائق صحيحاً');
  let max_shop_commission = null;
  if (value.max_shop_commission !== null && value.max_shop_commission !== undefined) {
    max_shop_commission = requireNumber(value.max_shop_commission, 'أدخل سقفاً لعمولة المتجر صحيحاً');
  }
  if (min_rider_fee > minimum_delivery_fee) {
    throw new Error('حد ربح السائق الأدنى يجب ألا يتجاوز الحد الأدنى للتوصيل');
  }
  return { price_per_km, minimum_delivery_fee, shop_commission_rate, rider_commission_rate, max_shop_commission, min_rider_fee };
}

export function quoteDelivery(distance, pricing) {
  validatePricing(pricing);
  if (!Number.isFinite(distance) || distance < 0) throw new Error('مسافة غير صالحة');
  return Math.ceil(Math.max(distance * pricing.price_per_km, pricing.minimum_delivery_fee));
}

export function calculateCharges(subtotal, deliveryFee, pricing) {
  const p = validatePricing(pricing);
  const subC = Math.round(Number(subtotal) * 100);
  const delC = Math.round(Number(deliveryFee) * 100);
  if (!Number.isFinite(subC) || subC < 0 || !Number.isFinite(delC) || delC < 0) {
    throw new Error('مبالغ الطلب غير صالحة');
  }
  const minRiderC = Math.round(p.min_rider_fee * 100);
  if (minRiderC > delC) throw new Error('أجرة التوصيل أقل من الحد الأدنى لربح السائق');
  let shopCommissionC = Math.round(subC * p.shop_commission_rate / 100);
  shopCommissionC = Math.min(subC, Math.max(0, shopCommissionC));
  if (p.max_shop_commission !== null) {
    shopCommissionC = Math.min(shopCommissionC, Math.round(p.max_shop_commission * 100));
  }
  let riderCommissionC = Math.max(0, Math.round(delC * p.rider_commission_rate / 100));
  if (delC - riderCommissionC < minRiderC) riderCommissionC = Math.max(0, delC - minRiderC);
  const platformCommissionC = shopCommissionC + riderCommissionC;
  return {
    shopCommission: shopCommissionC / 100,
    riderCommission: riderCommissionC / 100,
    platformCommission: platformCommissionC / 100,
    shopNet: (subC - shopCommissionC) / 100,
    riderFee: (delC - riderCommissionC) / 100
  };
}

export function settleQuoted(subtotal, deliveryFee, shopCommission, riderCommission) {
  const subC = Math.round(Number(subtotal) * 100);
  const delC = Math.round(Number(deliveryFee) * 100);
  const shopC = Math.round(Number(shopCommission) * 100);
  const riderC = Math.round(Number(riderCommission) * 100);
  if ([subC, delC, shopC, riderC].some(n => !Number.isFinite(n) || n < 0) || shopC > subC || riderC > delC) {
    throw new Error('تعذر التسوية: تفاصيل العمولة أو مبالغ الطلب غير صحيحة');
  }
  return {
    shopCommission: shopC / 100,
    riderCommission: riderC / 100,
    platformCommission: (shopC + riderC) / 100,
    shopNet: (subC - shopC) / 100,
    riderFee: (delC - riderC) / 100
  };
}

// Legacy helpers for orders created before percentage commissions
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
