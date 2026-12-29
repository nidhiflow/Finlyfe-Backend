// A single scheduler for API validation, first occurrence and the background worker.
// Dates are stored as UTC ISO instants. Clamp a monthly schedule to the original
// day of month instead of allowing JS Date to roll into the following month.
const frequencies = {
  daily: ['day', 1], days: ['day', 1],
  weekdays: ['weekday', 1], weekend: ['weekend', 1],
  weekly: ['day', 7], weeks: ['day', 7], biweekly: ['day', 14], four_weeks: ['day', 28],
  monthly: ['month', 1], months: ['month', 1], end_of_month: ['end', 1],
  bimonthly: ['month', 2], quarterly: ['month', 3], four_months: ['month', 4],
  six_months: ['month', 6], 'half-yearly': ['month', 6], yearly: ['month', 12], years: ['month', 12],
};
const validDate = value => value != null && Number.isFinite(new Date(value).getTime());
export function computeNextDue(current, frequency, interval = 1, anchor = current, day = null) {
  const mode = frequencies[frequency];
  const step = Number(interval ?? 1);
  const date = new Date(current), original = new Date(anchor);
  if (!mode || !Number.isInteger(step) || step < 1 || step > 120 ||
      !validDate(current) || !validDate(anchor)) throw new Error('Invalid recurrence schedule');
  const [unit, count] = mode;
  if (unit === 'day') date.setUTCDate(date.getUTCDate() + count * step);
  else if (unit === 'weekday' || unit === 'weekend') {
    for (let i = 0; i < step; i++) {
      do { date.setUTCDate(date.getUTCDate() + 1); }
      while ((unit === 'weekday') !== (date.getUTCDay() >= 1 && date.getUTCDay() <= 5));
    }
  } else {
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + count * step);
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(unit === 'end' ? last : Math.min(last, Number(day) || original.getUTCDate()));
  }
  if (!(date > new Date(current))) throw new Error('Recurrence must advance');
  return date;
}
export function normalizeEndType(type) {
  return type === 'date' ? 'on_date' : (type || 'never');
}
export function isOccurrenceAllowed(t, due, generated = 0) {
  const end = normalizeEndType(t.repeat_end_type);
  // Count includes the original transaction, which is already in the ledger.
  if (end === 'after_n') return Number.isInteger(Number(t.repeat_occurrences_total)) &&
    generated + 1 < Number(t.repeat_occurrences_total);
  if (end === 'on_date') return validDate(t.repeat_end_date) &&
    new Date(due) <= new Date(t.repeat_end_date);
  return end === 'never';
}
export function nextAfterPause(t, now = new Date()) {
  let next = new Date(t.next_due_date || t.date);
  // Don't charge for occurrences missed while intentionally paused.
  let iterations = 0;
  while (next <= now || next <= new Date(t.date)) {
    if (++iterations > 20000) throw new Error('Recurrence schedule needs review');
    next = computeNextDue(next, t.repeat_frequency, t.repeat_interval, t.date, t.repeat_day_of_month);
  }
  return next;
}
export function validateSchedule(t) {
  if (!t.is_recurring) return;
  computeNextDue(t.date, t.repeat_frequency, t.repeat_interval, t.date, t.repeat_day_of_month);
  const end = normalizeEndType(t.repeat_end_type);
  if (!['never', 'on_date', 'after_n'].includes(end)) throw new Error('Invalid repeat end condition');
  if (end === 'on_date' && (!validDate(t.repeat_end_date) || new Date(t.repeat_end_date) < new Date(t.date)))
    throw new Error('Repeat end date must be on or after the transaction date');
  if (end === 'after_n' && (!Number.isInteger(Number(t.repeat_occurrences_total)) ||
      Number(t.repeat_occurrences_total) < 1 || Number(t.repeat_occurrences_total) > 10000))
    throw new Error('Repeat count must be between 1 and 10000');
  if (t.repeat_day_of_month != null && (!Number.isInteger(Number(t.repeat_day_of_month)) ||
      Number(t.repeat_day_of_month) < 1 || Number(t.repeat_day_of_month) > 31))
    throw new Error('Invalid repeat day of month');
}
