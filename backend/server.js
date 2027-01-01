console.log('[al-quds] boot', { node: process.version, port: process.env.PORT || 4000, env: process.env.NODE_ENV || 'development' });

process.on('uncaughtException', (err) => console.error('[al-quds] uncaughtException', err));
process.on('unhandledRejection', (err) => console.error('[al-quds] unhandledRejection', err));

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const multer = require('multer');
const db = require('./db/connection');
const { initDatabase } = require('./db/init');
const auth = require('./auth');
const storage = require('./storage-service');

const { run, all, get, transaction } = db;

const PORT = Number(process.env.PORT) || 4000;

function isInRawalpindi(lat, lng) {
  const latitude = Number(lat);
  const longitude = Number(lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  return (
    latitude >= 33.55 &&
    latitude <= 33.68 &&
    longitude >= 72.92 &&
    longitude <= 73.18
  );
}
const dataDir = path.join(__dirname, 'data');
const uploadsRoot = path.join(__dirname, 'uploads');

const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

/**
 * Route handler for one image upload. Every upload gets a new random name: a reused name
 * would be hidden by the file shipped in the repo, or by browser caches.
 */
function imageUpload(folder, prefix, idField) {
  const dir = path.join(uploadsRoot, ...folder.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  const upload = multer({
    storage: multer.diskStorage({
      destination: dir,
      filename: (req, file, cb) => {
        const id = idField && String(req.body?.[idField] || '');
        const name = id && /^[a-zA-Z0-9_-]{1,80}$/.test(id) ? id : prefix;
        cb(null, `${name}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${IMAGE_TYPES[file.mimetype]}`);
      },
    }),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) =>
      IMAGE_TYPES[file.mimetype] ? cb(null, true) : cb(new Error('Only JPG, PNG, WebP or GIF images are allowed')),
  }).single('image');

  return (req, res) => {
    upload(req, res, async (err) => {
      if (err) {
        const tooLarge = err.code === 'LIMIT_FILE_SIZE';
        return res.status(400).json({ error: tooLarge ? 'File too large (max 5MB)' : err.message || 'Upload failed' });
      }
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      try {
        await optimizeImageFile(req.file.path);
        await storage.saveUpload(`${folder}/${req.file.filename}`, req.file.path);
        res.json({ url: `/uploads/${folder}/${req.file.filename}` });
      } catch (e) {
        console.error('[upload]', e.message);
        fs.rm(req.file.path, { force: true }, () => {});
        res.status(502).json({ error: 'Could not save the image. Please try again.' });
      }
    });
  };
}

const { createImageResizeMiddleware, optimizeImageFile } = require('./image-service');
const imgCacheDir = path.join(dataDir, 'img-cache');

const app = express();
app.set('trust proxy', 1); // Railway's proxy, so rate limits see the real client address
app.use(cors({ origin: true }));
app.use(express.json());
app.use('/uploads', storage.restoreMissing(uploadsRoot));
app.use('/uploads', createImageResizeMiddleware(uploadsRoot, imgCacheDir));
app.use(
  '/uploads',
  express.static(uploadsRoot, {
    maxAge: '7d',
    setHeaders(res) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    },
  })
);

app.get('/health', async (_req, res) => {
  res.json({ ok: true, service: 'al-quds-api', ready: serverReady });
});

app.get('/', async (_req, res) => {
  res.redirect('/admin');
});

let serverReady = false;

app.use('/api', (_req, res, next) => {
  if (serverReady) return next();
  res.status(503).json({ error: 'Server is starting. Please try again in a moment.' });
});

const loginLimit = auth.rateLimit({ max: 10, windowMs: 10 * 60 * 1000 });
app.post('/api/admin/login', loginLimit, auth.adminLogin);
app.use('/api/admin', auth.requireAdmin);
app.use('/api', auth.loadUser);

const services = { run, all, get, transaction };
const pushService = require('./push-service').createPushService(services);
const trash = require('./trash').createTrashService(services);
const inventoryService = require('./inventory').createInventoryService(services);
const notificationCampaigns = require('./notification-campaigns').createNotificationCampaigns({ ...services, pushService });

function isEmojiImage(value) {
  return value && !value.startsWith('/') && !value.startsWith('http') && !value.startsWith('data:');
}

function fallbackItemImage(foodId, category) {
  if (category === 'fries' || /fries/i.test(foodId || '')) return '🍟';
  if (category === 'drinks' || String(foodId || '').startsWith('addon_')) return '🥤';
  return '🍔';
}

/** Only image paths, links and emoji are stored, never the image data itself. */
function orderItemImage(foodId, clientImage, menuRow) {
  const image = String(clientImage || '');
  const usable = image.startsWith('/uploads/') || image.startsWith('http') || (isEmojiImage(image) && image.length <= 100);
  if (usable && image.length <= 500) return image;
  if (menuRow?.image && !['fries', 'drinks'].includes(menuRow.category)) return menuRow.image;
  return fallbackItemImage(foodId, menuRow?.category);
}

function safeNum(v) {
  const n = Number(v);
  return Number.isNaN(n) ? 0 : n;
}

// ============ API (for app or future use) ============

function parseJson(str) {
  if (!str || typeof str !== 'string') return null;
  try {
    return JSON.parse(str);
  } catch (_) {
    return null;
  }
}

function mapAddonRow(r) {
  return {
    id: r.id,
    name: r.name,
    price: Number(r.price),
    image: r.image || '',
    inStock: r.in_stock === 1 || r.in_stock === '1' || r.in_stock == null,
  };
}

