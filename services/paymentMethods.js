// Payment method is metadata on a real account/ledger entry, never another balance.
export const PAYMENT_METHODS=['upi','netbanking','card','cheque','cash','other'];
export const isLegacyDigitalAccount = type => typeof type==='string' && ['wallet','upi','digital','upi/wallet','upi / wallet','upi / digital'].includes(type.trim().toLowerCase());
export function validPaymentMethod(value) {
  return value==null || PAYMENT_METHODS.includes(value);
}
export function validPaymentModes(value) {
  return value==null || (Array.isArray(value) && value.length<=PAYMENT_METHODS.length && new Set(value).size===value.length && value.every(m=>PAYMENT_METHODS.includes(m)));
}

export const isStandardPaymentMethod = method => ['upi','netbanking','cheque','cash'].includes(method);
