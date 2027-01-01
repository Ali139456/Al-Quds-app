/**
 * Inventory: raw stock items, recipes (menu/addon/deal → ingredients),
 * auto-deduct when order status becomes delivered.
 */

function parseJson(str) {
  if (!str || typeof str !== 'string') return null;
  try {
    return JSON.parse(str);
  } catch (_) {
    return null;
  }
}

const UNITS = ['kg', 'g', 'L', 'ml', 'pcs'];

const UNIT_META = {
  kg: { family: 'mass', factor: 1000 },
  g: { family: 'mass', factor: 1 },
  L: { family: 'volume', factor: 1000 },
  ml: { family: 'volume', factor: 1 },
  pcs: { family: 'count', factor: 1 },
};

function convertAmount(amount, fromUnit, toUnit) {
  const from = UNIT_META[fromUnit];
  const to = UNIT_META[toUnit];
  if (!from || !to) throw new Error('Unknown unit');
  if (from.family !== to.family) {
    throw new Error('Cannot convert ' + fromUnit + ' to ' + toUnit);
  }
  return (Number(amount) * from.factor) / to.factor;
}

function formatQty(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Math.abs(v - Math.round(v)) < 0.001 ? String(Math.round(v)) : v.toFixed(2).replace(/\.?0+$/, '');
}

