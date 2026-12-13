import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthManager } from './auth.mjs';
import { createStorage, isSafeInlineImage } from './storage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3001);
const DEV_AUTO_AUTH = process.env.DEV_AUTO_AUTH === '1';
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 50) * 1024 * 1024;
const SESSION_COOKIE = 'wfh_session';

const parsedDays = Number(process.env.FILE_RETENTION_DAYS);
const DEFAULT_MAX_AGE_DAYS =
  Number.isFinite(parsedDays) && parsedDays > 0 && parsedDays <= 3650 ? parsedDays : 7;
const parsedMaxMb = Number(process.env.FILE_MAX_TOTAL_MB);
const DEFAULT_MAX_TOTAL_MB =
  Number.isFinite(parsedMaxMb) && parsedMaxMb > 0 && parsedMaxMb <= 102400 ? parsedMaxMb : 100;

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const auth = createAuthManager({
  dataDir: DATA_DIR,
  authorizedKeysPath: process.env.AUTHORIZED_KEYS_PATH || '',
});
const storage = createStorage({
  dataDir: DATA_DIR,
  defaultMaxAgeDays: DEFAULT_MAX_AGE_DAYS,
  defaultMaxTotalMb: DEFAULT_MAX_TOTAL_MB,
});

/** @type {Set<http.ServerResponse>} */
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('请求体过大');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        const err = new Error('JSON 格式无效');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    map[key] = decodeURIComponent(val);
  }
  return map;
}

function getAuthDevice(req) {
  const authHeader = req.headers.authorization;
  let token = '';
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else {
    token = parseCookies(req.headers.cookie)[SESSION_COOKIE] || '';
  }
  return auth.verifySessionToken(token);
}

function buildCookieHeader(req, value, maxAgeSeconds) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = forwardedProto === 'https' || Boolean(req.socket.encrypted);
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

