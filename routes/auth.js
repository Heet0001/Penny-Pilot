// Sign up / sign in / current user.
import express from 'express';
import bcrypt from 'bcrypt';
import {
  asyncHandler, HttpError, requireText,
} from '../lib/http.js';
import {
  signToken, requireAuth, tooManyLoginAttempts, recordFailedLogin, clearLoginAttempts,
} from '../lib/auth.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Same rules the sign-up form shows.
export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < 8) return 'Password must be at least 8 characters long';
  if (password.length > 72) return 'Password must be at most 72 characters long';
  if (!/[A-Z]/.test(password)) return 'Password must contain at least one uppercase letter';
  if (!/[^A-Za-z0-9\s]/.test(password)) return 'Password must contain at least one special character';
  if ((password.match(/[0-9]/g) || []).length < 3) return 'Password must contain at least 3 numbers';
  return null;
}

export function createAuthRouter({ pool }) {
  const router = express.Router();

  router.post('/signup', asyncHandler(async (req, res) => {
    const name = requireText(req.body.name, 'Name', 100);
    const email = requireText(req.body.email, 'Email', 100).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Please enter a valid email address');
    const problem = passwordProblem(req.body.password);
    if (problem) throw new HttpError(400, problem);

    const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [email]);
    if (existing.length) throw new HttpError(400, 'Email already exists');

    const hash = await bcrypt.hash(req.body.password, 10);
    let userId;
    try {
      const [r] = await pool.query('INSERT INTO users (name, email, password) VALUES (?, ?, ?)', [name, email, hash]);
      userId = r.insertId;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw new HttpError(400, 'Email already exists');
      throw err;
    }
    await pool.query('INSERT IGNORE INTO wallet (user_id, balance) VALUES (?, 0)', [userId]);
    await pool.query('INSERT IGNORE INTO emergency_fund (user_id, balance) VALUES (?, 0)', [userId]);
    res.status(201).json({ success: true, message: 'User registered successfully. Please sign in.' });
  }));

  router.post('/signin', asyncHandler(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!email || !password) throw new HttpError(400, 'Email and password are required');

    const limiterKey = `${req.ip}|${email}`;
    if (tooManyLoginAttempts(limiterKey)) {
      throw new HttpError(429, 'Too many failed attempts. Please wait 15 minutes and try again.');
    }

    const [rows] = await pool.query(
      'SELECT id, name, email, password, token_version, deleted_at FROM users WHERE email = ?', [email]);
    const row = rows[0];
    const ok = row && !row.deleted_at && /^\$2[aby]\$/.test(row.password) && await bcrypt.compare(password, row.password);
    if (!ok) {
      recordFailedLogin(limiterKey);
      throw new HttpError(401, 'Invalid email or password');
    }
    clearLoginAttempts(limiterKey);
    const user = { id: row.id, name: row.name, email: row.email };
    res.json({ success: true, user, token: signToken({ ...user, token_version: row.token_version }) });
  }));

  // Tokens are stateless; the client just forgets it. Kept for compatibility.
  router.post('/logout', (req, res) => {
    res.json({ success: true, message: 'Logout successful' });
  });

  router.get('/api/me', requireAuth, (req, res) => {
    res.json({ success: true, user: req.user });
  });

  return router;
}
