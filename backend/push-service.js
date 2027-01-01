/**
 * Central push + in-app notification helpers (Expo Push API).
 */
function createPushService({ run, all }) {
  async function sendExpoPushMessages(messages) {
    if (!messages.length) return 0;
    let sent = 0;
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      try {
        const res = await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Accept-encoding': 'gzip, deflate',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(chunk),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          console.error('Expo push HTTP error:', res.status, payload);
          continue;
        }
        const tickets = Array.isArray(payload.data) ? payload.data : [];
        for (const ticket of tickets) {
          if (ticket.status === 'ok') {
            sent += 1;
          } else {
            console.error('Expo push ticket error:', ticket.message, ticket.details || '');
          }
        }
      } catch (err) {
        console.error('Expo push send failed:', err.message || err);
      }
    }
    return sent;
  }

  async function insertNotification(userId, title, body) {
    if (!userId || userId === 'guest' || userId === 'admin_manual') return;
    await run('INSERT INTO notifications (user_id, title, body) VALUES (?, ?, ?)', [
      userId,
      String(title || ''),
      String(body || ''),
    ]);
  }

  /** Never rejects: a failed notification must not fail the order that caused it. */
  async function notifyUser(userId, title, body, data = {}) {
    try {
      await sendToUser(userId, title, body, data);
    } catch (err) {
      console.error(`Notification failed for ${userId}:`, err.message);
    }
  }

  async function sendToUser(userId, title, body, data) {
    if (!userId || userId === 'guest' || userId === 'admin_manual') return;
    await insertNotification(userId, title, body);
    const tokens = await all('SELECT token FROM push_tokens WHERE user_id = ?', [userId]);
    if (!tokens.length) {
      console.warn(`Push skipped for ${userId}: no device token registered`);
      return;
    }
    const messages = tokens.map((t) => ({
      to: t.token,
      sound: 'default',
      title,
      body,
      data,
      priority: 'high',
      channelId: 'orders',
    }));
    const sent = await sendExpoPushMessages(messages);
    if (sent === 0 && tokens.length > 0) {
      console.warn(`Push delivery failed for ${userId} (${tokens.length} token(s))`);
    }
  }

  const TARGET_USERS = {
    riders: "role = 'rider'",
    customers: "role IS NULL OR role = '' OR role = 'customer'",
  };

  async function broadcastToTarget(target, title, body, data = {}) {
    let pushCount = 0;
    const userCount = await run(
      `INSERT INTO notifications (user_id, title, body)
       SELECT id, ?, ? FROM users WHERE id != 'guest' AND (${TARGET_USERS[target] || 'TRUE'})`,
      [String(title || ''), String(body || '')]
    );
    let tokenQuery =
      "SELECT DISTINCT token FROM push_tokens WHERE user_id != 'guest' AND user_id IS NOT NULL AND user_id != ''";
    if (target === 'riders') {
      tokenQuery =
        "SELECT DISTINCT pt.token FROM push_tokens pt JOIN users u ON u.id = pt.user_id WHERE u.role = 'rider'";
    } else if (target === 'customers') {
      tokenQuery =
        "SELECT DISTINCT pt.token FROM push_tokens pt JOIN users u ON u.id = pt.user_id WHERE u.role IS NULL OR u.role = '' OR u.role = 'customer'";
    }
    const tokens = await all(tokenQuery);
    if (tokens.length) {
      const messages = tokens.map((t) => ({
        to: t.token,
        sound: 'default',
        title,
        body,
        data,
        priority: 'high',
        channelId: 'orders',
      }));
      pushCount = await sendExpoPushMessages(messages);
    }
    return { userCount, pushCount };
  }

  return {
    notifyUser,
    broadcastToTarget,
    insertNotification,
    sendExpoPushMessages,
  };
}

module.exports = { createPushService };
