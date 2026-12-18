// Team page (simple team list + "pay salary"). Paying goes through the same
// payEmployee() as the HR module, so the Team page, the HR page and the automatic
// month-end payroll can never pay the same person twice for the same month.
import express from 'express';
import { withTransaction } from '../lib/db.js';
import {
  asyncHandler, HttpError, parseAmount, parseId, requireText, optionalText, todayLocal, parseDate,
} from '../lib/http.js';
import { payEmployee, currentPeriod, daysInPeriod } from '../lib/payroll.js';

export function createTeamRouter({ pool, requireAuth }) {
  const router = express.Router();
  router.use(['/api/team-members', '/api/payroll-history', '/api/payroll-stats'], requireAuth);

  router.get('/api/team-members', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT tm.*,
         (SELECT payment_date FROM payroll_history WHERE team_member_id = tm.id ORDER BY payment_date DESC, id DESC LIMIT 1) AS last_paid_at
       FROM team_members tm
       WHERE tm.user_id = ? AND tm.status = 'active'
       ORDER BY tm.created_at DESC, tm.id DESC`, [req.user.id]);
    res.json({ success: true, team_members: rows });
  }));

  function readMember(body) {
    return {
      name: requireText(body.name, 'Name', 100),
      role: requireText(body.role, 'Role', 100),
      monthly_payroll: parseAmount(body.monthly_payroll, 'monthly_payroll'),
      department: optionalText(body.department, 100),
      notes: optionalText(body.notes),
    };
  }

  router.post('/api/team-members', asyncHandler(async (req, res) => {
    const m = readMember(req.body);
    const [r] = await pool.query(
      `INSERT INTO team_members (user_id, name, role, monthly_payroll, department, notes, joining_date)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, m.name, m.role, m.monthly_payroll, m.department, m.notes, todayLocal()]);
    res.status(201).json({ success: true, message: 'Team member created successfully', team_member_id: r.insertId });
  }));

  // Changing the monthly amount clears any old salary breakdown so the new amount is
  // what actually gets paid (the breakdown is re-derived as 60/24/16).
  router.put('/api/team-members/:id', asyncHandler(async (req, res) => {
    const m = readMember(req.body);
    const id = parseId(req.params.id);
    const [rows] = await pool.query('SELECT monthly_payroll FROM team_members WHERE id = ? AND user_id = ?', [id, req.user.id]);
    if (!rows.length) throw new HttpError(404, 'Team member not found');
    const amountChanged = Number(rows[0].monthly_payroll) !== m.monthly_payroll;
    await pool.query(
      `UPDATE team_members SET name = ?, role = ?, monthly_payroll = ?, department = ?, notes = ?
         ${amountChanged ? ', basic_salary = 0, hra = 0, allowances = 0' : ''}
       WHERE id = ? AND user_id = ?`,
      [m.name, m.role, m.monthly_payroll, m.department, m.notes, id, req.user.id]);
    res.json({ success: true, message: 'Team member updated successfully' });
  }));

  router.delete('/api/team-members/:id', asyncHandler(async (req, res) => {
    const [r] = await pool.query(
      `UPDATE team_members SET status = 'inactive' WHERE id = ? AND user_id = ?`, [parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Team member not found');
    res.json({ success: true, message: 'Team member deleted successfully' });
  }));

  // Pays the current month in full.
  router.post('/api/team-members/:id/pay', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const memberId = parseId(req.params.id);
    const paymentDate = req.body.payment_date ? parseDate(req.body.payment_date, 'payment_date') : todayLocal();
    const period = paymentDate.slice(0, 7) || currentPeriod();
    const days = daysInPeriod(period);
    const r = await withTransaction(pool, (conn) => payEmployee(conn, {
      userId, memberId, period, workingDays: days, daysPresent: days, paymentDate,
      notes: optionalText(req.body.description),
    }));
    res.status(201).json({
      success: true,
      message: 'Payroll processed successfully',
      payroll_id: r.payrollHistoryId,
      payslip_id: r.payslipId,
      debit_entry_id: r.debitEntryId,
      amount: r.slip.net_salary,
      new_wallet_balance: r.walletBalance,
    });
  }));

  router.get('/api/payroll-history', asyncHandler(async (req, res) => {
    const params = [req.user.id];
    let sql = `SELECT ph.*, tm.name AS member_name, tm.role AS member_role
               FROM payroll_history ph JOIN team_members tm ON ph.team_member_id = tm.id
               WHERE ph.user_id = ?`;
    if (req.query.team_member_id) {
      sql += ' AND ph.team_member_id = ?';
      params.push(parseId(req.query.team_member_id, 'team_member_id'));
    }
    sql += ' ORDER BY ph.payment_date DESC, ph.created_at DESC, ph.id DESC LIMIT ?';
    params.push(Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500));
    const [rows] = await pool.query(sql, params);
    res.json({ success: true, payroll_history: rows, total_count: rows.length });
  }));

  // Separate sub-queries: joining payments to members would multiply the payroll total.
  router.get('/api/payroll-stats', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const [[stats]] = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM team_members WHERE user_id = ? AND status = 'active') AS total_team_members,
         (SELECT COALESCE(SUM(monthly_payroll), 0) FROM team_members WHERE user_id = ? AND status = 'active') AS total_monthly_payroll,
         (SELECT COALESCE(SUM(amount), 0) FROM payroll_history
            WHERE user_id = ? AND payment_date >= DATE_SUB(CURDATE(), INTERVAL 1 MONTH)) AS last_month_paid`,
      [userId, userId, userId]);
    res.json({ success: true, stats });
  }));

  return router;
}
