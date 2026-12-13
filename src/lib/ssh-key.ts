import * as ed from '@noble/ed25519';
import { sha256, sha512 } from '@noble/hashes/sha2.js';

// Pure-JS SHA-512 so Ed25519 works on HTTP LAN IPs (e.g. Android -> http://192.168.x.x:5175)
// without requiring window.crypto.subtle (HTTPS-only).
ed.hashes.sha512 = sha512;

const KEY_TYPE = 'ssh-ed25519';
const AUTH_PAYLOAD_PREFIX = 'wechat-file-helper-auth-v1';
const STORAGE_KEY = 'wfh_ssh_key_v1';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface StoredSshKey {
  secretKeyBase64: string;
  publicKeyBase64: string;
  publicKey: string;
  fingerprint: string;
  comment: string;
  createdAt: number;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function writeUint32BE(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value, false);
  return buf;
}

function writeSshString(data: Uint8Array): Uint8Array {
  return concatBytes(writeUint32BE(data.length), data);
}

function readSshString(buf: Uint8Array, offset: number): { data: Uint8Array; nextOffset: number } {
  if (offset + 4 > buf.length) throw new Error('SSH 密钥数据损坏');
  const len = new DataView(buf.buffer, buf.byteOffset + offset, 4).getUint32(0, false);
  const start = offset + 4;
  const end = start + len;
  if (end > buf.length) throw new Error('SSH 密钥数据不完整');
  return { data: buf.subarray(start, end), nextOffset: end };
}

function buildPublicKeyBlob(publicKey32: Uint8Array): Uint8Array {
  return concatBytes(writeSshString(textEncoder.encode(KEY_TYPE)), writeSshString(publicKey32));
}

export function formatPublicKey(publicKey32: Uint8Array, comment: string): string {
  const blob = buildPublicKeyBlob(publicKey32);
  const cleanComment = comment.replace(/[\r\n]/g, ' ').trim();
  const b64 = bytesToBase64(blob);
  return cleanComment ? `${KEY_TYPE} ${b64} ${cleanComment}` : `${KEY_TYPE} ${b64}`;
}

export function computeFingerprint(publicKey32: Uint8Array): string {
  const digest = sha256(buildPublicKeyBlob(publicKey32));
  return `SHA256:${bytesToBase64(digest).replace(/=+$/, '')}`;
}

export function exportOpenSshPrivateKey(key: StoredSshKey): string {
  const seed = base64ToBytes(key.secretKeyBase64);
  const pub = base64ToBytes(key.publicKeyBase64);
  const pubBlob = buildPublicKeyBlob(pub);
  const checkInt = ed.etc.randomBytes(4);
  const commentBytes = textEncoder.encode(key.comment.replace(/[\r\n]/g, ' ').trim());

  let privBlock = concatBytes(
    checkInt,
    checkInt,
    writeSshString(textEncoder.encode(KEY_TYPE)),
    writeSshString(pub),
    writeSshString(concatBytes(seed, pub)),
    writeSshString(commentBytes),
  );

  const padLen = (8 - (privBlock.length % 8)) % 8;
  if (padLen > 0) {
    const pad = new Uint8Array(padLen);
    for (let i = 0; i < padLen; i++) pad[i] = i + 1;
    privBlock = concatBytes(privBlock, pad);
  }

  const payload = concatBytes(
    textEncoder.encode('openssh-key-v1\0'),
    writeSshString(textEncoder.encode('none')),
    writeSshString(textEncoder.encode('none')),
    writeSshString(new Uint8Array(0)),
    writeUint32BE(1),
    writeSshString(pubBlob),
    writeSshString(privBlock),
  );

  const b64 = bytesToBase64(payload);
  const wrapped = b64.match(/.{1,70}/g)?.join('\n') ?? b64;
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

function buildStoredKey(seed32: Uint8Array, comment: string): StoredSshKey {
  if (seed32.length !== 32) {
    throw new Error('Ed25519 私钥种子长度必须为 32 字节');
  }
  const pub32 = ed.getPublicKey(seed32);
  const cleanComment = comment.replace(/[\r\n]/g, ' ').trim() || detectDefaultDeviceName();
  return {
    secretKeyBase64: bytesToBase64(seed32),
    publicKeyBase64: bytesToBase64(pub32),
    publicKey: formatPublicKey(pub32, cleanComment),
    fingerprint: computeFingerprint(pub32),
    comment: cleanComment,
    createdAt: Date.now(),
  };
}

export function detectDefaultDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let prefix = 'device';
  if (/Android/i.test(ua)) prefix = 'android';
  else if (/iPhone|iPad|iPod/i.test(ua)) prefix = 'ios';
  else if (/Windows/i.test(ua)) prefix = 'windows';
  else if (/Macintosh|Mac OS X/i.test(ua)) prefix = 'mac';
  else if (/Linux/i.test(ua)) prefix = 'linux';

  const suffix = ed.etc.bytesToHex(ed.etc.randomBytes(2));
  return `${prefix}-${suffix}`;
}

