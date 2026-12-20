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

function hash(text) {
  let h = 2166136261;
  for (const ch of String(text)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Simulated price used when no live quote is available. It is the same all day for a
// symbol (so refreshing or buying/selling repeatedly cannot "win" a random number) and
// drifts gently from one day to the next. Responses mark it as source 'mock'.
export function generateMockPrice(symbol, date = new Date()) {
  const s = String(symbol).toUpperCase().replace(/\.(BSE|NSE)$/, '');
  const base = KNOWN_PRICES[s] || (hash(s) % 1000) + 100;
  const day = Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
  const phase = (hash(s) % 1000) / 1000 * Math.PI * 2;
  const trend = 0.06 * Math.sin(day / 23 + phase);        // slow ±6% swing over weeks
  const daily = ((hash(`${s}:${day}`) % 2001) / 1000 - 1) * 0.015; // ±1.5% day-to-day
  return Number((base * (1 + trend + daily)).toFixed(2));
}
