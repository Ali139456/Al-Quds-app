/**
 * Keeps uploaded images in a private Supabase Storage bucket.
 * Railway's disk is emptied on every deploy, so the disk is only a cache:
 * /uploads/... URLs stay the same, and a missing file is fetched from the bucket.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BUCKET = process.env.SUPABASE_BUCKET || 'uploads';
const SAFE_KEY = /^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*\.(jpe?g|png|webp|gif)$/i;
const MISS_TTL_MS = 60 * 1000;
const MIME = { '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };

const baseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const enabled = !!(baseUrl && key);
const misses = new Map();

function request(pathname, init = {}) {
  const headers = { apikey: key, ...init.headers };
  // Legacy keys are JWTs and also go in Authorization; new sb_secret_ keys must not.
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  return fetch(`${baseUrl}/storage/v1${pathname}`, { ...init, headers, signal: AbortSignal.timeout(20000) });
}

async function ensureBucket() {
  if (!enabled) {
    console.warn('[storage] SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not set: uploaded images are lost on redeploy');
    return;
  }
  const found = await request(`/bucket/${BUCKET}`);
  if (found.ok) return;
  const created = await request('/bucket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }),
  });
  if (!created.ok && created.status !== 409) {
    throw new Error(`Could not create bucket "${BUCKET}" (${created.status}): ${await created.text()}`);
  }
}

/** Copy a file from the local uploads folder to the bucket. */
async function saveUpload(fileKey, filePath) {
  if (!enabled) return;
  const res = await request(`/object/${BUCKET}/${fileKey}`, {
    method: 'POST',
    headers: {
      'Content-Type': MIME[path.extname(fileKey).toLowerCase()] || 'image/jpeg',
      'x-upsert': 'true',
    },
    body: await fs.promises.readFile(filePath),
  });
  if (!res.ok) throw new Error(`Image storage failed (${res.status}): ${await res.text()}`);
  misses.delete(fileKey);
}

/** Express middleware for /uploads: fetch a file from the bucket when it is not on disk. */
function restoreMissing(uploadsRoot) {
  return async (req, res, next) => {
    try {
      const fileKey = decodeURIComponent(req.path).replace(/^\//, '');
      if (!enabled || !SAFE_KEY.test(fileKey)) return next();
      const filePath = path.join(uploadsRoot, ...fileKey.split('/'));
      if (fs.existsSync(filePath) || (misses.get(fileKey) || 0) > Date.now()) return next();

      const found = await request(`/object/authenticated/${BUCKET}/${fileKey}`);
      if (!found.ok) {
        if (misses.size > 5000) misses.clear();
        misses.set(fileKey, Date.now() + MISS_TTL_MS);
        return next();
      }
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.promises.writeFile(tmp, Buffer.from(await found.arrayBuffer()));
      await fs.promises.rename(tmp, filePath);
    } catch (err) {
      console.warn('[storage] restore failed:', err.message);
    }
    next();
  };
}

module.exports = { ensureBucket, saveUpload, restoreMissing };
