const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const { URL } = require('url');
const { execFile } = require('child_process');
const { SocksProxyAgent } = require('socks-proxy-agent');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 18765);
const TOR_PROXY = process.env.TOR_PROXY || 'socks5h://127.0.0.1:9150';
const TOR_CONTROL_HOST = process.env.TOR_CONTROL_HOST || '127.0.0.1';
const TOR_CONTROL_PORT = Number(process.env.TOR_CONTROL_PORT || 9151);
const TOR_ONION = process.env.TOR_ONION || 'auto';
const REQUEST_TIMEOUT_MS = Math.max(1000, Number(process.env.REQUEST_TIMEOUT_MS || 120000));
const SOCKS_TIMEOUT_MS = Math.max(1000, Number(process.env.SOCKS_TIMEOUT_MS || REQUEST_TIMEOUT_MS));
const DEFAULT_MAX_WORKERS = Math.max(1, Math.min(16, Number(process.env.MAX_WORKERS || 4)));
const DEFAULT_MIN_SEGMENT_SIZE = Math.max(256 * 1024, Number(process.env.MIN_SEGMENT_SIZE || 2 * 1024 * 1024));
const DOWNLOAD_DIR = path.resolve(process.env.DOWNLOAD_DIR || path.join(__dirname, '..', 'downloads'));
const HISTORY_PATH = path.resolve(process.env.HISTORY_PATH || path.join(__dirname, '..', '.tor-download-history.json'));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const META_SUFFIX = '.torresume.json';
const PART_SUFFIX = '.part';
const MAX_REDIRECTS = 8;
const KEEP_COMPLETED_META = process.env.KEEP_COMPLETED_META === '1';
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; TorResumeDownloader/0.1)';
const IMESSAGE_TO = String(process.env.IMESSAGE_TO || '').trim();
const IMESSAGE_NOTIFY_INTERVAL_MS = Math.max(60000, Number(process.env.IMESSAGE_NOTIFY_INTERVAL_MS || 10 * 60 * 1000));
const IMESSAGE_NOTIFY_PERCENT_STEP = Math.max(1, Number(process.env.IMESSAGE_NOTIFY_PERCENT_STEP || 10));
const AUTO_RETRY_MAX = Math.max(0, Number(process.env.AUTO_RETRY_MAX || 5));
const AUTO_RETRY_BASE_MS = Math.max(1000, Number(process.env.AUTO_RETRY_BASE_MS || 15000));
const AUTO_RETRY_MAX_DELAY_MS = Math.max(AUTO_RETRY_BASE_MS, Number(process.env.AUTO_RETRY_MAX_DELAY_MS || 5 * 60 * 1000));

const agent = TOR_PROXY === 'direct' ? undefined : new SocksProxyAgent(TOR_PROXY, { timeout: SOCKS_TIMEOUT_MS });

const runtimeSettings = {
  maxWorkers: DEFAULT_MAX_WORKERS,
  minSegmentSize: DEFAULT_MIN_SEGMENT_SIZE
};

const onionService = {
  url: null,
  error: null,
  controlHost: TOR_CONTROL_HOST,
  controlPort: TOR_CONTROL_PORT
};

function nowIso() {
  return new Date().toISOString();
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return 'unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function taskPercent(task) {
  if (!task.totalBytes) return null;
  return Math.min(100, Math.max(0, task.downloadedBytes / task.totalBytes * 100));
}

function iMessageEnabled() {
  return Boolean(IMESSAGE_TO);
}

function sendIMessage(message) {
  if (!iMessageEnabled()) return;
  const script = `
on run argv
  set targetAddress to item 1 of argv
  set messageBody to item 2 of argv
  tell application "Messages"
    set targetService to 1st service whose service type = iMessage
    set targetBuddy to buddy targetAddress of targetService
    send messageBody to targetBuddy
  end tell
end run`;
  execFile('/usr/bin/osascript', ['-e', script, IMESSAGE_TO, message], { timeout: 30000 }, (error) => {
    if (error) console.warn(`Could not send iMessage notification: ${error.message}`);
  });
}

function taskId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function sanitizeFileName(input) {
  const cleaned = String(input || 'download.bin')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+$/, 'download.bin')
    .replace(/^\.+/, '')
    .trim();
  return (cleaned || 'download.bin').slice(0, 180);
}

function nameFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const disposition = u.searchParams.get('response-content-disposition') || u.searchParams.get('rscd');
    const queryName = parseContentDisposition(disposition);
    if (queryName) return queryName;
    const base = decodeURIComponent(path.basename(u.pathname || ''));
    return sanitizeFileName(base || u.hostname || 'download.bin');
  } catch (_) {
    return 'download.bin';
  }
}

function parseContentDisposition(value) {
  if (!value) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(value);
  if (star) {
    try { return sanitizeFileName(decodeURIComponent(star[1])); } catch (_) {}
  }
  const quoted = /filename="([^"]+)"/i.exec(value);
  if (quoted) return sanitizeFileName(quoted[1]);
  const plain = /filename=([^;]+)/i.exec(value);
  if (plain) return sanitizeFileName(plain[1].trim());
  return null;
}

const CONTENT_TYPE_EXTENSIONS = {
  'application/gzip': '.gz',
  'application/json': '.json',
  'application/octet-stream': '',
  'application/pdf': '.pdf',
  'application/vnd.android.package-archive': '.apk',
  'application/x-7z-compressed': '.7z',
  'application/x-bzip2': '.bz2',
  'application/x-gzip': '.gz',
  'application/x-rar-compressed': '.rar',
  'application/x-tar': '.tar',
  'application/x-xz': '.xz',
  'application/zip': '.zip',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'text/csv': '.csv',
  'text/html': '.html',
  'text/plain': '.txt',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv'
};

