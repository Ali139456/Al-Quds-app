const TRASH_RETENTION_DAYS = 30;

const TYPE_LABELS = {
  category: 'Category',
  menu_item: 'Menu item',
  addon: 'Add-on',
  banner: 'Banner',
  deal: 'Deal',
  order: 'Order',
  rider: 'Rider',
};

function createTrashService({ run, all, get, transaction }) {
  function moveToTrash(tx, entityType, entityId, title, payload) {
    return tx.run(
      'INSERT INTO admin_trash (entity_type, entity_id, title, payload) VALUES (?, ?, ?, ?)',
      [entityType, String(entityId), String(title || entityId), JSON.stringify(payload)]
    );
  }

  function daysUntilPurge(deletedAt) {
    if (!deletedAt) return TRASH_RETENTION_DAYS;
    const deletedMs = Date.parse(String(deletedAt).replace(' ', 'T'));
    if (Number.isNaN(deletedMs)) return TRASH_RETENTION_DAYS;
    const purgeMs = deletedMs + TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    return Math.max(0, Math.ceil((purgeMs - Date.now()) / (24 * 60 * 60 * 1000)));
  }

  async function listTrash() {
    const rows = await all('SELECT * FROM admin_trash ORDER BY deleted_at DESC');
    return rows.map((row) => ({
      id: row.id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      title: row.title,
      typeLabel: TYPE_LABELS[row.entity_type] || row.entity_type,
      deletedAt: row.deleted_at,
      daysUntilPurge: daysUntilPurge(row.deleted_at),
    }));
  }

  async function getTrashItem(trashId) {
    const row = await get('SELECT * FROM admin_trash WHERE id = ?', [trashId]);
    if (!row) return null;
    let payload;
    try {
      payload = JSON.parse(row.payload);
      delete payload.password_hash;
    } catch (_) {
      payload = null;
    }
    return {
      id: row.id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      title: row.title,
      typeLabel: TYPE_LABELS[row.entity_type] || row.entity_type,
      deletedAt: row.deleted_at,
      daysUntilPurge: daysUntilPurge(row.deleted_at),
      payload,
    };
  }

  function insertRow(tx, table, row, omitKeys = []) {
    const keys = Object.keys(row).filter((k) => /^[a-z_]+$/.test(k) && !omitKeys.includes(k));
    const updates = keys.filter((k) => k !== 'id').map((k) => `${k} = EXCLUDED.${k}`);
    return tx.run(
      `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})
       ON CONFLICT (id) DO UPDATE SET ${updates.join(', ')}`,
      keys.map((k) => row[k])
    );
  }

  const TABLES = {
    category: 'menu_categories',
    menu_item: 'menu_items',
    addon: 'addons',
    banner: 'banners',
    deal: 'deals',
    rider: 'users',
  };

  function restore(trashId) {
    return transaction(async (tx) => {
      const row = await tx.get('SELECT * FROM admin_trash WHERE id = ? FOR UPDATE', [trashId]);
      if (!row) return { ok: false, error: 'Trash item not found' };

      let payload;
      try {
        payload = JSON.parse(row.payload);
      } catch (_) {
        return { ok: false, error: 'Invalid trash data' };
      }

      if (row.entity_type === 'order') {
        const { order, items } = payload;
        if (!order) return { ok: false, error: 'Missing order data' };
        await insertRow(tx, 'orders', order);
        for (const item of items || []) await insertRow(tx, 'order_items', item, ['id']);
      } else if (TABLES[row.entity_type]) {
        await insertRow(tx, TABLES[row.entity_type], payload);
      } else {
        return { ok: false, error: 'Unknown item type' };
      }

      await tx.run('DELETE FROM admin_trash WHERE id = ?', [trashId]);
      return { ok: true, entityType: row.entity_type, entityId: row.entity_id };
    });
  }

  function purgeExpired() {
    return run(`DELETE FROM admin_trash WHERE deleted_at <= now() - interval '${TRASH_RETENTION_DAYS} days'`);
  }

  function startAutoPurge(intervalMs = 60 * 60 * 1000) {
    const purge = async () => {
      try {
        const n = await purgeExpired();
        if (n > 0) console.log(`  Trash: permanently removed ${n} item(s) older than ${TRASH_RETENTION_DAYS} days`);
      } catch (err) {
        console.error('Trash purge failed:', err.message);
      }
    };
    purge();
    return setInterval(purge, intervalMs);
  }

  /** Move one row to the trash and delete it, in one transaction. */
  function softDelete(type, id, { notFound, title, check }) {
    const table = TABLES[type];
    return transaction(async (tx) => {
      const row = await tx.get(`SELECT * FROM ${table} WHERE id = ? FOR UPDATE`, [id]);
      const problem = row ? check && (await check(tx, row)) : { status: 404, error: notFound };
      if (problem) return { ok: false, ...problem };
      await moveToTrash(tx, type, id, title(row), row);
      await tx.run(`DELETE FROM ${table} WHERE id = ?`, [id]);
      return { ok: true, id };
    });
  }

  const softDeleteCategory = (id) =>
    softDelete('category', id, {
      notFound: 'Category not found',
      title: (c) => c.name,
      check: async (tx) =>
        (await tx.get('SELECT 1 AS used FROM menu_items WHERE category = ? LIMIT 1', [id])) && {
          status: 409,
          error: 'Cannot delete — menu items still use this category',
        },
    });
  const softDeleteMenuItem = (id) =>
    softDelete('menu_item', id, { notFound: 'Menu item not found', title: (m) => m.name });
  const softDeleteAddon = (id) => softDelete('addon', id, { notFound: 'Add-on not found', title: (a) => a.name });
  const softDeleteBanner = (id) =>
    softDelete('banner', id, { notFound: 'Banner not found', title: (b) => b.title || `Banner #${id}` });
  const softDeleteDeal = (id) => softDelete('deal', id, { notFound: 'Deal not found', title: (d) => d.title });
  const softDeleteRider = (id) =>
    softDelete('rider', id, {
      notFound: 'Rider not found',
      title: (r) => r.name || r.phone,
      check: async (tx, rider) => {
        if (rider.role !== 'rider') return { status: 404, error: 'Rider not found' };
        await tx.run('DELETE FROM rider_locations WHERE rider_id = ?', [id]);
        await tx.run('DELETE FROM push_tokens WHERE user_id = ?', [id]);
        await tx.run('DELETE FROM notifications WHERE user_id = ?', [id]);
        return null;
      },
    });

  function softDeleteOrder(id) {
    return transaction(async (tx) => {
      const order = await tx.get('SELECT * FROM orders WHERE id = ? FOR UPDATE', [id]);
      if (!order) return { ok: false, status: 404, error: 'Order not found' };
      const items = await tx.all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', [id]);
      const title = order.customer_name ? `Order ${id} · ${order.customer_name}` : `Order ${id}`;
      await moveToTrash(tx, 'order', id, title, { order, items });
      await tx.run('DELETE FROM coupon_uses WHERE order_id = ?', [id]);
      await tx.run('DELETE FROM orders WHERE id = ?', [id]); // its items go with it
      return { ok: true, id };
    });
  }

  return {
    TRASH_RETENTION_DAYS,
    listTrash,
    getTrashItem,
    restore,
    purgeExpired,
    startAutoPurge,
    softDeleteCategory,
    softDeleteMenuItem,
    softDeleteAddon,
    softDeleteBanner,
    softDeleteDeal,
    softDeleteOrder,
    softDeleteRider,
  };
}

module.exports = { createTrashService, TRASH_RETENTION_DAYS, TYPE_LABELS };
