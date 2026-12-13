import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_TYPE = 'ssh-ed25519';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const CHALLENGE_TTL_MS = 60_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PENDING_CHALLENGES = 1000;

export const AUTH_PAYLOAD_PREFIX = 'wechat-file-helper-auth-v1';

function writeSshString(buf) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function readSshString(buf, offset) {
  if (offset + 4 > buf.length) throw new Error('Invalid SSH key blob');
  const len = buf.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + len;
  if (end > buf.length) throw new Error('Truncated SSH key blob');
  return { data: buf.subarray(start, end), nextOffset: end };
}

export function encodeOpenSshEd25519PublicKey(rawPublicKey, comment = '') {
  if (rawPublicKey.length !== 32) {
    throw new Error('Ed25519 public key must be 32 bytes');
  }
  const blob = Buffer.concat([
    writeSshString(Buffer.from(KEY_TYPE, 'ascii')),
    writeSshString(rawPublicKey),
  ]);
  const cleanComment = comment.replace(/[\r\n]/g, ' ').trim();
  return cleanComment
    ? `${KEY_TYPE} ${blob.toString('base64')} ${cleanComment}`
    : `${KEY_TYPE} ${blob.toString('base64')}`;
}

export function encodeOpenSshEd25519PrivateKey(rawSeed32, rawPublicKey32, comment = '') {
  if (rawSeed32.length !== 32 || rawPublicKey32.length !== 32) {
    throw new Error('Invalid Ed25519 key lengths');
  }
  const pubBlob = Buffer.concat([
    writeSshString(Buffer.from(KEY_TYPE, 'ascii')),
    writeSshString(rawPublicKey32),
  ]);
  const checkInt = crypto.randomBytes(4);
  const commentBuf = Buffer.from(comment.replace(/[\r\n]/g, ' ').trim(), 'utf8');

  let privBlock = Buffer.concat([
    checkInt,
    checkInt,
    writeSshString(Buffer.from(KEY_TYPE, 'ascii')),
    writeSshString(rawPublicKey32),
    writeSshString(Buffer.concat([rawSeed32, rawPublicKey32])),
    writeSshString(commentBuf),
  ]);

  // OpenSSH padding to 8-byte block boundary: 1, 2, 3, ...
  const padLen = (8 - (privBlock.length % 8)) % 8;
  if (padLen > 0) {
    const pad = Buffer.alloc(padLen);
    for (let i = 0; i < padLen; i++) pad[i] = i + 1;
    privBlock = Buffer.concat([privBlock, pad]);
  }

  const numKeys = Buffer.alloc(4);
  numKeys.writeUInt32BE(1, 0);

  const payload = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'ascii'),
    writeSshString(Buffer.from('none', 'ascii')),
    writeSshString(Buffer.from('none', 'ascii')),
    writeSshString(Buffer.alloc(0)),
    numKeys,
    writeSshString(pubBlob),
    writeSshString(privBlock),
  ]);

  const b64 = payload.toString('base64');
  const wrapped = b64.match(/.{1,70}/g)?.join('\n') ?? b64;
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

export function parseOpenSshEd25519PublicKey(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  const parts = trimmed.split(/\s+/);
  const typeIdx = parts.indexOf(KEY_TYPE);
  if (typeIdx === -1 || !parts[typeIdx + 1]) return null;

  const b64 = parts[typeIdx + 1];
  const comment = parts.slice(typeIdx + 2).join(' ').trim();

  let blob;
  try {
    blob = Buffer.from(b64, 'base64');
  } catch {
    return null;
  }

  try {
    const first = readSshString(blob, 0);
    if (first.data.toString('ascii') !== KEY_TYPE) return null;
    const second = readSshString(blob, first.nextOffset);
    if (second.data.length !== 32 || second.nextOffset !== blob.length) return null;

    const rawPublicKey = Buffer.from(second.data);
    const fingerprint = `SHA256:${crypto
      .createHash('sha256')
      .update(blob)
      .digest('base64')
      .replace(/=+$/, '')}`;

    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawPublicKey]);
    const keyObject = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });

    return {
      rawPublicKey,
      blob,
      fingerprint,
      comment: comment || fingerprint.slice(0, 18),
      keyObject,
      normalized: comment
        ? `${KEY_TYPE} ${blob.toString('base64')} ${comment}`
        : `${KEY_TYPE} ${blob.toString('base64')}`,
    };
  } catch {
    return null;
  }
}

