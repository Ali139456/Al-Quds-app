const BURGER_VARIETIES = JSON.stringify([
  { name: 'Regular', priceModifier: 0 },
  { name: 'Large', priceModifier: 150 },
  { name: 'XLarge', priceModifier: 250 },
]);
const ADDON_IDS = JSON.stringify([
  'addon_fries',
  'addon_drink',
  'addon_pepsi',
  'addon_coca_cola',
  'addon_fanta',
  'addon_sprite',
  'addon_7up',
  'addon_mirinda',
]);

/**
 * Reset the menu to seed-menu.js and take every other item out of stock.
 * This overwrites edits made in the admin dashboard.
 */
async function syncMenuFromSeed({ run }) {
  const menuRows = require('./seed-menu.js');
  const params = [];
  const values = menuRows.map((row) => {
    const isBurger = row.category === 'burgers';
    params.push(
      row.id,
      row.name,
      row.description || '',
      row.price,
      row.category,
      row.image || '🍔',
      row.rating ?? 4.5,
      row.prepTime ?? 15,
      isBurger ? BURGER_VARIETIES : null,
      isBurger ? ADDON_IDS : null
    );
    return '(?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)';
  });
  await run(
    `INSERT INTO menu_items (id, name, description, price, category, image, rating, prep_time, in_stock, varieties, addon_ids)
     VALUES ${values.join(', ')}
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name, description = EXCLUDED.description, price = EXCLUDED.price,
       category = EXCLUDED.category, image = EXCLUDED.image, rating = EXCLUDED.rating,
       prep_time = EXCLUDED.prep_time, in_stock = 1, varieties = EXCLUDED.varieties, addon_ids = EXCLUDED.addon_ids`,
    params
  );
  await run('UPDATE menu_items SET in_stock = 0 WHERE NOT (id = ANY(?))', [menuRows.map((r) => r.id)]);
  return menuRows.length;
}

module.exports = { syncMenuFromSeed };