app.get('/api/addons', async (req, res) => {
  try {
    const rows = await all('SELECT id, name, price, image, in_stock FROM addons WHERE in_stock = 1 OR in_stock IS NULL ORDER BY name');
    res.json(rows.map(mapAddonRow));
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

function slugifyCategoryName(name) {
  const base = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'category';
}

function defaultCategoryImage(id) {
  return `/uploads/menu/categories/${id}.jpg`;
}

function normalizeCategoryImage(id, image) {
  const img = String(image || '').trim();
  if (img.startsWith('/uploads/')) return img;
  return defaultCategoryImage(id);
}

function mapCategoryRow(r) {
  return {
    id: r.id,
    label: r.name,
    name: r.name,
    icon: r.icon || '🍽️',
    image: normalizeCategoryImage(r.id, r.image),
    sortOrder: Number(r.sort_order) || 0,
    active: r.active === 1 || r.active === '1',
  };
}

app.get('/api/categories', async (req, res) => {
  try {
    const rows = await all(
      "SELECT id, name, icon, image, sort_order, active FROM menu_categories WHERE active = 1 ORDER BY sort_order, name"
    );
    res.json(rows.map(mapCategoryRow));
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.get('/api/menu', async (req, res) => {
  try {
    const rows = await all('SELECT * FROM menu_items WHERE in_stock = 1 ORDER BY category, id');
    const addonsList = await all('SELECT id, name, price, image FROM addons WHERE in_stock = 1 OR in_stock IS NULL');
    const addonsMap = {};
    addonsList.forEach((a) => {
      addonsMap[a.id] = { id: a.id, name: a.name, price: Number(a.price), image: a.image || '' };
    });
    const stockData = await inventoryService.loadStockData();
    res.json(
      rows.map((r) => {
        const varieties = parseJson(r.varieties);
        const addonIds = parseJson(r.addon_ids);
        const addons = Array.isArray(addonIds) ? addonIds.map((id) => addonsMap[id]).filter(Boolean) : [];
        const stock = inventoryService.getTargetAvailability(stockData, 'menu_item', r.id);
        return {
          id: r.id,
          name: r.name,
          description: r.description,
          price: r.price,
          category: r.category,
          image: r.image,
          rating: r.rating,
          prepTime: r.prep_time,
          varieties: Array.isArray(varieties) ? varieties : [],
          addons,
          stockAvailable: stock.available,
          stockMaxQty: stock.maxQty,
          stockReason: stock.reason,
        };
      })
    );
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

async function insertOrderItems(tx, orderId, items) {
  const foodIds = items.map((it) => String(it.foodId || it.food_id || 'manual_item'));
  const menuRows = await tx.all('SELECT id, image, category FROM menu_items WHERE id = ANY(?)', [foodIds]);
  const menu = new Map(menuRows.map((m) => [m.id, m]));
  const params = [];
  const values = items.map((it, i) => {
    const addons = Array.isArray(it.addons)
      ? it.addons.map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean).join(', ')
      : it.addons;
    params.push(
      orderId,
      foodIds[i],
      it.name,
      it.price,
      it.quantity,
      it.variety || null,
      addons || null,
      orderItemImage(foodIds[i], it.image, menu.get(foodIds[i])),
      it.specialInstructions || null,
      it.spiceLevel || null
    );
    return '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
  });
  await tx.run(
    `INSERT INTO order_items (order_id, food_id, name, price, quantity, variety, addons, image, special_instructions, spice_level)
     VALUES ${values.join(', ')}`,
    params
  );
}

function newOrderId() {
  return `order_${Date.now()}${crypto.randomInt(100000, 1000000)}`;
}

/** Sends the error response and returns false when something is out of stock. */
async function checkStock(res, items) {
  const stock = await inventoryService.validateOrderItems(items);
  if (stock.ok) return true;
  res.status(409).json({ error: stock.errors[0]?.reason || 'Some items are out of stock', stockErrors: stock.errors });
  return false;
}

const orderLimit = auth.rateLimit({ max: 200, windowMs: 10 * 60 * 1000 });

app.post('/api/orders', orderLimit, async (req, res) => {
  try {
    const settings = Object.fromEntries(
      (await all("SELECT key, value FROM app_settings WHERE key IN ('store_open', 'loyalty_points_per_100')")).map((r) => [
        r.key,
        r.value,
      ])
    );
    if (settings.store_open === '0') {
      return res.status(503).json({ error: 'Store is currently closed. Orders are not being accepted.' });
    }
    const b = req.body || {};
    const { items, latitude, longitude } = b;
    const total = Number(b.total);
    if (!Array.isArray(items) || !items.length || items.length > 100 || b.total == null || !(total >= 0)) {
      return res.status(400).json({ error: 'items and total required' });
    }
    if (items.some((it) => !it?.name || !(Number(it.price) >= 0) || !(Number.isInteger(Number(it.quantity)) && Number(it.quantity) > 0))) {
      return res.status(400).json({ error: 'Each item needs name, price, and quantity' });
    }
    if (latitude == null || longitude == null) {
      return res.status(400).json({
        error: 'Delivery location is required. We only accept orders within Rawalpindi.',
      });
    }
    if (!isInRawalpindi(latitude, longitude)) {
      return res.status(400).json({
        error: "Sorry, we don't deliver to this location. Please choose an address within Rawalpindi, Pakistan.",
      });
    }
    if (!(await checkStock(res, items))) return;

    // The login token decides whose order this is, not the userId the app sends.
    const uid = req.user?.id || 'guest';
    const id = /^order_[a-zA-Z0-9_]{10,60}$/.test(b.id) ? b.id : newOrderId();
    const points = req.user
      ? Math.min(Math.max(0, Math.floor(Number(b.loyaltyPointsEarned) || 0)), Math.floor(total / 100) * (Number(settings.loyalty_points_per_100) || 0))
      : 0;

    await transaction(async (tx) => {
      await tx.run(
        `INSERT INTO orders (id, user_id, total, subtotal, address_label, address_line, latitude, longitude, customer_name, customer_phone, status, payment_method, coupon_code, discount_amount, delivery_fee, scheduled_at, contactless, special_instructions, payment_proof_url, tip_amount, wallet_used, loyalty_points_earned)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'placed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          uid,
          total,
          b.subtotal ?? total,
          b.addressLabel || 'Delivery',
          b.addressLine || '',
          latitude,
          longitude,
          b.customerName || '',
          b.customerPhone || '',
          b.paymentMethod || 'COD',
          b.couponCode || null,
          b.discountAmount || 0,
          b.deliveryFee || 0,
          b.scheduledAt || null,
          b.contactless ? 1 : 0,
          b.specialInstructions || null,
          b.paymentProofUrl || null,
          b.tipAmount || 0,
          b.walletUsed || 0,
          points,
        ]
      );
      await insertOrderItems(tx, id, items);
      if (b.couponId && b.couponCode) {
        const used = await tx.run('UPDATE coupons SET used_count = used_count + 1 WHERE id = ?', [b.couponId]);
        if (used) {
          await tx.run('INSERT INTO coupon_uses (coupon_id, user_id, order_id) VALUES (?, ?, ?)', [b.couponId, uid, id]);
        }
      }
      if (points > 0) {
        await tx.run(
          `INSERT INTO loyalty_accounts (user_id, points, lifetime_points, referral_code) VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET
             points = loyalty_accounts.points + EXCLUDED.points,
             lifetime_points = loyalty_accounts.lifetime_points + EXCLUDED.lifetime_points`,
          [uid, points, points, 'AQ' + uid.slice(-6).toUpperCase()]
        );
      }
    });

    pushService.notifyUser(uid, 'Order placed!', `Your order ${id.replace('order_', '#')} has been received.`, {
      orderId: id,
      type: 'order_update',
    });
    // Riders are assigned manually from the admin dashboard.
    res.json({ id, status: 'placed' });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'This order was already placed' });
    res.status(500).json({ error: String(e.message) });
  }
});

app.get('/api/orders', auth.requireUser, async (req, res) => {
  try {
    const rows = await all(
      `SELECT o.*, string_agg(oi.food_id || ' x' || oi.quantity, ',' ORDER BY oi.id) AS items_summary
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id = o.id
       WHERE o.user_id = ?
       GROUP BY o.id ORDER BY o.created_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

const proofLimit = auth.rateLimit({ max: 100, windowMs: 60 * 60 * 1000 });
app.post('/api/payment-proof', proofLimit, imageUpload('payments', 'payment'));

// ============ Banners (public + admin) ============
app.get('/api/banners', async (req, res) => {
  try {
    const rows = await all("SELECT id, title, subtitle, image, link, sort_order FROM banners WHERE (display = 1 OR display IS NULL) ORDER BY sort_order ASC, created_at DESC");
    res.json(rows.map((r) => ({
      id: r.id,
      title: r.title || '',
      subtitle: r.subtitle || '',
      image: r.image || '🍔',
      link: r.link || '',
      sortOrder: r.sort_order != null ? Number(r.sort_order) : 0,
    })));
  } catch (e) {
    res.json([]);
  }
});

app.post('/api/admin/banners/upload', imageUpload('banners', 'banner'));

app.get('/api/admin/categories', async (req, res) => {
  try {
    const rows = await all('SELECT id, name, icon, image, sort_order, active FROM menu_categories ORDER BY sort_order, name');
    res.json(rows.map(mapCategoryRow));
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post('/api/admin/categories', async (req, res) => {
  try {
    const { name, icon, image } = req.body || {};
    const trimmed = String(name || '').trim();
    if (!trimmed) return res.status(400).json({ error: 'Category name required' });

    let id = slugifyCategoryName(trimmed);
    const base = id;
    let n = 1;
    while (await get('SELECT id FROM menu_categories WHERE id = ?', [id])) {
      id = `${base}-${n++}`;
    }

    const maxSort = await get('SELECT MAX(sort_order) as m FROM menu_categories');
    const sortOrder = (Number(maxSort?.m) || 0) + 1;
    await run('INSERT INTO menu_categories (id, name, icon, image, sort_order, active) VALUES (?, ?, ?, ?, ?, 1)', [
      id,
      trimmed,
      icon || '🍽️',
      image || '',
      sortOrder,
    ]);
    res.json({ ok: true, ...mapCategoryRow(await get('SELECT * FROM menu_categories WHERE id = ?', [id])) });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.patch('/api/admin/categories/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, icon, image, active } = req.body || {};
    const cat = await get('SELECT * FROM menu_categories WHERE id = ?', [id]);
    if (!cat) return res.status(404).json({ error: 'Category not found' });
    await run('UPDATE menu_categories SET name = ?, icon = ?, image = ?, active = ? WHERE id = ?', [
      name != null ? String(name).trim() : cat.name,
      icon != null ? icon : cat.icon,
      image != null ? image : cat.image,
      active != null ? (active ? 1 : 0) : cat.active,
      id,
    ]);
    res.json(mapCategoryRow(await get('SELECT * FROM menu_categories WHERE id = ?', [id])));
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.delete('/api/admin/categories/:id', async (req, res) => {
  try {
    const result = await trash.softDeleteCategory(req.params.id);
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ ok: true, id: result.id, trashed: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post('/api/admin/categories/upload', imageUpload('menu/categories', 'cat', 'categoryId'));
app.post('/api/admin/menu/upload', imageUpload('menu', 'menu', 'itemId'));
app.post('/api/admin/addons/upload', imageUpload('menu/addons', 'addon', 'itemId'));

// ============ Admin orders ============
function formatOrderItemsText(items) {
  return items
    .map((i) => {
      let s = i.name;
      if (i.variety) s += ' (' + i.variety + ')';
      if (i.addons) s += ' + ' + i.addons;
      return s + ' x' + i.quantity + ' @ ' + i.price;
    })
    .join(', ');
}

const RAWALPINDI_DEFAULT_LAT = 33.5973;
const RAWALPINDI_DEFAULT_LNG = 73.0479;

app.get('/api/admin/orders', async (req, res) => {
  try {
    const orders = await all(
      `SELECT o.*, r.name AS rider_name, r.phone AS rider_phone, r.email AS rider_email
       FROM orders o
       LEFT JOIN users r ON r.id = o.rider_id
       ORDER BY o.created_at DESC`
    );
    const items = await all(
      `SELECT oi.order_id, oi.food_id, oi.name, oi.price, oi.quantity, oi.variety, oi.addons, oi.image,
              m.image AS menu_image, m.category
       FROM order_items oi LEFT JOIN menu_items m ON m.id = oi.food_id ORDER BY oi.id`
    );
    const byOrder = new Map(orders.map((o) => [o.id, (o.items = [])]));
    for (const it of items) {
      byOrder.get(it.order_id)?.push({
        foodId: it.food_id,
        name: it.name,
        price: it.price,
        quantity: it.quantity,
        variety: it.variety || '',
        addons: it.addons || '',
        image: it.image || orderItemImage(it.food_id, null, { image: it.menu_image, category: it.category }),
      });
    }
    for (const o of orders) o.items_text = formatOrderItemsText(o.items);
    res.json(orders);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post('/api/admin/orders', async (req, res) => {
  try {
    const body = req.body || {};
    const source = ['phone', 'foodpanda'].includes(body.source) ? body.source : 'phone';
    const items = Array.isArray(body.items) ? body.items : [];
    const customerName = String(body.customerName || body.customer_name || '').trim();
    const customerPhone = String(body.customerPhone || body.customer_phone || '').trim();
    const addressLine = String(body.addressLine || body.address_line || '').trim();
    const total = Number(body.total);
    const subtotal = Number(body.subtotal) || total;
    const deliveryFee = Number(body.deliveryFee || body.delivery_fee) || 0;
    const paymentMethod = String(body.paymentMethod || body.payment_method || (source === 'foodpanda' ? 'Food Panda' : 'COD'));
    const specialInstructions = String(body.specialInstructions || body.special_instructions || '').trim();
    const externalOrderId = String(body.externalOrderId || body.external_order_id || '').trim();
    const status = ['placed', 'confirmed', 'preparing'].includes(body.status) ? body.status : 'placed';

    if (!customerName) return res.status(400).json({ error: 'Customer name required' });
    if (!customerPhone) return res.status(400).json({ error: 'Customer phone required' });
    if (!addressLine) return res.status(400).json({ error: 'Delivery address required' });
    if (!items.length) return res.status(400).json({ error: 'Add at least one menu item' });
    if (!total || total <= 0) return res.status(400).json({ error: 'Valid total required' });
    if (source === 'foodpanda' && !externalOrderId) {
      return res.status(400).json({ error: 'Food Panda order ID required' });
    }

    for (const it of items) {
      if (!it.name || !it.quantity || it.price == null) {
        return res.status(400).json({ error: 'Each item needs name, price, and quantity' });
      }
    }
    if (!(await checkStock(res, items))) return;

    const id = newOrderId();
    const addressLabel = source === 'foodpanda' ? 'Food Panda' : 'Phone order';
    const latitude = body.latitude != null ? Number(body.latitude) : RAWALPINDI_DEFAULT_LAT;
    const longitude = body.longitude != null ? Number(body.longitude) : RAWALPINDI_DEFAULT_LNG;
    let notes = specialInstructions || '';
    if (source === 'foodpanda' && externalOrderId) {
      notes = (notes ? notes + ' | ' : '') + `Food Panda #${externalOrderId}`;
    } else if (source === 'phone' && notes === '') {
      notes = 'Phone order';
    }

    await transaction(async (tx) => {
      await tx.run(
        `INSERT INTO orders (id, user_id, total, subtotal, address_label, address_line, latitude, longitude, customer_name, customer_phone, status, payment_method, delivery_fee, special_instructions, order_source, external_order_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          'admin_manual',
          total,
          subtotal,
          addressLabel,
          addressLine,
          latitude,
          longitude,
          customerName,
          customerPhone,
          status,
          paymentMethod,
          deliveryFee,
          notes || null,
          source,
          externalOrderId || null,
        ]
      );
      await insertOrderItems(tx, id, items);
    });

    res.json({ id, status, orderSource: source, externalOrderId: externalOrderId || null });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.patch('/api/admin/orders/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const existing = await get('SELECT * FROM orders WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Not found' });

    const allowed = ['placed', 'confirmed', 'preparing', 'out_for_delivery', 'delivered', 'cancelled'];
    const updates = [];
    const params = [];

    if (body.status !== undefined) {
      if (!allowed.includes(body.status)) return res.status(400).json({ error: 'Invalid status' });
      updates.push('status = ?');
      params.push(body.status);
    }
    if (body.customer_name !== undefined) {
      updates.push('customer_name = ?');
      params.push(body.customer_name || null);
    }
    if (body.customer_phone !== undefined) {
      updates.push('customer_phone = ?');
      params.push(body.customer_phone || null);
    }
    if (body.address_line !== undefined) {
      updates.push('address_line = ?');
      params.push(body.address_line || '');
    }
    if (body.total !== undefined) {
      updates.push('total = ?');
      params.push(Number(body.total) || 0);
    }
    if (body.special_instructions !== undefined) {
      updates.push('special_instructions = ?');
      params.push(body.special_instructions || null);
    }

    let assignedRiderId = null;
    if (body.riderId !== undefined) {
      const rawRiderId = body.riderId;
      if (rawRiderId === null || rawRiderId === '') {
        updates.push('rider_id = ?');
        params.push(null);
      } else {
        const riderId = String(rawRiderId);
        const rider = await get("SELECT id, name, phone, role FROM users WHERE id = ?", [riderId]);
        if (!rider || rider.role !== 'rider') {
          return res.status(400).json({ error: 'Invalid rider selected' });
        }
        updates.push('rider_id = ?');
        params.push(riderId);
        assignedRiderId = riderId;
        if (existing.status === 'placed' && body.status === undefined) {
          updates.push('status = ?');
          params.push('confirmed');
        }
      }
    }

    if (!updates.length) return res.status(400).json({ error: 'No fields to update' });

    params.push(id);
    await run('UPDATE orders SET ' + updates.join(', ') + ' WHERE id = ?', params);

    if (body.status !== undefined && body.status !== existing.status) {
      try {
        await inventoryService.onOrderStatusChange(id, existing.status, body.status);
      } catch (invErr) {
        console.error('Inventory update failed:', invErr.message || invErr);
      }
    }
    if (body.status !== undefined && body.status !== existing.status && existing.user_id) {
      const labels = {
        confirmed: 'Order confirmed',
        preparing: 'Your food is being prepared',
        out_for_delivery: 'Rider is on the way!',
        delivered: 'Order delivered — enjoy!',
        cancelled: 'Order cancelled',
      };
      if (labels[body.status]) {
        const shortId = id.replace('order_', '#');
        const title = labels[body.status];
        const notifyBody = `Order ${shortId} is now ${body.status.replace(/_/g, ' ')}.`;
        pushService.notifyUser(existing.user_id, title, notifyBody, { orderId: id, type: 'order_update' });
      }
    }

    if (assignedRiderId && assignedRiderId !== existing.rider_id) {
      const rider = await get('SELECT name FROM users WHERE id = ?', [assignedRiderId]);
      const shortId = id.replace('order_', '#');
      const assignTitle = 'New delivery assigned';
      const assignBody = `Order ${shortId} · ${existing.customer_name || 'Customer'} · Rs. ${existing.total}`;
      pushService.notifyUser(assignedRiderId, assignTitle, assignBody, { orderId: id, type: 'rider_assignment' });
      pushService.notifyUser(
        existing.user_id,
        'Rider assigned',
        `Your order ${shortId} has been assigned to ${rider?.name || 'a rider'}.`,
        { orderId: id, type: 'order_update' }
      );
    }

    const updated = await get('SELECT status, rider_id FROM orders WHERE id = ?', [id]);
    res.json({ id, status: updated.status, riderId: updated.rider_id || null });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.delete('/api/admin/orders/:id', async (req, res) => {
  try {
    const result = await trash.softDeleteOrder(req.params.id);
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ ok: true, id: result.id, trashed: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.get('/api/admin/users', async (req, res) => {
  try {
    const rows = await all(
      "SELECT id, email, name, phone, role, created_at FROM users WHERE role IS NULL OR role = '' OR role = 'customer' ORDER BY created_at DESC"
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.get('/api/admin/riders', async (req, res) => {
  try {
    // No SMS provider yet, so the admin passes a rider's login code on.
    const rows = await all(
      `SELECT u.id, u.email, u.name, u.phone, u.phone_verified, u.created_at,
              (SELECT code FROM otp_codes c WHERE c.phone = u.phone AND c.purpose = 'login' AND c.expires_at > now()
               ORDER BY c.id DESC LIMIT 1) AS login_code
       FROM users u WHERE u.role = 'rider' ORDER BY u.created_at DESC`
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post('/api/admin/riders', async (req, res) => {
  try {
    const { createOtpService } = require('./otp');
    const otp = createOtpService({ run, get });
    const { name, phone, otp: code } = req.body || {};
    if (!name || !phone || !code) {
      return res.status(400).json({ error: 'Name, phone, and OTP are required' });
    }
    const normalized = await otp.verifyOtp(phone, code, 'rider_create');
    if (!normalized) {
      return res.status(401).json({ error: 'Invalid or expired OTP. Send a new code.' });
    }
    const existing = await get("SELECT id FROM users WHERE phone = ? AND role = 'rider'", [normalized]);
    if (existing) {
      return res.status(409).json({ error: 'A rider with this phone number already exists' });
    }
    const id = `rider_${Date.now()}`;
    const email = `${normalized}@rider.alquds.local`;
    await run(
      `INSERT INTO users (id, email, name, phone, password_hash, role, phone_verified) VALUES (?, ?, ?, ?, ?, 'rider', 1)`,
      [id, email, String(name).trim(), normalized, '']
    );
    res.json({
      ok: true,
      id,
      name: String(name).trim(),
      phone: normalized,
      email,
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.delete('/api/admin/riders/:id', async (req, res) => {
  try {
    const result = await trash.softDeleteRider(req.params.id);
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ ok: true, id: result.id, trashed: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.get('/api/admin/stats', async (req, res) => {
  try {
    const orders = await get('SELECT COUNT(*) as c FROM orders');
    const users = await get('SELECT COUNT(*) as c FROM users');
    const menu = await get('SELECT COUNT(*) as c FROM menu_items');
    res.json({
      orders: safeNum(orders?.c),
      users: safeNum(users?.c),
      menuItems: safeNum(menu?.c),
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

// ============ Admin menu (CRUD + in stock) ============
const MENU_PAGE_SIZE = 10;

function mapMenuRow(r) {
  return {
    id: r.id,
    name: r.name || '',
    description: r.description || '',
    price: Number(r.price) || 0,
    category: r.category || 'burgers',
    image: r.image || '🍔',
    rating: r.rating != null ? Number(r.rating) : 4.5,
    prepTime: r.prep_time != null ? Number(r.prep_time) : 15,
    inStock: r.in_stock === 1 || r.in_stock === '1' || r.in_stock == null,
    varieties: parseJson(r.varieties) || [],
    addonIds: parseJson(r.addon_ids) || [],
  };
}

app.get('/api/admin/menu', async (req, res) => {
  try {
    const q = (req.query.q || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || MENU_PAGE_SIZE));
    const offset = (page - 1) * limit;

    const where = q ? 'WHERE LOWER(name) LIKE ? OR LOWER(description) LIKE ? OR LOWER(category) LIKE ?' : '';
    const like = '%' + q.replace(/[%_\\]/g, '') + '%';
    const params = q ? [like, like, like] : [];
    const rows = await all(
      `SELECT id, name, description, price, category, image, rating, prep_time, in_stock, varieties, addon_ids
       FROM menu_items ${where} ORDER BY category, id LIMIT ${limit} OFFSET ${offset}`,
      params
    );
    const total = (await get(`SELECT COUNT(*) AS c FROM menu_items ${where}`, params)).c;

    const totalPages = Math.max(1, Math.ceil(total / limit));
    res.json({
      items: rows.map(mapMenuRow),
      total,
      page,
      totalPages,
      limit,
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post('/api/admin/menu', async (req, res) => {
  try {
    const { name, description, price, category, image, rating, prepTime, varieties, addonIds } = req.body || {};
    if (!name || price == null) return res.status(400).json({ error: 'name and price required' });
    const id = 'm' + Date.now();
    const varietiesJson = Array.isArray(varieties) ? JSON.stringify(varieties) : null;
    const addonIdsJson = Array.isArray(addonIds) ? JSON.stringify(addonIds) : null;
    await run(
      'INSERT INTO menu_items (id, name, description, price, category, image, rating, prep_time, in_stock, varieties, addon_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
      [
        id,
        String(name),
        description || '',
        Number(price),
        category || 'burgers',
        image || '🍔',
        rating != null ? Number(rating) : 4.5,
        prepTime != null ? Number(prepTime) : 15,
        varietiesJson,
        addonIdsJson,
      ]
    );
    res.json({ id, ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.patch('/api/admin/menu/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { inStock, name, description, price, category, image, varieties, addonIds } = req.body || {};
    const item = await get('SELECT id FROM menu_items WHERE id = ?', [id]);
    if (!item) return res.status(404).json({ error: 'Menu item not found' });
    if (inStock !== undefined) {
      await run('UPDATE menu_items SET in_stock = ? WHERE id = ?', [inStock ? 1 : 0, id]);
    }
    if (name !== undefined) await run('UPDATE menu_items SET name = ? WHERE id = ?', [name, id]);
    if (description !== undefined) await run('UPDATE menu_items SET description = ? WHERE id = ?', [description, id]);
    if (price !== undefined) await run('UPDATE menu_items SET price = ? WHERE id = ?', [Number(price), id]);
    if (category !== undefined) await run('UPDATE menu_items SET category = ? WHERE id = ?', [category, id]);
    if (image !== undefined) await run('UPDATE menu_items SET image = ? WHERE id = ?', [image, id]);
    if (varieties !== undefined) await run('UPDATE menu_items SET varieties = ? WHERE id = ?', [Array.isArray(varieties) ? JSON.stringify(varieties) : null, id]);
    if (addonIds !== undefined) await run('UPDATE menu_items SET addon_ids = ? WHERE id = ?', [Array.isArray(addonIds) ? JSON.stringify(addonIds) : null, id]);
    res.json({ id, ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.delete('/api/admin/menu/:id', async (req, res) => {
  try {
    const result = await trash.softDeleteMenuItem(req.params.id);
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ ok: true, id: result.id, trashed: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

// ============ Add-ons (public + admin) ============
app.get('/api/admin/addons', async (req, res) => {
  try {
    const rows = await all('SELECT id, name, price, image, in_stock FROM addons ORDER BY name');
    res.json(rows.map(mapAddonRow));
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post('/api/admin/addons', async (req, res) => {
  try {
    const { name, price, image } = req.body || {};
    if (!name || price == null) return res.status(400).json({ error: 'name and price required' });
    const id = 'addon_' + Date.now();
    const defaultImage = /fries/i.test(name)
      ? '/uploads/menu/addons/addon_fries.jpg'
      : '/uploads/menu/addons/addon_drink.jpg';
    await run('INSERT INTO addons (id, name, price, image, in_stock) VALUES (?, ?, ?, ?, 1)', [
      id,
      String(name),
      Number(price),
      image || defaultImage,
    ]);
    res.json({ id, ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.patch('/api/admin/addons/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, price, image, inStock } = req.body || {};
    const existing = await get('SELECT id FROM addons WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Add-on not found' });
    if (inStock !== undefined) await run('UPDATE addons SET in_stock = ? WHERE id = ?', [inStock ? 1 : 0, id]);
    if (name !== undefined) await run('UPDATE addons SET name = ? WHERE id = ?', [name, id]);
    if (price !== undefined) await run('UPDATE addons SET price = ? WHERE id = ?', [Number(price), id]);
    if (image !== undefined) await run('UPDATE addons SET image = ? WHERE id = ?', [image, id]);
    res.json({ id, ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.delete('/api/admin/addons/:id', async (req, res) => {
  try {
    const result = await trash.softDeleteAddon(req.params.id);
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ ok: true, id: result.id, trashed: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

// ============ Admin banners CRUD ============
app.get('/api/admin/banners', async (req, res) => {
  try {
    const rows = await all('SELECT * FROM banners ORDER BY sort_order ASC, created_at DESC');
    res.json(Array.isArray(rows) ? rows : []);
  } catch (e) {
    res.json([]);
  }
});

app.post('/api/admin/banners', async (req, res) => {
  try {
    const { title, subtitle, image, link, sortOrder, display } = req.body || {};
    if (!image) return res.status(400).json({ error: 'image required' });
    const show = display === false || display === 0 ? 0 : 1;
    const titleVal = title != null && String(title).trim() ? String(title).trim() : 'Banner';
    const row = await get(
      'INSERT INTO banners (title, subtitle, image, link, sort_order, display) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
      [titleVal, subtitle || '', image || '', link || '', sortOrder != null ? Number(sortOrder) : 0, show]
    );
    res.json({ id: row.id, ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.patch('/api/admin/banners/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { title, subtitle, image, link, sortOrder, display } = req.body || {};
    const existing = await get('SELECT id FROM banners WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Banner not found' });
    if (title !== undefined) await run('UPDATE banners SET title = ? WHERE id = ?', [title, id]);
    if (subtitle !== undefined) await run('UPDATE banners SET subtitle = ? WHERE id = ?', [subtitle, id]);
    if (image !== undefined) await run('UPDATE banners SET image = ? WHERE id = ?', [image, id]);
    if (link !== undefined) await run('UPDATE banners SET link = ? WHERE id = ?', [link, id]);
    if (sortOrder !== undefined) await run('UPDATE banners SET sort_order = ? WHERE id = ?', [Number(sortOrder), id]);
    if (display !== undefined) await run('UPDATE banners SET display = ? WHERE id = ?', [display ? 1 : 0, id]);
    res.json({ id, ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.delete('/api/admin/banners/:id', async (req, res) => {
  try {
    const result = await trash.softDeleteBanner(req.params.id);
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ ok: true, id: result.id, trashed: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

// ============ Deals (public + admin) ============
function dealImageUrl(image) {
  if (!image) return '🎁';
  return image;
}

function isDealCurrentlyActive(row) {
  if (row.active === 0 || row.active === '0') return false;
  const now = Date.now();
  if (row.valid_from) {
    const from = Date.parse(String(row.valid_from).replace(' ', 'T'));
    if (!Number.isNaN(from) && from > now) return false;
  }
  if (row.valid_until) {
    const until = Date.parse(String(row.valid_until).replace(' ', 'T'));
    if (!Number.isNaN(until) && until < now) return false;
  }
  return true;
}

async function mapDeals(rows) {
  const menuItemIds = new Map(rows.map((row) => [row.id, parseJson(row.menu_item_ids) || []]));
  const menuRows = await all(
    `SELECT id, name, description, price, category, image, rating, prep_time, in_stock, varieties, addon_ids
     FROM menu_items WHERE id = ANY(?) AND in_stock = 1`,
    [[...menuItemIds.values()].flat()]
  );
  const menu = new Map(menuRows.map((m) => [m.id, mapMenuRow(m)]));
  const stockData = await inventoryService.loadStockData();

  return rows.map((row) => {
    const items = menuItemIds.get(row.id).map((id) => menu.get(id)).filter(Boolean);
    const stock = inventoryService.getTargetAvailability(stockData, 'deal', row.id);
    return {
      id: row.id,
      title: row.title || '',
      subtitle: row.subtitle || '',
      description: row.description || '',
      image: dealImageUrl(row.image),
      dealPrice: Number(row.deal_price) || 0,
      originalPrice: Number(row.original_price) || items.reduce((sum, item) => sum + item.price, 0),
      menuItemIds: menuItemIds.get(row.id),
      badge: row.badge || '',
      sortOrder: row.sort_order != null ? Number(row.sort_order) : 0,
      active: row.active !== 0,
      validFrom: row.valid_from || null,
      validUntil: row.valid_until || null,
      items,
      stockAvailable: stock.available,
      stockMaxQty: stock.maxQty,
      stockReason: stock.reason,
    };
  });
}

app.get('/api/deals', async (req, res) => {
  try {
    const rows = await all('SELECT * FROM deals ORDER BY sort_order ASC, created_at DESC');
    res.json(await mapDeals(rows.filter(isDealCurrentlyActive)));
  } catch (e) {
    res.json([]);
  }
});

app.get('/api/deals/:id', async (req, res) => {
  try {
    const row = await get('SELECT * FROM deals WHERE id = ?', [req.params.id]);
    if (!row || !isDealCurrentlyActive(row)) return res.status(404).json({ error: 'Deal not found' });
    res.json((await mapDeals([row]))[0]);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post('/api/admin/deals/upload', imageUpload('deals', 'deal'));

app.get('/api/admin/deals', async (req, res) => {
  try {
    const rows = await all('SELECT * FROM deals ORDER BY sort_order ASC, created_at DESC');
    res.json(await mapDeals(rows));
  } catch (e) {
    res.json([]);
  }
});

app.post('/api/admin/deals', async (req, res) => {
  try {
    const {
      id,
      title,
      subtitle,
      description,
      image,
      dealPrice,
      originalPrice,
      menuItemIds,
      badge,
      sortOrder,
      active,
      validFrom,
      validUntil,
    } = req.body || {};
    const trimmedTitle = String(title || '').trim();
    if (!trimmedTitle) return res.status(400).json({ error: 'Title required' });
    const price = Number(dealPrice);
    if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ error: 'Valid deal price required' });

    let dealId = String(id || '').trim();
    if (!dealId) {
      dealId = 'deal_' + slugifyCategoryName(trimmedTitle);
      let n = 1;
      const base = dealId;
      while (await get('SELECT id FROM deals WHERE id = ?', [dealId])) {
        dealId = `${base}-${n++}`;
      }
    } else if (await get('SELECT id FROM deals WHERE id = ?', [dealId])) {
      return res.status(400).json({ error: 'Deal id already exists' });
    }

    const itemIds = Array.isArray(menuItemIds) ? menuItemIds : [];
    const maxSort = await get('SELECT MAX(sort_order) as m FROM deals');
    const order = sortOrder != null ? Number(sortOrder) : (Number(maxSort?.m) || 0) + 1;

    await run(
      `INSERT INTO deals (id, title, subtitle, description, image, deal_price, original_price, menu_item_ids, badge, sort_order, active, valid_from, valid_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        dealId,
        trimmedTitle,
        subtitle || '',
        description || '',
        image || '🎁',
        price,
        Number(originalPrice) || 0,
        JSON.stringify(itemIds),
        badge || '',
        order,
        active === false || active === 0 ? 0 : 1,
        validFrom || null,
        validUntil || null,
      ]
    );
    res.json({ id: dealId, ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.patch('/api/admin/deals/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await get('SELECT id FROM deals WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Deal not found' });

    const {
      title,
      subtitle,
      description,
      image,
      dealPrice,
      originalPrice,
      menuItemIds,
      badge,
      sortOrder,
      active,
      validFrom,
      validUntil,
    } = req.body || {};

    if (title !== undefined) await run('UPDATE deals SET title = ? WHERE id = ?', [String(title).trim(), id]);
    if (subtitle !== undefined) await run('UPDATE deals SET subtitle = ? WHERE id = ?', [subtitle, id]);
    if (description !== undefined) await run('UPDATE deals SET description = ? WHERE id = ?', [description, id]);
    if (image !== undefined) await run('UPDATE deals SET image = ? WHERE id = ?', [image, id]);
    if (dealPrice !== undefined) await run('UPDATE deals SET deal_price = ? WHERE id = ?', [Number(dealPrice) || 0, id]);
    if (originalPrice !== undefined) await run('UPDATE deals SET original_price = ? WHERE id = ?', [Number(originalPrice) || 0, id]);
    if (menuItemIds !== undefined) await run('UPDATE deals SET menu_item_ids = ? WHERE id = ?', [JSON.stringify(Array.isArray(menuItemIds) ? menuItemIds : []), id]);
    if (badge !== undefined) await run('UPDATE deals SET badge = ? WHERE id = ?', [badge, id]);
    if (sortOrder !== undefined) await run('UPDATE deals SET sort_order = ? WHERE id = ?', [Number(sortOrder), id]);
    if (active !== undefined) await run('UPDATE deals SET active = ? WHERE id = ?', [active ? 1 : 0, id]);
    if (validFrom !== undefined) await run('UPDATE deals SET valid_from = ? WHERE id = ?', [validFrom || null, id]);
    if (validUntil !== undefined) await run('UPDATE deals SET valid_until = ? WHERE id = ?', [validUntil || null, id]);
    res.json({ id, ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.delete('/api/admin/deals/:id', async (req, res) => {
  try {
    const result = await trash.softDeleteDeal(req.params.id);
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ ok: true, id: result.id, trashed: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

// ============ Admin trash ============
app.get('/api/admin/trash', async (req, res) => {
  try {
    res.json(await trash.listTrash());
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.get('/api/admin/trash/:id', async (req, res) => {
  try {
    const item = await trash.getTrashItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Trash item not found' });
    res.json(item);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post('/api/admin/trash/:id/restore', async (req, res) => {
  try {
    const result = await trash.restore(req.params.id);
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

// ============ Serve admin page ============
app.get('/favicon.ico', async (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'favicon.png'));
});

app.get('/admin', async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(path.join(__dirname, 'admin', 'index.html'));
});

app.use('/admin', express.static(path.join(__dirname, 'admin')));

require('./api-v2').registerV2Routes(app, services);
require('./rider-api').createRiderApi(services, pushService, inventoryService).registerRoutes(app);
inventoryService.registerRoutes(app);
notificationCampaigns.registerRoutes(app);

// ============ Start ============
const DB_RETRY_MS = 10 * 1000;

/** The server listens first so the health check passes; /api answers 503 until the database is ready. */
async function prepare() {
  try {
    await initDatabase();
    // Resets the menu to the file in the repo, replacing menu edits made in the admin dashboard.
    if (process.env.RESEED_MENU_ON_START === '1') {
      const count = await require('./db/sync-menu-from-seed').syncMenuFromSeed({ run });
      console.log('[al-quds] Menu reset from seed (' + count + ' items)');
    }
  } catch (err) {
    console.error('[al-quds] Database not ready, retrying in 10s:', err.message);
    setTimeout(prepare, DB_RETRY_MS);
    return;
  }
  serverReady = true;
  trash.startAutoPurge();
  notificationCampaigns.startScheduler();
  storage.ensureBucket().catch((err) => console.error('[storage]', err.message));
  console.log('[al-quds] Ready');
}

async function start() {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '0.0.0.0', resolve);
  });
  console.log('[al-quds] Listening on port ' + PORT);
  await prepare();
}

start().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