export function generateSshKeyPair(comment?: string): StoredSshKey {
  const { secretKey } = ed.keygen();
  return buildStoredKey(secretKey, comment || detectDefaultDeviceName());
}

export function updateKeyComment(key: StoredSshKey, newComment: string): StoredSshKey {
  const clean = newComment.replace(/[\r\n]/g, ' ').trim() || key.comment;
  const pub = base64ToBytes(key.publicKeyBase64);
  return {
    ...key,
    comment: clean,
    publicKey: formatPublicKey(pub, clean),
  };
}

export function parseAndImportPrivateKey(rawInput: string, overrideComment?: string): StoredSshKey {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('请粘贴私钥内容');
  }

  // Case 1: Standard OpenSSH PEM private key (id_ed25519)
  if (trimmed.includes('BEGIN OPENSSH PRIVATE KEY')) {
    const body = trimmed
      .replace(/-----BEGIN OPENSSH PRIVATE KEY-----/g, '')
      .replace(/-----END OPENSSH PRIVATE KEY-----/g, '')
      .replace(/\s+/g, '');
    const bytes = base64ToBytes(body);

    const magic = 'openssh-key-v1\0';
    if (textDecoder.decode(bytes.subarray(0, magic.length)) !== magic) {
      throw new Error('不支持的 OpenSSH 私钥头格式');
    }

    let offset = magic.length;
    const cipher = readSshString(bytes, offset);
    offset = cipher.nextOffset;
    const kdf = readSshString(bytes, offset);
    offset = kdf.nextOffset;
    const kdfOpts = readSshString(bytes, offset);
    offset = kdfOpts.nextOffset;

    if (textDecoder.decode(cipher.data) !== 'none' || textDecoder.decode(kdf.data) !== 'none') {
      throw new Error('暂不支持带密码短语的 OpenSSH 私钥，请使用无密码 Ed25519 私钥或直接在本页生成');
    }

    if (offset + 4 > bytes.length) throw new Error('私钥结构不完整');
    const numKeys = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
    offset += 4;
    if (numKeys < 1) throw new Error('私钥文件内不包含密钥');

    const pubBlob = readSshString(bytes, offset);
    offset = pubBlob.nextOffset;
    const privSection = readSshString(bytes, offset);

    const priv = privSection.data;
    if (priv.length < 8) throw new Error('私钥区块损坏');
    const view = new DataView(priv.buffer, priv.byteOffset, priv.byteLength);
    if (view.getUint32(0, false) !== view.getUint32(4, false)) {
      throw new Error('私钥校验失败');
    }

    let pOffset = 8;
    const keyType = readSshString(priv, pOffset);
    pOffset = keyType.nextOffset;
    if (textDecoder.decode(keyType.data) !== KEY_TYPE) {
      throw new Error(`仅支持 Ed25519 私钥，当前类型为 ${textDecoder.decode(keyType.data)}`);
    }

    const pubBytes = readSshString(priv, pOffset);
    pOffset = pubBytes.nextOffset;
    const privBytes = readSshString(priv, pOffset);
    pOffset = privBytes.nextOffset;
    const embeddedComment = readSshString(priv, pOffset);

    if (privBytes.data.length !== 64) {
      throw new Error('Ed25519 私钥字节长度异常');
    }

    const seed = privBytes.data.subarray(0, 32);
    const commentStr = overrideComment?.trim() || textDecoder.decode(embeddedComment.data).trim();
    return buildStoredKey(seed, commentStr || detectDefaultDeviceName());
  }

  // Case 2: Raw 64-char hex seed
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return buildStoredKey(ed.etc.hexToBytes(trimmed), overrideComment || detectDefaultDeviceName());
  }

  // Case 3: Raw Base64 32-byte seed
  try {
    const raw = base64ToBytes(trimmed);
    if (raw.length === 32) {
      return buildStoredKey(raw, overrideComment || detectDefaultDeviceName());
    }
  } catch {
    // Fall through to error
  }

  throw new Error('无法识别的私钥格式：请粘贴标准 OpenSSH id_ed25519 私钥（无密码）');
}

export function signAuthChallenge(secretKeyBase64: string, challengeId: string, nonce: string): string {
  const seed = base64ToBytes(secretKeyBase64);
  const payload = textEncoder.encode(`${AUTH_PAYLOAD_PREFIX}:${challengeId}:${nonce}`);
  const signature = ed.sign(payload, seed);
  return bytesToBase64(signature);
}

export function loadStoredKey(): StoredSshKey | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSshKey>;
    if (!parsed.secretKeyBase64 || !parsed.publicKeyBase64 || !parsed.publicKey || !parsed.fingerprint) {
      return null;
    }
    return {
      secretKeyBase64: parsed.secretKeyBase64,
      publicKeyBase64: parsed.publicKeyBase64,
      publicKey: parsed.publicKey,
      fingerprint: parsed.fingerprint,
      comment: parsed.comment || 'device',
      createdAt: parsed.createdAt || Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveStoredKey(key: StoredSshKey): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(key));
}

export function clearStoredKey(): void {
  localStorage.removeItem(STORAGE_KEY);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for HTTP LAN contexts (e.g. Android over 192.168.x.x)
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
