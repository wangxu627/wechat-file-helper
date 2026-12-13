import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  FileText,
  HardDrive,
  KeyRound,
  LogOut,
  Paperclip,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { CleanupModal } from '@/components/CleanupModal';
import { KeyModal } from '@/components/KeyModal';
import {
  ApiError,
  batchDeleteMessages,
  deleteMessage,
  getFileUrl,
  getStorageConfig,
  listMessages,
  sendTextMessage,
  subscribeEvents,
  updateStorageConfig,
  uploadFile,
  type ChatMessage,
  type DeviceInfo,
} from '@/lib/api';
import {
  analyzeStorage,
  DEFAULT_STORAGE_CONFIG,
  formatSize,
  type StorageConfig,
} from '@/lib/cleanup';
import { copyText, type StoredSshKey } from '@/lib/ssh-key';

interface PendingFile {
  id: string;
  file: File;
  previewUrl?: string;
}

interface FileHelperChatProps {
  device: DeviceInfo;
  sshKey: StoredSshKey;
  onLogout: (clearLocalKey: boolean) => void;
  onSessionExpired: () => void;
}

const URL_REGEX = /(https?:\/\/[^\s]+)/g;

function formatTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function renderLinkedText(text: string) {
  return text.split(URL_REGEX).map((part, idx) =>
    /^https?:\/\//.test(part) ? (
      <a
        key={idx}
        href={part}
        target="_blank"
        rel="noopener noreferrer"
        className="text-blue-600 dark:text-blue-400 underline underline-offset-2 break-all"
      >
        {part}
      </a>
    ) : (
      <Fragment key={idx}>{part}</Fragment>
    ),
  );
}