function extensionFromContentType(value) {
  if (!value) return '';
  const type = String(value).split(';', 1)[0].trim().toLowerCase();
  return CONTENT_TYPE_EXTENSIONS[type] || '';
}

function hasUsefulExtension(filename) {
  const ext = path.extname(filename || '').toLowerCase();
  return Boolean(ext && ext !== '.bin' && ext !== '.download');
}

function filenameFromHeaders(headers, fallback) {
  const dispositionName = parseContentDisposition(headers['content-disposition']);
  const chosen = dispositionName || fallback || 'download.bin';
  if (hasUsefulExtension(chosen)) return sanitizeFileName(chosen);
  const ext = extensionFromContentType(headers['content-type']);
  return sanitizeFileName(ext ? `${chosen}${ext}` : chosen);
}

async function uniqueName(dir, preferred) {
  const safe = sanitizeFileName(preferred);
  const parsed = path.parse(safe);
  let candidate = safe;
  for (let index = 1; index < 1000; index += 1) {
    const finalPath = path.join(dir, candidate);
    const partPath = `${finalPath}${PART_SUFFIX}`;
    const metaPath = `${finalPath}${META_SUFFIX}`;
    if (!fs.existsSync(finalPath) && !fs.existsSync(partPath) && !fs.existsSync(metaPath)) {
      return candidate;
    }
    candidate = `${parsed.name}-${index}${parsed.ext}`;
  }
  return `${Date.now()}-${safe}`;
}

function filenameFromMetaName(metaName) {
  if (!metaName || !metaName.endsWith(META_SUFFIX)) return null;
  return metaName.slice(0, -META_SUFFIX.length);
}

function normalizeTaskPaths(task, metaName = null) {
  const filename = sanitizeFileName(task.filename || filenameFromMetaName(metaName) || nameFromUrl(task.url));
  const finalPath = path.join(DOWNLOAD_DIR, filename);
  task.filename = filename;
  task.tempPath = `${finalPath}${PART_SUFFIX}`;
  task.finalPath = finalPath;
  task.metaPath = `${finalPath}${META_SUFFIX}`;
}

function parseTotalFromContentRange(header) {
  if (!header) return null;
  const match = /bytes\s+\d+-\d+\/(\d+|\*)/i.exec(header);
  if (!match || match[1] === '*') return null;
  return Number(match[1]);
}

function remoteHeaders(task, extra = {}) {
  const headers = {
    'User-Agent': DEFAULT_USER_AGENT,
    'Accept': '*/*',
    'Connection': 'close'
  };
  if (task.cookie) headers.Cookie = task.cookie;
  if (task.referer) headers.Referer = task.referer;
  return { ...headers, ...extra };
}

function responseSummary(response) {
  const parts = [`HTTP ${response.statusCode}`];
  const type = response.headers['content-type'];
  const location = response.headers.location;
  if (type) parts.push(`Content-Type: ${type}`);
  if (location) parts.push(`Location: ${location}`);
  return parts.join('；');
}

function retryDelayMs(retryCount) {
  const factor = 2 ** Math.max(0, retryCount - 1);
  return Math.min(AUTO_RETRY_MAX_DELAY_MS, AUTO_RETRY_BASE_MS * factor);
}

function isTransientDownloadError(error) {
  const message = String(error && error.message ? error.message : error || '').toLowerCase();
  if (!message) return false;
  if (message.includes('http 403') ||
      message.includes('http 404') ||
      message.includes('remote did not accept range') ||
      message.includes('remote rejected segmented range') ||
      message.includes('range') ||
      message.includes('download failed: http')) {
    return false;
  }
  return message.includes('aborted') ||
    message.includes('socket hang up') ||
    message.includes('econnreset') ||
    message.includes('etimedout') ||
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('connection timed out') ||
    message.includes('proxy connection timed out');
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
  }[ext] || 'application/octet-stream';
}

function persistedTask(task) {
  const { request, requests, writeStream, fileHandle, retryTimer, _lastSpeedAt, _lastSpeedBytes, _lastNotifyAt, _lastNotifyPercent, ...safe } = task;
  return safe;
}

function publicTask(task) {
  const { cookie, referer, ...safe } = persistedTask(task);
  if (cookie) safe.hasCookie = true;
  if (referer) safe.hasReferer = true;
  return safe;
}

function segmentDownloaded(task) {
  if (!Array.isArray(task.segments)) return task.downloadedBytes || 0;
  return task.segments.reduce((total, segment) => total + segment.downloaded, 0);
}

function parseQuotedValue(value) {
  if (!value) return null;
  const match = /^"((?:\\.|[^"])*)"/.exec(value);
  if (!match) return value;
  return match[1].replace(/\\([\\"])/g, '$1');
}

function controlReplyOk(lines) {
  const last = lines[lines.length - 1] || '';
  return /^250 /.test(last);
}

class TorControlClient {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = '';
    this.currentReply = [];
    this.pending = [];
  }

  async connect() {
    this.socket = net.createConnection({ host: this.host, port: this.port });
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk) => this.onData(chunk));
    this.socket.on('error', (error) => this.rejectPending(error));
    this.socket.on('close', () => this.rejectPending(new Error('Tor control connection closed')));
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve);
      this.socket.once('error', reject);
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      this.currentReply.push(line);
      if (/^\d{3} /.test(line)) {
        const reply = this.currentReply;
        this.currentReply = [];
        const pending = this.pending.shift();
        if (pending) pending.resolve(reply);
      }
    }
  }

  rejectPending(error) {
    while (this.pending.length) {
      this.pending.shift().reject(error);
    }
  }

  send(command) {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('Tor control socket is not connected'));
    }
    const reply = new Promise((resolve, reject) => {
      const item = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      };
      const timer = setTimeout(() => {
        const index = this.pending.indexOf(item);
        if (index !== -1) this.pending.splice(index, 1);
        reject(new Error(`Tor control command timed out: ${command.split(' ')[0]}`));
      }, 10000);
      this.pending.push(item);
    });
    this.socket.write(`${command}\r\n`);
    return reply.then((lines) => {
      if (!controlReplyOk(lines)) throw new Error(lines.join(' | '));
      return lines;
    });
  }

  close() {
    if (this.socket && !this.socket.destroyed) this.socket.end();
  }
}

