// HR & Payroll routes, mounted at /api/hr.
import express from 'express';
import { withTransaction } from '../lib/db.js';
import {
  asyncHandler, HttpError, parseId, parseDate, optionalDate, oneOf, optionalText, requireText, todayLocal, round2,
} from '../lib/http.js';
import { computePayslip, payEmployee, salaryBreakdown } from '../lib/payroll.js';

// Kept for older imports (scripts/seed_demo_data.js).
export { computePayslip, computeMonthlyTax } from '../lib/payroll.js';

const ATTENDANCE = ['present', 'absent', 'leave', 'remote', 'holiday'];
const LEAVE_TYPES = ['casual', 'sick', 'earned', 'unpaid', 'maternity', 'paternity'];
const LEAVE_STATUSES = ['pending', 'approved', 'rejected'];
const STAGES = ['applied', 'shortlisted', 'interview', 'offer', 'hired', 'rejected'];

function money(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'Salary amounts must be zero or positive numbers');
  return round2(n);
}

function readEmployee(e) {
  const basic = money(e.basic_salary);
  const hra = money(e.hra);
  const allowances = money(e.allowances);
  const breakdownTotal = round2(basic + hra + allowances);
  const monthly = breakdownTotal > 0 ? breakdownTotal : money(e.monthly_payroll);
  if (monthly <= 0) throw new HttpError(400, 'Enter a monthly salary (or basic / HRA / allowances)');
  const pf = e.pf_percent === undefined || e.pf_percent === '' ? 12 : Number(e.pf_percent);
  if (!Number.isFinite(pf) || pf < 0 || pf > 100) throw new HttpError(400, 'PF % must be between 0 and 100');
  return {
    name: requireText(e.name, 'Name', 100),
    role: requireText(e.role, 'Role', 100),
    monthly_payroll: monthly,
    department: optionalText(e.department, 100),
    notes: optionalText(e.notes),
    employee_code: optionalText(e.employee_code, 20),
    email: optionalText(e.email, 160),
    phone: optionalText(e.phone, 40),
    joining_date: optionalDate(e.joining_date, 'joining_date'),
    bank_account: optionalText(e.bank_account, 40),
    ifsc: optionalText(e.ifsc, 20),
    pan: optionalText(e.pan, 20),
    tax_regime: e.tax_regime ? oneOf(e.tax_regime, ['old', 'new'], 'tax_regime') : 'new',
    basic_salary: basic,
    hra,
    allowances,
    pf_percent: pf,
    work_mode: e.work_mode ? oneOf(e.work_mode, ['onsite', 'remote', 'hybrid'], 'work_mode') : 'onsite',
  };
}

const EMPLOYEE_COLUMNS = ['name', 'role', 'monthly_payroll', 'department', 'notes', 'employee_code', 'email', 'phone',
  'joining_date', 'bank_account', 'ifsc', 'pan', 'tax_regime', 'basic_salary', 'hra', 'allowances', 'pf_percent', 'work_mode'];

