// In-app notifications (shown by the bell in every page header).
export async function notify(db, { userId, refType = null, refId = null, title, body = null, severity = 'info' }) {
  await db.query(
    'INSERT INTO notifications (user_id, ref_type, ref_id, title, body, severity) VALUES (?, ?, ?, ?, ?, ?)',
    [userId, refType, refId, String(title).slice(0, 255), body, severity],
  );
}