async function authenticateTorControl(client) {
  const protocol = await client.send('PROTOCOLINFO 1');
  const authLine = protocol.find((line) => line.includes('AUTH')) || '';
  const methodsMatch = /METHODS=([^ ]+)/.exec(authLine);
  const methods = methodsMatch ? methodsMatch[1].split(',') : [];
  const cookieFileMatch = /COOKIEFILE=("[^"]+"|\S+)/.exec(authLine);
  const cookieFile = cookieFileMatch ? parseQuotedValue(cookieFileMatch[1]) : null;

  if (methods.includes('NULL')) {
    await client.send('AUTHENTICATE');
    return;
  }
  if (!cookieFile) throw new Error('Tor control authentication needs a cookie file, but none was advertised');

  const cookie = await fsp.readFile(cookieFile);
  if (methods.includes('COOKIE')) {
    await client.send(`AUTHENTICATE ${cookie.toString('hex')}`);
    return;
  }
  if (methods.includes('SAFECOOKIE')) {
    const clientNonce = crypto.randomBytes(32);
    const challenge = await client.send(`AUTHCHALLENGE SAFECOOKIE ${clientNonce.toString('hex')}`);
    const challengeText = challenge.join(' ');
    const serverNonce = Buffer.from((/SERVERNONCE=([A-Fa-f0-9]+)/.exec(challengeText) || [])[1] || '', 'hex');
    if (serverNonce.length !== 32) throw new Error('Tor control returned an invalid SAFECOOKIE nonce');
    const clientHash = crypto
      .createHmac('sha256', 'Tor safe cookie authentication controller-to-server hash')
      .update(Buffer.concat([cookie, clientNonce, serverNonce]))
      .digest('hex');
    await client.send(`AUTHENTICATE ${clientHash}`);
    return;
  }
  throw new Error(`Unsupported Tor control auth methods: ${methods.join(',') || 'none'}`);
}

async function publishOnionService() {
  if (TOR_ONION === '0' || TOR_ONION === 'false' || TOR_PROXY === 'direct') return null;
  const client = new TorControlClient(TOR_CONTROL_HOST, TOR_CONTROL_PORT);
  await client.connect();
  await authenticateTorControl(client);
  const reply = await client.send(`ADD_ONION NEW:ED25519-V3 Port=80,${HOST}:${PORT}`);
  const serviceLine = reply.find((line) => line.startsWith('250-ServiceID='));
  const serviceId = serviceLine ? serviceLine.slice('250-ServiceID='.length).trim() : null;
  if (!serviceId) throw new Error('Tor control did not return a ServiceID');
  onionService.url = `http://${serviceId}.onion/`;
  onionService.error = null;
  onionService.client = client;
  return onionService.url;
}

class DownloadManager {
  constructor() {
    this.tasks = new Map();
  }

