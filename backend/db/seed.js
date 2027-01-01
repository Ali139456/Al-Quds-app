/** Starting data for a new database. */
const { syncMenuFromSeed } = require('./sync-menu-from-seed');
const { hashPassword } = require('../auth');

const ADDONS = [
  ['addon_fries', 'Fries', 80],
  ['addon_drink', 'Cold Drink', 60],
  ['addon_pepsi', 'Pepsi', 80],
  ['addon_coca_cola', 'Coca Cola', 80],
  ['addon_fanta', 'Fanta', 80],
  ['addon_sprite', 'Sprite', 80],
  ['addon_7up', '7Up', 80],
  ['addon_mirinda', 'Mirinda', 80],
];

const CATEGORIES = [
  ['burgers', 'Burgers', '🍔', 1],
  ['arabian', 'Arabian', '🥙', 2],
  ['fried', 'Fried', '🍗', 3],
  ['pasta', 'Pasta', '🍝', 4],
  ['fries', 'Fries', '🍟', 5],
  ['drinks', 'Drinks', '🥤', 6],
];

const BANNERS = [
  ['Al-Quds', 'Fried · Burgers · Arabian · Pasta', '/uploads/banners/banner-1771555229531.jpg', 0],
  ['Order now', 'Delivery & pickup. Fresh ingredients.', '/uploads/banners/banner-1771555404875.jpg', 1],
];

const SETTINGS = {
  free_delivery_min: '1500',
  default_delivery_fee: '0',
  busy_mode: '0',
  busy_extra_mins: '15',
  delivery_time_min: '25',
  delivery_time_max: '40',
  loyalty_points_per_100: '5',
  referral_bonus: '100',
  pro_monthly_fee: '299',
  pro_free_delivery: '1',
  partial_advance_percent: '50',
  support_whatsapp: '03125757800',
  support_phone: '03125757800',
  store_open: '1',
};

const ZONES = [
  ['zone_saddar', 'Saddar / City', 0, 25, 35],
  ['zone_satellite', 'Satellite Town', 0, 25, 40],
  ['zone_bahria', 'Bahria Town', 150, 40, 55],
  ['zone_chaklala', 'Chaklala', 50, 30, 45],
  ['zone_other', 'Other Rawalpindi', 0, 30, 45],
];

const DEALS = [
  ['deal_zinger_wings', 'Zinger + Wings Combo', 'Best seller combo',
    'Chicken Zinger Tower + 6 Funky Wings. Perfect for one hungry person.',
    '/uploads/deals/deal-zinger-wings.png', 999, 1248, ['b3', 'f5'], '20% OFF', 1],
  ['deal_family_feast', 'Family Feast', 'Feed 3–4 people',
    'Cocain Signature burger, 4pc fried chicken & Special Pasta.',
    '/uploads/deals/deal-family-feast.png', 2499, 2897, ['b1', 'f1', 'p1'], 'SAVE Rs. 400', 2],
];

async function seed(tx) {
  for (const [id, name, price] of ADDONS) {
    await tx.run('INSERT INTO addons (id, name, price, image) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [
      id, name, price, `/uploads/menu/addons/${id}.jpg`,
    ]);
  }
  for (const [id, name, icon, sort] of CATEGORIES) {
    await tx.run(
      'INSERT INTO menu_categories (id, name, icon, image, sort_order) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      [id, name, icon, `/uploads/menu/categories/${id}.jpg`, sort]
    );
  }
  await syncMenuFromSeed(tx);
  for (const [title, subtitle, image, sort] of BANNERS) {
    await tx.run('INSERT INTO banners (title, subtitle, image, link, sort_order) VALUES (?, ?, ?, ?, ?)', [
      title, subtitle, image, '', sort,
    ]);
  }
  for (const [key, value] of Object.entries(SETTINGS)) {
    await tx.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT DO NOTHING', [key, value]);
  }
  for (const zone of ZONES) {
    await tx.run(
      'INSERT INTO delivery_zones (id, name, delivery_fee, eta_min, eta_max) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      zone
    );
  }
  for (const d of DEALS) {
    await tx.run(
      `INSERT INTO deals (id, title, subtitle, description, image, deal_price, original_price, menu_item_ids, badge, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      d.map((v) => (Array.isArray(v) ? JSON.stringify(v) : v))
    );
  }
  await tx.run(
    `INSERT INTO promotions (id, title, type, value, min_order, description)
     VALUES ('promo_free_del', 'Free delivery', 'free_delivery', 0, 1500, 'Free delivery on orders above Rs. 1,500')
     ON CONFLICT DO NOTHING`
  );
  await tx.run(
    `INSERT INTO coupons (id, code, type, value, min_order, description) VALUES
       ('coupon_welcome', 'WELCOME50', 'flat', 50, 500, 'Rs. 50 off first orders above Rs. 500'),
       ('coupon_friday', 'FRIDAY10', 'percent', 10, 800, '10% off orders above Rs. 800')
     ON CONFLICT DO NOTHING`
  );

  // Well-known logins: only for testing and demos.
  if (process.env.SEED_DEMO_USERS === '1') {
    const hash = await hashPassword('123456');
    await tx.run(
      `INSERT INTO users (id, email, name, phone, password_hash, role, phone_verified) VALUES
         ('user_customer_demo', 'customer@alquds.local', 'Demo Customer', '03001234567', ?, 'customer', 0),
         ('user_rider_demo', 'rider@alquds.local', 'Demo Rider', '03007654321', ?, 'rider', 1)
       ON CONFLICT DO NOTHING`,
      [hash, hash]
    );
  }
}

module.exports = { seed };
