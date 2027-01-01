export const API_BASE_URL =
  (process.env.NEXT_PUBLIC_API_URL || 'https://al-quds-app-production-e58d.up.railway.app').replace(/\/$/, '');

export const BRAND_NAME = 'Al-Quds';
export const BRAND_GOLD = '#D1AB66';

/** The logged-in user, saved with their login token. */
export const USER_STORAGE_KEY = 'alquds_web_user';
export const SESSION_EXPIRED_EVENT = 'alquds-session-expired';

function sessionToken(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return JSON.parse(localStorage.getItem(USER_STORAGE_KEY) || 'null')?.token;
  } catch {
    return undefined;
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = path.startsWith('/api/auth/') ? undefined : sessionToken();
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers || {}),
    },
    cache: 'no-store',
  });
  if (!res.ok) {
    if (res.status === 401 && token && token === sessionToken()) window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}
