import { API_BASE_URL } from '@/constants/api';

/** Login token of the current user. AuthContext keeps it in step with the stored user. */
let token: string | undefined;
let onExpired: () => void = () => {};

export function setSessionToken(next: string | undefined) {
  token = next;
}

export function setSessionExpiredHandler(handler: () => void) {
  onExpired = handler;
}

/** fetch() for backend paths that need to know who is logged in. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const sent = token;
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (sent) headers.Authorization = `Bearer ${sent}`;
  const res = await fetch(`${API_BASE_URL}${path}`, { ...init, headers });
  // Ignore a late answer to a request made before logging out or switching account.
  if (res.status === 401 && sent && sent === token) onExpired();
  return res;
}