export function createAuthManager({ dataDir, authorizedKeysPath }) {
  const keysFile = authorizedKeysPath || path.join(dataDir, 'authorized_keys');
  const usingDefaultKeysFile = !authorizedKeysPath;
  const secretFile = path.join(dataDir, '.session-secret');

  fs.mkdirSync(dataDir, { recursive: true });

  if (usingDefaultKeysFile && !fs.existsSync(keysFile)) {
    fs.writeFileSync(
      keysFile,
      [
        '# WeChat File Helper - Authorized SSH Ed25519 Public Keys',
        '# 每行一个标准 OpenSSH Ed25519 公钥，修改后立即生效（无需重启服务），例如：',
        '# ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... my-android-phone',
        '',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  let sessionSecret;
  if (process.env.SESSION_SECRET) {
    sessionSecret = Buffer.from(process.env.SESSION_SECRET, 'utf8');
  } else if (fs.existsSync(secretFile)) {
    sessionSecret = Buffer.from(fs.readFileSync(secretFile, 'utf8').trim(), 'hex');
  } else {
    sessionSecret = crypto.randomBytes(32);
    fs.writeFileSync(secretFile, sessionSecret.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  }

  /** @type {Map<string, { fingerprint: string, nonce: string, expiresAt: number }>} */
  const challenges = new Map();

  function pruneChallenges() {
    const now = Date.now();
    for (const [id, ch] of challenges) {
      if (ch.expiresAt <= now) challenges.delete(id);
    }
    while (challenges.size >= MAX_PENDING_CHALLENGES) {
      const oldestKey = challenges.keys().next().value;
      if (oldestKey === undefined) break;
      challenges.delete(oldestKey);
    }
  }

  function loadAuthorizedKeys() {
    const byFingerprint = new Map();
    if (!fs.existsSync(keysFile)) return byFingerprint;

    const content = fs.readFileSync(keysFile, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const parsed = parseOpenSshEd25519PublicKey(line);
      if (parsed && !byFingerprint.has(parsed.fingerprint)) {
        byFingerprint.set(parsed.fingerprint, parsed);
      }
    }
    return byFingerprint;
  }

  function appendAuthorizedKey(publicKeyLine) {
    const parsed = parseOpenSshEd25519PublicKey(publicKeyLine);
    if (!parsed) {
      throw new Error('无效的 ssh-ed25519 公钥格式');
    }

    const existing = loadAuthorizedKeys();
    if (existing.has(parsed.fingerprint)) {
      const current = existing.get(parsed.fingerprint);
      return { added: false, fingerprint: current.fingerprint, comment: current.comment };
    }

    fs.mkdirSync(path.dirname(keysFile), { recursive: true });
    let prefix = '';
    if (fs.existsSync(keysFile)) {
      const currentContent = fs.readFileSync(keysFile, 'utf8');
      if (currentContent.length > 0 && !currentContent.endsWith('\n')) {
        prefix = '\n';
      }
    }
    fs.appendFileSync(keysFile, `${prefix}${parsed.normalized}\n`, 'utf8');
    return { added: true, fingerprint: parsed.fingerprint, comment: parsed.comment };
  }

  function signSession(payload) {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', sessionSecret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifySessionToken(token) {
    if (!token || typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;

    const encoded = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto.createHmac('sha256', sessionSecret).update(encoded).digest('base64url');

    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return null;
    }

    if (!payload?.fp || typeof payload.exp !== 'number' || payload.exp <= Date.now()) {
      return null;
    }

    // Re-check authorized_keys so revoking a public key takes effect immediately
    const entry = loadAuthorizedKeys().get(payload.fp);
    if (!entry) return null;

    return {
      fingerprint: entry.fingerprint,
      comment: entry.comment,
    };
  }

  function createChallenge(publicKeyLine) {
    const parsed = parseOpenSshEd25519PublicKey(publicKeyLine);
    if (!parsed) {
      return { ok: false, status: 400, error: '无效的 ssh-ed25519 公钥格式' };
    }

    const authorized = loadAuthorizedKeys();
    const entry = authorized.get(parsed.fingerprint);
    if (!entry) {
      return {
        ok: false,
        status: 403,
        authorized: false,
        fingerprint: parsed.fingerprint,
        error: '该公钥尚未加入服务端 authorized_keys，请先在服务端配置后再登录',
      };
    }

    pruneChallenges();
    const challengeId = crypto.randomBytes(16).toString('hex');
    const nonce = crypto.randomBytes(32).toString('base64url');
    challenges.set(challengeId, {
      fingerprint: entry.fingerprint,
      nonce,
      expiresAt: Date.now() + CHALLENGE_TTL_MS,
    });

    return {
      ok: true,
      challengeId,
      nonce,
      fingerprint: entry.fingerprint,
      comment: entry.comment,
    };
  }

  function verifyChallenge(challengeId, signatureBase64) {
    if (!challengeId || !signatureBase64) {
      return { ok: false, status: 400, error: '缺少 challengeId 或 signature' };
    }

    const challenge = challenges.get(challengeId);
    challenges.delete(challengeId); // Strict single-use

    if (!challenge || challenge.expiresAt <= Date.now()) {
      return { ok: false, status: 401, error: '登录挑战已过期或无效，请重试' };
    }

    const entry = loadAuthorizedKeys().get(challenge.fingerprint);
    if (!entry) {
      return { ok: false, status: 403, error: '该公钥已被移除授权' };
    }

    let sigBuf;
    try {
      sigBuf = Buffer.from(signatureBase64, 'base64');
    } catch {
      return { ok: false, status: 400, error: '签名格式无效' };
    }
    if (sigBuf.length !== 64) {
      return { ok: false, status: 400, error: 'Ed25519 签名长度必须为 64 字节' };
    }

    const message = Buffer.from(
      `${AUTH_PAYLOAD_PREFIX}:${challengeId}:${challenge.nonce}`,
      'utf8',
    );
    const verified = crypto.verify(null, message, entry.keyObject, sigBuf);
    if (!verified) {
      return { ok: false, status: 401, error: '私钥签名验证失败，请确认公私钥匹配' };
    }

    const now = Date.now();
    const token = signSession({
      fp: entry.fingerprint,
      iat: now,
      exp: now + SESSION_TTL_MS,
    });

    return {
      ok: true,
      token,
      device: {
        fingerprint: entry.fingerprint,
        comment: entry.comment,
      },
    };
  }

  return {
    keysFile,
    loadAuthorizedKeys,
    appendAuthorizedKey,
    createChallenge,
    verifyChallenge,
    verifySessionToken,
  };
}
