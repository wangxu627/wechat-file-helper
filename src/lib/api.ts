import { signAuthChallenge, type StoredSshKey } from './ssh-key';
import type { StorageConfig } from './cleanup';

export type { StorageConfig };

export interface DeviceInfo {
  fingerprint: string;
  comment: string;
}

export interface ServerHealth {
  ok: boolean;
  devAutoAuth: boolean;
  authorizedKeysCount: number;
}

export interface ChatMessage {
  id: string;
  type: 'text' | 'image' | 'file';
  content: string;
  fileId?: string;
  fileName?: string;
  mimeType?: string;
  size?: number;
  device: string;
  fingerprint: string;
  createdAt: number;
}

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = res.status === 403 && data?.authorized === false ? 'NOT_AUTHORIZED' : undefined;
    throw new ApiError(data?.error || `请求失败 (${res.status})`, res.status, code);
  }
  return data as T;
}

export function getHealth(): Promise<ServerHealth> {
  return requestJson<ServerHealth>('/api/health');
}

export async function getCurrentDevice(): Promise<DeviceInfo | null> {
  try {
    const res = await requestJson<{ device: DeviceInfo }>('/api/auth/me');
    return res.device;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null;
    throw err;
  }
}

export async function loginWithSshKey(key: StoredSshKey): Promise<DeviceInfo> {
  // 1. Ask server for a random challenge bound to this public key
  const challenge = await requestJson<{
    challengeId: string;
    nonce: string;
    fingerprint: string;
    comment: string;
  }>('/api/auth/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicKey: key.publicKey }),
  });

  // 2. Sign the challenge locally using the device's private key (never leaves browser)
  const signature = signAuthChallenge(key.secretKeyBase64, challenge.challengeId, challenge.nonce);

  // 3. Submit signature for server verification & HttpOnly session cookie issuance
  const verified = await requestJson<{ token: string; device: DeviceInfo }>('/api/auth/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      challengeId: challenge.challengeId,
      signature,
    }),
  });

  return verified.device;
}

export function devAuthorizePublicKey(publicKey: string): Promise<{ ok: boolean; added: boolean }> {
  return requestJson('/api/dev/authorize-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicKey }),
  });
}

export async function logout(): Promise<void> {
  await requestJson('/api/auth/logout', { method: 'POST' });
}

export async function listMessages(): Promise<ChatMessage[]> {
  const res = await requestJson<{ messages: ChatMessage[] }>('/api/messages');
  return res.messages;
}

export async function sendTextMessage(content: string): Promise<ChatMessage> {
  const res = await requestJson<{ message: ChatMessage }>('/api/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  return res.message;
}

export async function uploadFile(file: File): Promise<ChatMessage> {
  const res = await requestJson<{ message: ChatMessage }>('/api/files', {
    method: 'POST',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name || 'file'),
    },
    body: file,
  });
  return res.message;
}

export async function deleteMessage(id: string): Promise<void> {
  await requestJson(`/api/messages/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function batchDeleteMessages(
  ids: string[],
): Promise<{ deletedIds: string[]; freedBytes: number }> {
  return requestJson<{ deletedIds: string[]; freedBytes: number }>('/api/messages/batch-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
}

export async function getStorageConfig(): Promise<StorageConfig> {
  const res = await requestJson<{ config: StorageConfig }>('/api/storage/config');
  return res.config;
}

export async function updateStorageConfig(config: StorageConfig): Promise<StorageConfig> {
  const res = await requestJson<{ config: StorageConfig }>('/api/storage/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  return res.config;
}

export function getFileUrl(fileId: string, download = false): string {
  return `/api/files/${encodeURIComponent(fileId)}${download ? '?download=1' : ''}`;
}

export function subscribeEvents(handlers: {
  onCreated: (msg: ChatMessage) => void;
  onDeleted: (id: string) => void;
  onBatchDeleted?: (ids: string[]) => void;
  onConfigUpdated?: (config: StorageConfig) => void;
  onStatus: (connected: boolean) => void;
}): () => void {
  const es = new EventSource('/api/events');

  es.addEventListener('connected', () => handlers.onStatus(true));
  es.addEventListener('message:created', (e) => {
    try {
      handlers.onCreated(JSON.parse((e as MessageEvent).data) as ChatMessage);
    } catch {
      // ignore malformed event
    }
  });
  es.addEventListener('message:deleted', (e) => {
    try {
      const parsed = JSON.parse((e as MessageEvent).data) as { id?: string };
      if (parsed.id) handlers.onDeleted(parsed.id);
    } catch {
      // ignore malformed event
    }
  });
  es.addEventListener('messages:deleted', (e) => {
    try {
      const parsed = JSON.parse((e as MessageEvent).data) as { ids?: string[] };
      if (Array.isArray(parsed.ids) && parsed.ids.length > 0) {
        handlers.onBatchDeleted?.(parsed.ids);
      }
    } catch {
      // ignore malformed event
    }
  });
  es.addEventListener('config:updated', (e) => {
    try {
      const parsed = JSON.parse((e as MessageEvent).data) as StorageConfig;
      if (typeof parsed.maxAgeDays === 'number' && typeof parsed.maxTotalMb === 'number') {
        handlers.onConfigUpdated?.(parsed);
      }
    } catch {
      // ignore malformed event
    }
  });
  es.onerror = () => handlers.onStatus(false);

  return () => es.close();
}
