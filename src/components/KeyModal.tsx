import { useEffect, useState } from 'react';
import { Check, Copy, Download, Eye, EyeOff, KeyRound, LogOut, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { DeviceInfo } from '@/lib/api';
import { copyText, exportOpenSshPrivateKey, type StoredSshKey } from '@/lib/ssh-key';

interface KeyModalProps {
  open: boolean;
  device: DeviceInfo;
  sshKey: StoredSshKey;
  onClose: () => void;
  onLogout: (clearLocalKey: boolean) => void;
}

export function KeyModal({ open, device, sshKey, onClose, onLogout }: KeyModalProps) {
  const [showPrivate, setShowPrivate] = useState(false);
  const [copied, setCopied] = useState<'pub' | 'priv' | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const privatePem = showPrivate ? exportOpenSshPrivateKey(sshKey) : '';

  const flashCopy = (which: 'pub' | 'priv') => {
    setCopied(which);
    window.setTimeout(() => setCopied((cur) => (cur === which ? null : cur)), 1800);
  };

  const handleDownloadPrivateKey = () => {
    const pem = exportOpenSshPrivateKey(sshKey);
    const blob = new Blob([pem], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sshKey.comment.replace(/[^a-zA-Z0-9._-]/g, '_')}_id_ed25519`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-xl border bg-background p-5 shadow-xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-primary" />
            <h2 className="font-semibold text-base">本机 SSH 密钥信息</h2>
          </div>
          <Button variant="ghost" size="icon" className="size-8" onClick={onClose}>
            <X className="size-4" />
          </Button>
        </div>

        <div className="rounded-lg bg-muted/50 px-3 py-2.5 text-xs space-y-1">
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">已授权设备名</span>
            <span className="font-medium font-mono">{device.comment}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">密钥指纹</span>
            <span className="font-mono truncate">{device.fingerprint}</span>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">本机公钥（ssh-ed25519）</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={async () => {
                if (await copyText(sshKey.publicKey)) flashCopy('pub');
              }}
            >
              {copied === 'pub' ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
              {copied === 'pub' ? '已复制' : '复制公钥'}
            </Button>
          </div>
          <textarea
            readOnly
            rows={2}
            value={sshKey.publicKey}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full rounded-md border bg-muted/40 px-2.5 py-2 font-mono text-xs break-all"
          />
        </div>

        <div className="space-y-2 border-t pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">备份 / 导出私钥（请妥善保管）</span>
            <div className="flex gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={() => setShowPrivate((v) => !v)}
              >
                {showPrivate ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                {showPrivate ? '隐藏' : '查看私钥'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={handleDownloadPrivateKey}
              >
                <Download className="size-3.5" />
                下载
              </Button>
            </div>
          </div>

          {showPrivate && (
            <div className="space-y-1.5">
              <textarea
                readOnly
                rows={5}
                value={privatePem}
                onFocus={(e) => e.currentTarget.select()}
                className="w-full rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-2 font-mono text-[11px] leading-relaxed"
              />
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={async () => {
                    if (await copyText(privatePem)) flashCopy('priv');
                  }}
                >
                  {copied === 'priv' ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
                  {copied === 'priv' ? '已复制私钥' : '复制私钥'}
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive hover:bg-destructive/10"
            onClick={() => {
              if (window.confirm('确定清除本机私钥并退出？清除后若未备份私钥，需重新配置新公钥到服务端。')) {
                onLogout(true);
              }
            }}
          >
            <Trash2 className="size-3.5" />
            清除本机私钥并退出
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => onLogout(false)}>
            <LogOut className="size-3.5" />
            退出登录
          </Button>
        </div>
      </div>
    </div>
  );
}
