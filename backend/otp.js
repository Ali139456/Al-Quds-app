/**
 * OTP send/verify for phone login and admin rider onboarding.
 * No SMS provider is connected: the admin dashboard shows the code. OTP_DEMO_MODE=1 also
 * returns login codes to the app, so anyone can log in with any number. Testing only.
 */

const crypto = require('crypto');

const OTP_TTL_MINUTES = 10;

function normalizePhone(phone) {
  let p = String(phone || '').replace(/\D/g, '');
  if (p.startsWith('92') && p.length === 12) p = '0' + p.slice(2);
  if (p.length === 10 && p.startsWith('3')) p = '0' + p;
  return p;
}

function isValidPhone(phone) {
  const p = normalizePhone(phone);
  return /^03\d{9}$/.test(p);
}

function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

function createOtpService(db) {
  const { run, get } = db;

  async function sendOtp(phone, purpose) {
    const normalized = normalizePhone(phone);
    if (!isValidPhone(normalized)) {
      throw new Error('Enter a valid Pakistani mobile number (e.g. 03001234567)');
    }
    const code = generateOtp();
    await run('DELETE FROM otp_codes WHERE phone = ? AND purpose = ?', [normalized, purpose]);
    await run(
      `INSERT INTO otp_codes (phone, code, purpose, expires_at) VALUES (?, ?, ?, now() + interval '${OTP_TTL_MINUTES} minutes')`,
      [normalized, code, purpose]
    );
    return { phone: normalized, code, expiresInMinutes: OTP_TTL_MINUTES };
  }

  async function verifyOtp(phone, code, purpose) {
    const normalized = normalizePhone(phone);
    const entered = String(code || '').trim();
    if (!entered) return null;
    const used = await run(
      'DELETE FROM otp_codes WHERE phone = ? AND purpose = ? AND code = ? AND expires_at > now()',
      [normalized, purpose, entered]
    );
    return used ? normalized : null;
  }

  return { normalizePhone, isValidPhone, sendOtp, verifyOtp };
}

module.exports = { createOtpService, normalizePhone, isValidPhone };