export function FileHelperChat({
  device,
  sshKey,
  onLogout,
  onSessionExpired,
}: FileHelperChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [storageConfig, setStorageConfig] = useState<StorageConfig>(DEFAULT_STORAGE_CONFIG);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [cleanupModalOpen, setCleanupModalOpen] = useState(false);
  const [cleanupUrgent, setCleanupUrgent] = useState(false);
  const [input, setInput] = useState('');
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [sending, setSending] = useState(false);
  const [connected, setConnected] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyModalOpen, setKeyModalOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pendingFilesRef = useRef<PendingFile[]>([]);
  const dragCounterRef = useRef(0);
  const initialPromptCheckedRef = useRef(false);
  const prevNeedsCleanupRef = useRef(false);

  useEffect(() => {
    pendingFilesRef.current = pendingFiles;
  }, [pendingFiles]);

  // Revoke any remaining blob preview URLs on unmount
  useEffect(() => {
    return () => {
      pendingFilesRef.current.forEach((item) => {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      });
    };
  }, []);

  // Load initial messages & config, and subscribe to real-time SSE sync
  useEffect(() => {
    let active = true;

    const loadAll = async (markInitial = false) => {
      try {
        const [list, cfg] = await Promise.all([listMessages(), getStorageConfig()]);
        if (!active) return;
        setMessages(list);
        setStorageConfig(cfg);
        if (markInitial) setInitialLoaded(true);
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
          onSessionExpired();
          return;
        }
        setError(err instanceof Error ? err.message : '加载消息失败');
      }
    };

    loadAll(true);

    const unsubscribe = subscribeEvents({
      onCreated: (msg) => {
        setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      },
      onDeleted: (id) => {
        setMessages((prev) => prev.filter((m) => m.id !== id));
      },
      onBatchDeleted: (ids) => {
        const idSet = new Set(ids);
        setMessages((prev) => prev.filter((m) => !idSet.has(m.id)));
      },
      onConfigUpdated: (cfg) => {
        setStorageConfig(cfg);
      },
      onStatus: (isOnline) => {
        setConnected(isOnline);
        if (isOnline) loadAll();
      },
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [onSessionExpired]);

  const analysis = useMemo(
    () => analyzeStorage(messages, storageConfig),
    [messages, storageConfig],
  );

  // Trigger strong cleanup alert immediately on open/use when threshold is exceeded
  useEffect(() => {
    if (!initialLoaded) return;
    if (!initialPromptCheckedRef.current) {
      initialPromptCheckedRef.current = true;
      prevNeedsCleanupRef.current = analysis.needsCleanup;
      if (analysis.needsCleanup) {
        setCleanupUrgent(true);
        setCleanupModalOpen(true);
      }
      return;
    }

    if (!prevNeedsCleanupRef.current && analysis.needsCleanup) {
      setCleanupUrgent(true);
      setCleanupModalOpen(true);
    }
    prevNeedsCleanupRef.current = analysis.needsCleanup;
  }, [initialLoaded, analysis.needsCleanup]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const queueFiles = (files: File[]) => {
    if (files.length === 0) return;
    const items: PendingFile[] = files.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
    }));
    setPendingFiles((prev) => [...prev, ...items]);
    setError(null);
  };

  const removePendingFile = (id: string) => {
    setPendingFiles((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.id !== id);
    });
  };

  const handleSend = async () => {
    const trimmed = input.trim();
    if ((!trimmed && pendingFiles.length === 0) || sending) return;

    setSending(true);
    setError(null);
    const filesToSend = pendingFiles;
    setInput('');
    setPendingFiles([]);

    try {
      if (trimmed) {
        const created = await sendTextMessage(trimmed);
        setMessages((prev) => (prev.some((m) => m.id === created.id) ? prev : [...prev, created]));
      }

      for (const item of filesToSend) {
        const created = await uploadFile(item.file);
        setMessages((prev) => (prev.some((m) => m.id === created.id) ? prev : [...prev, created]));
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSessionExpired();
        return;
      }
      setError(err instanceof Error ? err.message : '发送失败');
      if (trimmed) setInput((prev) => prev || trimmed);
    } finally {
      setSending(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      queueFiles(files);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setDragging(false);
    queueFiles(Array.from(e.dataTransfer.files));
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteMessage(id);
      setMessages((prev) => prev.filter((m) => m.id !== id));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSessionExpired();
        return;
      }
      setError(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleCopyMessage = async (msg: ChatMessage) => {
    if (await copyText(msg.content)) {
      setCopiedId(msg.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === msg.id ? null : cur)), 1500);
    }
  };

  const handleBatchDelete = async (ids: string[]) => {
    try {
      const { deletedIds } = await batchDeleteMessages(ids);
      const idSet = new Set(deletedIds);
      setMessages((prev) => prev.filter((m) => !idSet.has(m.id)));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSessionExpired();
      }
      throw err;
    }
  };

  const handleSaveConfig = async (next: StorageConfig) => {
    try {
      const saved = await updateStorageConfig(next);
      setStorageConfig(saved);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSessionExpired();
      }
      throw err;
    }
  };

  return (
    <div className="h-dvh md:py-4 md:px-4 bg-muted/30 flex justify-center">
      <div
        className="relative w-full max-w-2xl h-full flex flex-col bg-background md:border md:rounded-2xl md:shadow-sm overflow-hidden"
        onDragEnter={(e) => {
          e.preventDefault();
          dragCounterRef.current += 1;
          setDragging(true);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDragLeave={(e) => {
          e.preventDefault();
          dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
          if (dragCounterRef.current === 0) setDragging(false);
        }}
        onDrop={handleDrop}
      >
        {/* Header */}
        <header className="flex items-center justify-between gap-2 px-4 py-3 border-b bg-background/95">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="font-semibold text-base truncate">文件传输助手</h1>
              <span
                className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full ${
                  connected
                    ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                    : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
                }`}
              >
                <span
                  className={`size-1.5 rounded-full ${connected ? 'bg-emerald-500' : 'bg-amber-500'}`}
                />
                {connected ? '实时同步' : '连接中'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant={analysis.needsCleanup ? 'destructive' : 'outline'}
              size="sm"
              className="h-8 px-2.5 text-xs"
              onClick={() => {
                setCleanupUrgent(analysis.needsCleanup);
                setCleanupModalOpen(true);
              }}
              title="存储空间与文件过期清理设置"
            >
              {analysis.needsCleanup ? (
                <AlertTriangle className="size-3.5 shrink-0" />
              ) : (
                <HardDrive className="size-3.5 shrink-0" />
              )}
              <span className="hidden sm:inline">
                {formatSize(analysis.totalBytes)} / {storageConfig.maxTotalMb} MB
              </span>
              <span className="sm:hidden">
                {analysis.needsCleanup ? `清理(${analysis.candidates.length})` : '存储'}
              </span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs font-mono max-w-36"
              onClick={() => setKeyModalOpen(true)}
              title="查看本机 SSH 密钥"
            >
              <KeyRound className="size-3.5 shrink-0" />
              <span className="truncate">{device.comment}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              onClick={() => onLogout(false)}
              title="退出登录"
            >
              <LogOut className="size-4" />
            </Button>
          </div>
        </header>

        {/* Persistent cleanup warning banner */}
        {analysis.needsCleanup && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-destructive/30 bg-destructive/10 text-xs">
            <div className="flex items-center gap-2 text-destructive font-medium min-w-0">
              <AlertTriangle className="size-4 shrink-0" />
              <span className="leading-snug">
                存储提醒：
                {analysis.expiredCount > 0 && `有 ${analysis.expiredCount} 个文件超过 ${storageConfig.maxAgeDays} 天`}
                {analysis.expiredCount > 0 && analysis.isOverQuota && '，且'}
                {analysis.isOverQuota &&
                  `总容量（${formatSize(analysis.totalBytes)}）已超 ${storageConfig.maxTotalMb} MB 上限`}
                ，请尽快删除！
              </span>
            </div>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="h-7 px-2.5 text-xs shrink-0"
              onClick={() => {
                setCleanupUrgent(true);
                setCleanupModalOpen(true);
              }}
            >
              查看并一键删除（{analysis.candidates.length}）
            </Button>
          </div>
        )}

        {/* Message List */}
        <div className="flex-1 min-h-0">
          <ScrollArea className="h-full">
            <div className="p-4 space-y-3">
              {messages.length === 0 ? (
                <div className="py-16 text-center text-sm text-muted-foreground space-y-1.5">
                  <p>暂无记录</p>
                  <p className="text-xs">输入文字、直接粘贴截图、拖拽或点击左下角附件图标传输文件</p>
                </div>
              ) : (
                messages.map((msg) => (
                  <div
                    key={msg.id}
                    className="group rounded-xl border bg-card p-3 shadow-2xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono truncate">{msg.device}</span>
                        <span>·</span>
                        <span className="shrink-0">{formatTime(msg.createdAt)}</span>
                      </div>
                      <div className="flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                        {msg.type === 'text' && (
                          <button
                            type="button"
                            onClick={() => handleCopyMessage(msg)}
                            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
                            title="复制文本"
                          >
                            {copiedId === msg.id ? (
                              <Check className="size-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="size-3.5" />
                            )}
                          </button>
                        )}
                        {msg.fileId && (
                          <a
                            href={getFileUrl(msg.fileId, true)}
                            download={msg.fileName || msg.content}
                            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
                            title="下载文件"
                          >
                            <Download className="size-3.5" />
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => handleDelete(msg.id)}
                          className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive"
                          title="删除"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    </div>

                    {msg.type === 'text' && (
                      <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
                        {renderLinkedText(msg.content)}
                      </p>
                    )}

                    {msg.type === 'image' && msg.fileId && (
                      <div className="space-y-1">
                        <a
                          href={getFileUrl(msg.fileId)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-block"
                        >
                          <img
                            src={getFileUrl(msg.fileId)}
                            alt={msg.fileName || 'image'}
                            loading="lazy"
                            className="max-h-72 max-w-full rounded-lg border object-contain bg-muted/30"
                          />
                        </a>
                        <p className="text-[11px] text-muted-foreground">
                          {msg.fileName} · {formatSize(msg.size)}
                        </p>
                      </div>
                    )}

                    {msg.type === 'file' && msg.fileId && (
                      <a
                        href={getFileUrl(msg.fileId, true)}
                        download={msg.fileName || msg.content}
                        className="flex items-center gap-3 rounded-lg bg-muted/50 hover:bg-muted px-3 py-2.5 transition-colors"
                      >
                        <div className="size-9 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0">
                          <FileText className="size-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium truncate">{msg.fileName || msg.content}</p>
                          <p className="text-xs text-muted-foreground">{formatSize(msg.size)}</p>
                        </div>
                        <Download className="size-4 text-muted-foreground shrink-0" />
                      </a>
                    )}
                  </div>
                ))
              )}
              <div ref={bottomRef} />
            </div>
          </ScrollArea>
        </div>

        {/* Error banner */}
        {error && (
          <div className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
            <span className="truncate">{error}</span>
            <button type="button" onClick={() => setError(null)}>
              <X className="size-3.5" />
            </button>
          </div>
        )}

        {/* Pending attachments */}
        {pendingFiles.length > 0 && (
          <div className="flex gap-2 overflow-x-auto px-3 py-2 border-t bg-muted/30">
            {pendingFiles.map((item) => (
              <div key={item.id} className="relative shrink-0">
                {item.previewUrl ? (
                  <img
                    src={item.previewUrl}
                    alt={item.file.name}
                    className="size-14 object-cover rounded-lg border"
                  />
                ) : (
                  <div className="h-14 max-w-36 px-2.5 rounded-lg border bg-background flex items-center gap-1.5">
                    <FileText className="size-4 text-primary shrink-0" />
                    <span className="text-xs truncate">{item.file.name}</span>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => removePendingFile(item.id)}
                  className="absolute -top-1.5 -right-1.5 size-5 rounded-full bg-destructive text-white flex items-center justify-center shadow"
                  aria-label="移除附件"
                >
                  <X className="size-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Composer */}
        <div className="flex items-end gap-2 p-3 border-t bg-background">
          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={() => fileInputRef.current?.click()}
            disabled={sending}
            title="选择文件或图片"
          >
            <Paperclip className="size-4" />
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            hidden
            multiple
            onChange={(e) => {
              queueFiles(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
          <textarea
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder="输入消息（Enter 发送，Shift+Enter 换行），或直接粘贴图片"
            className="flex-1 min-h-9 max-h-28 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-2xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
          />
          <Button
            type="button"
            onClick={handleSend}
            disabled={sending || (!input.trim() && pendingFiles.length === 0)}
          >
            <Send className="size-4" />
            <span className="hidden sm:inline">{sending ? '发送中' : '发送'}</span>
          </Button>
        </div>

        {/* Drag overlay */}
        {dragging && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-primary/10 backdrop-blur-[1px] border-2 border-dashed border-primary rounded-2xl">
            <p className="rounded-lg bg-background/95 px-4 py-2 text-sm font-medium shadow">
              松开即可添加文件到发送队列
            </p>
          </div>
        )}
      </div>

      <KeyModal
        open={keyModalOpen}
        device={device}
        sshKey={sshKey}
        onClose={() => setKeyModalOpen(false)}
        onLogout={onLogout}
      />

      <CleanupModal
        open={cleanupModalOpen}
        urgent={cleanupUrgent && analysis.needsCleanup}
        config={storageConfig}
        analysis={analysis}
        onClose={() => setCleanupModalOpen(false)}
        onDeleteIds={handleBatchDelete}
        onSaveConfig={handleSaveConfig}
      />
    </div>
  );
}
