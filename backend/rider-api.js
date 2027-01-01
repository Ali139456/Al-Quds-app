/**
 * Rider accounts, auth login, and delivery assignment APIs.
 */
const crypto = require('crypto');
const { createOtpService } = require('./otp');
const { hashPassword, verifyPassword, isAdmin, requireRider, requireUser, userSession, rateLimit } = require('./auth');

const MIN_PASSWORD = 6;

/**
 * Admin, the customer, and the assigned rider. Guests have no login, so whoever
 * holds a guest order's id may see it.
 */
function canViewOrder(req, order) {
  if (order.user_id === 'guest' || isAdmin(req)) return true;
  return !!req.user && (order.user_id === req.user.id || order.rider_id === req.user.id);
}

function createRiderApi(db, pushService, inventoryService) {
  const { run, all, get } = db;
  const otp = createOtpService(db);

  async function attachItems(orders) {
    if (!orders.length) return orders;
    const items = await all(
      'SELECT order_id, food_id, name, price, quantity, variety, addons FROM order_items WHERE order_id = ANY(?) ORDER BY id',
      [orders.map((o) => o.id)]
    );
    for (const o of orders) {
      o.items = items.filter((i) => i.order_id === o.id).map(({ order_id, ...item }) => item);
    }
    return orders;
  }

  function registerRoutes(app) {
    const loginLimit = rateLimit({
      max: 10,
      maxPerIp: 100,
      windowMs: 10 * 60 * 1000,
      keyOf: (req) => String(req.body?.email || otp.normalizePhone(req.body?.phone) || '').trim().toLowerCase(),
    });

    app.post('/api/auth/register', loginLimit, async (req, res) => {
      try {
        const { name, email, phone, password } = req.body || {};
        const cleanEmail = String(email || '').trim().toLowerCase();
        const cleanName = String(name || '').trim();
        if (!cleanName) return res.status(400).json({ error: 'Enter name' });
        if (!/^[^\s@]+@[^\s@]+$/.test(cleanEmail)) return res.status(400).json({ error: 'Enter a valid email' });
        if (String(password || '').length < MIN_PASSWORD) {
          return res.status(400).json({ error: `Password at least ${MIN_PASSWORD} characters` });
        }
        const user = await get(
          `INSERT INTO users (id, email, name, phone, role, password_hash) VALUES (?, ?, ?, ?, 'customer', ?)
           ON CONFLICT (email) DO NOTHING RETURNING *`,
          [`user_${crypto.randomUUID()}`, cleanEmail, cleanName, String(phone || '').trim() || null, await hashPassword(password)]
        );
        if (!user) return res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
        res.json(userSession(user));
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.post('/api/auth/login', loginLimit, async (req, res) => {
      try {
        const { email, password } = req.body || {};
        if (!email || !password) {
          return res.status(400).json({ error: 'Email and password required' });
        }
        const user = await get('SELECT * FROM users WHERE email = ?', [String(email).trim().toLowerCase()]);
        if (!user || !(await verifyPassword(password, user.password_hash))) {
          return res.status(401).json({ error: 'Invalid email or password' });
        }
        res.json(userSession(user));
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.post('/api/auth/otp/send', loginLimit, async (req, res) => {
      try {
        const { phone, purpose } = req.body || {};
        const creating = purpose === 'rider_create';
        if (creating && !isAdmin(req)) return res.status(401).json({ error: 'Admin login required' });
        if (!phone) return res.status(400).json({ error: 'Phone number required' });

        const normalized = otp.normalizePhone(phone);
        if (!otp.isValidPhone(normalized)) {
          return res.status(400).json({ error: 'Enter a valid Pakistani mobile number (e.g. 03001234567)' });
        }

        const rider = await get("SELECT id FROM users WHERE phone = ? AND role = 'rider'", [normalized]);
        if (creating && rider) {
          return res.status(409).json({ error: 'A rider with this phone number already exists' });
        }
        if (!creating && !rider) {
          return res.status(404).json({
            error: 'No rider account found for this number. Customers log in with email; riders are added by the admin.',
          });
        }

        const result = await otp.sendOtp(normalized, creating ? 'rider_create' : 'login');
        const showCode = creating || process.env.OTP_DEMO_MODE === '1';
        res.json({
          ok: true,
          phone: result.phone,
          expiresInMinutes: result.expiresInMinutes,
          message: 'Your login code is on the restaurant admin dashboard. Ask the restaurant for it.',
          demoOtp: showCode ? result.code : undefined,
        });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.post('/api/auth/login/phone', loginLimit, async (req, res) => {
      try {
        const { phone, otp: code } = req.body || {};
        if (!phone || !code) {
          return res.status(400).json({ error: 'Phone and OTP required' });
        }
        const normalized = await otp.verifyOtp(phone, code, 'login');
        if (!normalized) {
          return res.status(401).json({ error: 'Invalid or expired OTP' });
        }
        const user = await get("SELECT * FROM users WHERE phone = ? AND role = 'rider'", [normalized]);
        if (!user) {
          return res.status(404).json({ error: 'No account found for this number' });
        }
        if (user.phone_verified !== 1) {
          return res.status(403).json({ error: 'Rider phone not verified. Contact admin.' });
        }
        res.json(userSession(user));
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    // Update your own profile.
    app.post('/api/users', requireUser, async (req, res) => {
      try {
        const { email, name, phone } = req.body || {};
        const cleanEmail = String(email || req.user.email).trim().toLowerCase();
        const taken = await get('SELECT id FROM users WHERE email = ? AND id != ?', [cleanEmail, req.user.id]);
        if (taken) return res.status(409).json({ error: 'This email is already used by another account' });
        await run('UPDATE users SET email = ?, name = ?, phone = ? WHERE id = ?', [
          cleanEmail,
          String(name || '').trim() || req.user.name,
          // Riders log in with their phone number, so only the admin sets it.
          req.user.role === 'rider' || phone === undefined ? req.user.phone : String(phone || '').trim() || null,
          req.user.id,
        ]);
        res.json({ ok: true });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.use('/api/rider', requireRider);

    app.get('/api/rider/orders', async (req, res) => {
      try {
        const riderId = req.user.id;

        const assigned = await attachItems(
          await all(
            `SELECT * FROM orders
             WHERE rider_id = ? AND status IN ('placed', 'confirmed', 'preparing', 'out_for_delivery')
             ORDER BY created_at DESC`,
            [riderId]
          )
        );
        const available = assigned.filter((o) => o.status !== 'out_for_delivery');
        const active = assigned.filter((o) => o.status === 'out_for_delivery');
        const completedCountRow = await get(
          `SELECT COUNT(*) as c FROM orders
           WHERE rider_id = ? AND status IN ('delivered', 'cancelled')`,
          [riderId]
        );

        res.json({
          available,
          active,
          completedCount: Number(completedCountRow?.c) || 0,
        });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.get('/api/rider/orders/completed', async (req, res) => {
      try {
        const riderId = req.user.id;

        const search = String(req.query.search || '').trim().toLowerCase();
        const date = String(req.query.date || '').trim();
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
        const offset = (page - 1) * limit;

        let where = `rider_id = ? AND status IN ('delivered', 'cancelled')`;
        const params = [riderId];

        if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
          where += ` AND (created_at AT TIME ZONE 'UTC')::date = ?::date`;
          params.push(date);
        }

        if (search) {
          const q = `%${search}%`;
          where += ` AND (
            LOWER(id) LIKE ? OR
            LOWER(COALESCE(customer_name, '')) LIKE ? OR
            LOWER(COALESCE(customer_phone, '')) LIKE ? OR
            LOWER(COALESCE(address_line, '')) LIKE ?
          )`;
          params.push(q, q, q, q);
        }

        const totalRow = await get(`SELECT COUNT(*) as c FROM orders WHERE ${where}`, params);
        const total = Number(totalRow?.c) || 0;
        const items = await attachItems(
          await all(
            `SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
            [...params, limit, offset]
          )
        );

        res.json({
          items,
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.get('/api/rider/orders/:id', async (req, res) => {
      try {
        const riderId = req.user.id;
        const order = await get('SELECT * FROM orders WHERE id = ?', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Order not found' });
        if (order.rider_id !== riderId) {
          return res.status(403).json({ error: 'This order is not assigned to you' });
        }
        await attachItems([order]);
        res.json(order);
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.patch('/api/rider/orders/:id/accept', async (req, res) => {
      res.status(403).json({
        error: 'Orders are assigned by admin. Check your assigned deliveries list.',
      });
    });

    app.patch('/api/rider/orders/:id/status', async (req, res) => {
      try {
        const { id } = req.params;
        const { status } = req.body || {};
        const riderId = req.user.id;

        const allowed = ['preparing', 'out_for_delivery', 'delivered'];
        if (!allowed.includes(status)) {
          return res.status(400).json({ error: 'Invalid status for rider' });
        }

        const order = await get('SELECT * FROM orders WHERE id = ?', [id]);
        if (!order) return res.status(404).json({ error: 'Order not found' });
        if (order.rider_id !== riderId) {
          return res.status(403).json({ error: 'Order not assigned to you' });
        }

        if (['delivered', 'cancelled'].includes(order.status)) {
          return res.status(409).json({ error: 'This order is already ' + order.status });
        }

        await run('UPDATE orders SET status = ? WHERE id = ?', [status, id]);

        if (inventoryService) {
          try {
            await inventoryService.onOrderStatusChange(id, order.status, status);
          } catch (invErr) {
            console.error('Inventory update failed:', invErr.message || invErr);
          }
        }

        if (order.user_id && order.user_id !== 'guest') {
          const labels = {
            preparing: 'Your food is being prepared',
            out_for_delivery: 'Rider is on the way!',
            delivered: 'Order delivered — enjoy!',
          };
          if (labels[status]) {
            const shortId = id.replace('order_', '#');
            pushService.notifyUser(order.user_id, labels[status], `Order ${shortId} update.`, {
              orderId: id,
              type: 'order_update',
            });
          }
        }

        res.json({ ok: true, id, status });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.patch('/api/rider/location', async (req, res) => {
      try {
        const { latitude, longitude } = req.body || {};
        if (latitude == null || longitude == null) {
          return res.status(400).json({ error: 'latitude, longitude required' });
        }
        const lat = Number(latitude);
        const lng = Number(longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          return res.status(400).json({ error: 'Invalid coordinates' });
        }
        await run(
          `INSERT INTO rider_locations (rider_id, latitude, longitude) VALUES (?, ?, ?)
           ON CONFLICT (rider_id) DO UPDATE
           SET latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, updated_at = now()`,
          [req.user.id, lat, lng]
        );
        res.json({ ok: true, latitude: lat, longitude: lng });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.get('/api/orders/:id/tracking', async (req, res) => {
      try {
        const order = await get('SELECT * FROM orders WHERE id = ?', [req.params.id]);
        if (!order || !canViewOrder(req, order)) return res.status(404).json({ error: 'Order not found' });

        let riderLocation = null;
        if (order.rider_id) {
          riderLocation = await get('SELECT latitude, longitude, updated_at FROM rider_locations WHERE rider_id = ?', [
            order.rider_id,
          ]);
        }

        res.json({
          orderId: order.id,
          status: order.status,
          addressLine: order.address_line,
          deliveryLatitude: order.latitude,
          deliveryLongitude: order.longitude,
          riderId: order.rider_id || null,
          riderLatitude: riderLocation?.latitude ?? null,
          riderLongitude: riderLocation?.longitude ?? null,
          riderLocationUpdatedAt: riderLocation?.updated_at ?? null,
        });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });
  }

  return { registerRoutes };
}

module.exports = { createRiderApi, canViewOrder };