function safeContentDisposition(filename, inline) {
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(filename);
  const type = inline ? 'inline' : 'attachment';
  return `${type}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function serveStatic(req, res, pathname) {
  if (!fs.existsSync(DIST_DIR)) {
    sendJson(res, 404, {
      error: '未找到前端构建产物 dist/，本地开发请运行 pnpm dev，部署请先执行 pnpm build',
    });
    return;
  }

  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const resolved = path.resolve(DIST_DIR, `.${relPath}`);
  if (!resolved.startsWith(DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let target = resolved;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(DIST_DIR, 'index.html');
  }

  const ext = path.extname(target).toLowerCase();
  const contentType = STATIC_MIME[ext] || 'application/octet-stream';
  const cacheControl = relPath.startsWith('/assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(target).pipe(res);
}

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      devAutoAuth: DEV_AUTO_AUTH,
      authorizedKeysCount: auth.loadAuthorizedKeys().size,
    });
  }

  if (req.method === 'POST' && pathname === '/api/auth/challenge') {
    const body = await readJsonBody(req);
    const result = auth.createChallenge(body.publicKey);
    if (!result.ok) {
      return sendJson(res, result.status, {
        error: result.error,
        authorized: result.authorized ?? false,
        fingerprint: result.fingerprint,
      });
    }
    return sendJson(res, 200, {
      challengeId: result.challengeId,
      nonce: result.nonce,
      fingerprint: result.fingerprint,
      comment: result.comment,
    });
  }

  if (req.method === 'POST' && pathname === '/api/auth/verify') {
    const body = await readJsonBody(req);
    const result = auth.verifyChallenge(body.challengeId, body.signature);
    if (!result.ok) {
      return sendJson(res, result.status, { error: result.error });
    }
    return sendJson(
      res,
      200,
      { token: result.token, device: result.device },
      { 'Set-Cookie': buildCookieHeader(req, result.token, 30 * 24 * 60 * 60) },
    );
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': buildCookieHeader(req, '', 0) },
    );
  }

  if (pathname.startsWith('/api/dev/')) {
    if (!DEV_AUTO_AUTH) {
      return sendJson(res, 404, { error: '接口不存在' });
    }
    if (req.method === 'POST' && pathname === '/api/dev/authorize-key') {
      const body = await readJsonBody(req);
      const result = auth.appendAuthorizedKey(body.publicKey);
      return sendJson(res, 200, { ok: true, ...result });
    }
    return sendJson(res, 404, { error: '接口不存在' });
  }

  // Protected API routes below
  const device = getAuthDevice(req);
  if (!device) {
    return sendJson(res, 401, { error: '未登录或该公钥授权已失效' });
  }

  if (req.method === 'GET' && pathname === '/api/auth/me') {
    return sendJson(res, 200, { device });
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ device })}\n\n`);
    sseClients.add(res);

    const timer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(timer);
        sseClients.delete(res);
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(timer);
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/messages') {
    return sendJson(res, 200, { messages: storage.listMessages() });
  }

  if (req.method === 'POST' && pathname === '/api/messages') {
    const body = await readJsonBody(req, 512 * 1024);
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content) {
      return sendJson(res, 400, { error: '消息内容不能为空' });
    }
    const message = await storage.addTextMessage({ content, device });
    broadcast('message:created', message);
    return sendJson(res, 201, { message });
  }

  if (req.method === 'POST' && pathname === '/api/files') {
    const rawName = req.headers['x-file-name'];
    let fileName = 'file';
    if (typeof rawName === 'string' && rawName) {
      try {
        fileName = decodeURIComponent(rawName);
      } catch {
        fileName = rawName;
      }
    }
    const mimeType = String(req.headers['content-type'] || 'application/octet-stream');
    const message = await storage.saveUploadedFile(req, {
      fileName,
      mimeType,
      maxBytes: MAX_UPLOAD_BYTES,
      device,
    });
    broadcast('message:created', message);
    return sendJson(res, 201, { message });
  }

  if (req.method === 'GET' && pathname.startsWith('/api/files/')) {
    const fileId = pathname.slice('/api/files/'.length);
    const found = storage.getFileById(fileId);
    if (!found) {
      return sendJson(res, 404, { error: '文件不存在' });
    }
    const { msg, filePath } = found;
    const forceDownload = url.searchParams.get('download') === '1';
    const inline = !forceDownload && isSafeInlineImage(msg.mimeType);
    const stat = fs.statSync(filePath);

    res.writeHead(200, {
      'Content-Type': msg.mimeType || 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': safeContentDisposition(msg.fileName || 'file', inline),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/storage/config') {
    return sendJson(res, 200, { config: storage.getStorageConfig() });
  }

  if (req.method === 'PUT' && pathname === '/api/storage/config') {
    const body = await readJsonBody(req);
    const config = await storage.updateStorageConfig(body);
    broadcast('config:updated', config);
    return sendJson(res, 200, { config });
  }

  if (req.method === 'POST' && pathname === '/api/messages/batch-delete') {
    const body = await readJsonBody(req, 256 * 1024);
    if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 1000) {
      return sendJson(res, 400, { error: '请提供要删除的消息 ID 列表（1~1000 条）' });
    }
    const result = await storage.deleteMessages(body.ids);
    if (result.deletedIds.length > 0) {
      broadcast('messages:deleted', { ids: result.deletedIds });
    }
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/messages/')) {
    const id = pathname.slice('/api/messages/'.length);
    const removed = await storage.deleteMessage(id);
    if (!removed) {
      return sendJson(res, 404, { error: '消息不存在' });
    }
    broadcast('message:deleted', { id: removed.id });
    return sendJson(res, 200, { ok: true, id: removed.id });
  }

  return sendJson(res, 404, { error: '接口不存在' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, url.pathname);
    } else {
      sendJson(res, 405, { error: 'Method Not Allowed' });
    }
  } catch (err) {
    if (!res.headersSent) {
      const status = err?.statusCode || 500;
      sendJson(res, status, { error: err?.message || '服务器内部错误' });
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[server] File Helper API listening on http://${HOST}:${PORT}`);
  console.log(`[server] authorized_keys: ${auth.keysFile}`);
  if (DEV_AUTO_AUTH) {
    console.log('[server] DEV_AUTO_AUTH=1 enabled (local testing only; disabled in production)');
  }
});
