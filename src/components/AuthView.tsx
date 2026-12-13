import { useRef, useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Upload,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ApiError, devAuthorizePublicKey, loginWithSshKey, type DeviceInfo } from '@/lib/api';
import {
  copyText,
  generateSshKeyPair,
  parseAndImportPrivateKey,
  updateKeyComment,
  type StoredSshKey,
} from '@/lib/ssh-key';

interface AuthViewProps {
  sshKey: StoredSshKey;
  devAutoAuth: boolean;
  initialError?: string | null;
  onKeyChange: (key: StoredSshKey) => void;
  onAuthenticated: (device: DeviceInfo) => void;
}

export function AuthView({
  sshKey,
  devAutoAuth,
  initialError = null,
  onKeyChange,
  onAuthenticated,
}: AuthViewProps) {
  const [tab, setTab] = useState<'local' | 'import'>('local');
  const [deviceLabel, setDeviceLabel] = useState(sshKey.comment);
  const [importText, setImportText] = useState('');
  const [importLabel, setImportLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [copiedType, setCopiedType] = useState<'pub' | 'cmd' | null>(null);
  const keyFileInputRef = useRef<HTMLInputElement>(null);

  const serverCommand = `echo '${sshKey.publicKey}' >> server/data/authorized_keys`;

  const flashCopied = (type: 'pub' | 'cmd') => {
    setCopiedType(type);
    window.setTimeout(() => setCopiedType((cur) => (cur === type ? null : cur)), 1800);
  };

  const handleCopyPublicKey = async () => {
    if (await copyText(sshKey.publicKey)) flashCopied('pub');
  };

  const handleCopyCommand = async () => {
    if (await copyText(serverCommand)) flashCopied('cmd');
  };

  const handleLabelBlur = () => {
    const trimmed = deviceLabel.trim();
    if (!trimmed) {
      setDeviceLabel(sshKey.comment);
      return;
    }
    if (trimmed !== sshKey.comment) {
      onKeyChange(updateKeyComment(sshKey, trimmed));
    }
  };

  const handleRegenerate = () => {
    const next = generateSshKeyPair(deviceLabel.trim() || undefined);
    setDeviceLabel(next.comment);
    setError(null);
    onKeyChange(next);
  };

  const performLogin = async (keyToUse: StoredSshKey) => {
    setBusy(true);
    setError(null);
    try {
      const device = await loginWithSshKey(keyToUse);
      onAuthenticated(device);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'NOT_AUTHORIZED') {
        setError(
          devAutoAuth
            ? '当前公钥尚未授权。点击下方「本地测试：一键授权并登录」，或手动将公钥追加到 server/data/authorized_keys。'
            : '服务端 authorized_keys 尚未包含此公钥，请先复制上方公钥配置到服务端，再点击登录。',
        );
      } else {
        setError(err instanceof Error ? err.message : '登录失败，请稍后重试');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLocalLogin = async () => {
    const activeKey =
      deviceLabel.trim() && deviceLabel.trim() !== sshKey.comment
        ? updateKeyComment(sshKey, deviceLabel.trim())
        : sshKey;
    if (activeKey !== sshKey) onKeyChange(activeKey);
    await performLogin(activeKey);
  };

  const handleDevQuickLogin = async () => {
    const activeKey =
      deviceLabel.trim() && deviceLabel.trim() !== sshKey.comment
        ? updateKeyComment(sshKey, deviceLabel.trim())
        : sshKey;
    if (activeKey !== sshKey) onKeyChange(activeKey);

    setBusy(true);
    setError(null);
    try {
      await devAuthorizePublicKey(activeKey.publicKey);
      const device = await loginWithSshKey(activeKey);
      onAuthenticated(device);
    } catch (err) {
      setError(err instanceof Error ? err.message : '本地一键授权登录失败');
    } finally {
      setBusy(false);
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const text = await file.text();
    setImportText(text);
    setError(null);
  };

  const handleImportSubmit = async () => {
    setError(null);
    try {
      const imported = parseAndImportPrivateKey(importText, importLabel);
      setDeviceLabel(imported.comment);
      onKeyChange(imported);
      await performLogin(imported);
    } catch (err) {
      setError(err instanceof Error ? err.message : '私钥解析失败');
    }
  };

  return (
    <div className="min-h-dvh flex items-center justify-center bg-muted/30 p-3 sm:p-6">
      <Card className="w-full max-w-lg py-5 gap-4 shadow-md">
        <CardHeader className="px-5 sm:px-6">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="size-9 rounded-lg bg-primary text-primary-foreground flex items-center justify-center">
                <KeyRound className="size-5" />
              </div>
              <div>
                <CardTitle className="text-lg">文件传输助手 · SSH 密钥登录</CardTitle>
                <CardDescription className="text-xs mt-0.5">
                  标准 Ed25519 公私钥挑战-响应验证，私钥永不离开本机
                </CardDescription>
              </div>
            </div>
            {devAutoAuth && (
              <span className="shrink-0 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 px-2.5 py-0.5 text-xs font-medium">
                本地测试模式
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1.5 rounded-lg bg-muted p-1 mt-3">
            <button
              type="button"
              onClick={() => {
                setTab('local');
                setError(null);
              }}
              className={`rounded-md py-1.5 text-xs sm:text-sm font-medium transition-colors ${
                tab === 'local'
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              本机密钥登录（推荐）
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('import');
                setError(null);
              }}
              className={`rounded-md py-1.5 text-xs sm:text-sm font-medium transition-colors ${
                tab === 'import'
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              导入已有私钥
            </button>
          </div>
        </CardHeader>

        <CardContent className="px-5 sm:px-6 space-y-4">
          {tab === 'local' ? (
            <>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="device-label" className="text-xs font-medium text-muted-foreground">
                    设备名称（写入公钥注释）
                  </label>
                  <span className="text-[11px] font-mono text-muted-foreground truncate max-w-[60%]">
                    {sshKey.fingerprint}
                  </span>
                </div>
                <div className="flex gap-2">
                  <Input
                    id="device-label"
                    value={deviceLabel}
                    onChange={(e) => setDeviceLabel(e.target.value)}
                    onBlur={handleLabelBlur}
                    placeholder="例如 android-phone / my-laptop"
                    className="font-mono text-xs sm:text-sm"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleRegenerate}
                    disabled={busy}
                    title="重新生成随机密钥对"
                    className="shrink-0 h-9"
                  >
                    <RefreshCw className="size-3.5" />
                    <span className="hidden sm:inline">重新生成</span>
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    本机公钥（添加到服务端 authorized_keys）
                  </span>
                  <div className="flex gap-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleCopyCommand}
                      className="h-7 px-2 text-xs"
                    >
                      {copiedType === 'cmd' ? (
                        <Check className="size-3.5 text-emerald-600" />
                      ) : (
                        <Terminal className="size-3.5" />
                      )}
                      {copiedType === 'cmd' ? '已复制命令' : '复制命令'}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleCopyPublicKey}
                      className="h-7 px-2.5 text-xs"
                    >
                      {copiedType === 'pub' ? (
                        <Check className="size-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                      {copiedType === 'pub' ? '已复制' : '复制公钥'}
                    </Button>
                  </div>
                </div>
                <textarea
                  readOnly
                  rows={3}
                  value={sshKey.publicKey}
                  onFocus={(e) => e.currentTarget.select()}
                  className="w-full rounded-md border bg-muted/50 px-3 py-2 font-mono text-xs leading-relaxed break-all focus:outline-none focus:ring-2 focus:ring-ring/50"
                />
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  首次在手机或新设备使用时：将上方公钥追加到服务器的{' '}
                  <code className="px-1 py-0.5 rounded bg-muted">authorized_keys</code>{' '}
                  文件即可免密登录（支持实时热生效，无需重启服务）。
                </p>
              </div>

              <div className="space-y-2 pt-1">
                <Button type="button" className="w-full" onClick={handleLocalLogin} disabled={busy}>
                  <ShieldCheck className="size-4" />
                  {busy ? '正在签名验证...' : '使用本机私钥签名登录'}
                </Button>

                {devAutoAuth && (
                  <Button
                    type="button"
                    variant="secondary"
                    className="w-full border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-800 dark:text-emerald-300"
                    onClick={handleDevQuickLogin}
                    disabled={busy}
                  >
                    <Sparkles className="size-4" />
                    本地测试：一键授权此公钥并登录
                  </Button>
                )}
              </div>
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground leading-relaxed">
                如果服务端已配置好你的公钥，可直接导入对应的无密码 OpenSSH Ed25519 私钥（
                <code className="px-1 py-0.5 rounded bg-muted">id_ed25519</code>
                ）以复用身份。私钥仅保存在本机浏览器中。
              </p>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="private-key-input" className="text-xs font-medium text-muted-foreground">
                    OpenSSH Ed25519 私钥
                  </label>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => keyFileInputRef.current?.click()}
                    className="h-7 px-2.5 text-xs"
                  >
                    <Upload className="size-3.5" />
                    选择私钥文件
                  </Button>
                  <input
                    ref={keyFileInputRef}
                    type="file"
                    hidden
                    onChange={handleImportFile}
                  />
                </div>
                <textarea
                  id="private-key-input"
                  rows={5}
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  placeholder={'-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----'}
                  className="w-full rounded-md border bg-background px-3 py-2 font-mono text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-ring/50"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="import-label" className="text-xs font-medium text-muted-foreground">
                  设备备注（可选）
                </label>
                <Input
                  id="import-label"
                  value={importLabel}
                  onChange={(e) => setImportLabel(e.target.value)}
                  placeholder="留空则使用私钥内置注释"
                  className="text-xs sm:text-sm"
                />
              </div>

              <Button
                type="button"
                className="w-full"
                onClick={handleImportSubmit}
                disabled={busy || !importText.trim()}
              >
                <KeyRound className="size-4" />
                {busy ? '正在导入并验证...' : '导入私钥并登录'}
              </Button>
            </>
          )}

          {error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive leading-relaxed">
              {error}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
