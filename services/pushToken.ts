import { Platform } from 'react-native';
import { API_BASE_URL } from '@/constants/api';
import { apiFetch } from '@/services/session';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function syncPushTokenToBackend(
  userId: string,
  token: string | null
): Promise<boolean> {
  if (!API_BASE_URL || !token || !userId) return false;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await apiFetch('/api/push-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          platform: Platform.OS,
        }),
      });
      if (res.ok) return true;
      console.warn('Push token sync failed:', res.status, await res.text().catch(() => ''));
    } catch (e) {
      console.warn('Push token sync error:', e);
    }
    if (attempt < 2) await sleep(1000 * (attempt + 1));
  }
  return false;
}
