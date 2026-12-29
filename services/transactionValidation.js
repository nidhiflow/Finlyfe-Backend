import { validateSchedule } from './recurrence.js';

export function validateTransaction(t) {
  if (!['income','expense','transfer'].includes(t.type)) throw new Error('Invalid transaction type');
  const amount = Number(t.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12 ||
      Math.abs(amount * 100 - Math.round(amount * 100)) > 0.0001) {
    throw new Error('Enter a positive amount with at most two decimal places');
  }
  if (!t.date || !Number.isFinite(new Date(t.date).getTime())) throw new Error('Invalid transaction date');
  if (!t.account_id || typeof t.account_id !== 'string') throw new Error('Select a valid account');
  if (t.type === 'transfer') {
    if (!t.to_account_id || typeof t.to_account_id !== 'string' || t.account_id === t.to_account_id)
      throw new Error('Select two different accounts for the transfer');
  } else if (!t.category_id || typeof t.category_id !== 'string') throw new Error('Select a valid category');
  validateSchedule(t);
}