  async init() {
    await fsp.mkdir(DOWNLOAD_DIR, { recursive: true });
    await this.loadCompletedHistory();
    const entries = await fsp.readdir(DOWNLOAD_DIR, { withFileTypes: true });
    let shouldSaveHistory = false;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(META_SUFFIX)) continue;
      try {
        const meta = JSON.parse(await fsp.readFile(path.join(DOWNLOAD_DIR, entry.name), 'utf8'));
        normalizeTaskPaths(meta, entry.name);
        meta.status = ['downloading', 'checking', 'retrying'].includes(meta.status) ? 'paused' : meta.status;
        meta.retryTimer = null;
        meta.retryNextAt = null;
        if (typeof meta.autoFilename !== 'boolean') meta.autoFilename = meta.filename === nameFromUrl(meta.url);
        meta.request = null;
        meta.requests = new Set();
        meta.writeStream = null;
        meta.fileHandle = null;
        meta.workers = meta.workers || (Array.isArray(meta.segments) ? meta.segments.length : 1);
        if (meta.status !== 'completed') {
          if (Array.isArray(meta.segments)) {
            try {
              await fsp.stat(meta.tempPath);
              meta.downloadedBytes = segmentDownloaded(meta);
            } catch (_) {
              meta.segments.forEach((segment) => { segment.downloaded = 0; });
              meta.downloadedBytes = 0;
            }
          } else {
            try {
              meta.downloadedBytes = (await fsp.stat(meta.tempPath)).size;
            } catch (_) {
              meta.downloadedBytes = 0;
            }
          }
        }
        this.tasks.set(meta.id, meta);
        if (meta.status === 'completed' && !KEEP_COMPLETED_META) {
          await fsp.unlink(path.join(DOWNLOAD_DIR, entry.name)).catch(() => {});
          shouldSaveHistory = true;
        }
      } catch (error) {
        console.error(`Could not load metadata ${entry.name}:`, error.message);
      }
    }
    if (shouldSaveHistory) await this.saveCompletedHistory();
  }

  async loadCompletedHistory() {
    let history;
    try {
      history = JSON.parse(await fsp.readFile(HISTORY_PATH, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn(`Could not load completed history: ${error.message}`);
      return;
    }
    const items = Array.isArray(history) ? history : history.tasks;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || item.status !== 'completed') continue;
      const task = { ...item };
      normalizeTaskPaths(task);
      try {
        const stat = await fsp.stat(task.finalPath);
        if (!stat.isFile()) continue;
        task.totalBytes = task.totalBytes || stat.size;
        task.downloadedBytes = task.totalBytes;
      } catch (_) {
        continue;
      }
      task.request = null;
      task.requests = new Set();
      task.writeStream = null;
      task.fileHandle = null;
      task.retryTimer = null;
      task.retryNextAt = null;
      task.speedBytes = 0;
      task.error = null;
      task.createdAt = task.createdAt || nowIso();
      task.updatedAt = task.updatedAt || task.createdAt;
      task.workers = task.workers || 1;
      task.id = task.id || taskId();
      this.tasks.set(task.id, task);
    }
  }

  async saveCompletedHistory() {
    const completed = [...this.tasks.values()]
      .filter((task) => task.status === 'completed')
      .map(publicTask)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    await fsp.mkdir(path.dirname(HISTORY_PATH), { recursive: true });
    await fsp.writeFile(HISTORY_PATH, JSON.stringify(completed, null, 2));
  }

  list() {
    return [...this.tasks.values()].map(publicTask).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id) {
    return this.tasks.get(id);
  }

  async create(rawUrl, preferredName, options = {}) {
    const url = this.validateUrl(rawUrl);
    const autoFilename = !preferredName;
    const filename = await uniqueName(DOWNLOAD_DIR, preferredName || nameFromUrl(url));
    const finalPath = path.join(DOWNLOAD_DIR, filename);
    const cookie = typeof options.cookie === 'string' ? options.cookie.trim() : '';
    const referer = typeof options.referer === 'string' ? options.referer.trim() : '';
    const task = {
      id: taskId(),
      url,
      filename,
      autoFilename,
      cookie: cookie || null,
      referer: referer || null,
      status: 'paused',
      totalBytes: null,
      downloadedBytes: 0,
      speedBytes: 0,
      supportsRanges: null,
      segments: null,
      workers: 1,
      error: null,
      retryCount: 0,
      retryNextAt: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      tempPath: `${finalPath}${PART_SUFFIX}`,
      finalPath,
      metaPath: `${finalPath}${META_SUFFIX}`,
      request: null,
      requests: new Set(),
      writeStream: null
    };
    this.tasks.set(task.id, task);
    await this.save(task);
    return publicTask(task);
  }

  validateUrl(rawUrl) {
    let url;
    try {
      url = new URL(String(rawUrl || '').trim());
    } catch (_) {
      throw new Error('Please enter a valid URL');
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('Only http:// and https:// URLs are supported, including .onion URLs');
    }
    return url.toString();
  }

  async save(task) {
    task.updatedAt = nowIso();
    const data = JSON.stringify(persistedTask(task), null, 2);
    await fsp.mkdir(path.dirname(task.metaPath), { recursive: true });
    await fsp.writeFile(task.metaPath, data);
  }

  async remove(id) {
    const task = this.get(id);
    if (!task) throw new Error('Task not found');
    await this.pause(id);
    this.tasks.delete(id);
    await Promise.allSettled([
      fsp.unlink(task.metaPath),
      fsp.unlink(task.tempPath)
    ]);
    await this.saveCompletedHistory();
    return true;
  }

  async reveal(id) {
    const task = this.get(id);
    if (!task) throw new Error('Task not found');
    const preferredPath = task.status === 'completed' ? task.finalPath : task.tempPath;
    const fallbackPath = task.status === 'completed' ? task.tempPath : task.finalPath;
    let revealArgs;
    let targetPath = preferredPath;
    try {
      await fsp.stat(targetPath);
      revealArgs = ['-R', targetPath];
    } catch (_) {
      targetPath = fallbackPath;
      try {
        await fsp.stat(targetPath);
        revealArgs = ['-R', targetPath];
      } catch (_) {
        revealArgs = [DOWNLOAD_DIR];
      }
    }
    await new Promise((resolve, reject) => {
      execFile('/usr/bin/open', revealArgs, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    return true;
  }

  async update(id, changes = {}) {
    const task = this.get(id);
    if (!task) throw new Error('Task not found');
    if (task.status === 'downloading' || task.status === 'checking' || task.status === 'retrying') {
      await this.pause(id);
    }
    if (changes.url !== undefined && String(changes.url).trim()) {
      task.url = this.validateUrl(changes.url);
      if (task.autoFilename && task.downloadedBytes === 0) {
        task.filename = sanitizeFileName(task.filename || nameFromUrl(task.url));
      }
    }
    if (changes.cookie !== undefined) {
      const cookie = String(changes.cookie || '').trim();
      task.cookie = cookie || null;
    }
    if (changes.referer !== undefined) {
      const referer = String(changes.referer || '').trim();
      task.referer = referer || null;
    }
    task.error = null;
    task.status = task.status === 'error' ? 'paused' : task.status;
    await this.save(task);
    return publicTask(task);
  }

  async pause(id) {
    const task = this.get(id);
    if (!task) throw new Error('Task not found');
    if (task.retryTimer) {
      clearTimeout(task.retryTimer);
      task.retryTimer = null;
    }
    if (task.status !== 'downloading' && task.status !== 'checking' && task.status !== 'retrying') return publicTask(task);
    task.status = 'paused';
    task.speedBytes = 0;
    task.retryNextAt = null;
    if (task.request) task.request.destroy(new Error('paused'));
    if (task.requests) {
      for (const request of task.requests) request.destroy(new Error('paused'));
      task.requests.clear();
    }
    if (task.writeStream) task.writeStream.destroy();
    if (task.fileHandle) {
      await task.fileHandle.close().catch(() => {});
      task.fileHandle = null;
    }
    await this.refreshDownloaded(task);
    await this.save(task);
    return publicTask(task);
  }

  async start(id, options = {}) {
    const task = this.get(id);
    if (!task) throw new Error('Task not found');
    if (task.status === 'downloading' || task.status === 'checking') return publicTask(task);
    if (task.status === 'completed') return publicTask(task);
    if (task.retryTimer) {
      clearTimeout(task.retryTimer);
      task.retryTimer = null;
    }

    task.status = 'checking';
    task.error = null;
    task.speedBytes = 0;
    task.retryNextAt = null;
    if (!options.isRetry) task.retryCount = 0;
    await this.save(task);

    this.download(task).catch(async (error) => {
      if (task.status === 'paused') return;
      if (this.scheduleRetry(task, error)) return;
      task.status = 'error';
      task.error = error.message || String(error);
      task.speedBytes = 0;
      task.request = null;
      task.requests = new Set();
      task.writeStream = null;
      task.fileHandle = null;
      await this.refreshDownloaded(task).catch(() => {});
      await this.save(task).catch(() => {});
      console.error(`Task ${task.id} failed:`, task.error);
      this.notifyTask(task, 'Download failed', task.error);
    });

    return publicTask(task);
  }

  scheduleRetry(task, error) {
    if (AUTO_RETRY_MAX <= 0 || !isTransientDownloadError(error)) return false;
    const nextRetry = (task.retryCount || 0) + 1;
    if (nextRetry > AUTO_RETRY_MAX) return false;

    const delay = retryDelayMs(nextRetry);
    task.retryCount = nextRetry;
    task.retryNextAt = new Date(Date.now() + delay).toISOString();
    task.status = 'retrying';
    task.error = `${error.message || String(error)}; retrying automatically in ${Math.round(delay / 1000)} seconds (${nextRetry}/${AUTO_RETRY_MAX})`;
    task.speedBytes = 0;
    task.request = null;
    task.requests = new Set();
    task.writeStream = null;
    task.fileHandle = null;
    this.refreshDownloaded(task).catch(() => {});
    this.save(task).catch(() => {});
    console.warn(`Task ${task.id} transient failure, retry ${nextRetry}/${AUTO_RETRY_MAX} in ${delay}ms:`, error.message || String(error));

    task.retryTimer = setTimeout(() => {
      task.retryTimer = null;
      if (task.status !== 'retrying') return;
      this.start(task.id, { isRetry: true }).catch((startError) => {
        console.error(`Task ${task.id} retry start failed:`, startError.message || String(startError));
      });
    }, delay);
    if (task.retryTimer.unref) task.retryTimer.unref();
    return true;
  }

  async refreshDownloaded(task) {
    if (Array.isArray(task.segments)) {
      task.downloadedBytes = segmentDownloaded(task);
      return;
    }
    try {
      const stat = await fsp.stat(task.tempPath);
      task.downloadedBytes = stat.size;
    } catch (_) {
      if (task.status !== 'completed') task.downloadedBytes = 0;
    }
  }

  notifyTask(task, event, detail = '') {
    if (!iMessageEnabled()) return;
    const percent = taskPercent(task);
    const progress = percent === null
      ? formatBytes(task.downloadedBytes)
      : `${percent.toFixed(percent >= 10 ? 0 : 1)}% (${formatBytes(task.downloadedBytes)} / ${formatBytes(task.totalBytes)})`;
    const lines = [
      'Tor Download Manager',
      `${event}: ${task.filename}`,
      `Progress: ${progress}`
    ];
    if (task.speedBytes) lines.push(`Speed: ${formatBytes(task.speedBytes)}/s`);
    if (detail) lines.push(detail);
    sendIMessage(lines.join('\n'));
  }

  maybeNotifyProgress(task) {
    if (!iMessageEnabled() || task.status !== 'downloading') return;
    const now = Date.now();
    const lastAt = task._lastNotifyAt || 0;
    if (now - lastAt < IMESSAGE_NOTIFY_INTERVAL_MS) return;
    const percent = taskPercent(task);
    if (percent !== null) {
      const lastPercent = task._lastNotifyPercent ?? -IMESSAGE_NOTIFY_PERCENT_STEP;
      if (percent - lastPercent < IMESSAGE_NOTIFY_PERCENT_STEP && percent < 100) return;
      task._lastNotifyPercent = percent;
    }
    task._lastNotifyAt = now;
    this.notifyTask(task, 'Download progress');
  }

  async download(task) {
    await fsp.mkdir(path.dirname(task.tempPath), { recursive: true });
    await this.refreshDownloaded(task);

    if (!task.totalBytes || task.supportsRanges === null) {
      await this.inspectRemote(task).catch((error) => {
        console.warn(`Remote inspection failed for ${task.url}: ${error.message}`);
      });
    }
    if (runtimeSettings.maxWorkers > 1 && task.totalBytes && task.supportsRanges !== true) {
      await this.probeRanges(task).catch((error) => {
        console.warn(`Range probe failed for ${task.url}: ${error.message}`);
      });
    }
    if (this.canUseSegmentedDownload(task)) {
      await this.downloadSegmented(task);
      return;
    }

    const offset = task.downloadedBytes || 0;
    const headers = remoteHeaders(task);
    if (offset > 0) headers.Range = `bytes=${offset}-`;

    const response = await this.request(task.url, 'GET', headers, 0, (req) => {
      task.request = req;
    });
    task.request = response.request;

    if (offset > 0 && response.statusCode !== 206) {
      const summary = responseSummary(response);
      response.resume();
      throw new Error(`Remote did not accept Range resume (${summary}). The .part file was kept and cannot be appended safely. The link may be expired, a Cookie may be required, or the server returned a login/error page.`);
    }
    if (offset === 0 && ![200, 206].includes(response.statusCode)) {
      response.resume();
      throw new Error(`Download failed: HTTP ${response.statusCode}`);
    }

    if (response.statusCode === 206) {
      task.supportsRanges = true;
      const total = parseTotalFromContentRange(response.headers['content-range']);
      if (total) task.totalBytes = total;
    } else if (response.headers['content-length']) {
      task.totalBytes = Number(response.headers['content-length']);
    }

    if (offset === 0) await this.applyRemoteFilename(task, response.headers);

    task.status = 'downloading';
    task.error = null;
    await this.save(task);
    this.notifyTask(task, 'Download started');

    await new Promise((resolve, reject) => {
      const writeStream = fs.createWriteStream(task.tempPath, { flags: offset > 0 ? 'a' : 'w' });
      task.writeStream = writeStream;
      let lastTick = Date.now();
      let lastBytes = task.downloadedBytes;
      let lastSave = Date.now();
      let settled = false;

      const finish = (error) => {
        if (settled) return;
        settled = true;
        task.request = null;
        task.writeStream = null;
        if (error) reject(error);
        else resolve();
      };

      response.on('data', (chunk) => {
        task.downloadedBytes += chunk.length;
        const now = Date.now();
        if (now - lastTick >= 1000) {
          task.speedBytes = Math.round((task.downloadedBytes - lastBytes) * 1000 / (now - lastTick));
          lastTick = now;
          lastBytes = task.downloadedBytes;
        }
        if (now - lastSave >= 3000) {
          lastSave = now;
          this.save(task).catch(() => {});
        }
        this.maybeNotifyProgress(task);
      });

      response.on('error', (error) => finish(task.status === 'paused' ? null : error));
      writeStream.on('error', (error) => finish(task.status === 'paused' ? null : error));
      writeStream.on('finish', () => finish());
      response.pipe(writeStream);
    });

    await this.refreshDownloaded(task);
    task.speedBytes = 0;
    if (task.status === 'paused') {
      await this.save(task);
      return;
    }

    if (task.totalBytes && task.downloadedBytes !== task.totalBytes) {
      task.status = 'error';
      task.error = `Connection ended early: downloaded ${task.downloadedBytes} / ${task.totalBytes} bytes`;
      await this.save(task);
      return;
    }

    await fsp.rename(task.tempPath, task.finalPath);
    await this.finishCompleted(task);
  }

  canUseSegmentedDownload(task) {
    return runtimeSettings.maxWorkers > 1 &&
      task.totalBytes > 0 &&
      task.supportsRanges === true;
  }

  createSegments(totalBytes) {
    const workers = Math.max(1, Math.min(runtimeSettings.maxWorkers, Math.ceil(totalBytes / runtimeSettings.minSegmentSize)));
    const size = Math.ceil(totalBytes / workers);
    const segments = [];
    for (let index = 0; index < workers; index += 1) {
      const start = index * size;
      const end = Math.min(totalBytes - 1, start + size - 1);
      if (start > end) break;
      segments.push({ index, start, end, downloaded: 0 });
    }
    return segments;
  }

  applyExistingPrefixToSegments(segments, downloadedBytes) {
    let remaining = Math.max(0, downloadedBytes || 0);
    for (const segment of segments) {
      const segmentSize = segment.end - segment.start + 1;
      segment.downloaded = Math.min(segmentSize, remaining);
      remaining -= segment.downloaded;
    }
  }

  async downloadSegmented(task) {
    const fresh = !Array.isArray(task.segments);
    const existingPrefixBytes = fresh ? task.downloadedBytes || 0 : 0;
    if (fresh) {
      task.segments = this.createSegments(task.totalBytes);
      this.applyExistingPrefixToSegments(task.segments, existingPrefixBytes);
    }
    task.workers = task.segments.length;
    task.downloadedBytes = segmentDownloaded(task);
    task.status = 'downloading';
    task.error = null;
    task.requests = new Set();
    await this.save(task);
    this.notifyTask(task, 'Segmented download started', `${task.segments.length} segments, max ${runtimeSettings.maxWorkers} workers`);

    const fileHandle = await fsp.open(task.tempPath, 'r+').catch(async (error) => {
      if (error.code === 'ENOENT') {
        task.segments.forEach((segment) => { segment.downloaded = 0; });
        task.downloadedBytes = 0;
        return fsp.open(task.tempPath, 'w+');
      }
      throw error;
    });
    task.fileHandle = fileHandle;
    if (fresh || existingPrefixBytes === 0) await fileHandle.truncate(task.totalBytes);

    const saveTimer = setInterval(() => this.save(task).catch(() => {}), 3000);
    const speedTimer = setInterval(() => {
      const now = Date.now();
      const bytesNow = segmentDownloaded(task);
      const elapsed = now - (task._lastSpeedAt || now);
      task.speedBytes = elapsed > 0 ? Math.round((bytesNow - (task._lastSpeedBytes || bytesNow)) * 1000 / elapsed) : 0;
      task._lastSpeedAt = now;
      task._lastSpeedBytes = bytesNow;
      task.downloadedBytes = bytesNow;
      this.maybeNotifyProgress(task);
    }, 1000);

    try {
      await Promise.all(task.segments.map((segment) => this.downloadSegment(task, segment, fileHandle)));
    } catch (error) {
      if (task.status !== 'paused') {
        for (const request of task.requests) request.destroy(error);
      }
      throw error;
    } finally {
      clearInterval(saveTimer);
      clearInterval(speedTimer);
      await fileHandle.close().catch(() => {});
      task.fileHandle = null;
      task.requests.clear();
      delete task._lastSpeedAt;
      delete task._lastSpeedBytes;
    }

    task.downloadedBytes = segmentDownloaded(task);
    task.speedBytes = 0;
    if (task.status === 'paused') {
      await this.save(task);
      return;
    }
    if (task.downloadedBytes !== task.totalBytes) {
      task.status = 'error';
      task.error = `Segmented download incomplete: downloaded ${task.downloadedBytes} / ${task.totalBytes} bytes`;
      await this.save(task);
      return;
    }
    await fsp.rename(task.tempPath, task.finalPath);
    await this.finishCompleted(task);
  }

  async downloadSegment(task, segment, fileHandle) {
    if (segment.downloaded >= segment.end - segment.start + 1) return;
    const rangeStart = segment.start + segment.downloaded;
    const headers = remoteHeaders(task, {
      'Range': `bytes=${rangeStart}-${segment.end}`
    });
    const response = await this.request(task.url, 'GET', headers, 0, (req) => {
      if (!task.requests) task.requests = new Set();
      task.requests.add(req);
      req.once('close', () => task.requests.delete(req));
      req.once('error', () => task.requests.delete(req));
    });
    if (response.statusCode !== 206) {
      const summary = responseSummary(response);
      response.resume();
      throw new Error(`Remote rejected segmented Range request (${summary})`);
    }

    let position = rangeStart;
    for await (const chunk of response) {
      if (task.status === 'paused') throw new Error('paused');
      await fileHandle.write(chunk, 0, chunk.length, position);
      position += chunk.length;
      segment.downloaded += chunk.length;
      task.downloadedBytes = segmentDownloaded(task);
    }
  }


  async finishCompleted(task) {
    task.status = 'completed';
    task.downloadedBytes = task.totalBytes || task.downloadedBytes;
    this.notifyTask(task, 'Download completed');
    if (KEEP_COMPLETED_META) {
      await this.save(task);
    } else {
      task.updatedAt = nowIso();
      await fsp.unlink(task.metaPath).catch(() => {});
    }
    await this.saveCompletedHistory();
  }

  async inspectRemote(task) {
    const head = await this.request(task.url, 'HEAD', remoteHeaders(task), 0, (req) => {
      task.request = req;
    });
    head.resume();
    if (head.statusCode >= 400) throw new Error(`HEAD HTTP ${head.statusCode}`);
    if (head.headers['content-length']) task.totalBytes = Number(head.headers['content-length']);
    if (String(head.headers['accept-ranges'] || '').toLowerCase().includes('bytes')) task.supportsRanges = true;
    if (task.downloadedBytes === 0) await this.applyRemoteFilename(task, head.headers);
    await this.save(task);
  }

  async applyRemoteFilename(task, headers) {
    if (!task.autoFilename || task.downloadedBytes > 0) return;
    const nextName = filenameFromHeaders(headers, task.filename || nameFromUrl(task.url));
    if (!nextName || nextName === task.filename) return;
    await this.renameTaskFiles(task, nextName);
  }

  async probeRanges(task) {
    const response = await this.request(task.url, 'GET', remoteHeaders(task, {
      'Range': 'bytes=0-0'
    }));
    response.resume();
    if (response.statusCode !== 206) {
      task.supportsRanges = false;
      await this.save(task);
      return;
    }
    task.supportsRanges = true;
    const total = parseTotalFromContentRange(response.headers['content-range']);
    if (total) task.totalBytes = total;
    await this.save(task);
  }

  async renameTaskFiles(task, nextName) {
    const safeNext = sanitizeFileName(nextName);
    if (!safeNext || safeNext === task.filename) return;
    const filename = await uniqueName(DOWNLOAD_DIR, safeNext);
    const finalPath = path.join(DOWNLOAD_DIR, filename);
    const oldMetaPath = task.metaPath;
    task.filename = filename;
    task.tempPath = `${finalPath}${PART_SUFFIX}`;
    task.finalPath = finalPath;
    task.metaPath = `${finalPath}${META_SUFFIX}`;
    await Promise.allSettled([fsp.unlink(oldMetaPath)]);
  }

  request(rawUrl, method, headers = {}, redirects = 0, onRequest = null) {
    return new Promise((resolve, reject) => {
      if (redirects > MAX_REDIRECTS) return reject(new Error('Too many redirects'));
      const url = new URL(rawUrl);
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request(url, {
        method,
        headers,
        agent,
        timeout: REQUEST_TIMEOUT_MS
      }, (res) => {
        const location = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && location) {
          res.resume();
          const nextUrl = new URL(location, url).toString();
          const nextMethod = res.statusCode === 303 ? 'GET' : method;
          this.request(nextUrl, nextMethod, headers, redirects + 1, onRequest).then(resolve, reject);
          return;
        }
        res.request = req;
        resolve(res);
      });
      if (onRequest) onRequest(req);
      req.on('timeout', () => req.destroy(new Error(`Connection timed out (${Math.round(REQUEST_TIMEOUT_MS / 1000)} seconds without response)`)));
      req.on('error', reject);
      req.end();
    });
  }
}

const manager = new DownloadManager();

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (_) {
    throw new Error('Invalid JSON');
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendError(res, status, error) {
  sendJson(res, status, { error: error.message || String(error) });
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requested = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  const filePath = path.resolve(PUBLIC_DIR, `.${requested}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error('not file');
    res.writeHead(200, {
      'Content-Type': contentType(filePath),
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (_) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (req.method === 'GET' && url.pathname === '/api/config') {
      sendJson(res, 200, {
        host: HOST,
        port: PORT,
        torProxy: TOR_PROXY,
        socksTimeoutMs: SOCKS_TIMEOUT_MS,
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        autoRetryMax: AUTO_RETRY_MAX,
        autoRetryBaseMs: AUTO_RETRY_BASE_MS,
        autoRetryMaxDelayMs: AUTO_RETRY_MAX_DELAY_MS,
        maxWorkers: runtimeSettings.maxWorkers,
        minSegmentSize: runtimeSettings.minSegmentSize,
        iMessageEnabled: iMessageEnabled(),
        downloadDir: DOWNLOAD_DIR,
        onionUrl: onionService.url,
        onionError: onionService.error,
        torControl: `${TOR_CONTROL_HOST}:${TOR_CONTROL_PORT}`
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/settings') {
      sendJson(res, 200, {
        maxWorkers: runtimeSettings.maxWorkers,
        minSegmentMb: Math.round(runtimeSettings.minSegmentSize / 1024 / 1024),
        torProxy: TOR_PROXY,
        socksTimeoutMs: SOCKS_TIMEOUT_MS,
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        autoRetryMax: AUTO_RETRY_MAX,
        autoRetryBaseMs: AUTO_RETRY_BASE_MS,
        autoRetryMaxDelayMs: AUTO_RETRY_MAX_DELAY_MS,
        iMessageEnabled: iMessageEnabled(),
        onionUrl: onionService.url,
        onionError: onionService.error,
        downloadDir: DOWNLOAD_DIR
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readJson(req);
      const maxWorkers = Number(body.maxWorkers);
      const minSegmentMb = Number(body.minSegmentMb);
      if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) {
        throw new Error('Max workers must be an integer from 1 to 16');
      }
      if (!Number.isInteger(minSegmentMb) || minSegmentMb < 1 || minSegmentMb > 1024) {
        throw new Error('Segment size must be an integer from 1 to 1024 MB');
      }
      runtimeSettings.maxWorkers = maxWorkers;
      runtimeSettings.minSegmentSize = minSegmentMb * 1024 * 1024;
      sendJson(res, 200, {
        maxWorkers: runtimeSettings.maxWorkers,
        minSegmentMb,
        ok: true
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/tasks') {
      sendJson(res, 200, { tasks: manager.list() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/tasks') {
      const body = await readJson(req);
      const task = await manager.create(body.url, body.filename, {
        cookie: body.cookie,
        referer: body.referer
      });
      sendJson(res, 201, { task });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'tasks' && parts[2]) {
      const id = parts[2];
      if (req.method === 'PATCH' && !parts[3]) {
        sendJson(res, 200, { task: await manager.update(id, await readJson(req)) });
        return;
      }
      if (req.method === 'POST' && parts[3] === 'start') {
        sendJson(res, 200, { task: await manager.start(id) });
        return;
      }
      if (req.method === 'POST' && parts[3] === 'pause') {
        sendJson(res, 200, { task: await manager.pause(id) });
        return;
      }
      if (req.method === 'POST' && parts[3] === 'reveal') {
        await manager.reveal(id);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === 'DELETE' && !parts[3]) {
        await manager.remove(id);
        sendJson(res, 200, { ok: true });
        return;
      }
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    sendError(res, 400, error);
  }
}

async function main() {
  await manager.init();
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/')) {
      handleApi(req, res);
    } else {
      serveStatic(req, res);
    }
  });
  await new Promise((resolve) => {
    server.listen(PORT, HOST, resolve);
  });
  console.log(`Local fallback: http://${HOST}:${PORT}`);
  console.log(`Download dir: ${DOWNLOAD_DIR}`);
  console.log(`Tor SOCKS proxy: ${TOR_PROXY}`);
  console.log(`Timeouts: SOCKS ${Math.round(SOCKS_TIMEOUT_MS / 1000)}s, request ${Math.round(REQUEST_TIMEOUT_MS / 1000)}s`);
  console.log(`Auto retry: ${AUTO_RETRY_MAX} attempts, base ${Math.round(AUTO_RETRY_BASE_MS / 1000)}s, max ${Math.round(AUTO_RETRY_MAX_DELAY_MS / 1000)}s`);
  console.log(`iMessage notifications: ${iMessageEnabled() ? `enabled for ${IMESSAGE_TO}` : 'disabled'}`);

  try {
    const url = await publishOnionService();
    if (url) {
      console.log(`Open this in Tor Browser: ${url}`);
    } else {
      console.log('Onion service disabled; use the local fallback URL in a normal browser.');
    }
  } catch (error) {
    onionService.error = error.message || String(error);
    console.warn(`Could not create Tor Browser onion URL via ${TOR_CONTROL_HOST}:${TOR_CONTROL_PORT}: ${onionService.error}`);
    console.warn('Start Tor Browser first, or set TOR_CONTROL_PORT if your Tor control port is different.');
  }

  const shutdown = () => {
    if (onionService.client) onionService.client.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
