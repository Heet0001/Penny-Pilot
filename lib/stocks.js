// Stock prices from Alpha Vantage (free tier ≈ 25 requests/day), with a short cache
// and a deterministic mock fallback so the UI keeps working without an API key.

const STOCK_PRICE_TTL_MS = 60 * 1000;
const stockPriceCache = new Map();
let rateLimitedUntil = 0;

function apiKey() {
  const k = process.env.ALPHA_VANTAGE_API_KEY;
  return k && k !== 'your_alpha_vantage_api_key_here' ? k : null;
}

async function fetchQuote(symbol) {
  const key = apiKey();
  if (!key) return { price: null, source: 'no_key' };
  if (Date.now() < rateLimitedUntil) return { price: null, source: 'rate_limited' };
  try {
    const url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(symbol)}&apikey=${key}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return { price: null, source: 'http_error' };
    const data = await response.json();
    if (data && (data.Note || data.Information)) {
      rateLimitedUntil = Date.now() + 60 * 1000;
      return { price: null, source: 'rate_limited' };
    }
    if (data && data['Error Message']) return { price: null, source: 'invalid_symbol' };
    const price = parseFloat(data?.['Global Quote']?.['05. price']);
    if (Number.isFinite(price) && price > 0) return { price, source: 'alphavantage' };
    return { price: null, source: 'empty_response' };
  } catch (err) {
    console.error('[ALPHA-VANTAGE] Fetch error for', symbol, ':', err.message);
    return { price: null, source: 'fetch_error' };
  }
}

// Tries SYMBOL.BSE, SYMBOL.NSE, then SYMBOL.
export async function resolveStockPrice(rawSymbol) {
  const symbol = String(rawSymbol || '').trim().toUpperCase();
  if (!symbol) return { price: null, source: 'invalid_symbol' };
  const cached = stockPriceCache.get(symbol);
  if (cached && cached.expiresAt > Date.now()) return { ...cached, cached: true };

  const candidates = symbol.includes('.') ? [symbol] : [`${symbol}.BSE`, `${symbol}.NSE`, symbol];
  let lastSource = 'no_data';
  for (const candidate of candidates) {
    const result = await fetchQuote(candidate);
    if (result.price) {
      const value = { price: result.price, source: result.source, resolvedSymbol: candidate };
      stockPriceCache.set(symbol, { ...value, expiresAt: Date.now() + STOCK_PRICE_TTL_MS });
      return { ...value, cached: false };
    }
    lastSource = result.source;
    if (result.source === 'rate_limited' || result.source === 'no_key') break;
  }
  return { price: null, source: lastSource };
}

const KNOWN_PRICES = {
  RELIANCE: 2800, TCS: 3600, INFY: 1450, HDFCBANK: 1650, ICICIBANK: 950, ITC: 420, SBIN: 580,
  BHARTIARTL: 850, ASIANPAINT: 3200, MARUTI: 9800, WIPRO: 420, TECHM: 1200, ULTRACEMCO: 8500,
  TITAN: 3100, POWERGRID: 220, NESTLEIND: 21000, HCLTECH: 1180, BAJFINANCE: 6800, COALINDIA: 280, NTPC: 180,
};

export function generateMockPrice(symbol) {
  const s = String(symbol).toUpperCase();
  let base = KNOWN_PRICES[s];
  if (!base) base = (s.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % 1000) + 100;
  const variation = (Math.random() - 0.5) * 0.04; // ±2%
  return Number((base * (1 + variation)).toFixed(2));
}
