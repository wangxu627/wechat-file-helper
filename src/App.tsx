import { useCallback, useEffect, useState } from 'react';
import { AuthView } from '@/components/AuthView';
import { FileHelperChat } from '@/components/FileHelperChat';
import {
  getCurrentDevice,
  getHealth,
  loginWithSshKey,
  logout,
  type DeviceInfo,
} from '@/lib/api';
import {
  clearStoredKey,
  generateSshKeyPair,
  loadStoredKey,
  saveStoredKey,
  type StoredSshKey,
} from '@/lib/ssh-key';

export default function App() {
  const [initialKeyState] = useState<{ key: StoredSshKey; existed: boolean }>(() => {
    const existing = loadStoredKey();
    if (existing) return { key: existing, existed: true };
    const generated = generateSshKeyPair();
    saveStoredKey(generated);
    return { key: generated, existed: false };
  });

  const [sshKey, setSshKey] = useState<StoredSshKey>(initialKeyState.key);
  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [devAutoAuth, setDevAutoAuth] = useState(false);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    (async () => {
      try {
        const [health, me] = await Promise.all([
          getHealth().catch(() => ({ ok: false, devAutoAuth: false, authorizedKeysCount: 0 })),
          getCurrentDevice().catch(() => null),
        ]);
        if (!active) return;

        setDevAutoAuth(health.devAutoAuth);

        if (me) {
          setDevice(me);
          return;
        }

        // Seamless SSH-style auto-login if this device's key was already configured
        if (initialKeyState.existed && health.ok && health.authorizedKeysCount > 0) {
          try {
            const loggedIn = await loginWithSshKey(initialKeyState.key);
            if (active) setDevice(loggedIn);
          } catch {
            // Key not authorized yet; fall through to AuthView cleanly
          }
        }
      } catch (err) {
        if (active) {
          setBootError(err instanceof Error ? err.message : '无法连接服务端');
        }
      } finally {
        if (active) setBooting(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [initialKeyState]);

  const handleKeyChange = useCallback((nextKey: StoredSshKey) => {
    saveStoredKey(nextKey);
    setSshKey(nextKey);
  }, []);

  const handleLogout = useCallback(async (shouldClearKey: boolean) => {
    try {
      await logout();
    } catch {
      // ignore network error on logout
    }
    setDevice(null);
    if (shouldClearKey) {
      clearStoredKey();
      const fresh = generateSshKeyPair();
      saveStoredKey(fresh);
      setSshKey(fresh);
    }
  }, []);

  const handleSessionExpired = useCallback(() => {
    setDevice(null);
    setBootError('登录态已过期或服务端已移除该公钥授权，请重新验证');
  }, []);

  if (booting) {
    return (
      <div className="min-h-dvh flex items-center justify-center text-sm text-muted-foreground">
        正在验证 SSH 密钥状态...
      </div>
    );
  }

  if (!device) {
    return (
      <AuthView
        sshKey={sshKey}
        devAutoAuth={devAutoAuth}
        initialError={bootError}
        onKeyChange={handleKeyChange}
        onAuthenticated={(d) => {
          setBootError(null);
          setDevice(d);
        }}
      />
    );
  }

  return (
    <FileHelperChat
      device={device}
      sshKey={sshKey}
      onLogout={handleLogout}
      onSessionExpired={handleSessionExpired}
    />
  );
}
