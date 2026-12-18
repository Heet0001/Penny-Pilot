// Automatic month-end payroll.
//
// After a month ends, every active employee is paid for THAT month (e.g. on 1 Dec the
// November salary is paid). Employees who joined during the month get a prorated
// salary; employees who joined after it ended are not paid for it. Anyone already paid
// for the month — manually from the HR or Team page, or by an earlier run — is skipped,
// because all payments go through payEmployee() and payslips is unique per month.
//
// If the wallet cannot cover a salary, the employee is skipped and one "Salary pending"
// notification is raised for that month; the job retries every 6 hours.
import { withTransaction } from '../lib/db.js';
import { HttpError, todayLocal } from '../lib/http.js';
import { payEmployee, previousPeriod, daysInPeriod, employedDaysInPeriod } from '../lib/payroll.js';

async function notify(pool, userId, memberId, title, body, severity) {
  await pool.query(
    `INSERT INTO notifications (user_id, ref_type, ref_id, title, body, severity) VALUES (?, 'payroll', ?, ?, ?, ?)`,
    [userId, memberId, title, body, severity]);
}

export async function runPayrollTick(pool, now = new Date()) {
  const period = previousPeriod(now);
  const workingDays = daysInPeriod(period);
  const payDate = todayLocal(now);
  let members;
  try {
    [members] = await pool.query(
      `SELECT tm.id, tm.user_id, tm.name, COALESCE(tm.joining_date, DATE(tm.created_at)) AS join_date
       FROM team_members tm
       WHERE tm.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM payslips p WHERE p.team_member_id = tm.id AND p.pay_period = ?)`,
      [period]);
  } catch (e) {
    console.error('[PAYROLL] could not list employees:', e.message);
    return { paid: 0, pending: 0 };
  }

  let paid = 0;
  let pending = 0;
  for (const m of members) {
    const daysPresent = employedDaysInPeriod(m.join_date, period);
    if (daysPresent <= 0) continue;
    try {
      const r = await withTransaction(pool, (conn) => payEmployee(conn, {
        userId: m.user_id, memberId: m.id, period, workingDays, daysPresent,
        paymentDate: payDate, notes: 'Automatic month-end payroll', descriptionPrefix: 'Auto Payroll',
      }));
      paid += 1;
      await notify(pool, m.user_id, m.id, `Salary paid · ${m.name}`,
        `₹${r.slip.net_salary.toFixed(2)} net salary for ${period} was paid automatically from your wallet.`, 'success');
    } catch (err) {
      if (err instanceof HttpError && err.status === 400 && err.extra && err.extra.required !== undefined) {
        pending += 1;
        const title = `Salary pending · ${m.name}`;
        const [existing] = await pool.query(
          `SELECT id FROM notifications WHERE user_id = ? AND ref_type = 'payroll' AND ref_id = ? AND title = ?
             AND body LIKE ?`, [m.user_id, m.id, title, `%${period}%`]);
        if (!existing.length) {
          await notify(pool, m.user_id, m.id, title,
            `Could not pay the ${period} salary (₹${err.extra.required.toFixed(2)}): wallet balance ₹${err.extra.available.toFixed(2)} is too low. Top up your wallet and it will be paid automatically.`,
            'danger');
        }
      } else if (!(err instanceof HttpError && err.status === 409)) {
        console.warn(`[PAYROLL] error paying ${m.name}:`, err.message);
      }
    }
  }
  if (paid || pending) console.log(`[PAYROLL] ${period}: ${paid} paid, ${pending} pending (insufficient funds).`);
  return { paid, pending };
}

export function startPayrollScheduler(pool) {
  const first = setTimeout(() => runPayrollTick(pool), 45 * 1000);
  const every = setInterval(() => runPayrollTick(pool), 6 * 60 * 60 * 1000);
  first.unref();
  every.unref();
  console.log('[PAYROLL] Month-end payroll scheduler started (checks every 6 hours).');
}
