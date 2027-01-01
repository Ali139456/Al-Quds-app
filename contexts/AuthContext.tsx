import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import type { User, UserRole } from '@/types';
import { getStoredUser, setStoredUser, setRiderModeActive } from '@/utils/storage';
import { API_BASE_URL } from '@/constants/api';
import { apiFetch, setSessionExpiredHandler, setSessionToken } from '@/services/session';
import { toast } from '@/contexts/ToastContext';

type AuthContextType = {
  user: User | null;
  isLoading: boolean;
  login: (email: string, password: string) => Promise<{ ok: boolean; error?: string; role?: UserRole }>;
  sendLoginOtp: (phone: string) => Promise<{ ok: boolean; error?: string; demoOtp?: string; message?: string }>;
  loginWithPhone: (phone: string, otp: string) => Promise<{ ok: boolean; error?: string; role?: UserRole }>;
  register: (name: string, email: string, phone: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  updateProfile: (updates: Partial<Pick<User, 'name' | 'email' | 'phone' | 'dateOfBirth'>>) => Promise<{ ok: boolean; error?: string }>;
  deleteAccount: () => Promise<void>;
  logout: () => Promise<void>;
};

const AuthContext = createContext<AuthContextType | null>(null);

const UNREACHABLE = 'Could not reach server. Check your internet connection.';

/** Log in or register. The server answers with the user and a login token. */
async function requestSession(path: string, body: object): Promise<{ user?: User; error?: string }> {
  if (!API_BASE_URL) return { error: 'Backend not configured' };
  try {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) return { error: data.error || 'Login failed' };
    return {
      user: {
        id: data.id,
        email: data.email,
        name: data.name,
        phone: data.phone,
        role: data.role || 'customer',
        token: data.token,
      },
    };
  } catch {
    return { error: UNREACHABLE };
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const saveUser = useCallback(async (next: User | null) => {
    setSessionToken(next?.token);
    await setStoredUser(next);
    setUser(next);
  }, []);

  const logout = useCallback(async () => {
    await setRiderModeActive(false);
    await saveUser(null);
  }, [saveUser]);

  useEffect(() => {
    setSessionExpiredHandler(() => {
      logout();
      toast.info('Please log in again.', 'Session expired');
    });
    getStoredUser().then(async (stored) => {
      await setRiderModeActive(false);
      // Accounts saved by older app versions have no login token.
      await saveUser(stored?.token ? stored : null);
      setIsLoading(false);
    });
  }, [logout, saveUser]);

  const sendLoginOtp = useCallback(async (phone: string) => {
    if (!phone.trim()) return { ok: false, error: 'Enter phone number' };
    if (!API_BASE_URL) return { ok: false, error: 'Backend not configured' };
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/otp/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phone.trim(), purpose: 'login' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: data.error || 'Failed to send OTP' };
      return { ok: true, demoOtp: data.demoOtp, message: data.message };
    } catch {
      return { ok: false, error: 'Could not reach server' };
    }
  }, []);

  const loginWithPhone = useCallback(async (phone: string, otp: string) => {
    if (!phone.trim()) return { ok: false, error: 'Enter phone number' };
    if (!otp.trim()) return { ok: false, error: 'Enter OTP' };
    const { user: next, error } = await requestSession('/api/auth/login/phone', { phone: phone.trim(), otp: otp.trim() });
    if (!next) return { ok: false, error };
    await saveUser(next);
    return { ok: true, role: next.role };
  }, [saveUser]);

  const login = useCallback(async (email: string, password: string) => {
    if (!email.trim()) return { ok: false, error: 'Enter email' };
    if (!password) return { ok: false, error: 'Enter password' };
    const { user: next, error } = await requestSession('/api/auth/login', {
      email: email.trim().toLowerCase(),
      password,
    });
    if (!next) return { ok: false, error };
    await saveUser(next);
    return { ok: true, role: next.role };
  }, [saveUser]);

  const register = useCallback(
    async (name: string, email: string, phone: string, password: string) => {
      if (!name.trim()) return { ok: false, error: 'Enter name' };
      if (!email.trim()) return { ok: false, error: 'Enter email' };
      if (password.length < 6) return { ok: false, error: 'Password at least 6 characters' };
      const { user: next, error } = await requestSession('/api/auth/register', {
        name: name.trim(),
        email: email.trim().toLowerCase(),
        phone: phone.trim(),
        password,
      });
      if (!next) return { ok: false, error };
      await saveUser(next);
      return { ok: true };
    },
    [saveUser]
  );

  const updateProfile = useCallback(
    async (updates: Partial<Pick<User, 'name' | 'email' | 'phone' | 'dateOfBirth'>>) => {
      if (!user) return { ok: false, error: 'Not logged in' };
      if (updates.email !== undefined && !updates.email.trim()) {
        return { ok: false, error: 'Email is required' };
      }
      if (updates.name !== undefined && !updates.name.trim()) {
        return { ok: false, error: 'Name is required' };
      }
      const next: User = {
        ...user,
        ...updates,
        email: updates.email !== undefined ? updates.email.trim().toLowerCase() : user.email,
        name: updates.name !== undefined ? updates.name.trim() : user.name,
        phone: updates.phone !== undefined ? updates.phone.trim() || undefined : user.phone,
        dateOfBirth: updates.dateOfBirth !== undefined ? updates.dateOfBirth.trim() || undefined : user.dateOfBirth,
      };
      try {
        const res = await apiFetch('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: next.email, name: next.name, phone: next.phone ?? '' }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          return { ok: false, error: data.error || 'Could not save' };
        }
      } catch {
        return { ok: false, error: UNREACHABLE };
      }
      await saveUser(next);
      return { ok: true };
    },
    [user, saveUser]
  );

  const deleteAccount = logout;

  return (
    <AuthContext.Provider value={{ user, isLoading, login, sendLoginOtp, loginWithPhone, register, updateProfile, deleteAccount, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
