import {getEntitlement} from '../services/tier.js';
import cron from 'node-cron';
import { randomUUID } from 'node:crypto';
import { pool } from '../db/index.js';
import { computeNextDue, isOccurrenceAllowed, validateSchedule } from '../services/recurrence.js';

const MAX_PER_TEMPLATE = 50;
let running = false;

export async function processRecurringTransactions() {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    await pool.query('DELETE FROM deleted_transactions WHERE expires_at<=NOW()');
    const { rows: candidates } = await pool.query(`
      SELECT id FROM transactions WHERE is_recurring = true AND status = 'active'
      AND auto_create = true AND next_due_date IS NOT NULL AND next_due_date <= $1
      ORDER BY next_due_date LIMIT 500
    `, [now.toISOString()]);
    for (const { id } of candidates) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(`
          SELECT * FROM transactions WHERE id = $1 AND is_recurring = true
          AND status = 'active' AND auto_create = true
          AND next_due_date <= $2 FOR UPDATE SKIP LOCKED
        `, [id, now.toISOString()]);
        const t = rows[0];
        if (!t) { await client.query('ROLLBACK'); continue; }
        if(!(await getEntitlement(t.user_id,client))?.premium){await client.query("UPDATE transactions SET status='paused' WHERE id=$1",[id]);await client.query('COMMIT');continue;}
        try { validateSchedule(t); } catch {
          // Older unsupported or incomplete templates need user review, never guess.
          await client.query("UPDATE transactions SET status = 'paused' WHERE id = $1", [id]);
          await client.query('COMMIT');
          continue;
        }
        let due = new Date(t.next_due_date), generated = Number(t.repeat_occurrences_current || 0);
        let status = 'active', processed = 0;
        // The parent itself is the first posted transaction. Do not repost it.
        if (due <= new Date(t.date)) {
          due = computeNextDue(t.date, t.repeat_frequency, t.repeat_interval, t.date, t.repeat_day_of_month);
        }
        while (due <= now && processed++ < MAX_PER_TEMPLATE) {
          if (!isOccurrenceAllowed(t, due, generated)) { status = 'completed'; break; }
          const dueISO = due.toISOString();
          // Support older interrupted runs without duplicating posted occurrences.
          const existing = await client.query(
            'SELECT 1 FROM transactions WHERE user_id = $1 AND repeat_group_id = $2 AND date = $3 LIMIT 1',
            [t.user_id, t.id, dueISO]);
          if (!existing.rowCount) {
            await client.query(`INSERT INTO transactions (
              id, user_id, type, amount, category_id, subcategory_id, account_id, to_account_id,
              title, note, date, photo, is_recurring, repeat_group_id, payment_method
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,false,$13,$14)`,
              [randomUUID(), t.user_id, t.type, t.amount, t.category_id, t.subcategory_id, t.account_id,
                t.to_account_id, t.title, t.note, dueISO, t.photo, t.id, t.payment_method??null]);
          }
          generated++;
          due = computeNextDue(due, t.repeat_frequency, t.repeat_interval, t.date, t.repeat_day_of_month);
        }
        if (!isOccurrenceAllowed(t, due, generated)) status = 'completed';
        await client.query(
          'UPDATE transactions SET next_due_date = $1, repeat_occurrences_current = $2, status = $3 WHERE id = $4',
          [status === 'completed' ? null : due.toISOString(), generated, status, id]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[recurrence] Failed to process schedule', id, error.message);
      } finally { client.release(); }
    }
  } catch (error) {
    console.error('[recurrence] Worker error:', error.message);
  } finally { running = false; }
}
export function initRecurrenceCron() {
  void processRecurringTransactions();
  cron.schedule('*/15 * * * *', () => { void processRecurringTransactions(); });
}
