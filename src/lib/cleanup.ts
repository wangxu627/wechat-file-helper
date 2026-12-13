import type { ChatMessage } from './api';

export interface StorageConfig {
  maxAgeDays: number;
  maxTotalMb: number;
}

export type CleanupReason = 'expired' | 'quota';

export interface CleanupCandidate {
  message: ChatMessage;
  size: number;
  ageMs: number;
  ageDays: number;
  reasons: CleanupReason[];
}

export interface StorageAnalysis {
  fileMessages: ChatMessage[];
  totalBytes: number;
  maxTotalBytes: number;
  expiredCount: number;
  isOverQuota: boolean;
  needsCleanup: boolean;
  candidates: CleanupCandidate[];
  candidatesBytes: number;
}

export const DEFAULT_STORAGE_CONFIG: StorageConfig = {
  maxAgeDays: 7,
  maxTotalMb: 100,
};

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function formatAge(ageMs: number): string {
  const safeMs = Math.max(0, ageMs);
  if (safeMs < HOUR_MS) return '< 1 小时';
  if (safeMs < DAY_MS) return `${Math.floor(safeMs / HOUR_MS)} 小时`;
  return `${Math.floor(safeMs / DAY_MS)} 天`;
}

export function analyzeStorage(
  messages: ChatMessage[],
  config: StorageConfig,
  now = Date.now(),
): StorageAnalysis {
  const fileMessages = messages
    .filter((m) => Boolean(m.fileId))
    .sort((a, b) => a.createdAt - b.createdAt);

  const totalBytes = fileMessages.reduce((sum, m) => sum + (m.size ?? 0), 0);
  const maxAgeMs = config.maxAgeDays * DAY_MS;
  const maxTotalBytes = config.maxTotalMb * 1024 * 1024;

  const reasonsById = new Map<string, CleanupReason[]>();
  let expiredBytes = 0;
  let expiredCount = 0;

  for (const msg of fileMessages) {
    const ageMs = Math.max(0, now - msg.createdAt);
    if (ageMs > maxAgeMs) {
      reasonsById.set(msg.id, ['expired']);
      expiredBytes += msg.size ?? 0;
      expiredCount += 1;
    }
  }

  const isOverQuota = totalBytes > maxTotalBytes;
  if (isOverQuota) {
    let remainingExcess = totalBytes - maxTotalBytes - expiredBytes;
    if (remainingExcess > 0) {
      for (const msg of fileMessages) {
        if (reasonsById.has(msg.id)) continue;
        reasonsById.set(msg.id, ['quota']);
        remainingExcess -= msg.size ?? 0;
        if (remainingExcess <= 0) break;
      }
    }
  }

  const candidates: CleanupCandidate[] = [];
  let candidatesBytes = 0;

  for (const msg of fileMessages) {
    const reasons = reasonsById.get(msg.id);
    if (!reasons) continue;
    const size = msg.size ?? 0;
    const ageMs = Math.max(0, now - msg.createdAt);
    candidates.push({
      message: msg,
      size,
      ageMs,
      ageDays: ageMs / DAY_MS,
      reasons,
    });
    candidatesBytes += size;
  }

  return {
    fileMessages,
    totalBytes,
    maxTotalBytes,
    expiredCount,
    isOverQuota,
    needsCleanup: candidates.length > 0,
    candidates,
    candidatesBytes,
  };
}
