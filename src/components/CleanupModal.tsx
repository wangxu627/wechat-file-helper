import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Download,
  FileText,
  HardDrive,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getFileUrl, type ChatMessage } from '@/lib/api';
import {
  analyzeStorage,
  formatAge,
  formatSize,
  type CleanupReason,
  type StorageAnalysis,
  type StorageConfig,
} from '@/lib/cleanup';

interface CleanupModalProps {
  open: boolean;
  urgent: boolean;
  config: StorageConfig;
  analysis: StorageAnalysis;
  onClose: () => void;
  onDeleteIds: (ids: string[]) => Promise<void>;
  onSaveConfig: (next: StorageConfig) => Promise<void>;
}

interface DisplayFileRow {
  message: ChatMessage;
  size: number;
  ageMs: number;
  reasons: CleanupReason[];
}

export function CleanupModal({
  open,
  urgent,
  config,
  analysis,
  onClose,
  onDeleteIds,
  onSaveConfig,
}: CleanupModalProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [showSettings, setShowSettings] = useState(false);
  const [showManualFiles, setShowManualFiles] = useState(false);
  const [daysInput, setDaysInput] = useState(String(config.maxAgeDays));
  const [maxMbInput, setMaxMbInput] = useState(String(config.maxTotalMb));
  const [deleting, setDeleting] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configFeedback, setConfigFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const wasOpenRef = useRef(false);
  const prevCandidateIdsRef = useRef<Set<string>>(new Set());

  // Sync modal state when opened, and incrementally sync selection when candidates change
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      prevCandidateIdsRef.current = new Set();
      return;
    }

    const candidateIds = analysis.candidates.map((c) => c.message.id);
    const validFileIds = new Set(analysis.fileMessages.map((m) => m.id));

    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setSelectedIds(new Set(candidateIds));
      prevCandidateIdsRef.current = new Set(candidateIds);
      setDaysInput(String(config.maxAgeDays));
      setMaxMbInput(String(config.maxTotalMb));
      setShowSettings(!analysis.needsCleanup);
      setShowManualFiles(false);
      setConfigFeedback(null);
      setError(null);
      return;
    }

    const prevCandidates = prevCandidateIdsRef.current;
    setSelectedIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (validFileIds.has(id)) next.add(id);
      }
      for (const id of candidateIds) {
        if (!prevCandidates.has(id)) next.add(id);
      }
      return next;
    });
    prevCandidateIdsRef.current = new Set(candidateIds);
  }, [open, analysis.candidates, analysis.fileMessages, analysis.needsCleanup, config.maxAgeDays, config.maxTotalMb]);

  useEffect(() => {
    setDaysInput(String(config.maxAgeDays));
    setMaxMbInput(String(config.maxTotalMb));
  }, [config.maxAgeDays, config.maxTotalMb]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, deleting, onClose]);

  const displayRows: DisplayFileRow[] = useMemo(() => {
    if (analysis.needsCleanup) {
      return analysis.candidates.map((c) => ({
        message: c.message,
        size: c.size,
        ageMs: c.ageMs,
        reasons: c.reasons,
      }));
    }
    if (!showManualFiles) return [];
    const now = Date.now();
    return analysis.fileMessages.map((m) => ({
      message: m,
      size: m.size ?? 0,
      ageMs: Math.max(0, now - m.createdAt),
      reasons: [],
    }));
  }, [analysis.needsCleanup, analysis.candidates, analysis.fileMessages, showManualFiles]);

  const selectedSummary = useMemo(() => {
    const sizeMap = new Map<string, number>();
    for (const m of analysis.fileMessages) {
      sizeMap.set(m.id, m.size ?? 0);
    }
    let count = 0;
    let bytes = 0;
    for (const id of selectedIds) {
      const sz = sizeMap.get(id);
      if (sz !== undefined) {
        count += 1;
        bytes += sz;
      }
    }
    return { count, bytes };
  }, [analysis.fileMessages, selectedIds]);

  if (!open) return null;

  const usagePct =
    analysis.maxTotalBytes > 0
      ? Math.min(100, Math.round((analysis.totalBytes / analysis.maxTotalBytes) * 100))
      : 0;
  const rawPct =
    analysis.maxTotalBytes > 0
      ? Math.round((analysis.totalBytes / analysis.maxTotalBytes) * 100)
      : 0;

  const barColor =
    rawPct > 100 ? 'bg-destructive' : rawPct >= 80 ? 'bg-amber-500' : 'bg-emerald-500';

  const allDisplayedSelected =
    displayRows.length > 0 && displayRows.every((r) => selectedIds.has(r.message.id));

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allDisplayedSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(displayRows.map((r) => r.message.id)));
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const maxAgeDays = Number(daysInput);
    const maxTotalMb = Number(maxMbInput);

    if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0 || maxAgeDays > 3650) {
      setError('过期天数必须为大于 0 且不超过 3650 的有效数字');
      return;
    }
    if (!Number.isFinite(maxTotalMb) || maxTotalMb <= 0 || maxTotalMb > 102400) {
      setError('总大小上限（MB）必须为大于 0 且不超过 102400 的有效数字');
      return;
    }

    setSavingConfig(true);
    setError(null);
    setConfigFeedback(null);
    try {
      await onSaveConfig({ maxAgeDays, maxTotalMb });
      setConfigFeedback('清理规则已保存并同步');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存配置失败');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0 || deleting) return;

    setDeleting(true);
    setError(null);
    try {
      await onDeleteIds(ids);
      const idSet = new Set(ids);
      const remaining = analysis.fileMessages.filter((m) => !idSet.has(m.id));
      if (!analyzeStorage(remaining, config).needsCleanup) {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量删除失败，请重试');
    } finally {
      setDeleting(false);
    }
  };

  const excessBytes = Math.max(0, analysis.totalBytes - analysis.maxTotalBytes);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4 backdrop-blur-[2px]"
      onClick={() => {
        if (!deleting) onClose();
      }}
    >
      <div
        className={`w-full max-w-xl max-h-[90dvh] flex flex-col rounded-2xl border bg-background shadow-2xl overflow-hidden ${
          analysis.needsCleanup && urgent
            ? 'border-destructive/60 ring-2 ring-destructive/20'
            : ''
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className={`flex items-start justify-between gap-3 px-5 py-4 border-b ${
            analysis.needsCleanup
              ? 'bg-destructive/10 border-destructive/20'
              : 'bg-muted/30'
          }`}
        >
          <div className="flex items-start gap-3 min-w-0">
            <div
              className={`size-9 rounded-lg flex items-center justify-center shrink-0 ${
                analysis.needsCleanup
                  ? 'bg-destructive text-white'
                  : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
              }`}
            >
              {analysis.needsCleanup ? (
                <AlertTriangle className="size-5" />
              ) : (
                <HardDrive className="size-5" />
              )}
            </div>
            <div className="min-w-0">
              <h2
                className={`font-semibold text-base ${
                  analysis.needsCleanup ? 'text-destructive' : 'text-foreground'
                }`}
              >
                {analysis.needsCleanup
                  ? '文件清理提醒：请立即删除过期或超限文件'
                  : '存储空间与清理规则'}
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                {analysis.needsCleanup ? (
                  <>
                    {analysis.expiredCount > 0 && (
                      <span>有 {analysis.expiredCount} 个文件已超过 {config.maxAgeDays} 天</span>
                    )}
                    {analysis.expiredCount > 0 && analysis.isOverQuota && <span>；</span>}
                    {analysis.isOverQuota && (
                      <span>
                        总容量超出上限（{config.maxTotalMb} MB）约 {formatSize(excessBytes)}
                      </span>
                    )}
                    <span>，建议尽快清理以释放空间。</span>
                  </>
                ) : (
                  <span>
                    当前文件存储状态健康（保留 {config.maxAgeDays} 天 · 上限 {config.maxTotalMb} MB）。
                  </span>
                )}
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            onClick={onClose}
            disabled={deleting}
            aria-label="关闭弹窗"
          >
            <X className="size-4" />
          </Button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
          {/* Storage progress */}
          <div className="rounded-xl border bg-muted/20 p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium">
                已用存储：{formatSize(analysis.totalBytes)} / {config.maxTotalMb} MB
                <span className="text-muted-foreground ml-1.5">
                  （共 {analysis.fileMessages.length} 个文件 · {rawPct}%）
                </span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setShowSettings((v) => !v)}
              >
                <Settings2 className="size-3.5" />
                调整清理规则
              </Button>
            </div>
            <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
              <div
                className={`h-full transition-all duration-300 ${barColor}`}
                style={{ width: `${usagePct}%` }}
              />
            </div>
          </div>

          {/* Configurable rules */}
          {showSettings && (
            <form
              onSubmit={handleSaveConfig}
              className="rounded-xl border bg-muted/20 p-3.5 space-y-3"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label htmlFor="cfg-max-days" className="text-xs font-medium text-muted-foreground">
                    过期天数（天）
                  </label>
                  <Input
                    id="cfg-max-days"
                    type="number"
                    min="1"
                    max="3650"
                    step="1"
                    value={daysInput}
                    onChange={(e) => {
                      setDaysInput(e.target.value);
                      setConfigFeedback(null);
                    }}
                    className="h-8 text-xs sm:text-sm"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="cfg-max-mb" className="text-xs font-medium text-muted-foreground">
                    总大小上限（MB）
                  </label>
                  <Input
                    id="cfg-max-mb"
                    type="number"
                    min="1"
                    max="102400"
                    step="10"
                    value={maxMbInput}
                    onChange={(e) => {
                      setMaxMbInput(e.target.value);
                      setConfigFeedback(null);
                    }}
                    className="h-8 text-xs sm:text-sm"
                  />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                  {configFeedback && (
                    <>
                      <Check className="size-3.5" />
                      {configFeedback}
                    </>
                  )}
                </span>
                <Button type="submit" size="sm" variant="outline" disabled={savingConfig}>
                  {savingConfig ? '保存中...' : '保存配置'}
                </Button>
              </div>
            </form>
          )}

          {/* Healthy summary */}
          {!analysis.needsCleanup && (
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-3.5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-xs sm:text-sm text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="size-4 shrink-0" />
                <span>没有过期或超出存储上限的文件需要清理。</span>
              </div>
              {analysis.fileMessages.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2.5 text-xs shrink-0"
                  onClick={() => setShowManualFiles((v) => !v)}
                >
                  {showManualFiles ? '收起文件列表' : `管理文件 (${analysis.fileMessages.length})`}
                </Button>
              )}
            </div>
          )}

          {/* File list (candidates when cleanup needed, or optional manual list) */}
          {displayRows.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-medium">
                    {analysis.needsCleanup
                      ? `待清理文件列表（共 ${displayRows.length} 个）`
                      : `已上传文件（共 ${displayRows.length} 个）`}
                  </span>
                  <button
                    type="button"
                    onClick={toggleSelectAll}
                    className="text-primary hover:underline font-medium"
                  >
                    {allDisplayedSelected ? '取消全选' : '全选'}
                  </button>
                </div>
                <span className="text-muted-foreground">
                  已选 {selectedSummary.count} 个，预计释放 {formatSize(selectedSummary.bytes)}
                </span>
              </div>

              <div className="divide-y rounded-xl border bg-card overflow-hidden">
                {displayRows.map(({ message: msg, size, ageMs, reasons }) => {
                  const checked = selectedIds.has(msg.id);
                  const fileId = msg.fileId!;
                  return (
                    <div
                      key={msg.id}
                      onClick={() => toggleSelect(msg.id)}
                      className={`flex items-center gap-3 p-2.5 cursor-pointer transition-colors ${
                        checked ? 'bg-destructive/5' : 'hover:bg-muted/40'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleSelect(msg.id)}
                        onClick={(e) => e.stopPropagation()}
                        className="size-4 accent-destructive shrink-0 cursor-pointer"
                        aria-label={`选择 ${msg.fileName || msg.content}`}
                      />

                      {msg.type === 'image' ? (
                        <img
                          src={getFileUrl(fileId)}
                          alt={msg.fileName || 'image'}
                          className="size-10 rounded-md border object-cover shrink-0 bg-muted/30"
                        />
                      ) : (
                        <div className="size-10 rounded-md border bg-muted/50 text-primary flex items-center justify-center shrink-0">
                          <FileText className="size-4" />
                        </div>
                      )}

                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs sm:text-sm font-medium truncate">
                            {msg.fileName || msg.content}
                          </span>
                          {reasons.includes('expired') && (
                            <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-destructive/15 text-destructive">
                              超过 {config.maxAgeDays} 天
                            </span>
                          )}
                          {reasons.includes('quota') && (
                            <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-400">
                              超出容量
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-muted-foreground flex items-center gap-1.5 truncate">
                          <span>{formatSize(size)}</span>
                          <span>·</span>
                          <span>已存 {formatAge(ageMs)}</span>
                          <span>·</span>
                          <span className="font-mono truncate">{msg.device}</span>
                        </div>
                      </div>

                      <a
                        href={getFileUrl(fileId, true)}
                        download={msg.fileName || msg.content}
                        onClick={(e) => e.stopPropagation()}
                        className="p-1.5 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground shrink-0"
                        title="先下载备份"
                      >
                        <Download className="size-4" />
                      </a>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-t bg-muted/20">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onClose}
            disabled={deleting}
          >
            {analysis.needsCleanup ? '暂不处理（保留顶部提醒）' : '关闭'}
          </Button>

          {(analysis.needsCleanup || selectedSummary.count > 0) && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={deleting || selectedSummary.count === 0}
              onClick={handleBatchDelete}
            >
              <Trash2 className="size-4" />
              {deleting
                ? '正在删除...'
                : `一键删除选中文件（${selectedSummary.count} 个，释放 ${formatSize(selectedSummary.bytes)}）`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
