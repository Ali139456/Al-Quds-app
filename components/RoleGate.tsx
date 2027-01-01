import { useEffect } from 'react';
import { useRouter, useSegments } from 'expo-router';
import { useAuth } from '@/contexts/AuthContext';
import { getRiderModeActive } from '@/utils/storage';

/** Keep customers on the food app; rider UI only after explicit rider login this session. */
export function RoleGate({ children }: { children: React.ReactNode }) {
  const { user, isLoading } = useAuth();
  const segments = useSegments();
  const router = useRouter();

  useEffect(() => {
    if (isLoading) return;
    const root = segments[0];
    const inAuth = root === 'auth';
    if (inAuth || !user) return;

    const inRider = root === '(rider)';
    const isRider = user.role === 'rider';

    if (!isRider && inRider) {
      router.replace('/(tabs)/');
      return;
    }

    // App reopen always lands on customer app unless rider logged in this session.
    // Read it now: login saves it just before opening the rider screens.
    if (!isRider || !inRider) return;
    let cancelled = false;
    getRiderModeActive().then((active) => {
      if (!cancelled && !active) router.replace('/(tabs)/');
    });
    return () => {
      cancelled = true;
    };
  }, [user, isLoading, segments, router]);

  return <>{children}</>;
}
