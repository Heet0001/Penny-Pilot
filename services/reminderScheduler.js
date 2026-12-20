// Hourly reminder job.
//  1. For debts, invoices and purchase orders due within the next 8 days, create
//     reminder rows 7, 3, 1 and 0 days before the due date (only ones not already past).
//  2. Turn every reminder whose time has come into an in-app notification — unless the
//     item has been settled in the meantime, in which case the reminder is dismissed.
import { toSqlDateTime } from '../lib/http.js';
import { markOverdueInvoices } from '../routes/clients.js';

const OFFSETS_DAYS = [7, 3, 1, 0];

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

// 09:00 local time, `offset` days before `dueDate` ('YYYY-MM-DD').
function remindAtFor(dueDate, offset) {
  const [y, m, d] = String(dueDate).slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d - offset, 9, 0, 0);
}

async function seed(pool, refType, items, describe) {
  const today = startOfToday();
  for (const item of items) {
    for (const offset of OFFSETS_DAYS) {
      const at = remindAtFor(item.due, offset);
      if (at < today) continue; // never back-fill reminders for days already gone
      const { title, body } = describe(item, offset);
      await pool.query(
        `INSERT IGNORE INTO reminders (user_id, ref_type, ref_id, remind_at, title, body) VALUES (?, ?, ?, ?, ?, ?)`,
        [item.user_id, refType, item.id, toSqlDateTime(at), title, body]);
    }
  }
}

const inDays = (offset) => (offset === 0 ? 'today' : `in ${offset} day${offset === 1 ? '' : 's'}`);

async function seedAll(pool) {
  const [debts] = await pool.query(
    `SELECT id, user_id, due_date AS due, counterparty, debt_type, remaining_amount FROM debts
     WHERE status IN ('active','partially_paid') AND due_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 8 DAY)`);
  await seed(pool, 'debt', debts, (d, offset) => ({
    title: `Debt due ${inDays(offset)}: ${d.debt_type === 'given' ? 'collect from' : 'pay to'} ${d.counterparty || 'counterparty'}`,
    body: `Remaining principal: ₹${Number(d.remaining_amount).toFixed(2)}. Due ${d.due}.`,
  }));

  const [invoices] = await pool.query(
    `SELECT i.id, i.created_by AS user_id, i.due_date AS due, i.amount, c.first_name, c.last_name, c.company_name
     FROM invoices i JOIN customers c ON i.client_id = c.id
     WHERE i.status IN ('draft','sent','overdue') AND i.created_by IS NOT NULL
       AND i.due_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 8 DAY)`);
  await seed(pool, 'invoice', invoices, (inv, offset) => {
    const client = inv.company_name || `${inv.first_name || ''} ${inv.last_name || ''}`.trim() || 'Client';
    return { title: `Invoice due ${inDays(offset)} from ${client}`, body: `Amount: ₹${Number(inv.amount).toFixed(2)}. Due ${inv.due}.` };
  });

  const [pos] = await pool.query(
    `SELECT id, user_id, expected_date AS due, po_number, total_amount FROM purchase_orders
     WHERE status IN ('approved','pending_approval')
       AND expected_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 8 DAY)`);
  await seed(pool, 'purchase_order', pos, (po, offset) => ({
    title: offset === 0 ? `PO ${po.po_number} delivery expected today` : `PO ${po.po_number} expected ${inDays(offset)}`,
    body: `Total: ₹${Number(po.total_amount).toFixed(2)}.`,
  }));
}

async function stillOpen(pool, r) {
  const checks = {
    debt: "SELECT 1 FROM debts WHERE id = ? AND status IN ('active','partially_paid')",
    invoice: "SELECT 1 FROM invoices WHERE id = ? AND status IN ('draft','sent','overdue')",
    purchase_order: "SELECT 1 FROM purchase_orders WHERE id = ? AND status IN ('approved','pending_approval')",
  };
  if (!checks[r.ref_type]) return true;
  const [rows] = await pool.query(checks[r.ref_type], [r.ref_id]);
  return rows.length > 0;
}

async function dispatch(pool) {
  const [due] = await pool.query(
    `SELECT * FROM reminders WHERE status = 'pending' AND remind_at <= ? ORDER BY remind_at LIMIT 200`,
    [toSqlDateTime(new Date())]);
  let sent = 0;
  for (const r of due) {
    try {
      if (!(await stillOpen(pool, r))) {
        await pool.query(`UPDATE reminders SET status = 'dismissed' WHERE id = ?`, [r.id]);
        continue;
      }
      await pool.query(
        `INSERT INTO notifications (user_id, ref_type, ref_id, title, body, severity) VALUES (?, ?, ?, ?, ?, 'warning')`,
        [r.user_id, r.ref_type, r.ref_id, r.title, r.body]);
      await pool.query(`UPDATE reminders SET status = 'sent', sent_at = NOW() WHERE id = ?`, [r.id]);
      sent += 1;
    } catch (e) {
      console.warn('[REMINDER] dispatch failed for id', r.id, e.message);
    }
  }
  if (sent) console.log(`[REMINDER] Sent ${sent} reminder${sent === 1 ? '' : 's'}.`);
}

export async function runReminderTick(pool) {
  try {
    await markOverdueInvoices(pool);
    await seedAll(pool);
    await dispatch(pool);
  } catch (err) {
    console.error('[REMINDER] tick failed:', err.message);
  }
}

export function startReminderScheduler(pool) {
  const first = setTimeout(() => runReminderTick(pool), 30 * 1000);
  const every = setInterval(() => runReminderTick(pool), 60 * 60 * 1000);
  first.unref();
  every.unref();
  console.log('[REMINDER] Scheduler started (runs every 60 minutes).');
}
