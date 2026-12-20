// Stock investments. Buying takes money out of the wallet (recorded as an
// 'Investment' expense); selling puts it back ('Investments Relieved' income).
import express from 'express';
import { withTransaction } from '../lib/db.js';
import {
  asyncHandler, HttpError, parseAmount, parseDate, parsePositiveInt, parseId, requireText, optionalText,
  round2, todayLocal,
} from '../lib/http.js';
import { debitWallet, creditWallet } from '../lib/ledger.js';
import { resolveStockPrice, generateMockPrice } from '../lib/stocks.js';

export function createInvestmentsRouter({ pool, requireAuth }) {
  const router = express.Router();

  router.get('/api/stock-price/:symbol', requireAuth, asyncHandler(async (req, res) => {
    const symbol = String(req.params.symbol || '').trim().toUpperCase();
    if (!symbol || symbol.length > 30) throw new HttpError(400, 'Symbol is required');
    const result = await resolveStockPrice(symbol);
    if (result.price) {
      return res.json({
        price: result.price, symbol, resolved_symbol: result.resolvedSymbol || symbol,
        timestamp: new Date().toISOString(), source: result.source, cached: !!result.cached,
      });
    }
    let note = 'Real-time price not available. Showing mock price.';
    if (result.source === 'rate_limited') note = 'Alpha Vantage rate limit hit (free tier = 25 requests/day). Showing mock price.';
    if (result.source === 'no_key') note = 'ALPHA_VANTAGE_API_KEY not configured. Showing mock price.';
    res.json({
      price: generateMockPrice(symbol), symbol, timestamp: new Date().toISOString(),
      source: 'mock', reason: result.source, note,
    });
  }));

  router.post('/api/buy-stock', requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const stockName = requireText(req.body.stock_name, 'stock_name', 30).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9.&_-]{0,29}$/.test(stockName)) {
      throw new HttpError(400, 'Stock symbol may only contain letters, numbers and . & _ -');
    }
    const buyPrice = parseAmount(req.body.buy_price, 'buy_price');
    const quantity = parsePositiveInt(req.body.quantity, 'quantity');
    const buyDate = parseDate(req.body.buy_date, 'buy_date');
    if (buyDate > todayLocal()) throw new HttpError(400, 'Buy date cannot be in the future');
    const description = optionalText(req.body.description);
    const totalCost = round2(buyPrice * quantity);

    const id = await withTransaction(pool, async (conn) => {
      await debitWallet(conn, {
        userId, amount: totalCost, category: 'Investment', date: buyDate,
        description: `Bought ${quantity} shares of ${stockName} @ ₹${buyPrice.toFixed(2)}`,
      });
      const [r] = await conn.query(
        `INSERT INTO stock_investments
           (user_id, stock_name, buy_price, current_price, quantity, buy_date, description, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
        [userId, stockName, buyPrice, buyPrice, quantity, buyDate, description],
      );
      return r.insertId;
    });
    res.status(201).json({ success: true, message: 'Stock purchased successfully', id, total_cost: totalCost });
  }));

  router.post('/api/sell-stock', requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const investmentId = parseId(req.body.investment_id, 'investment_id');
    const sellPrice = parseAmount(req.body.sell_price, 'sell_price');
    const sellQuantity = parsePositiveInt(req.body.sell_quantity, 'sell_quantity');
    const sellDate = parseDate(req.body.sell_date, 'sell_date');
    if (sellDate > todayLocal()) throw new HttpError(400, 'Sell date cannot be in the future');

    const data = await withTransaction(pool, async (conn) => {
      const [rows] = await conn.query(
        `SELECT * FROM stock_investments WHERE id = ? AND user_id = ? AND status = 'active' FOR UPDATE`,
        [investmentId, userId],
      );
      if (!rows.length) throw new HttpError(404, 'Investment not found or already sold');
      const inv = rows[0];
      if (sellDate < String(inv.buy_date)) throw new HttpError(400, 'Sell date cannot be before the buy date');
      if (sellQuantity > inv.quantity) {
        throw new HttpError(400, `Cannot sell more shares than owned. You own ${inv.quantity} shares.`);
      }
      const total = round2(sellPrice * sellQuantity);
      const profit = round2(total - Number(inv.buy_price) * sellQuantity);
      const remaining = inv.quantity - sellQuantity;

      if (remaining > 0) {
        // Keep the open lot with fewer shares and record the sold part as its own row.
        await conn.query('UPDATE stock_investments SET quantity = ?, current_price = ? WHERE id = ?',
          [remaining, sellPrice, investmentId]);
        await conn.query(
          `INSERT INTO stock_investments
             (user_id, stock_name, buy_price, current_price, quantity, buy_date, sell_price, sell_date, status, description)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sold', ?)`,
          [userId, inv.stock_name, inv.buy_price, sellPrice, sellQuantity, inv.buy_date, sellPrice, sellDate,
            inv.description || `Partial sale of ${inv.stock_name}`],
        );
      } else {
        await conn.query(
          `UPDATE stock_investments SET status = 'sold', sell_price = ?, sell_date = ?, current_price = ? WHERE id = ?`,
          [sellPrice, sellDate, sellPrice, investmentId],
        );
      }
      await creditWallet(conn, {
        userId, amount: total, category: 'Investments Relieved', date: sellDate,
        description: `Sold ${sellQuantity} shares of ${inv.stock_name} @ ₹${sellPrice.toFixed(2)} each`,
      });
      return {
        total_sale_amount: total, profit, remaining_quantity: remaining, stock_name: inv.stock_name,
        sell_price: sellPrice, sell_quantity: sellQuantity, is_partial_sale: remaining > 0,
      };
    });
    res.json({ success: true, message: 'Stock sold successfully', data });
  }));

  router.get(['/api/get-investments', '/api/get-investments/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const [rows] = await pool.query(
      'SELECT * FROM stock_investments WHERE user_id = ? ORDER BY buy_date DESC, id DESC', [userId]);

    // One price lookup per distinct active symbol (not per row).
    const prices = new Map();
    for (const inv of rows) {
      if (inv.status !== 'active' || prices.has(inv.stock_name)) continue;
      const r = await resolveStockPrice(inv.stock_name);
      prices.set(inv.stock_name, r.price || null);
    }

    let totalInvested = 0;
    let totalCurrentValue = 0;
    for (const inv of rows) {
      const invested = round2(Number(inv.buy_price) * inv.quantity);
      inv.invested_amount = invested;
      if (inv.status === 'active') {
        const live = prices.get(inv.stock_name);
        if (live && live !== Number(inv.current_price)) {
          await pool.query('UPDATE stock_investments SET current_price = ? WHERE id = ?', [live, inv.id]);
        }
        const price = live || Number(inv.current_price) || Number(inv.buy_price);
        inv.current_price = price;
        inv.current_value = round2(price * inv.quantity);
        inv.profit_loss = round2(inv.current_value - invested);
        inv.profit_loss_percentage = invested > 0 ? ((inv.profit_loss / invested) * 100).toFixed(2) : '0.00';
        totalInvested += invested;
        totalCurrentValue += inv.current_value;
      } else {
        inv.sale_amount = round2(Number(inv.sell_price) * inv.quantity);
        inv.profit_loss = round2(inv.sale_amount - invested);
        inv.profit_loss_percentage = invested > 0 ? ((inv.profit_loss / invested) * 100).toFixed(2) : '0.00';
      }
    }
    totalInvested = round2(totalInvested);
    totalCurrentValue = round2(totalCurrentValue);
    res.json({
      success: true,
      investments: rows,
      summary: {
        total_invested: totalInvested,
        total_current_value: totalCurrentValue,
        total_profit_loss: round2(totalCurrentValue - totalInvested),
        total_profit_loss_percentage: totalInvested > 0
          ? (((totalCurrentValue - totalInvested) / totalInvested) * 100).toFixed(2) : '0.00',
      },
    });
  }));

  return router;
}
