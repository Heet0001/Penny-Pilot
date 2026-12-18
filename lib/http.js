// HTTP helpers: an error type that carries a status code, an async route wrapper,
// and small input validators.

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// Wrap an async route handler so thrown errors reach the error middleware.
export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

// Error middleware. Known HttpErrors are returned to the client; anything else is
// logged and reported as a generic 500 so internals never leak.
// Both `error` and `message` are set because the existing pages read either one.
export function errorMiddleware(err, req, res, _next) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ success: false, error: err.message, message: err.message, ...err.extra });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, error: 'Invalid JSON body', message: 'Invalid JSON body' });
  }
  console.error(`[ERROR] ${req.method} ${req.originalUrl}:`, err);
  res.status(500).json({ success: false, error: 'Internal server error', message: 'Internal server error' });
}

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

// A positive amount of money with at most 2 decimals.
export function parseAmount(value, field = 'amount') {
  const n = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(n) || n <= 0) {
    throw new HttpError(400, `${field} must be a positive number`);
  }
  if (n > 99999999.99) throw new HttpError(400, `${field} is too large`);
  return round2(n);
}

export function parsePositiveInt(value, field) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${field} must be a positive whole number`);
  return n;
}

export function parseId(value, field = 'id') {
  return parsePositiveInt(value, field);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function parseDate(value, field = 'date') {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new HttpError(400, `${field} must be a date in YYYY-MM-DD format`);
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new HttpError(400, `${field} is not a valid date`);
  }
  return value;
}

export function optionalDate(value, field) {
  if (value === undefined || value === null || value === '') return null;
  return parseDate(value, field);
}

export function oneOf(value, allowed, field) {
  if (!allowed.includes(value)) {
    throw new HttpError(400, `${field} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

export function requireText(value, field, max = 255) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) throw new HttpError(400, `${field} is required`);
  if (s.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`);
  return s;
}

export function optionalText(value, max = 2000) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.slice(0, max);
}

// Today's date as YYYY-MM-DD in the server's local timezone (not UTC).
export function todayLocal(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Local 'YYYY-MM-DD HH:MM:SS' for DATETIME columns.
export function toSqlDateTime(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
