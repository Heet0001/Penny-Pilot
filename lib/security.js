// Security headers and a one-line request log for API calls.

const CDN = ['https://cdn.jsdelivr.net', 'https://cdnjs.cloudflare.com', 'https://unpkg.com'];

// The pages still use inline handlers (onclick="...") and inline <script>/<style>,
// so 'unsafe-inline' is needed. The policy still blocks scripts from any other site,
// plugins, framing (clickjacking) and form posts to other sites.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' ${CDN.join(' ')} https://html2canvas.hertzen.com`,
  `style-src 'self' 'unsafe-inline' ${CDN.join(' ')} https://fonts.googleapis.com`,
  "font-src 'self' data: https://fonts.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function securityHeaders({ production = process.env.NODE_ENV === 'production' } = {}) {
  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (production || req.secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    // Money data must never be cached by browsers or proxies.
    if (!req.path.match(/\.(css|js|png|jpe?g|svg|ico|woff2?)$/i)) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  };
}

// Logs API calls as: POST /add-debit 201 12ms user=3
// Static files and health checks are skipped to keep the log readable.
export function requestLogger({ log = console.log } = {}) {
  return (req, res, next) => {
    if (req.method === 'GET' && (req.path === '/health' || /\.[a-z0-9]+$/i.test(req.path))) return next();
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const user = req.user ? ` user=${req.user.id}` : '';
      log(`${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${ms.toFixed(0)}ms${user}`);
    });
    next();
  };
}