function createInventoryService(db) {
  const { run, all, get, transaction } = db;

  function mapItemRow(r) {
    const quantity = Number(r.quantity) || 0;
    const lowStock = Number(r.low_stock) || 0;
    return {
      id: r.id,
      name: r.name,
      unit: r.unit,
      quantity,
      lowStock,
      notes: r.notes || '',
      isLow: lowStock > 0 && quantity <= lowStock,
      updatedAt: r.updated_at,
    };
  }

  /** Everything stock checks need, loaded once so they don't query per item. */
  async function loadStockData(q = db) {
    const items = await q.all('SELECT id, name, unit, quantity FROM inventory_items');
    const recipes = await q.all('SELECT target_type, target_id, inventory_item_id, amount, unit FROM recipe_ingredients');
    const deals = await q.all('SELECT id, title, menu_item_ids FROM deals');
    const addons = await q.all('SELECT id, name FROM addons ORDER BY id');
    const data = { items: new Map(items.map((i) => [i.id, i])), recipes: new Map(), deals: new Map(), addons };
    for (const r of recipes) {
      const key = r.target_type + ':' + r.target_id;
      if (!data.recipes.has(key)) data.recipes.set(key, []);
      data.recipes.get(key).push(r);
    }
    for (const d of deals) data.deals.set(d.id, { title: d.title, menuIds: parseJson(d.menu_item_ids) || [] });
    return data;
  }

  function recipeOf(data, targetType, targetId) {
    return data.recipes.get(targetType + ':' + targetId) || [];
  }

  /** Ingredients for one unit. A deal without its own recipe uses its menu items' recipes. */
  function ingredientsOf(data, targetType, targetId, addonIds = []) {
    const list = [...recipeOf(data, targetType, targetId)];
    if (targetType === 'deal' && !list.length) {
      for (const menuId of data.deals.get(targetId)?.menuIds || []) list.push(...recipeOf(data, 'menu_item', menuId));
    }
    for (const addonId of addonIds) list.push(...recipeOf(data, 'addon', addonId));
    return list;
  }

  /** Per-unit ingredient needs in each inventory item's unit. */
  function computePerUnitNeeds(data, targetType, targetId, addonIds = []) {
    const needs = {};
    for (const ing of ingredientsOf(data, targetType, targetId, addonIds)) {
      const inv = data.items.get(ing.inventory_item_id);
      if (!inv) continue;
      const perUnit = convertAmount(Number(ing.amount), ing.unit, inv.unit);
      if (perUnit <= 0) continue;
      if (!needs[inv.id]) {
        needs[inv.id] = { inventoryItemId: inv.id, name: inv.name, unit: inv.unit, stock: Number(inv.quantity) || 0, perUnit: 0 };
      }
      needs[inv.id].perUnit += perUnit;
    }
    return needs;
  }

  function evaluateNeeds(needs, quantity = 1) {
    const keys = Object.keys(needs);
    if (!keys.length) {
      return { available: true, maxQty: 999, reason: null, shortages: [] };
    }

    let maxQty = Infinity;
    let bottleneck = null;
    const shortages = [];

    for (const invId of keys) {
      const n = needs[invId];
      if (!n.perUnit || n.perUnit <= 0) continue;
      const canMake = Math.floor(n.stock / n.perUnit);
      if (canMake < maxQty) {
        maxQty = canMake;
        bottleneck = n.name;
      }
      const required = n.perUnit * quantity;
      if (n.stock < required) {
        shortages.push({
          ingredient: n.name,
          need: formatQty(required) + ' ' + n.unit,
          have: formatQty(n.stock) + ' ' + n.unit,
        });
      }
    }

    if (maxQty === Infinity) maxQty = 999;
    if (maxQty <= 0) {
      return {
        available: false,
        maxQty: 0,
        reason: bottleneck ? 'Out of ' + bottleneck : 'Out of stock',
        shortages,
      };
    }
    if (quantity > maxQty) {
      return {
        available: false,
        maxQty,
        reason: bottleneck ? 'Only ' + maxQty + ' left (' + bottleneck + ')' : 'Only ' + maxQty + ' left',
        shortages,
      };
    }
    return { available: true, maxQty, reason: null, shortages };
  }

  function getTargetAvailability(data, targetType, targetId, quantity = 1, addonIds = []) {
    return evaluateNeeds(computePerUnitNeeds(data, targetType, targetId, addonIds), quantity);
  }

  function targetTypeOf(data, foodId) {
    return data.deals.has(foodId) ? 'deal' : 'menu_item';
  }

  function findAddonId(data, name) {
    const wanted = String(name || '').trim().toLowerCase();
    if (!wanted) return null;
    const match =
      data.addons.find((a) => a.name.toLowerCase() === wanted) ||
      data.addons.find((a) => a.name.toLowerCase().includes(wanted));
    return match ? match.id : null;
  }

  function resolveAddonIds(data, item) {
    if (Array.isArray(item.addonIds) && item.addonIds.length) return item.addonIds.filter(Boolean).map(String);
    const addons = Array.isArray(item.addons) ? item.addons : String(item.addons || '').split(',');
    return addons
      .map((a) => (a && typeof a === 'object' ? a.id && String(a.id) : findAddonId(data, a)))
      .filter(Boolean);
  }

  async function validateOrderItems(items) {
    const data = await loadStockData();
    const errors = [];
    for (const item of items || []) {
      const foodId = item.foodId || item.food_id;
      const qty = Math.max(1, Number(item.quantity) || 1);
      if (!foodId) continue;
      const avail = getTargetAvailability(data, targetTypeOf(data, foodId), foodId, qty, resolveAddonIds(data, item));
      if (!avail.available) {
        errors.push({
          foodId,
          name: item.name || foodId,
          quantity: qty,
          maxQty: avail.maxQty,
          reason: avail.reason || 'Out of stock',
        });
      }
    }
    return { ok: errors.length === 0, errors };
  }

  async function getLowStockItems() {
    const rows = await all(
      'SELECT * FROM inventory_items WHERE low_stock > 0 AND quantity <= low_stock ORDER BY quantity ASC, name'
    );
    return rows.map(mapItemRow);
  }

  async function buildDealRecipeFromMenuItems(dealId) {
    const data = await loadStockData();
    const deal = data.deals.get(dealId);
    if (!deal) throw new Error('Deal not found');
    if (!deal.menuIds.length) throw new Error('Deal has no menu items linked');

    const names = new Map(
      (await all('SELECT id, name FROM menu_items WHERE id = ANY(?)', [deal.menuIds])).map((m) => [m.id, m.name])
    );
    const merged = {};
    const sources = [];
    for (const mid of deal.menuIds) {
      const ings = recipeOf(data, 'menu_item', mid);
      sources.push({ menuItemId: mid, name: names.get(mid) || mid, ingredientCount: ings.length });
      for (const ing of ings) {
        const inv = data.items.get(ing.inventory_item_id);
        if (!inv) continue;
        if (!merged[inv.id]) merged[inv.id] = { inventoryItemId: inv.id, amount: 0, unit: inv.unit };
        merged[inv.id].amount += convertAmount(Number(ing.amount), ing.unit, inv.unit);
      }
    }
    const ingredients = Object.values(merged)
      .filter((m) => m.amount > 0)
      .map((m) => ({ ...m, amount: Math.round(m.amount * 1000) / 1000 }));

    return {
      dealId,
      title: deal.title,
      sourceMenuItems: sources,
      ingredients: await saveRecipe('deal', dealId, ingredients),
    };
  }

  /** Change stock in one statement, so simultaneous orders cannot overwrite each other. */
  async function applyDelta(q, invId, delta, orderId, reason, notes) {
    const inv = await q.get(
      `UPDATE inventory_items SET quantity = GREATEST(0, quantity + ?), updated_at = now()
       WHERE id = ? RETURNING name, unit, quantity`,
      [Number(delta), invId]
    );
    if (!inv) return null;
    await q.run(
      `INSERT INTO inventory_movements (inventory_item_id, delta, quantity_after, order_id, reason, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [invId, Number(delta), inv.quantity, orderId || null, reason, notes || null]
    );
    return { id: invId, name: inv.name, unit: inv.unit, quantityAfter: inv.quantity, delta: Number(delta) };
  }

  function deductForOrder(orderId) {
    return transaction(async (tx) => {
      const order = await tx.get('SELECT inventory_deducted FROM orders WHERE id = ? FOR UPDATE', [orderId]);
      if (!order) return { ok: false, error: 'Order not found' };
      if (order.inventory_deducted === 1) return { ok: true, skipped: true };

      const lines = await tx.all('SELECT food_id, quantity, addons FROM order_items WHERE order_id = ?', [orderId]);
      const data = await loadStockData(tx);
      const totals = {};
      for (const line of lines) {
        const qty = Math.max(1, Number(line.quantity) || 1);
        const needs = computePerUnitNeeds(data, targetTypeOf(data, line.food_id), line.food_id, resolveAddonIds(data, line));
        for (const n of Object.values(needs)) totals[n.inventoryItemId] = (totals[n.inventoryItemId] || 0) + n.perUnit * qty;
      }

      const changes = [];
      // Fixed order, so two orders sharing ingredients cannot deadlock.
      for (const invId of Object.keys(totals).sort()) {
        const change = await applyDelta(tx, invId, -totals[invId], orderId, 'order_delivered', null);
        if (change) changes.push(change);
      }
      await tx.run('UPDATE orders SET inventory_deducted = 1 WHERE id = ?', [orderId]);
      return { ok: true, changes };
    });
  }

  function restoreForOrder(orderId) {
    return transaction(async (tx) => {
      const order = await tx.get('SELECT inventory_deducted FROM orders WHERE id = ? FOR UPDATE', [orderId]);
      if (!order || order.inventory_deducted !== 1) return { ok: true, skipped: true };

      // Net of earlier deliveries and restores of the same order.
      const movements = await tx.all(
        `SELECT inventory_item_id, SUM(delta) AS delta FROM inventory_movements
         WHERE order_id = ? AND reason IN ('order_delivered', 'order_restored')
         GROUP BY inventory_item_id ORDER BY inventory_item_id`,
        [orderId]
      );
      const changes = [];
      for (const m of movements) {
        if (!m.delta) continue;
        const change = await applyDelta(
          tx,
          m.inventory_item_id,
          -m.delta,
          orderId,
          'order_restored',
          'Stock restored after status change'
        );
        if (change) changes.push(change);
      }
      await tx.run('UPDATE orders SET inventory_deducted = 0 WHERE id = ?', [orderId]);
      return { ok: true, changes };
    });
  }

  async function onOrderStatusChange(orderId, oldStatus, newStatus) {
    if (newStatus === 'delivered' && oldStatus !== 'delivered') {
      return deductForOrder(orderId);
    }
    if (oldStatus === 'delivered' && newStatus === 'cancelled') {
      return restoreForOrder(orderId);
    }
    return { ok: true, skipped: true };
  }

  async function loadRecipe(targetType, targetId) {
    const rows = await all(
      `SELECT ri.id, ri.inventory_item_id, ri.amount, ri.unit, ii.name AS inventory_name, ii.unit AS inventory_unit, ii.quantity AS stock_qty
       FROM recipe_ingredients ri
       JOIN inventory_items ii ON ii.id = ri.inventory_item_id
       WHERE ri.target_type = ? AND ri.target_id = ?
       ORDER BY ii.name`,
      [targetType, targetId]
    );
    return rows.map((r) => ({
      id: r.id,
      inventoryItemId: r.inventory_item_id,
      inventoryName: r.inventory_name,
      inventoryUnit: r.inventory_unit,
      stockQty: Number(r.stock_qty) || 0,
      amount: Number(r.amount),
      unit: r.unit,
    }));
  }

  async function saveRecipe(targetType, targetId, ingredients) {
    if (!targetType || !targetId) throw new Error('targetType and targetId required');
    await transaction(async (tx) => {
      await tx.run('DELETE FROM recipe_ingredients WHERE target_type = ? AND target_id = ?', [targetType, targetId]);
      for (const ing of ingredients || []) {
        const invId = ing.inventoryItemId || ing.inventory_item_id;
        const amount = Number(ing.amount);
        if (!invId || !amount || amount <= 0 || !UNITS.includes(ing.unit)) continue;
        await tx.run(
          `INSERT INTO recipe_ingredients (target_type, target_id, inventory_item_id, amount, unit)
           SELECT ?, ?, id, ?, ? FROM inventory_items WHERE id = ?`,
          [targetType, targetId, amount, ing.unit, invId]
        );
      }
    });
    return loadRecipe(targetType, targetId);
  }

  function registerRoutes(app) {
    app.get('/api/admin/inventory/low-stock', async (req, res) => {
      try {
        const items = await getLowStockItems();
        res.json({ count: items.length, items });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.post('/api/inventory/check', async (req, res) => {
      try {
        const result = await validateOrderItems(req.body?.items || []);
        res.json(result);
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.post('/api/admin/recipes/build-deal', async (req, res) => {
      try {
        const dealId = req.body?.dealId || req.body?.deal_id;
        if (!dealId) return res.status(400).json({ error: 'dealId required' });
        const result = await buildDealRecipeFromMenuItems(String(dealId));
        res.json(result);
      } catch (e) {
        res.status(400).json({ error: String(e.message) });
      }
    });

    app.get('/api/admin/inventory', async (req, res) => {
      try {
        const rows = await all('SELECT * FROM inventory_items ORDER BY name');
        const items = rows.map(mapItemRow);
        const lowCount = items.filter((i) => i.isLow).length;
        res.json({ items, lowCount, units: UNITS });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.get('/api/admin/inventory/summary', async (req, res) => {
      try {
        const totalItems = await get('SELECT COUNT(*) AS c FROM inventory_items');
        const lowItems = await getLowStockItems();
        const recipeCount = await get('SELECT COUNT(DISTINCT (target_type, target_id)) AS c FROM recipe_ingredients');
        const recent = await all(
          `SELECT m.id, m.delta, m.quantity_after, m.reason, m.created_at, m.order_id, ii.name, ii.unit
           FROM inventory_movements m
           JOIN inventory_items ii ON ii.id = m.inventory_item_id
           ORDER BY m.id DESC LIMIT 8`
        );
        res.json({
          totalItems: totalItems?.c || 0,
          lowCount: lowItems.length,
          lowItems,
          recipeCount: recipeCount?.c || 0,
          recent,
        });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.post('/api/admin/inventory', async (req, res) => {
      try {
        const body = req.body || {};
        const name = String(body.name || '').trim();
        const unit = UNITS.includes(body.unit) ? body.unit : 'kg';
        const quantity = Number(body.quantity);
        const lowStock = Number(body.lowStock ?? body.low_stock) || 0;
        const notes = String(body.notes || '').trim();
        if (!name) return res.status(400).json({ error: 'Name required' });

        let id = String(body.id || '').trim();
        if (!id) {
          id = 'inv_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
          let n = 2;
          const base = id;
          while (await get('SELECT id FROM inventory_items WHERE id = ?', [id])) {
            id = base + '_' + n++;
          }
        } else if (await get('SELECT id FROM inventory_items WHERE id = ?', [id])) {
          return res.status(400).json({ error: 'ID already exists' });
        }

        const qty = Number.isFinite(quantity) ? Math.max(0, quantity) : 0;
        const row = await transaction(async (tx) => {
          await tx.run('INSERT INTO inventory_items (id, name, unit, quantity, low_stock, notes) VALUES (?, ?, ?, 0, ?, ?)', [
            id,
            name,
            unit,
            lowStock,
            notes || null,
          ]);
          if (qty > 0) await applyDelta(tx, id, qty, null, 'initial_stock', 'Opening stock');
          return tx.get('SELECT * FROM inventory_items WHERE id = ?', [id]);
        });
        res.json(mapItemRow(row));
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.patch('/api/admin/inventory/:id', async (req, res) => {
      try {
        const { id } = req.params;
        const body = req.body || {};
        const row = await transaction(async (tx) => {
          const existing = await tx.get('SELECT * FROM inventory_items WHERE id = ? FOR UPDATE', [id]);
          if (!existing) return null;
          const lowStock = body.lowStock ?? body.low_stock;
          await tx.run(
            'UPDATE inventory_items SET name = ?, unit = ?, low_stock = ?, notes = ?, updated_at = now() WHERE id = ?',
            [
              body.name !== undefined ? String(body.name).trim() : existing.name,
              UNITS.includes(body.unit) ? body.unit : existing.unit,
              lowStock !== undefined ? Number(lowStock) || 0 : existing.low_stock,
              body.notes !== undefined ? body.notes || null : existing.notes,
              id,
            ]
          );
          if (body.quantity !== undefined) {
            const delta = Math.max(0, Number(body.quantity) || 0) - existing.quantity;
            if (delta !== 0) {
              await applyDelta(tx, id, delta, null, 'manual_set', body.adjustNote || 'Manual quantity update');
            }
          }
          return tx.get('SELECT * FROM inventory_items WHERE id = ?', [id]);
        });
        if (!row) return res.status(404).json({ error: 'Not found' });
        res.json(mapItemRow(row));
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.post('/api/admin/inventory/:id/adjust', async (req, res) => {
      try {
        const { id } = req.params;
        const body = req.body || {};
        const delta = Number(body.delta);
        if (!Number.isFinite(delta) || delta === 0) {
          return res.status(400).json({ error: 'Non-zero delta required' });
        }
        const reason = body.reason === 'purchase' ? 'purchase' : 'manual_adjust';
        const result = await transaction((tx) => applyDelta(tx, id, delta, null, reason, body.notes || null));
        if (!result) return res.status(404).json({ error: 'Not found' });
        const row = await get('SELECT * FROM inventory_items WHERE id = ?', [id]);
        res.json({ item: mapItemRow(row), change: result });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.delete('/api/admin/inventory/:id', async (req, res) => {
      try {
        // Recipes and movements of the item are removed with it (ON DELETE CASCADE).
        const deleted = await run('DELETE FROM inventory_items WHERE id = ?', [req.params.id]);
        if (!deleted) return res.status(404).json({ error: 'Not found' });
        res.json({ ok: true });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.get('/api/admin/inventory/movements', async (req, res) => {
      try {
        const itemId = req.query.itemId || req.query.item_id;
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
        let rows;
        if (itemId) {
          rows = await all(
            `SELECT m.*, ii.name AS item_name, ii.unit AS item_unit
             FROM inventory_movements m
             JOIN inventory_items ii ON ii.id = m.inventory_item_id
             WHERE m.inventory_item_id = ?
             ORDER BY m.id DESC LIMIT ${limit}`,
            [itemId]
          );
        } else {
          rows = await all(
            `SELECT m.*, ii.name AS item_name, ii.unit AS item_unit
             FROM inventory_movements m
             JOIN inventory_items ii ON ii.id = m.inventory_item_id
             ORDER BY m.id DESC LIMIT ${limit}`
          );
        }
        res.json(rows);
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.get('/api/admin/recipes/targets', async (req, res) => {
      try {
        const menu = (await all('SELECT id, name, category FROM menu_items ORDER BY category, name')).map((m) => ({
          type: 'menu_item',
          id: m.id,
          name: m.name,
          category: m.category,
        }));
        const addons = (await all('SELECT id, name FROM addons ORDER BY name')).map((a) => ({
          type: 'addon',
          id: a.id,
          name: a.name,
          category: 'Add-on',
        }));
        const deals = (await all('SELECT id, title FROM deals ORDER BY title')).map((d) => ({
          type: 'deal',
          id: d.id,
          name: d.title || d.id,
          category: 'Deal',
        }));
        const counts = {};
        const countRows = await all(
          'SELECT target_type, target_id, COUNT(*) AS c FROM recipe_ingredients GROUP BY target_type, target_id'
        );
        countRows.forEach((r) => {
          counts[r.target_type + ':' + r.target_id] = r.c;
        });
        const allTargets = menu.concat(addons, deals).map((t) => ({
          ...t,
          ingredientCount: counts[t.type + ':' + t.id] || 0,
        }));
        res.json(allTargets);
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.get('/api/admin/recipes', async (req, res) => {
      try {
        const targetType = req.query.targetType || req.query.target_type;
        const targetId = req.query.targetId || req.query.target_id;
        if (!targetType || !targetId) {
          return res.status(400).json({ error: 'targetType and targetId required' });
        }
        res.json({ targetType, targetId, ingredients: await loadRecipe(targetType, targetId) });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });

    app.put('/api/admin/recipes', async (req, res) => {
      try {
        const body = req.body || {};
        const targetType = body.targetType || body.target_type;
        const targetId = body.targetId || body.target_id;
        if (!targetType || !targetId) {
          return res.status(400).json({ error: 'targetType and targetId required' });
        }
        const ingredients = await saveRecipe(targetType, targetId, body.ingredients);
        res.json({ targetType, targetId, ingredients });
      } catch (e) {
        res.status(500).json({ error: String(e.message) });
      }
    });
  }

  return {
    registerRoutes,
    onOrderStatusChange,
    deductForOrder,
    restoreForOrder,
    validateOrderItems,
    loadStockData,
    getTargetAvailability,
    getLowStockItems,
    buildDealRecipeFromMenuItems,
    convertAmount,
    formatQty,
    UNITS,
  };
}

module.exports = { createInventoryService, UNITS, convertAmount, formatQty };
