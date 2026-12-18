// In-app notifications (bell icon), mounted at /api/notifications.
import express from 'express';
import { asyncHandler, parseId } from '../lib/http.js';

export function createNotificationsRouter({ pool, requireAuth }) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/', asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const [rows] = await pool.query(
      'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', [req.user.id, limit]);
    const [[{ unread }]] = await pool.query(
      'SELECT COUNT(*) AS unread FROM notifications WHERE user_id = ? AND is_read = 0', [req.user.id]);
    res.json({ success: true, notifications: rows, unread_count: Number(unread) });
  }));

  router.put('/read-all', asyncHandler(async (req, res) => {
    await pool.query('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0', [req.user.id]);
    res.json({ success: true });
  }));

  router.put('/:id/read', asyncHandler(async (req, res) => {
    await pool.query('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', [parseId(req.params.id), req.user.id]);
    res.json({ success: true });
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM notifications WHERE id = ? AND user_id = ?', [parseId(req.params.id), req.user.id]);
    res.json({ success: true });
  }));

  return router;
}
