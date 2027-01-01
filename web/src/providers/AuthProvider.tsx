'use client';

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { apiFetch, SESSION_EXPIRED_EVENT, USER_STORAGE_KEY } from '@/lib/api';
import type { User } from '@/lib/types';

type AuthContextType = {
  user: User | null;
  isLoading: boolean;
  login: (email: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  register: (name: string, email: string, phone: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  logout: () => void;
};

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const logout = useCallback(() => {
    localStorage.removeItem(USER_STORAGE_KEY);
    setUser(null);
  }, []);

  useEffect(() => {
    try {
      // Accounts saved by older versions of the site have no login token.
      const stored = JSON.parse(localStorage.getItem(USER_STORAGE_KEY) || 'null');
      if (stored?.token) setUser(stored);
      else localStorage.removeItem(USER_STORAGE_KEY);
    } catch {}
    setIsLoading(false);
    window.addEventListener(SESSION_EXPIRED_EVENT, logout);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, logout);
  }, [logout]);

  const startSession = useCallback(async (path: string, body: object) => {
    try {
      const next = await apiFetch<User>(path, { method: 'POST', body: JSON.stringify(body) });
      localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(next));
      setUser(next);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Could not reach server' };
    }
  }, []);

  const login = useCallback(
    (email: string, password: string) =>
      startSession('/api/auth/login', { email: email.trim().toLowerCase(), password }),
    [startSession]
  );

  const register = useCallback(
    (name: string, email: string, phone: string, password: string) =>
      startSession('/api/auth/register', {
        name: name.trim(),
        email: email.trim().toLowerCase(),
        phone: phone.trim(),
        password,
      }),
    [startSession]
  );

  return (
    <AuthContext.Provider value={{ user, isLoading, login, register, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
