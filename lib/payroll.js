// Payroll: salary breakdown, Indian income-tax approximation, and the single
// "pay one employee for one month" operation used by the HR page, the legacy Team
// page and the automatic month-end job. Because they all go through payEmployee(),
// a month can never be paid twice (payslips has UNIQUE(team_member_id, pay_period)).
import { HttpError, round2 } from './http.js';
import { debitWallet } from './ledger.js';

// Simplified annual slabs (FY 2024-25), prorated to a month.
export function computeMonthlyTax(grossMonthly, regime = 'new') {
  const annualGross = grossMonthly * 12;
  let annualTax = 0;
  if (regime === 'old') {
    if (annualGross <= 250000) annualTax = 0;
    else if (annualGross <= 500000) annualTax = (annualGross - 250000) * 0.05;
    else if (annualGross <= 1000000) annualTax = 12500 + (annualGross - 500000) * 0.20;
    else annualTax = 112500 + (annualGross - 1000000) * 0.30;
  } else {
    if (annualGross <= 300000) annualTax = 0;
    else if (annualGross <= 600000) annualTax = (annualGross - 300000) * 0.05;
    else if (annualGross <= 900000) annualTax = 15000 + (annualGross - 600000) * 0.10;
    else if (annualGross <= 1200000) annualTax = 45000 + (annualGross - 900000) * 0.15;
    else if (annualGross <= 1500000) annualTax = 90000 + (annualGross - 1200000) * 0.20;
    else annualTax = 150000 + (annualGross - 1500000) * 0.30;
  }
  return Math.max(0, annualTax / 12);
}

// Members created on the old Team page only have monthly_payroll. Give them the
// standard 60% basic / 24% HRA / 16% allowances split.
export function salaryBreakdown(member) {
  let basic = Number(member.basic_salary || 0);
  let hra = Number(member.hra || 0);
  let allowances = Number(member.allowances || 0);
  if (basic + hra + allowances === 0 && Number(member.monthly_payroll || 0) > 0) {
    const mp = Number(member.monthly_payroll);
    basic = round2(mp * 0.60);
    hra = round2(mp * 0.24);
    allowances = round2(mp - basic - hra);
  }
  return { basic, hra, allowances };
}

export function computePayslip(member, daysPresent, workingDays, overtime = 0, bonus = 0) {
  const ratio = workingDays > 0 ? Math.min(1, Math.max(0, daysPresent / workingDays)) : 1;
  const base = salaryBreakdown(member);
  const basic = base.basic * ratio;
  const hra = base.hra * ratio;
  const allowances = base.allowances * ratio;
  const ot = Math.max(0, Number(overtime) || 0);
  const bn = Math.max(0, Number(bonus) || 0);
  const gross = basic + hra + allowances + ot + bn;
  const pf = basic * (Number(member.pf_percent ?? 12) / 100);
  const tax = computeMonthlyTax(gross, member.tax_regime || 'new');
  const net = Math.max(0, gross - pf - tax);
  return {
    basic: round2(basic),
    hra: round2(hra),
    allowances: round2(allowances),
    overtime: round2(ot),
    bonus: round2(bn),
    gross_salary: round2(gross),
    pf_deduction: round2(pf),
    tax_deduction: round2(tax),
    other_deductions: 0,
    net_salary: round2(net),
  };
}

export function daysInPeriod(period) {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function previousPeriod(d = new Date()) {
  const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  return `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
}

export function currentPeriod(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// How many days of `period` the member was employed. A member who joined after the
// period ended gets 0 (not paid for it); one who joined mid-month is prorated.
export function employedDaysInPeriod(joinDate, period) {
  const total = daysInPeriod(period);
  if (!joinDate) return total;
  const join = String(joinDate).slice(0, 10);
  const periodStart = `${period}-01`;
  const periodEnd = `${period}-${String(total).padStart(2, '0')}`;
  if (join > periodEnd) return 0;
  if (join <= periodStart) return total;
  const joinDay = Number(join.slice(8, 10));
  return total - joinDay + 1;
}

// Pays one employee for one month inside the caller's transaction.
// Throws HttpError on any problem (not found, already paid, insufficient funds).
export async function payEmployee(conn, {
  userId, memberId, period, workingDays, daysPresent, overtime = 0, bonus = 0,
  paymentDate, notes = null, descriptionPrefix = 'Payroll',
}) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new HttpError(400, 'pay_period must be in YYYY-MM format');
  const [members] = await conn.query(
    `SELECT * FROM team_members WHERE id = ? AND user_id = ? AND status = 'active' FOR UPDATE`,
    [memberId, userId],
  );
  if (!members.length) throw new HttpError(404, 'Employee not found');
  const member = members[0];

  const [dup] = await conn.query(
    'SELECT id FROM payslips WHERE team_member_id = ? AND pay_period = ?',
    [memberId, period],
  );
  if (dup.length) throw new HttpError(409, `${member.name} has already been paid for ${period}`);

  const wd = Number(workingDays);
  const dp = daysPresent === undefined || daysPresent === null || daysPresent === '' ? wd : Number(daysPresent);
  if (!Number.isFinite(wd) || wd <= 0 || wd > 31) throw new HttpError(400, 'working_days must be between 1 and 31');
  if (!Number.isFinite(dp) || dp < 0 || dp > wd) throw new HttpError(400, 'days_present must be between 0 and working_days');

  const slip = computePayslip(member, dp, wd, overtime, bonus);
  if (slip.net_salary <= 0) throw new HttpError(400, 'Net salary is zero — check the salary details');

  const description = `${descriptionPrefix} · ${member.name} (${member.role}) · ${period}`;
  const { balance, entryId } = await debitWallet(conn, {
    userId, amount: slip.net_salary, category: 'Payroll', date: paymentDate, description,
  });

  const [ps] = await conn.query(
    `INSERT INTO payslips
       (team_member_id, user_id, pay_period, working_days, days_present,
        basic, hra, allowances, overtime, bonus, gross_salary,
        pf_deduction, tax_deduction, other_deductions, net_salary,
        payment_status, payment_date, debit_entry_id, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?)`,
    [memberId, userId, period, wd, dp,
      slip.basic, slip.hra, slip.allowances, slip.overtime, slip.bonus, slip.gross_salary,
      slip.pf_deduction, slip.tax_deduction, slip.other_deductions, slip.net_salary,
      paymentDate, entryId, notes],
  );
  const [ph] = await conn.query(
    `INSERT INTO payroll_history (team_member_id, user_id, amount, payment_date, description, debit_entry_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [memberId, userId, slip.net_salary, paymentDate, description, entryId],
  );
  return {
    member, slip, payslipId: ps.insertId, payrollHistoryId: ph.insertId, debitEntryId: entryId, walletBalance: balance,
  };
}
