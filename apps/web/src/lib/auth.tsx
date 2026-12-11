'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { setApiToken, type Schemas } from '@/api/client';
import { resetSocket } from './socket';

type User = Schemas['UserOut'];
type AuthState = { user: User | null; token: string | null; ready: boolean; login: (token: string, user: User) => void; logout: () => void };

const Ctx = createContext<AuthState | null>(null);
const KEY = 'tickets.auth';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ user: User | null; token: string | null; ready: boolean }>({ user: null, token: null, ready: false });

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { token: string; user: User } | null;
      if (saved?.token) {
        const payload = JSON.parse(atob(saved.token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number };
        if (!payload.exp || payload.exp * 1000 > Date.now()) {
          setApiToken(saved.token);
          setState({ user: saved.user, token: saved.token, ready: true });
          return;
        }
      }
    } catch {
      /* corrupted storage → logged out */
    }
    setState({ user: null, token: null, ready: true });
  }, []);

  const login = useCallback((token: string, user: User) => {
    localStorage.setItem(KEY, JSON.stringify({ token, user }));
    setApiToken(token);
    resetSocket();
    setState({ user, token, ready: true });
  }, []);
  const logout = useCallback(() => {
    localStorage.removeItem(KEY);
    setApiToken(null);
    resetSocket();
    setState({ user: null, token: null, ready: true });
  }, []);

  const value = useMemo(() => ({ ...state, login, logout }), [state, login, logout]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

const noopSubscribe = () => () => undefined;

/**
 * While a component is being hydrated it must render exactly what the server rendered (logged out,
 * not ready); `useSyncExternalStore` returns the server snapshot during hydration and the client one
 * afterwards, so late-hydrating Suspense boundaries never mismatch.
 */
export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  const hydrated = useSyncExternalStore(noopSubscribe, () => true, () => false);
  return hydrated ? v : { ...v, user: null, token: null, ready: false };
}