export function createHRRouter({ pool, requireAuth }) {
  const router = express.Router();
  router.use(requireAuth);

  async function ownMember(userId, memberId, conn = pool) {
    const [rows] = await conn.query('SELECT * FROM team_members WHERE id = ? AND user_id = ?', [memberId, userId]);
    if (!rows.length) throw new HttpError(404, 'Employee not found');
    return rows[0];
  }

  // ---------------- Employees ----------------

  router.get('/employees', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT * FROM team_members WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC, id DESC`, [req.user.id]);
    res.json({ success: true, employees: rows });
  }));

  router.post('/employees', asyncHandler(async (req, res) => {
    const e = readEmployee(req.body || {});
    if (!e.joining_date) e.joining_date = todayLocal();
    const [r] = await pool.query(
      `INSERT INTO team_members (user_id, ${EMPLOYEE_COLUMNS.join(', ')}) VALUES (?, ${EMPLOYEE_COLUMNS.map(() => '?').join(', ')})`,
      [req.user.id, ...EMPLOYEE_COLUMNS.map((c) => e[c])]);
    res.status(201).json({ success: true, employee_id: r.insertId });
  }));

  router.put('/employees/:id', asyncHandler(async (req, res) => {
    const e = readEmployee(req.body || {});
    const id = parseId(req.params.id);
    const existing = await ownMember(req.user.id, id);
    if (!e.joining_date) e.joining_date = existing.joining_date;
    await pool.query(
      `UPDATE team_members SET ${EMPLOYEE_COLUMNS.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND user_id = ?`,
      [...EMPLOYEE_COLUMNS.map((c) => e[c]), id, req.user.id]);
    res.json({ success: true });
  }));

  router.delete('/employees/:id', asyncHandler(async (req, res) => {
    const [r] = await pool.query(`UPDATE team_members SET status = 'inactive' WHERE id = ? AND user_id = ?`,
      [parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Employee not found');
    res.json({ success: true });
  }));

  // ---------------- Attendance ----------------

  router.get('/attendance', asyncHandler(async (req, res) => {
    const where = ['a.user_id = ?'];
    const params = [req.user.id];
    if (req.query.from) { where.push('a.attendance_date >= ?'); params.push(parseDate(req.query.from, 'from')); }
    if (req.query.to) { where.push('a.attendance_date <= ?'); params.push(parseDate(req.query.to, 'to')); }
    if (req.query.team_member_id) { where.push('a.team_member_id = ?'); params.push(parseId(req.query.team_member_id, 'team_member_id')); }
    const [rows] = await pool.query(
      `SELECT a.*, tm.name AS member_name, tm.role AS member_role
       FROM attendance a JOIN team_members tm ON a.team_member_id = tm.id
       WHERE ${where.join(' AND ')}
       ORDER BY a.attendance_date DESC, tm.name ASC`, params);
    res.json({ success: true, attendance: rows });
  }));

  router.post('/attendance', asyncHandler(async (req, res) => {
    const memberId = parseId(req.body.team_member_id, 'team_member_id');
    const date = parseDate(req.body.attendance_date, 'attendance_date');
    const status = oneOf(req.body.status, ATTENDANCE, 'status');
    const hours = Number(req.body.hours_worked) || 0;
    if (hours < 0 || hours > 24) throw new HttpError(400, 'hours_worked must be between 0 and 24');
    await ownMember(req.user.id, memberId);
    await pool.query(
      `INSERT INTO attendance (team_member_id, user_id, attendance_date, status, hours_worked, notes)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status = VALUES(status), hours_worked = VALUES(hours_worked), notes = VALUES(notes)`,
      [memberId, req.user.id, date, status, hours, optionalText(req.body.notes)]);
    res.json({ success: true });
  }));

  // ---------------- Leaves ----------------

  router.get('/leaves', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT l.*, tm.name AS member_name, tm.role AS member_role
       FROM leaves l JOIN team_members tm ON l.team_member_id = tm.id
       WHERE l.user_id = ? ORDER BY l.created_at DESC, l.id DESC`, [req.user.id]);
    res.json({ success: true, leaves: rows });
  }));

  router.post('/leaves', asyncHandler(async (req, res) => {
    const memberId = parseId(req.body.team_member_id, 'team_member_id');
    const leaveType = oneOf(req.body.leave_type, LEAVE_TYPES, 'leave_type');
    const start = parseDate(req.body.start_date, 'start_date');
    const end = parseDate(req.body.end_date, 'end_date');
    if (end < start) throw new HttpError(400, 'End date cannot be before the start date');
    const status = req.body.status ? oneOf(req.body.status, LEAVE_STATUSES, 'status') : 'pending';
    await ownMember(req.user.id, memberId);
    const [r] = await pool.query(
      `INSERT INTO leaves (team_member_id, user_id, leave_type, start_date, end_date, reason, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [memberId, req.user.id, leaveType, start, end, optionalText(req.body.reason), status]);
    res.status(201).json({ success: true, leave_id: r.insertId });
  }));

  router.put('/leaves/:id/status', asyncHandler(async (req, res) => {
    const status = oneOf(req.body.status, LEAVE_STATUSES, 'status');
    const [r] = await pool.query('UPDATE leaves SET status = ?, approved_by = ? WHERE id = ? AND user_id = ?',
      [status, req.user.id, parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Leave not found');
    res.json({ success: true });
  }));

  // ---------------- Appraisals ----------------

  router.get('/appraisals', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT a.*, tm.name AS member_name, tm.role AS member_role
       FROM appraisals a JOIN team_members tm ON a.team_member_id = tm.id
       WHERE a.user_id = ? ORDER BY a.created_at DESC, a.id DESC`, [req.user.id]);
    res.json({ success: true, appraisals: rows });
  }));

  // A salary increment is added to basic pay. For members that only have a monthly
  // amount, the 60/24/16 breakdown is written out first so their existing salary is kept.
  router.post('/appraisals', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const memberId = parseId(req.body.team_member_id, 'team_member_id');
    const rating = req.body.rating === undefined || req.body.rating === '' || req.body.rating === null
      ? null : Number(req.body.rating);
    if (rating !== null && (!Number.isFinite(rating) || rating < 0 || rating > 5)) {
      throw new HttpError(400, 'Rating must be between 0 and 5');
    }
    const increment = money(req.body.salary_increment);
    const promotion = optionalText(req.body.promotion_to_role, 120);

    const id = await withTransaction(pool, async (conn) => {
      const [members] = await conn.query('SELECT * FROM team_members WHERE id = ? AND user_id = ? FOR UPDATE', [memberId, userId]);
      if (!members.length) throw new HttpError(404, 'Employee not found');
      const member = members[0];
      const [r] = await conn.query(
        `INSERT INTO appraisals (team_member_id, user_id, review_period, goals, rating, comments, promotion_to_role, salary_increment)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [memberId, userId, optionalText(req.body.review_period, 20), optionalText(req.body.goals), rating,
          optionalText(req.body.comments), promotion, increment]);
      if (increment > 0) {
        const b = salaryBreakdown(member);
        const basic = round2(b.basic + increment);
        await conn.query(
          'UPDATE team_members SET basic_salary = ?, hra = ?, allowances = ?, monthly_payroll = ? WHERE id = ?',
          [basic, b.hra, b.allowances, round2(basic + b.hra + b.allowances), memberId]);
      }
      if (promotion) await conn.query('UPDATE team_members SET role = ? WHERE id = ?', [promotion, memberId]);
      return r.insertId;
    });
    res.status(201).json({ success: true, appraisal_id: id });
  }));

  // ---------------- Recruitment ----------------

  router.get('/job-postings', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT jp.*, (SELECT COUNT(*) FROM applicants a WHERE a.job_posting_id = jp.id) AS applicant_count
       FROM job_postings jp WHERE jp.user_id = ? ORDER BY jp.created_at DESC, jp.id DESC`, [req.user.id]);
    res.json({ success: true, job_postings: rows });
  }));

  router.post('/job-postings', asyncHandler(async (req, res) => {
    const [r] = await pool.query(
      'INSERT INTO job_postings (user_id, title, department, description, status) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, requireText(req.body.title, 'Title', 160), optionalText(req.body.department, 80),
        optionalText(req.body.description), req.body.status ? oneOf(req.body.status, ['open', 'closed'], 'status') : 'open']);
    res.status(201).json({ success: true, job_posting_id: r.insertId });
  }));

  router.put('/job-postings/:id', asyncHandler(async (req, res) => {
    const [r] = await pool.query(
      'UPDATE job_postings SET title = ?, department = ?, description = ?, status = ? WHERE id = ? AND user_id = ?',
      [requireText(req.body.title, 'Title', 160), optionalText(req.body.department, 80), optionalText(req.body.description),
        req.body.status ? oneOf(req.body.status, ['open', 'closed'], 'status') : 'open', parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Posting not found');
    res.json({ success: true });
  }));

  router.get('/applicants', asyncHandler(async (req, res) => {
    const where = ['a.user_id = ?'];
    const params = [req.user.id];
    if (req.query.job_posting_id) { where.push('a.job_posting_id = ?'); params.push(parseId(req.query.job_posting_id, 'job_posting_id')); }
    const [rows] = await pool.query(
      `SELECT a.*, jp.title AS job_title FROM applicants a JOIN job_postings jp ON a.job_posting_id = jp.id
       WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC, a.id DESC`, params);
    res.json({ success: true, applicants: rows });
  }));

  router.post('/applicants', asyncHandler(async (req, res) => {
    const postingId = parseId(req.body.job_posting_id, 'job_posting_id');
    const [posts] = await pool.query('SELECT id FROM job_postings WHERE id = ? AND user_id = ?', [postingId, req.user.id]);
    if (!posts.length) throw new HttpError(404, 'Job posting not found');
    const [r] = await pool.query(
      `INSERT INTO applicants (job_posting_id, user_id, name, email, phone, resume_url, stage, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [postingId, req.user.id, requireText(req.body.name, 'Name', 160), optionalText(req.body.email, 160),
        optionalText(req.body.phone, 40), optionalText(req.body.resume_url, 500),
        req.body.stage ? oneOf(req.body.stage, STAGES, 'stage') : 'applied', optionalText(req.body.notes)]);
    res.status(201).json({ success: true, applicant_id: r.insertId });
  }));

  router.put('/applicants/:id/stage', asyncHandler(async (req, res) => {
    const [r] = await pool.query('UPDATE applicants SET stage = ? WHERE id = ? AND user_id = ?',
      [oneOf(req.body.stage, STAGES, 'stage'), parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Applicant not found');
    res.json({ success: true });
  }));

  // ---------------- Payroll ----------------

  router.post('/payroll/preview', asyncHandler(async (req, res) => {
    const memberId = parseId(req.body.team_member_id, 'team_member_id');
    const wd = Number(req.body.working_days);
    if (!Number.isFinite(wd) || wd <= 0 || wd > 31) throw new HttpError(400, 'working_days must be between 1 and 31');
    const dp = req.body.days_present === undefined || req.body.days_present === '' ? wd : Number(req.body.days_present);
    if (!Number.isFinite(dp) || dp < 0 || dp > wd) throw new HttpError(400, 'days_present must be between 0 and working_days');
    const member = await ownMember(req.user.id, memberId);
    if (member.status !== 'active') throw new HttpError(404, 'Employee not found');
    const payslip = computePayslip(member, dp, wd, Number(req.body.overtime) || 0, Number(req.body.bonus) || 0);
    res.json({ success: true, member, payslip });
  }));

  router.post('/payroll/run', asyncHandler(async (req, res) => {
    const b = req.body;
    const memberId = parseId(b.team_member_id, 'team_member_id');
    const paymentDate = b.payment_date ? parseDate(b.payment_date, 'payment_date') : todayLocal();
    const r = await withTransaction(pool, (conn) => payEmployee(conn, {
      userId: req.user.id,
      memberId,
      period: String(b.pay_period || ''),
      workingDays: b.working_days,
      daysPresent: b.days_present,
      overtime: Number(b.overtime) || 0,
      bonus: Number(b.bonus) || 0,
      paymentDate,
      notes: optionalText(b.notes),
    }));
    res.status(201).json({
      success: true, payslip_id: r.payslipId, debit_entry_id: r.debitEntryId, payslip: r.slip, member_name: r.member.name,
    });
  }));

  router.get('/payslips', asyncHandler(async (req, res) => {
    const where = ['p.user_id = ?'];
    const params = [req.user.id];
    if (req.query.team_member_id) { where.push('p.team_member_id = ?'); params.push(parseId(req.query.team_member_id, 'team_member_id')); }
    if (req.query.pay_period) { where.push('p.pay_period = ?'); params.push(String(req.query.pay_period)); }
    const [rows] = await pool.query(
      `SELECT p.*, tm.name AS member_name, tm.role AS member_role
       FROM payslips p JOIN team_members tm ON p.team_member_id = tm.id
       WHERE ${where.join(' AND ')}
       ORDER BY p.payment_date DESC, p.created_at DESC, p.id DESC`, params);
    res.json({ success: true, payslips: rows });
  }));

  router.get('/stats', asyncHandler(async (req, res) => {
    const u = req.user.id;
    const [[stats]] = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM team_members WHERE user_id = ? AND status = 'active') AS active_employees,
         (SELECT COALESCE(SUM(monthly_payroll), 0) FROM team_members WHERE user_id = ? AND status = 'active') AS monthly_outflow,
         (SELECT COUNT(*) FROM leaves WHERE user_id = ? AND status = 'pending') AS pending_leaves,
         (SELECT COUNT(*) FROM job_postings WHERE user_id = ? AND status = 'open') AS open_postings,
         (SELECT COUNT(*) FROM payslips WHERE user_id = ? AND payment_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')) AS payslips_this_month,
         (SELECT COALESCE(SUM(net_salary), 0) FROM payslips WHERE user_id = ? AND payment_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)) AS paid_30d`,
      [u, u, u, u, u, u]);
    res.json({ success: true, stats });
  }));

  return router;
}
