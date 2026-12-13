import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
]);

export function isSafeInlineImage(mimeType) {
  return INLINE_IMAGE_MIMES.has(String(mimeType || '').toLowerCase());
}

function isValidNumber(val, min, max) {
  return typeof val === 'number' && Number.isFinite(val) && val > min && val <= max;
}

function parsePositiveNumber(raw, min, max) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.trim() === '')) {
    return null;
  }
  const num = Number(raw);
  return isValidNumber(num, min, max) ? num : null;
}

export function createStorage({ dataDir, defaultMaxAgeDays = 7, defaultMaxTotalMb = 100 }) {
  const uploadsDir = path.join(dataDir, 'uploads');
  const messagesFile = path.join(dataDir, 'messages.json');
  const configFile = path.join(dataDir, 'config.json');

  fs.mkdirSync(uploadsDir, { recursive: true });

  let config = {
    maxAgeDays: isValidNumber(defaultMaxAgeDays, 0, 3650) ? defaultMaxAgeDays : 7,
    maxTotalMb: isValidNumber(defaultMaxTotalMb, 0, 102400) ? defaultMaxTotalMb : 100,
  };
  if (fs.existsSync(configFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (isValidNumber(parsed.maxAgeDays, 0, 3650)) {
          config.maxAgeDays = parsed.maxAgeDays;
        }
        if (isValidNumber(parsed.maxTotalMb, 0, 102400)) {
          config.maxTotalMb = parsed.maxTotalMb;
        }
      }
    } catch {
      // Ignore invalid config file and fall back to defaults
    }
  }

  /** @type {Array<any>} */
  let messages = [];
  if (fs.existsSync(messagesFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(messagesFile, 'utf8'));
      if (Array.isArray(parsed)) messages = parsed;
    } catch {
      messages = [];
    }
  }

  let writeQueue = Promise.resolve();
  let configWriteQueue = Promise.resolve();

  function persist() {
    const snapshot = JSON.stringify(messages, null, 2);
    writeQueue = writeQueue.then(async () => {
      const tmp = `${messagesFile}.tmp`;
      await fs.promises.writeFile(tmp, snapshot, 'utf8');
      await fs.promises.rename(tmp, messagesFile);
    });
    return writeQueue;
  }

  function persistConfig() {
    const snapshot = JSON.stringify(config, null, 2);
    configWriteQueue = configWriteQueue.then(async () => {
      const tmp = `${configFile}.tmp`;
      await fs.promises.writeFile(tmp, snapshot, 'utf8');
      await fs.promises.rename(tmp, configFile);
    });
    return configWriteQueue;
  }

  function getStorageConfig() {
    return { ...config };
  }

  async function updateStorageConfig(input) {
    const maxAgeDays = parsePositiveNumber(input?.maxAgeDays, 0, 3650);
    if (maxAgeDays === null) {
      const err = new Error('过期天数必须为大于 0 且不超过 3650 的有效数字');
      err.statusCode = 400;
      throw err;
    }

    const maxTotalMb = parsePositiveNumber(input?.maxTotalMb, 0, 102400);
    if (maxTotalMb === null) {
      const err = new Error('总大小上限（MB）必须为大于 0 且不超过 102400 的有效数字');
      err.statusCode = 400;
      throw err;
    }

    config = { maxAgeDays, maxTotalMb };
    await persistConfig();
    return { ...config };
  }

  function listMessages() {
    return messages;
  }

  function getFileById(fileId) {
    if (!/^[a-f0-9-]{8,64}$/i.test(fileId)) return null;
    const msg = messages.find((m) => m.fileId === fileId);
    if (!msg) return null;
    const filePath = path.join(uploadsDir, msg.fileId);
    if (!fs.existsSync(filePath)) return null;
    return { msg, filePath };
  }

  async function addTextMessage({ content, device }) {
    const message = {
      id: crypto.randomUUID(),
      type: 'text',
      content,
      device: device.comment,
      fingerprint: device.fingerprint,
      createdAt: Date.now(),
    };
    messages.push(message);
    await persist();
    return message;
  }

  async function saveUploadedFile(req, { fileName, mimeType, maxBytes, device }) {
    const fileId = crypto.randomUUID();
    const targetPath = path.join(uploadsDir, fileId);

    let totalBytes = 0;
    let aborted = false;

    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(targetPath);

      const fail = (err) => {
        if (aborted) return;
        aborted = true;
        out.destroy();
        fs.promises.unlink(targetPath).catch(() => {});
        reject(err);
      };

      req.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          req.destroy();
          const err = new Error(`文件超出最大限制（${Math.round(maxBytes / 1024 / 1024)} MB）`);
          err.statusCode = 413;
          fail(err);
        }
      });

      req.on('error', fail);
      req.on('aborted', () => fail(new Error('上传已中断')));
      out.on('error', fail);
      out.on('finish', resolve);

      req.pipe(out);
    });

    const cleanName = path.basename(fileName || 'file').slice(0, 200) || 'file';
    const cleanMime = (mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const isImage = isSafeInlineImage(cleanMime);

    const message = {
      id: crypto.randomUUID(),
      type: isImage ? 'image' : 'file',
      content: cleanName,
      fileId,
      fileName: cleanName,
      mimeType: cleanMime,
      size: totalBytes,
      device: device.comment,
      fingerprint: device.fingerprint,
      createdAt: Date.now(),
    };

    messages.push(message);
    await persist();
    return message;
  }

  async function unlinkMessageFiles(removedMessages) {
    const tasks = removedMessages
      .filter((m) => Boolean(m.fileId))
      .map((m) => fs.promises.unlink(path.join(uploadsDir, m.fileId)).catch(() => {}));
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  async function deleteMessage(id) {
    const idx = messages.findIndex((m) => m.id === id);
    if (idx === -1) return null;
    const [removed] = messages.splice(idx, 1);
    await persist();
    await unlinkMessageFiles([removed]);
    return removed;
  }

  async function deleteMessages(ids) {
    if (!Array.isArray(ids)) {
      return { deletedIds: [], freedBytes: 0 };
    }
    const idSet = new Set(ids.filter((id) => typeof id === 'string' && id.length > 0));
    if (idSet.size === 0) {
      return { deletedIds: [], freedBytes: 0 };
    }

    const kept = [];
    const removed = [];
    for (const msg of messages) {
      if (idSet.has(msg.id)) {
        removed.push(msg);
      } else {
        kept.push(msg);
      }
    }

    if (removed.length === 0) {
      return { deletedIds: [], freedBytes: 0 };
    }

    messages = kept;
    await persist();
    await unlinkMessageFiles(removed);

    return {
      deletedIds: removed.map((m) => m.id),
      freedBytes: removed.reduce((sum, m) => sum + (m.size || 0), 0),
    };
  }

  return {
    listMessages,
    getFileById,
    addTextMessage,
    saveUploadedFile,
    deleteMessage,
    deleteMessages,
    getStorageConfig,
    updateStorageConfig,
  };
}
