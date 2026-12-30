'use strict';
/* RC Armazenamento para Windows
 * Programa local: unifica contas de armazenamento, envia direto do PC
 * para cada plataforma (sem servidor no meio) e monta uma unidade no
 * Explorador de Arquivos via WebDAV local (net use), com barra de espaço.
 * Uso pessoal. Credenciais ficam cifradas neste PC (DPAPI no Windows).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const zlib = require('zlib');

const VERSION = '3.0.3';
// Porta preferida. Se estiver ocupada (versão antiga ainda aberta, por
// exemplo), o motor sobe na próxima livre e PORT passa a ser a real —
// nunca derruba o programa com EADDRINUSE.
let PORT = Number(process.env.RCARM_PORT || 7788);
const GB = 1024 ** 3;
const FOLDER_NAME = 'RC Armazenamento';
const IS_WIN = process.platform === 'win32';

const DATA_DIR = process.env.RCARM_DATA_DIR || (IS_WIN
  ? path.join(process.env.APPDATA || os.homedir(), 'RCArmazenamento')
  : path.join(os.homedir(), '.rc-armazenamento'));
const CONFIG_FILE = path.join(DATA_DIR, 'config.enc');
const KEY_FILE = path.join(DATA_DIR, 'chave.protegida');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const PENDING_DIR = path.join(DATA_DIR, 'pendentes');
const LOG_FILE = path.join(DATA_DIR, 'registro.log');
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(PENDING_DIR, { recursive: true });

// ---------- registro local (pra ele mandar print útil se falhar) ----------
function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
}
function logTail(n = 80) {
  try {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n');
    return lines.slice(-n).join('\n');
  } catch { return ''; }
}

// ---------- chave local: DPAPI no Windows, arquivo 0600 fora dele ----------
function dpapi(mode, base64) {
  // ProtectedData (CurrentUser): só o usuário logado neste PC decifra.
  const script = [
    'Add-Type -AssemblyName System.Security',
    `$b=[Convert]::FromBase64String('${base64}')`,
    mode === 'protect'
      ? '$o=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)'
      : '$o=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($o)'
  ].join(';');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 20000 }, (err, stdout) => {
        if (err) return reject(err);
        resolve(String(stdout).trim());
      });
  });
}
let masterKey = null;
async function loadKey() {
  if (fs.existsSync(KEY_FILE)) {
    const stored = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (IS_WIN && stored.startsWith('dpapi:')) {
      masterKey = Buffer.from(await dpapi('unprotect', stored.slice(6)), 'base64');
      return;
    }
    if (!IS_WIN && stored.startsWith('dev:')) { masterKey = Buffer.from(stored.slice(4), 'base64'); return; }
    throw new Error('Arquivo de chave em formato inesperado.');
  }
  masterKey = crypto.randomBytes(32);
  if (IS_WIN) {
    const prot = await dpapi('protect', masterKey.toString('base64'));
    fs.writeFileSync(KEY_FILE, 'dpapi:' + prot, { mode: 0o600 });
  } else {
    // Fora do Windows (teste): sem DPAPI. No PC do Rafael é sempre DPAPI.
    fs.writeFileSync(KEY_FILE, 'dev:' + masterKey.toString('base64'), { mode: 0o600 });
  }
}
function encryptJSON(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function decryptJSON(enc) {
  const d = crypto.createDecipheriv('aes-256-gcm', masterKey, Buffer.from(enc.iv, 'base64'));
  d.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]).toString('utf8'));
}

// ---------- estado (contas, índice de arquivos, ajustes) ----------
let state = null;
function defaultState() {
  return {
    accounts: [], // {id, provider, label, creds:{...}}
    files: [],    // {id, path, size, mtime, parts:[{accountId, remoteId, size}]}
    folders: [],  // caminhos virtuais "/Pasta"
    settings: { letter: 'R', token: crypto.randomBytes(18).toString('hex'), uploadConcurrency: 1, updateRepo: 'Rafael2Ca/rc-armazenamento-app' }
  };
}
function saveState() {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(encryptJSON(state)), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}
function loadState() {
  if (fs.existsSync(CONFIG_FILE)) {
    state = decryptJSON(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
    state.settings = state.settings || {};
    if (!state.settings.token) state.settings.token = crypto.randomBytes(18).toString('hex');
    if (!state.settings.letter) state.settings.letter = 'R';
    state.settings.uploadConcurrency = Math.min(10, Math.max(1, Math.floor(Number(state.settings.uploadConcurrency) || 1)));
    if (!state.settings.updateRepo) state.settings.updateRepo = 'Rafael2Ca/rc-armazenamento-app';
  } else {
    state = defaultState();
    saveState();
  }
}
const uid = () => crypto.randomBytes(9).toString('hex');
const accountById = id => state.accounts.find(a => a.id === id);
const indexUsage = accountId => state.files.reduce((s, f) =>
  s + f.parts.filter(p => p.accountId === accountId).reduce((a, p) => a + p.size, 0), 0);

// ---------- atualização automática via GitHub Releases ----------
// Igual ao RC Monitor: consulta a release mais recente, compara a versão,
// avisa na tela e oferece atualizar. O repositório é configurável; o padrão
// é Rafael2Ca/rc-armazenamento-app. Basta criar esse repo (público) e
// publicar uma release com o asset RC-Armazenamento.exe para funcionar.
// Repo privado exigiria token: se um dia for o caso, definir a variável de
// ambiente RCARM_GITHUB_TOKEN no PC (nunca fica salva no programa).
const DEFAULT_UPDATE_REPO = 'Rafael2Ca/rc-armazenamento-app';
let updateStatus = { checkedAt: null, available: false, currentVersion: VERSION, repo: DEFAULT_UPDATE_REPO };
let updateCheckRunning = null;
function updateRepo() {
  return String(process.env.RCARM_UPDATE_REPO || state?.settings?.updateRepo || DEFAULT_UPDATE_REPO).trim();
}
function validUpdateRepo(repo) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || '').trim());
}
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v || '').trim());
  if (!m) return null;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
}
function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}
function pickUpdateAsset(assets) {
  const list = Array.isArray(assets) ? assets : [];
  return list.find(a => /^RC-Armazenamento\.exe$/i.test(a.name || ''))
    || list.find(a => /\.exe$/i.test(a.name || ''))
    || list.find(a => /\.zip$/i.test(a.name || ''))
    || null;
}
async function checkForUpdate(opts = {}) {
  const repo = String(opts.repo || updateRepo()).trim();
  const apiBase = String(opts.apiBase || process.env.RCARM_UPDATE_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const currentVersion = String(opts.currentVersion || VERSION);
  if (!validUpdateRepo(repo)) throw new Error('Repositório de atualização inválido. Usa o formato dono/repo.');
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': `RC-Armazenamento/${currentVersion}` };
  if (process.env.RCARM_GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.RCARM_GITHUB_TOKEN}`;
  let r;
  try {
    r = await fetch(`${apiBase}/repos/${repo}/releases/latest`, { headers });
  } catch (e) {
    throw new Error('Não consegui consultar atualizações no GitHub (rede).');
  }
  if (r.status === 404) {
    return { checkedAt: new Date().toISOString(), available: false, currentVersion, repo,
      error: 'Ainda não há release publicada nesse repositório.' };
  }
  if (!r.ok) throw new Error(`GitHub recusou a consulta de atualização (${r.status}).`);
  const rel = await r.json();
  const latestVersion = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
  const asset = pickUpdateAsset(rel.assets);
  const available = !!latestVersion && compareVersions(latestVersion, currentVersion) > 0;
  return {
    checkedAt: new Date().toISOString(), available, currentVersion, latestVersion, repo,
    releaseName: rel.name || rel.tag_name || '', releaseUrl: rel.html_url || `https://github.com/${repo}/releases`,
    publishedAt: rel.published_at || null,
    notes: String(rel.body || '').slice(0, 2000),
    asset: asset ? {
      name: asset.name, size: asset.size || 0,
      url: asset.browser_download_url || asset.url || '',
      digest: asset.digest || null
    } : null,
    canAutoApply: available && !!asset && /\.exe$/i.test(asset.name || '')
  };
}
async function refreshUpdateStatus() {
  if (updateCheckRunning) return updateCheckRunning;
  updateCheckRunning = (async () => {
    try {
      updateStatus = await checkForUpdate();
      if (updateStatus.available) logLine(`Atualização disponível: ${updateStatus.latestVersion} (atual ${VERSION}).`);
    } catch (e) {
      updateStatus = { checkedAt: new Date().toISOString(), available: false, currentVersion: VERSION, repo: updateRepo(), error: e.message };
    } finally { updateCheckRunning = null; }
    return updateStatus;
  })();
  return updateCheckRunning;
}
async function downloadUpdate(status, opts = {}) {
  const asset = status?.asset;
  if (!status?.available || !asset?.url) throw new Error('Nenhuma atualização baixável foi encontrada.');
  if (!/\.exe$/i.test(asset.name || '')) throw new Error('A release não tem um .exe pra atualizar sozinho. Baixa o arquivo pela página da release.');
  const dir = opts.dir || path.join(DATA_DIR, 'atualizacao');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `RC-Armazenamento-${status.latestVersion}.exe`);
  const tmp = dest + '.baixando';
  const headers = { 'User-Agent': `RC-Armazenamento/${VERSION}` };
  if (process.env.RCARM_GITHUB_TOKEN && /api\.github\.com/.test(asset.url)) {
    headers.Authorization = `Bearer ${process.env.RCARM_GITHUB_TOKEN}`;
    headers.Accept = 'application/octet-stream';
  }
  const r = await fetch(asset.url, { headers, redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error(`Download da atualização recusou (${r.status}).`);
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(tmp));
  const st = fs.statSync(tmp);
  if (asset.size && st.size !== asset.size) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error(`Atualização baixou incompleta (${st.size} de ${asset.size} bytes). Tenta de novo.`);
  }
  const head = Buffer.alloc(2);
  const fd = fs.openSync(tmp, 'r'); fs.readSync(fd, head, 0, 2, 0); fs.closeSync(fd);
  if (head.toString() !== 'MZ') {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error('O arquivo baixado não é um executável Windows válido.');
  }
  if (asset.digest && /^sha256:/i.test(asset.digest)) {
    const got = await hashSlice(tmp, 0, st.size);
    if (got.toLowerCase() !== asset.digest.slice(7).toLowerCase()) {
      try { fs.unlinkSync(tmp); } catch {}
      throw new Error('A atualização baixada não bateu com o SHA-256 da release. Não vou instalar.');
    }
  }
  fs.renameSync(tmp, dest);
  return { path: dest, size: st.size, version: status.latestVersion };
}
async function applyUpdate(status) {
  const downloaded = await downloadUpdate(status);
  if (!IS_WIN) return { ...downloaded, applied: false, message: 'Atualização baixada. A troca automática só roda no Windows.' };
  // exe portátil (Electron): o arquivo de verdade é o PORTABLE_EXECUTABLE_FILE,
  // process.execPath aponta pra cópia temporária extraída.
  const target = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  if (/node\.exe$/i.test(target)) {
    return { ...downloaded, applied: false, message: 'Atualização baixada. Fecha o programa e troca o .exe pelo arquivo baixado.' };
  }
  const script = path.join(DATA_DIR, 'atualizacao', 'atualizar.bat');
  const q = v => '"' + String(v).replace(/"/g, '') + '"';
  fs.writeFileSync(script, [
    '@echo off',
    'timeout /t 2 /nobreak >nul',
    `copy /Y ${q(downloaded.path)} ${q(target)} >nul`,
    `start "" ${q(target)}`,
    ''
  ].join('\r\n'));
  logLine(`Atualizando para ${downloaded.version}: o programa vai fechar e reabrir sozinho.`);
  spawn('cmd.exe', ['/c', script], { detached: true, windowsHide: true }).unref();
  setTimeout(async () => { try { await unmountDrive(); } catch {} process.exit(0); }, 600);
  return { ...downloaded, applied: true, message: 'Atualização baixada. O programa vai fechar e reabrir na versão nova.' };
}

// ---------- utilidades de rede/arquivo ----------
async function fetchOk(url, opts, what) {
  const r = await fetch(url, opts);
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw new Error(`${what} recusou (${r.status})${txt ? ': ' + txt.slice(0, 160) : ''}`);
  }
  return r;
}
function fileSliceStream(file, start, size) {
  return fs.createReadStream(file, { start, end: start + size - 1 });
}
async function hashSlice(file, start, size) {
  const h = crypto.createHash('sha256');
  if (size > 0) for await (const chunk of fileSliceStream(file, start, size)) h.update(chunk);
  return h.digest('hex');
}
const PRESET_LIMIT = { google: 15 * GB, blomp: 40 * GB, drime: 20 * GB, koofr: 10 * GB, infinicloud: 20 * GB, webdav: 10 * GB };
// Conta ilimitada (Telegram): limit/free = null + unlimited:true. Nunca
// inventar um teto (era 1 TB) — a interface mostra "ilimitado" e os
// cálculos tratam o espaço livre como infinito.
const isUnlimited = q => !!(q && q.unlimited);
const freeOf = q => isUnlimited(q) ? Infinity : Math.max(0, Number(q?.free) || 0);
const PROVIDER_NAME = { google: 'Google Drive', blomp: 'Blomp', drime: 'Drime', koofr: 'Koofr', infinicloud: 'InfiniCLOUD', webdav: 'WebDAV', local: 'Pasta local', telegram: 'Telegram' };

// ---------- provedor: pasta local (também serve de teste) ----------
const localProvider = {
  async quota(acc) {
    const usage = indexUsage(acc.id);
    let limit = Math.floor(Number(acc.creds.limitGB || 0) * GB);
    if (!limit) {
      try { const s = fs.statfsSync(acc.creds.path); limit = s.blocks * s.bsize; } catch { limit = 100 * GB; }
    }
    return { limit, usage, free: Math.max(0, limit - usage) };
  },
  async put(acc, name, file, start, size) {
    const dir = path.join(acc.creds.path, FOLDER_NAME);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, name);
    await pipeline(size > 0 ? fileSliceStream(file, start, size) : Readable.from([]), fs.createWriteStream(dest));
    return name;
  },
  async get(acc, remoteId, range) {
    const p = path.join(acc.creds.path, FOLDER_NAME, remoteId);
    const st = fs.statSync(p);
    if (range) return fs.createReadStream(p, { start: range.start, end: Math.min(range.end, st.size - 1) });
    return fs.createReadStream(p);
  },
  async del(acc, remoteId) {
    try { fs.unlinkSync(path.join(acc.creds.path, FOLDER_NAME, remoteId)); } catch {}
  }
};

// ---------- provedor: WebDAV (Koofr, InfiniCLOUD, genérico) ----------
function webdavBase(acc) {
  if (acc.provider === 'koofr') return 'https://app.koofr.net/dav/Koofr';
  return String(acc.creds.base || '').replace(/\/+$/, '');
}
function webdavHeaders(acc, extra = {}) {
  return {
    Authorization: 'Basic ' + Buffer.from(`${acc.creds.username}:${acc.creds.appPassword}`).toString('base64'),
    ...extra
  };
}
function webdavUrl(acc, rel) {
  return webdavBase(acc) + (rel ? '/' + rel.split('/').map(encodeURIComponent).join('/') : '');
}
const webdavProvider = {
  async quota(acc) {
    if (acc.provider === 'koofr') {
      try {
        const r = await fetch('https://app.koofr.net/api/v2.1/mounts', { headers: webdavHeaders(acc) });
        if (r.ok) {
          const mounts = await r.json();
          const list = Array.isArray(mounts) ? mounts : (mounts.mounts || []);
          const m = list.find(x => x.isPrimary || x.name === 'Koofr') || list[0];
          if (m && Number(m.spaceTotal) > 0) {
            const limit = Number(m.spaceTotal) * 1024 * 1024, usage = Number(m.spaceUsed || 0) * 1024 * 1024;
            return { limit, usage, free: Math.max(0, limit - usage) };
          }
        }
      } catch {}
    }
    const r = await fetch(webdavUrl(acc, ''), {
      method: 'PROPFIND', headers: webdavHeaders(acc, { Depth: '0', 'Content-Type': 'application/xml' }),
      body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><quota-available-bytes/><quota-used-bytes/></prop></propfind>'
    });
    if (r.status === 401 || r.status === 403) throw new Error('Senha de aplicativo recusada. Gera uma nova e conecta de novo.');
    if (!r.ok && r.status !== 207) throw new Error(`A plataforma respondeu ${r.status} ao ler a conta.`);
    const xml = await r.text().catch(() => '');
    const avail = Number(xml.match(/quota-available-bytes[^>]*>(\d+)</)?.[1] || 0);
    const used = Number(xml.match(/quota-used-bytes[^>]*>(\d+)</)?.[1] || 0);
    if (avail || used) return { limit: avail + used, usage: used, free: avail };
    const limit = PRESET_LIMIT[acc.provider] || 10 * GB;
    const usage = indexUsage(acc.id);
    return { limit: Math.max(limit, usage), usage, free: Math.max(0, limit - usage) };
  },
  async put(acc, name, file, start, size) {
    await fetch(webdavUrl(acc, FOLDER_NAME), { method: 'MKCOL', headers: webdavHeaders(acc) }).catch(() => {});
    const rel = `${FOLDER_NAME}/${name}`;
    const body = size > 0 ? Readable.toWeb(fileSliceStream(file, start, size)) : '';
    const r = await fetch(webdavUrl(acc, rel), {
      method: 'PUT',
      headers: webdavHeaders(acc, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) }),
      body, duplex: 'half'
    });
    if (!r.ok) throw new Error(`Upload WebDAV recusado (${r.status}). Confere espaço livre e a senha de aplicativo.`);
    return rel;
  },
  async get(acc, remoteId, range) {
    const headers = webdavHeaders(acc, range ? { Range: `bytes=${range.start}-${range.end}` } : {});
    const r = await fetchOk(webdavUrl(acc, remoteId), { headers }, 'Download WebDAV');
    return Readable.fromWeb(r.body);
  },
  async del(acc, remoteId) {
    await fetch(webdavUrl(acc, remoteId), { method: 'DELETE', headers: webdavHeaders(acc) }).catch(() => {});
  }
};

// ---------- provedor: Blomp (S3 oficial, SigV4) ----------
function blompBucket(email) { return String(email).trim().toLowerCase().replace('@', '-at-'); }
async function blompRequest(acc, method, key, opts = {}) {
  const host = 'storage.blomp.com', region = 'us-east-1';
  const bucket = blompBucket(acc.creds.email);
  const pathName = '/' + bucket + (key ? '/' + key.split('/').map(encodeURIComponent).join('/') : '');
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = opts.payloadHash || crypto.createHash('sha256').update('').digest('hex');
  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, ...(opts.range ? { range: `bytes=${opts.range.start}-${opts.range.end}` } : {}) };
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonical = [method, pathName, '', Object.keys(headers).sort().map(k => `${k}:${headers[k]}\n`).join(''), signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const signingKey = hmac(hmac(hmac(hmac('AWS4' + acc.creds.secret, dateStamp), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex');
  const sendHeaders = { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${acc.creds.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
  delete sendHeaders.host;
  return fetch(`https://${host}${pathName}`, { method, headers: sendHeaders, body: opts.body, duplex: opts.body ? 'half' : undefined });
}
const blompProvider = {
  async quota(acc) {
    const r = await blompRequest(acc, 'GET', '');
    if (!r.ok) throw new Error(`Blomp recusou a leitura da conta (${r.status}). Confere se a chave S3 continua ativa.`);
    const xml = await r.text();
    const usage = [...xml.matchAll(/<Size>(\d+)<\/Size>/g)].reduce((s, m) => s + Number(m[1]), 0);
    const limit = Math.max(40 * GB, usage);
    return { limit, usage, free: Math.max(0, limit - usage) };
  },
  async put(acc, name, file, start, size) {
    const key = `RC-Armazenamento/${name}`;
    const payloadHash = await hashSlice(file, start, size);
    const body = size > 0 ? Readable.toWeb(fileSliceStream(file, start, size)) : '';
    const r = await blompRequest(acc, 'PUT', key, { body, payloadHash });
    if (!r.ok) throw new Error(`Blomp recusou o upload (${r.status}). Confere espaço e a chave S3.`);
    return key;
  },
  async get(acc, remoteId, range) {
    const r = await blompRequest(acc, 'GET', remoteId, { range });
    if (!r.ok) throw new Error(`Blomp recusou o download (${r.status}).`);
    return Readable.fromWeb(r.body);
  },
  async del(acc, remoteId) { await blompRequest(acc, 'DELETE', remoteId).catch(() => {}); }
};

// ---------- provedor: Drime (token pessoal de API oficial) ----------
const DRIME_API = 'https://app.drime.cloud/api/v1';
async function drimeFetch(acc, pathName, opts = {}) {
  const r = await fetch(DRIME_API + pathName, {
    ...opts,
    headers: { Authorization: 'Bearer ' + acc.creds.token, 'Content-Type': 'application/json', Accept: 'application/json', ...(opts.headers || {}) }
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 401
    ? 'Token do Drime recusado ou revogado. Cria um token novo em Configurações → Developers e conecta de novo.'
    : `Drime recusou a operação (${r.status}): ${data.message || 'tenta de novo em alguns minutos'}`);
  return data;
}
const drimeProvider = {
  async quota(acc) {
    const user = await drimeFetch(acc, '/users/me');
    const u = user?.user || user || {};
    const limit = Number(u.storage_limit || u.storageLimit || u.quota || u.plan_storage || 0) || 20 * GB;
    const usage = Number(u.storage_used || u.storageUsed || u.used_storage || u.used || 0) || indexUsage(acc.id);
    return { limit: Math.max(limit, usage), usage, free: Math.max(0, limit - usage) };
  },
  async folderId(acc) {
    if (acc.creds.folderId) return acc.creds.folderId;
    const list = await drimeFetch(acc, '/drive/file-entries?perPage=200');
    const entries = list.data || list.entries || [];
    let folder = entries.find(e => e.type === 'folder' && e.name === FOLDER_NAME);
    if (!folder) {
      const created = await drimeFetch(acc, '/folders', { method: 'POST', body: JSON.stringify({ name: FOLDER_NAME }) });
      folder = { id: created.folder?.id || created.id || created.data?.id };
    }
    acc.creds.folderId = folder.id;
    saveState();
    return folder.id;
  },
  async put(acc, name, file, start, size) {
    const folderId = await this.folderId(acc).catch(() => null);
    const pre = await drimeFetch(acc, '/s3/simple/presign', {
      method: 'POST', body: JSON.stringify({ filename: name, size, mime: 'application/octet-stream' })
    });
    const url = pre.url || pre.presignedUrl || pre.data?.url;
    const key = pre.key || pre.data?.key;
    if (!url) throw new Error('Drime não devolveu URL de upload. Tenta de novo em alguns minutos.');
    const body = size > 0 ? Readable.toWeb(fileSliceStream(file, start, size)) : '';
    const put = await fetch(url, { method: 'PUT', body, duplex: 'half', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) } });
    if (!put.ok) throw new Error(`Drime recusou o envio do arquivo (${put.status}). Tenta de novo.`);
    const entry = await drimeFetch(acc, '/s3/entries', {
      method: 'POST',
      body: JSON.stringify({ filename: name, size, clientName: name, relativePath: name, key, parentId: folderId || undefined })
    });
    const id = entry.fileEntry?.id || entry.entry?.id || entry.id || entry.data?.id;
    if (!id) throw new Error('Drime recebeu o arquivo mas não confirmou o registro.');
    return String(id);
  },
  async get(acc, remoteId, range) {
    const d = await drimeFetch(acc, `/file-entries/download/${encodeURIComponent(remoteId)}`).catch(() => null);
    const url = d?.url || d?.downloadUrl || d?.data?.url;
    const headers = range ? { Range: `bytes=${range.start}-${range.end}` } : {};
    if (url) {
      const r = await fetch(url, { headers });
      if (r.ok) return Readable.fromWeb(r.body);
    }
    const r = await fetch(`${DRIME_API}/file-entries/download/${encodeURIComponent(remoteId)}`, {
      headers: { Authorization: 'Bearer ' + acc.creds.token, ...headers }
    });
    if (!r.ok) throw new Error(`Drime recusou o download (${r.status}). O token pode ter sido revogado.`);
    return Readable.fromWeb(r.body);
  },
  async del(acc, remoteId) {
    await drimeFetch(acc, '/file-entries/delete', {
      method: 'POST', body: JSON.stringify({ entryIds: [Number(remoteId) || remoteId] })
    }).catch(() => {});
  }
};

// ---------- provedor: Google Drive (OAuth no PC, escopo drive.file) ----------
async function googleToken(acc) {
  if (acc.creds.accessToken && acc.creds.expiresAt > Date.now() + 60000) return acc.creds.accessToken;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: acc.creds.clientId, client_secret: acc.creds.clientSecret,
      refresh_token: acc.creds.refreshToken, grant_type: 'refresh_token'
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('Autorização do Google expirou ou foi revogada. Conecta a conta de novo aqui no programa.');
  acc.creds.accessToken = d.access_token;
  acc.creds.expiresAt = Date.now() + (d.expires_in || 3600) * 1000;
  saveState();
  return d.access_token;
}
async function googleFetch(acc, url, opts = {}) {
  const token = await googleToken(acc);
  return fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + token, ...(opts.headers || {}) } });
}
const googleProvider = {
  async quota(acc) {
    const r = await fetchOk('https://www.googleapis.com/drive/v3/about?fields=storageQuota,user(emailAddress)',
      { headers: { Authorization: 'Bearer ' + await googleToken(acc) } }, 'Google Drive');
    const d = await r.json();
    const limit = Number(d.storageQuota?.limit || 0), usage = Number(d.storageQuota?.usage || 0);
    return { limit: limit || 15 * GB, usage, free: Math.max(0, (limit || 15 * GB) - usage), email: d.user?.emailAddress };
  },
  async folderId(acc) {
    if (acc.creds.folderId) return acc.creds.folderId;
    const q = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const r = await googleFetch(acc, `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`);
    const d = await r.json().catch(() => ({}));
    if (d.files?.[0]?.id) { acc.creds.folderId = d.files[0].id; saveState(); return acc.creds.folderId; }
    const c = await googleFetch(acc, 'https://www.googleapis.com/drive/v3/files', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' })
    });
    const cd = await c.json().catch(() => ({}));
    if (!cd.id) throw new Error('Google não deixou criar a pasta RC Armazenamento.');
    acc.creds.folderId = cd.id; saveState();
    return cd.id;
  },
  async put(acc, name, file, start, size) {
    const folderId = await this.folderId(acc);
    const init = await googleFetch(acc, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(size) },
      body: JSON.stringify({ name, parents: [folderId] })
    });
    if (!init.ok) throw new Error(`Google recusou iniciar o upload (${init.status}).`);
    const session = init.headers.get('location');
    if (!session) throw new Error('Google não devolveu a sessão de upload.');
    const CHUNK = 8 * 1024 * 1024;
    let offset = 0, fileId = null;
    if (size === 0) {
      const r = await fetch(session, { method: 'PUT', headers: { 'Content-Length': '0' } });
      const d = await r.json().catch(() => ({}));
      fileId = d.id;
    }
    while (offset < size) {
      const n = Math.min(CHUNK, size - offset);
      const body = Readable.toWeb(fileSliceStream(file, start + offset, n));
      const r = await fetch(session, {
        method: 'PUT', body, duplex: 'half',
        headers: { 'Content-Length': String(n), 'Content-Range': `bytes ${offset}-${offset + n - 1}/${size}` }
      });
      if (r.status === 308) { offset += n; continue; }
      if (!r.ok) throw new Error(`Google recusou um pedaço do upload (${r.status}). Tenta de novo.`);
      const d = await r.json().catch(() => ({}));
      fileId = d.id;
      offset += n;
    }
    if (!fileId) throw new Error('Google recebeu o arquivo mas não confirmou o registro.');
    return fileId;
  },
  async get(acc, remoteId, range) {
    const headers = range ? { Range: `bytes=${range.start}-${range.end}` } : {};
    const r = await googleFetch(acc, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(remoteId)}?alt=media`, { headers });
    if (!r.ok) throw new Error(`Google recusou o download (${r.status}).`);
    return Readable.fromWeb(r.body);
  },
  async del(acc, remoteId) {
    await googleFetch(acc, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(remoteId)}`, { method: 'DELETE' }).catch(() => {});
  }
};


// ---------- provedor: Telegram conta pessoal (MTProto, estilo TeleDrive) ----------
// Conecta na conta pessoal do Rafael via QR Code (preferido) ou número de
// telefone, igual ao Telegram Web/TeleDrive. Cada parte vira documento num
// canal privado criado pelo programa, a legenda guarda o caminho/pasta e um
// índice fixado no canal guarda a árvore inteira. Conta pessoal aceita até
// 2 GB por arquivo; usamos partes de até 1 GB (menor que isso vai inteiro,
// 2 GB divide em 2, 4 GB em 4). Sessão fica cifrada no estado (DPAPI).
const TG_PART_BYTES = Number(process.env.RCARM_TG_PART_BYTES) > 0
  ? Number(process.env.RCARM_TG_PART_BYTES) : 1024 * 1024 * 1024;
function tgPartCap() { return TG_PART_BYTES; }

let _tgLib = null;
function tgLib() {
  if (_tgLib) return _tgLib;
  const t = require('teleproto');
  const { StringSession } = require('teleproto/sessions');
  const { CustomFile } = require('teleproto/client/methods/uploads');
  _tgLib = { TelegramClient: t.TelegramClient, Api: t.Api, StringSession, CustomFile };
  return _tgLib;
}

// Mock MTProto pra teste local (RCARM_TG_MOCK=1): sem rede, mensagens em disco.
function tgMockClient(acc) {
  const dir = path.join(DATA_DIR, 'tg-mock');
  fs.mkdirSync(dir, { recursive: true });
  const metaFile = path.join(dir, 'msgs.json');
  const load = () => { try { return JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { return { next: 1, msgs: {}, pinned: null }; } };
  const save = m => fs.writeFileSync(metaFile, JSON.stringify(m));
  return {
    session: { save: () => 'mock-session' },
    async connect() {},
    async disconnect() {},
    async getMe() { return { id: 1, firstName: 'Teste', username: 'teste' }; },
    async signInUserWithQrCode(_creds, params) {
      if (params.qrCode) await params.qrCode({ token: Buffer.from('mock-token') });
      return { id: 1, firstName: 'Teste' };
    },
    async signInUser(_creds, params) {
      if (params.phoneNumber) await params.phoneNumber();
      if (params.phoneCode) await params.phoneCode();
      return { id: 1, firstName: 'Teste' };
    },
    async invoke(req) {
      if (req && req.className === 'channels.CreateChannel') {
        return { chats: [{ id: 424242, accessHash: 777, title: req.title }] };
      }
      throw new Error('mock: invoke não suportado');
    },
    async sendFile(_peer, { file, caption }) {
      if (String(caption || '').includes('/Erro/')) throw new Error('mock: falha forçada');
      const delay = Number(process.env.RCARM_TG_MOCK_DELAY_MS) || 0;
      const track = delay > 0 && String(caption || '').startsWith('rcarm_file:');
      const evFile = path.join(dir, 'events.jsonl');
      if (track) fs.appendFileSync(evFile, JSON.stringify({ t: Date.now(), ev: 'start', caption }) + '\n');
      if (delay) await new Promise(r => setTimeout(r, delay));
      if (track) fs.appendFileSync(evFile, JSON.stringify({ t: Date.now(), ev: 'end', caption }) + '\n');
      const m = load(); const id = m.next++;
      const data = file.buffer ? Buffer.from(file.buffer) : fs.readFileSync(file.path);
      fs.writeFileSync(path.join(dir, 'msg-' + id), data);
      m.msgs[id] = { caption: caption || '', name: file.name, size: data.length };
      save(m);
      return { id, message: caption || '' };
    },
    async getMessages(_peer, { ids }) {
      const m = load();
      return ids.map(id => m.msgs[id] ? { id, _mock: true } : null).filter(Boolean);
    },
    async *iterDownload(msg, params = {}) {
      const data = fs.readFileSync(path.join(dir, 'msg-' + msg.id));
      const offset = Number(params.offset || 0);
      const limit = params.limit ? offset + params.limit : data.length;
      yield data.subarray(offset, Math.min(limit, data.length));
    },
    async deleteMessages(_peer, ids) {
      const m = load();
      for (const id of ids) { delete m.msgs[id]; try { fs.unlinkSync(path.join(dir, 'msg-' + id)); } catch {} }
      save(m);
    },
    async pinMessage(_peer, id) { const m = load(); m.pinned = id; save(m); }
  };
}

const tgClients = new Map(); // accountId -> client conectado
async function tgClientFor(acc) {
  if (tgClients.has(acc.id)) return tgClients.get(acc.id);
  let client;
  if (process.env.RCARM_TG_MOCK === '1') {
    client = tgMockClient(acc);
  } else {
    const { TelegramClient, StringSession } = tgLib();
    client = new TelegramClient(new StringSession(acc.creds.session || ''),
      Number(acc.creds.apiId), String(acc.creds.apiHash),
      { connectionRetries: 5, deviceModel: 'RC Armazenamento', appVersion: VERSION });
    client.setLogLevel('error');
  }
  await client.connect();
  tgClients.set(acc.id, client);
  return client;
}
function tgPeer(acc) {
  const { Api } = process.env.RCARM_TG_MOCK === '1' ? { Api: null } : tgLib();
  if (!Api) return { channelId: acc.creds.channelId };
  return new Api.InputPeerChannel({
    channelId: BigInt(acc.creds.channelId),
    accessHash: BigInt(acc.creds.channelAccessHash || 0)
  });
}
function tgFriendlyError(e) {
  const msg = String(e && e.message || e);
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED/i.test(msg))
    return 'Sessão do Telegram caiu. Conecta de novo pelo QR Code na aba Contas.';
  if (/FLOOD_WAIT/i.test(msg)) return 'Telegram pediu pra esperar um pouco (limite). Tenta de novo em alguns minutos.';
  if (/FILE_PARTS_INVALID|FILE_TOO_BIG/i.test(msg)) return 'Telegram recusou uma parte por tamanho. Tenta de novo; se repetir, me avisa.';
  return 'Telegram recusou a operação: ' + msg.slice(0, 180);
}
// Garante o canal privado de armazenamento; cria na primeira conexão.
async function tgEnsureChannel(acc, client) {
  if (acc.creds.channelId) return;
  const { Api } = process.env.RCARM_TG_MOCK === '1' ? { Api: null } : tgLib();
  let chat;
  if (Api) {
    const res = await client.invoke(new Api.channels.CreateChannel({
      title: 'RC Armazenamento', about: 'Arquivos do RC Armazenamento (não apaga este canal)', megagroup: false
    }));
    chat = (res.chats || [])[0];
  } else {
    const res = await client.invoke({ className: 'channels.CreateChannel', title: 'RC Armazenamento' });
    chat = res.chats[0];
  }
  if (!chat) throw new Error('Não consegui criar o canal privado de armazenamento no Telegram.');
  acc.creds.channelId = String(chat.id);
  acc.creds.channelAccessHash = String(chat.accessHash || 0);
  acc.label = 'Telegram (conta pessoal)';
}
async function tgSendDoc(acc, name, filePath, start, size, caption) {
  const client = await tgClientFor(acc);
  await tgEnsureChannel(acc, client);
  let tmp = null, uploadPath = filePath;
  const whole = start === 0 && size === fs.statSync(filePath).size;
  if (!whole) {
    // fatia pra arquivo temporário (stream, sem carregar 1 GB na memória)
    tmp = path.join(TMP_DIR, 'tg-part-' + crypto.randomBytes(6).toString('hex'));
    await pipeline(fs.createReadStream(filePath, { start, end: start + size - 1 }), fs.createWriteStream(tmp));
    uploadPath = tmp;
  }
  try {
    const { CustomFile } = process.env.RCARM_TG_MOCK === '1'
      ? { CustomFile: class { constructor(n, s, p, b) { this.name = n; this.size = s; this.path = p; this.buffer = b; } } }
      : tgLib();
    const msg = await client.sendFile(tgPeer(acc), {
      file: new CustomFile(name, size, uploadPath),
      caption: String(caption || '').slice(0, 1024),
      forceDocument: true, silent: true
    });
    if (!msg || !msg.id) throw new Error('Telegram recebeu a parte mas não confirmou o registro.');
    return msg.id;
  } catch (e) { throw new Error(tgFriendlyError(e)); }
  finally { if (tmp) try { fs.unlinkSync(tmp); } catch {} }
}
const telegramProvider = {
  async quota(acc) {
    const client = await tgClientFor(acc);
    let me;
    try { me = await client.getMe(); } catch (e) { throw new Error(tgFriendlyError(e)); }
    if (!me) throw new Error('Sessão do Telegram caiu. Conecta de novo pelo QR Code na aba Contas.');
    await tgEnsureChannel(acc, client);
    const usage = indexUsage(acc.id);
    return { unlimited: true, limit: null, usage, free: null, chatTitle: 'Telegram (conta pessoal)' };
  },
  async put(acc, name, file, start, size, meta) {
    const caption = 'rcarm_file:' + JSON.stringify({ path: (meta && meta.path) || name, part: name });
    const id = await tgSendDoc(acc, name, file, start, size, caption);
    return JSON.stringify({ m: id });
  },
  async get(acc, remoteId, range) {
    let ref;
    try { ref = JSON.parse(remoteId); } catch { throw new Error('Referência de parte do Telegram inválida.'); }
    const client = await tgClientFor(acc);
    const msgs = await client.getMessages(tgPeer(acc), { ids: [ref.m] }).catch(e => { throw new Error(tgFriendlyError(e)); });
    const msg = msgs && msgs[0];
    if (!msg) throw new Error('Parte não encontrada no canal do Telegram (foi apagada lá?).');
    const offset = range ? range.start : 0;
    const limit = range ? (range.end - range.start + 1) : undefined;
    const gen = client.iterDownload(msg, { offset, limit, requestSize: 1024 * 1024 });
    let remaining = limit;
    return Readable.from((async function* () {
      for await (const chunk of gen) {
        let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (remaining !== undefined) {
          if (buf.length > remaining) buf = buf.subarray(0, remaining);
          remaining -= buf.length;
        }
        if (buf.length) yield buf;
        if (remaining !== undefined && remaining <= 0) break;
      }
    })());
  },
  async del(acc, remoteId) {
    let ref;
    try { ref = JSON.parse(remoteId); } catch { return; }
    const client = await tgClientFor(acc).catch(() => null);
    if (client) await client.deleteMessages(tgPeer(acc), [ref.m], { revoke: true }).catch(() => {});
  }
};
// Índice fixado no canal (igual ao TeleDrive): documento .json.gz com a árvore.
let indexSyncTimer = null, indexSyncRunning = false;
function scheduleTelegramIndexSync() {
  if (!state.accounts.some(a => a.provider === 'telegram')) return;
  clearTimeout(indexSyncTimer);
  indexSyncTimer = setTimeout(() => { syncTelegramIndex().catch(e => logLine('Índice do Telegram não atualizou: ' + e.message)); }, 4000);
}
async function syncTelegramIndex() {
  if (indexSyncRunning) { scheduleTelegramIndexSync(); return; }
  indexSyncRunning = true;
  try {
    for (const acc of state.accounts.filter(a => a.provider === 'telegram')) {
      const index = {
        app: 'RC Armazenamento', version: VERSION, updatedAt: new Date().toISOString(),
        folders: state.folders,
        files: state.files.filter(f => !f.pendingTmp).map(f => ({
          id: f.id, path: f.path, size: f.size, mtime: f.mtime, parts: f.parts
        }))
      };
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(index), 'utf8'));
      const tmp = path.join(TMP_DIR, 'tg-index-' + crypto.randomBytes(6).toString('hex') + '.json.gz');
      fs.writeFileSync(tmp, gz);
      try {
        const id = await tgSendDoc(acc, 'rc-armazenamento-index.json.gz', tmp, 0, gz.length,
          'rcarm_index: índice de pastas e arquivos do RC Armazenamento (não apaga esta mensagem)');
        const client = await tgClientFor(acc);
        await client.pinMessage(tgPeer(acc), id, { notify: false }).catch(() => {});
        const oldId = acc.creds.indexMessageId;
        acc.creds.indexMessageId = id;
        saveState();
        if (oldId && oldId !== id) await client.deleteMessages(tgPeer(acc), [oldId], { revoke: true }).catch(() => {});
        logLine(`Índice do Telegram atualizado e fixado no canal (${index.files.length} arquivo(s)).`);
      } finally { try { fs.unlinkSync(tmp); } catch {} }
    }
  } finally { indexSyncRunning = false; }
}

// ---------- login Telegram: QR Code (preferido) ou telefone ----------
let pendingTgLogin = null; // {state, qrDataUrl, error, passwordResolve, abort}
async function tgFinishLogin(client, apiId, apiHash) {
  const acc = { id: uid(), provider: 'telegram', label: 'Telegram (conta pessoal)',
    creds: { apiId: Number(apiId), apiHash: String(apiHash), session: client.session.save() } };
  await tgEnsureChannel(acc, client);
  acc.creds.session = client.session.save();
  tgClients.set(acc.id, client);
  state.accounts.push(acc);
  saveState();
  quotaCache.clear();
  logLine('Telegram conectado na conta pessoal (canal privado de armazenamento pronto).');
  return acc;
}
function tgNewLoginClient(apiId, apiHash) {
  if (process.env.RCARM_TG_MOCK === '1') return tgMockClient(null);
  const { TelegramClient, StringSession } = tgLib();
  const client = new TelegramClient(new StringSession(''), Number(apiId), String(apiHash),
    { connectionRetries: 5, deviceModel: 'RC Armazenamento', appVersion: VERSION });
  client.setLogLevel('error');
  return client;
}
async function tgStartQrLogin(apiId, apiHash) {
  if (pendingTgLogin && pendingTgLogin.state === 'waiting' && pendingTgLogin.abort) pendingTgLogin.abort.abort();
  const client = tgNewLoginClient(apiId, apiHash);
  const abort = new AbortController();
  pendingTgLogin = { state: 'waiting', qrDataUrl: null, error: null, abort, passwordResolve: null, passwordHint: '' };
  (async () => {
    try {
      await client.connect();
      await client.signInUserWithQrCode({ apiId: Number(apiId), apiHash: String(apiHash) }, {
        abortSignal: abort.signal,
        qrCode: async (code) => {
          const url = 'tg://login?token=' + Buffer.from(code.token).toString('base64url');
          try { pendingTgLogin.qrDataUrl = await require('qrcode').toDataURL(url, { width: 280, margin: 2 }); } catch { pendingTgLogin.qrDataUrl = null; }
          pendingTgLogin.state = 'qr';
        },
        password: async (hint) => {
          pendingTgLogin.state = 'password';
          pendingTgLogin.passwordHint = hint || '';
          return new Promise(resolve => { pendingTgLogin.passwordResolve = resolve; });
        },
        onError: async (err) => { pendingTgLogin.error = tgFriendlyError(err); return true; }
      });
      await tgFinishLogin(client, apiId, apiHash);
      pendingTgLogin.state = 'done';
    } catch (e) {
      if (e && e.name === 'AbortError') { pendingTgLogin.state = 'cancelled'; return; }
      pendingTgLogin.state = 'error';
      pendingTgLogin.error = tgFriendlyError(e);
    }
  })();
}
async function tgStartPhoneLogin(apiId, apiHash, phone, code, password) {
  const client = tgNewLoginClient(apiId, apiHash);
  await client.connect();
  await client.signInUser({ apiId: Number(apiId), apiHash: String(apiHash) }, {
    phoneNumber: async () => phone,
    phoneCode: async () => code,
    password: async () => password || '',
    onError: async (err) => { throw err; }
  });
  return tgFinishLogin(client, apiId, apiHash);
}


const PROVIDERS = { telegram: telegramProvider, local: localProvider, webdav: webdavProvider, koofr: webdavProvider, infinicloud: webdavProvider, blomp: blompProvider, drime: drimeProvider, google: googleProvider };
const providerOf = acc => PROVIDERS[acc.provider];

// ---------- cotas com cache curto ----------
const quotaCache = new Map();
async function accountQuota(acc, force = false) {
  const hit = quotaCache.get(acc.id);
  if (!force && hit && hit.exp > Date.now()) return hit.value;
  const value = await providerOf(acc).quota(acc);
  quotaCache.set(acc.id, { exp: Date.now() + 60000, value });
  return value;
}
async function allQuotas() {
  const out = [];
  for (const acc of state.accounts) {
    try { out.push({ acc, quota: await accountQuota(acc) }); }
    catch (e) { out.push({ acc, quota: null, error: e.message }); }
  }
  return out;
}

// ---------- upload unificado: fatia entre contas se precisar ----------
// Importante (correção 1.1.0): o PUT da unidade NÃO espera o upload pra
// nuvem terminar. O Explorador do Windows desiste se o servidor WebDAV
// demorar a responder (timeout padrão do WebClient ~60 s), então o arquivo
// é aceito e guardado localmente (pasta "pendentes"), a resposta volta na
// hora e o envio pras contas acontece em segundo plano, igual ao Drive.
// Fila de envio: ordem da lista, 1 por vez por padrão (configurável 1..10).
const pendingQueue = [];
const activeUploads = new Set();
const uploadAllocations = new Map(); // fileId -> [{accountId,size}] já prometido
let planMutex = Promise.resolve();
function uploadConcurrency() {
  return Math.min(10, Math.max(1, Math.floor(Number(state?.settings?.uploadConcurrency) || 1)));
}
function reservedBytes(excludeId) {
  // Só quem ainda está na fila. Quem já está enviando tem reserva própria
  // em uploadAllocations, descontada conta a conta no plano.
  return state.files
    .filter(f => f.pendingTmp && f.id !== excludeId && !activeUploads.has(f.id))
    .reduce((s, f) => s + f.size, 0);
}
async function planParts(size, excludeId) {
  if (!state.accounts.length) {
    throw new Error('Nenhuma conta conectada. Abre o programa RC Armazenamento, conecta uma conta (Telegram, Google Drive, Blomp, Drime, Koofr…) e só depois envia arquivos.');
  }
  const byFreeDesc = (a, b) => a.free === b.free ? 0 : b.free - a.free; // Infinity-Infinity = NaN
  let quotas = (await allQuotas()).filter(q => q.quota)
    .map(q => ({ acc: q.acc, free: freeOf(q.quota) }))
    .sort(byFreeDesc);
  if (!quotas.length) {
    throw new Error('Nenhuma conta respondeu agora (credencial expirada ou plataforma fora do ar). Abre o programa e confere o erro em cada conta.');
  }
  // desconta o que os envios simultâneos já prometeram em cada conta
  for (const [fid, alloc] of uploadAllocations) {
    if (fid === excludeId) continue;
    for (const a of alloc) {
      const q = quotas.find(x => x.acc.id === a.accountId);
      if (q) q.free -= a.size;
    }
  }
  // desconta o que já está na fila de envio, pra não prometer o mesmo espaço duas vezes
  let reserved = reservedBytes(excludeId);
  for (const q of quotas) {
    if (reserved <= 0) break;
    const cut = Math.min(q.free, reserved);
    q.free -= cut;
    reserved -= cut;
  }
  const totalFree = quotas.reduce((sum, q) => sum + Math.max(0, q.free), 0);
  if (totalFree < size) throw new Error(`Espaço livre somado (${fmtBytes(totalFree)}) menor que o arquivo (${fmtBytes(size)}). Conecta outra conta ou apaga algo.`);
  if (size === 0) return [{ acc: quotas[0].acc, size: 0 }];
  // teto por parte conforme a plataforma (Telegram conta pessoal: 1 GB)
  const capOf = acc => acc.provider === 'telegram' ? tgPartCap(acc) : Infinity;
  const plan = [];
  let rest = size;
  while (rest > 0) {
    quotas.sort(byFreeDesc);
    const q = quotas.find(x => x.free > 0);
    if (!q) throw new Error(`Espaço livre somado (${fmtBytes(totalFree)}) menor que o arquivo (${fmtBytes(size)}).`);
    const n = Math.min(capOf(q.acc), Math.floor(q.free), rest);
    plan.push({ acc: q.acc, size: n });
    q.free -= n;
    rest -= n;
  }
  return plan;
}
function setUploadProgress(fileId, progress) {
  const entry = state.files.find(f => f.id === fileId);
  if (!entry) return;
  entry.uploadProgress = progress;
  try { saveState(); } catch {}
}
async function uploadParts(fileId, spoolFile, size, virtualPath) {
  // Planejar + reservar espaço é atômico mesmo com envios simultâneos.
  let plan;
  const planned = planMutex.then(async () => {
    plan = await planParts(size, fileId);
    uploadAllocations.set(fileId, plan.map(x => ({ accountId: x.acc.id, size: x.size })));
  });
  planMutex = planned.catch(() => {});
  await planned;
  const parts = [];
  let offset = 0;
  try {
    setUploadProgress(fileId, { sentBytes: 0, totalBytes: size, partIndex: 0, partCount: plan.length, percent: size ? 0 : 100 });
    for (let i = 0; i < plan.length; i++) {
      setUploadProgress(fileId, { sentBytes: offset, totalBytes: size, partIndex: i + 1, partCount: plan.length,
        percent: size ? Math.floor(offset / size * 100) : 100 });
      const name = `rcarm-${fileId}-${String(i).padStart(3, '0')}.bin`;
      let remoteId, lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { remoteId = await providerOf(plan[i].acc).put(plan[i].acc, name, spoolFile, offset, plan[i].size, { path: virtualPath, partIndex: i, partCount: plan.length }); lastErr = null; break; }
        catch (e) { lastErr = e; await sleep(1500 * (attempt + 1)); }
      }
      if (lastErr) throw lastErr;
      parts.push({ accountId: plan[i].acc.id, remoteId, size: plan[i].size });
      offset += plan[i].size;
      setUploadProgress(fileId, { sentBytes: offset, totalBytes: size, partIndex: i + 1, partCount: plan.length,
        percent: size ? Math.floor(offset / size * 100) : 100 });
    }
  } catch (e) {
    for (const p of parts) { const a = accountById(p.accountId); if (a) await providerOf(a).del(a, p.remoteId).catch(() => {}); }
    throw e;
  } finally {
    uploadAllocations.delete(fileId);
  }
  return parts;
}
// Aceita o arquivo na unidade: guarda local, registra no índice e enfileira
// o envio. Responde rápido pro Explorador não desistir no meio da cópia.
async function acceptUpload(virtualPath, tmpFile, size) {
  await planParts(size); // confere conta/espaço antes de aceitar, erro claro na hora
  const existingIdx = state.files.findIndex(f => f.path === virtualPath);
  const old = existingIdx >= 0 ? state.files[existingIdx] : null;
  const fileId = old ? old.id : uid();
  const spoolName = fileId + '.bin';
  const spoolPath = path.join(PENDING_DIR, spoolName);
  try { fs.renameSync(tmpFile, spoolPath); }
  catch { fs.copyFileSync(tmpFile, spoolPath); try { fs.unlinkSync(tmpFile); } catch {} }
  if (old && old.pendingTmp && old.pendingTmp !== spoolName) {
    try { fs.unlinkSync(path.join(PENDING_DIR, old.pendingTmp)); } catch {}
  }
  const entry = {
    id: fileId, path: virtualPath, size, mtime: Date.now(),
    parts: [],
    oldParts: old ? [...(old.parts || []), ...(old.oldParts || [])] : [],
    pendingTmp: spoolName, pendingError: null, uploadProgress: null
  };
  if (existingIdx >= 0) state.files[existingIdx] = entry; else state.files.push(entry);
  ensureParentFolders(virtualPath);
  saveState();
  logLine(`Arquivo aceito na unidade: ${virtualPath} (${fmtBytes(size)}). Enviando pras contas em segundo plano…`);
  queuePending(fileId);
  return entry;
}
// compatibilidade: envio completo e aguardado (testes/uso interno)
const pendingWaiters = new Map();
function waitPending(fileId) {
  if (!pendingWaiters.has(fileId)) pendingWaiters.set(fileId, []);
  return new Promise(resolve => pendingWaiters.get(fileId).push(resolve));
}
function settlePending(fileId) {
  const waiters = pendingWaiters.get(fileId) || [];
  pendingWaiters.delete(fileId);
  for (const resolve of waiters) resolve();
}
async function uploadFile(virtualPath, tmpFile, size) {
  const entry = await acceptUpload(virtualPath, tmpFile, size);
  await waitPending(entry.id);
  const done = state.files.find(f => f.id === entry.id);
  if (done && done.pendingError) throw new Error(done.pendingError);
  return done || entry;
}
function queuePending(fileId) {
  if (!activeUploads.has(fileId) && !pendingQueue.includes(fileId)) pendingQueue.push(fileId);
  pumpPending();
}
function pumpPending() {
  while (activeUploads.size < uploadConcurrency() && pendingQueue.length) {
    const fileId = pendingQueue.shift(); // sempre o próximo da lista
    activeUploads.add(fileId);
    processPending(fileId)
      .catch(() => {})
      .finally(() => {
        activeUploads.delete(fileId);
        settlePending(fileId);
        pumpPending();
      });
  }
}
async function processPending(fileId) {
  const entry = state.files.find(f => f.id === fileId);
  if (!entry || !entry.pendingTmp) return;
  const spoolPath = path.join(PENDING_DIR, entry.pendingTmp);
  if (!fs.existsSync(spoolPath)) {
    entry.pendingError = 'O arquivo local de envio sumiu. Copia de novo pra unidade.';
    entry.pendingTmp = null;
    saveState();
    logLine(`ERRO no envio de ${entry.path}: ${entry.pendingError}`);
    return;
  }
  try {
    const parts = await uploadParts(entry.id, spoolPath, entry.size, entry.path);
    const current = state.files.find(f => f.id === fileId);
    if (!current) { // apagado enquanto enviava
      for (const p of parts) { const a = accountById(p.accountId); if (a) await providerOf(a).del(a, p.remoteId).catch(() => {}); }
      try { fs.unlinkSync(spoolPath); } catch {}
      return;
    }
    const oldParts = current.oldParts || [];
    current.parts = parts;
    current.oldParts = [];
    current.pendingTmp = null;
    current.pendingError = null;
    current.uploadProgress = null;
    saveState();
    quotaCache.clear();
    try { fs.unlinkSync(spoolPath); } catch {}
    for (const p of oldParts) { const a = accountById(p.accountId); if (a) await providerOf(a).del(a, p.remoteId).catch(() => {}); }
    logLine(`Envio concluído: ${current.path} (${fmtBytes(current.size)}) em ${parts.length} parte(s).`);
    scheduleTelegramIndexSync();
  } catch (e) {
    const current = state.files.find(f => f.id === fileId);
    if (current) {
      current.pendingError = e.message;
      current.uploadProgress = null;
      saveState();
    }
    logLine(`ERRO no envio de ${entry.path} (${fmtBytes(entry.size)}): ${e.message} O arquivo continua guardado neste PC e dá pra tentar de novo pelo programa.`);
  }
}
function resumePending() {
  for (const f of state.files) if (f.pendingTmp) queuePending(f.id);
}
async function deleteFile(entry) {
  if (entry.pendingTmp) { try { fs.unlinkSync(path.join(PENDING_DIR, entry.pendingTmp)); } catch {} }
  for (const p of [...(entry.parts || []), ...(entry.oldParts || [])]) {
    const a = accountById(p.accountId);
    if (a) await providerOf(a).del(a, p.remoteId).catch(() => {});
  }
  state.files = state.files.filter(f => f.id !== entry.id);
  saveState();
  quotaCache.clear();
  scheduleTelegramIndexSync();
}
// stream do arquivo (ou de um intervalo) remontando as partes em ordem
async function* fileBytes(entry, range) {
  const start = range ? range.start : 0;
  // ainda enviando: serve da cópia local guardada neste PC
  if (entry.pendingTmp) {
    const spoolPath = path.join(PENDING_DIR, entry.pendingTmp);
    if (fs.existsSync(spoolPath)) {
      const end = range ? Math.min(range.end, entry.size - 1) : entry.size - 1;
      if (entry.size > 0) {
        for await (const chunk of fs.createReadStream(spoolPath, { start, end })) yield chunk;
      }
      return;
    }
  }
  const end = range ? Math.min(range.end, entry.size - 1) : entry.size - 1;
  let pos = 0;
  for (const part of entry.parts) {
    const partStart = pos, partEnd = pos + part.size - 1;
    pos += part.size;
    if (partEnd < start || partStart > end) continue;
    const acc = accountById(part.accountId);
    if (!acc) throw new Error('Uma conta deste arquivo foi desconectada.');
    const localStart = Math.max(0, start - partStart);
    const localEnd = Math.min(part.size - 1, end - partStart);
    const stream = await providerOf(acc).get(acc, part.remoteId,
      (localStart > 0 || localEnd < part.size - 1) ? { start: localStart, end: localEnd } : null);
    let sent = 0, want = localEnd - localStart + 1;
    for await (const chunk of stream) {
      if (sent >= want) break;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const slice = buf.subarray(0, Math.min(buf.length, want - sent));
      sent += slice.length;
      yield slice;
    }
    if (sent < want) throw new Error('Uma parte do arquivo veio incompleta da plataforma.');
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fmtBytes(n) {
  if (!Number.isFinite(n)) return 'ilimitado';
  if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(1).replace('.', ',') + ' TB';
  if (n >= GB) return (n / GB).toFixed(1).replace('.', ',') + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1).replace('.', ',') + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
function ensureParentFolders(virtualPath) {
  const parts = virtualPath.split('/').filter(Boolean);
  let cur = '';
  for (let i = 0; i < parts.length - 1; i++) {
    cur += '/' + parts[i];
    if (!state.folders.includes(cur)) state.folders.push(cur);
  }
}

// ---------- servidor WebDAV local (a unidade no Explorador) ----------
const xmlEsc = s => String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
function davPrefix() { return `/dav-${state.settings.token}`; }
function normPath(p) {
  let out = decodeURIComponent(p || '/');
  if (!out.startsWith('/')) out = '/' + out;
  out = out.replace(/\/+/g, '/');
  if (out.length > 1) out = out.replace(/\/$/, '');
  return out;
}
const fileAt = p => state.files.find(f => f.path === p);
const isFolder = p => p === '/' || state.folders.includes(p) ||
  state.files.some(f => f.path.startsWith(p + '/'));
function childrenOf(p) {
  const prefix = p === '/' ? '/' : p + '/';
  const folders = new Set(), files = [];
  for (const f of state.folders) {
    if (f.startsWith(prefix)) {
      const rest = f.slice(prefix.length);
      if (rest && !rest.includes('/')) folders.add(f);
      else if (rest) folders.add(prefix + rest.split('/')[0]);
    }
  }
  for (const f of state.files) {
    if (f.path.startsWith(prefix)) {
      const rest = f.path.slice(prefix.length);
      if (!rest.includes('/')) files.push(f);
      else folders.add(prefix + rest.split('/')[0]);
    }
  }
  return { folders: [...folders].sort(), files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}
async function totalQuota() {
  const qs = await allQuotas();
  let limit = 0, usage = 0, free = 0, ok = 0, unlimited = false;
  for (const q of qs) if (q.quota) {
    usage += q.quota.usage || 0; ok++;
    if (isUnlimited(q.quota)) unlimited = true;
    else { limit += q.quota.limit || 0; free += q.quota.free || 0; }
  }
  // Com uma conta ilimitada o total é ilimitado: sem número inventado.
  return unlimited
    ? { unlimited: true, limit: null, usage, free: null, ok, total: qs.length }
    : { unlimited: false, limit, usage, free, ok, total: qs.length };
}
// Arquivo virtual que aparece na unidade enquanto nenhuma conta estiver
// conectada: sem conta a unidade tem 0 bytes livres e o Explorador recusa
// qualquer cópia sem explicar nada. Este LEIA-ME explica dentro da própria
// unidade. Some sozinho quando a primeira conta é conectada.
const README_NAME = 'LEIA-ME - conecte uma conta.txt';
const README_PATH = '/' + README_NAME;
const README_TEXT = [
  'RC Armazenamento',
  '',
  'A unidade está montada, mas NENHUMA conta foi conectada ainda.',
  'Sem conta, o espaço livre é zero e o Windows não deixa copiar nada pra cá.',
  '',
  'Pra resolver:',
  '1. Abre o programa RC Armazenamento (a janela dele).',
  '2. Conecta uma conta: Telegram (ilimitado), Google Drive, Blomp, Drime, Koofr ou InfiniCLOUD.',
  '3. Volta aqui e copia teus arquivos normalmente.',
  '',
  'Pra arquivo maior que 50 MB pelo Explorador, clica uma vez em',
  '"Liberar arquivos grandes (admin)" no programa e aprova o aviso do Windows.',
  'É um limite padrão do Windows, não do programa.',
  ''
].join('\r\n');
const hasVirtualReadme = () => state.accounts.length === 0 && !fileAt(README_PATH);

function propfindXml(reqPath, depth, quota) {
  const base = davPrefix();
  const href = p => xmlEsc(base + p.split('/').map(encodeURIComponent).join('/').replace(/%2F/g, '/'));
  const supportedLock = '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope>' +
    '<D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock><D:lockdiscovery/>';
  const item = (p, isDir, size, mtime, withQuota, etag) => {
    const name = p === '/' ? 'RC Armazenamento' : p.split('/').pop();
    return `<D:response><D:href>${href(p)}${isDir && p !== '/' ? '/' : ''}</D:href><D:propstat><D:prop>` +
      `<D:displayname>${xmlEsc(name)}</D:displayname>` +
      (isDir ? '<D:resourcetype><D:collection/></D:resourcetype>'
        : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength><D:getcontenttype>application/octet-stream</D:getcontenttype>`) +
      `<D:creationdate>${new Date(mtime || Date.now()).toISOString()}</D:creationdate>` +
      `<D:getlastmodified>${new Date(mtime || Date.now()).toUTCString()}</D:getlastmodified>` +
      (etag ? `<D:getetag>"${xmlEsc(etag)}"</D:getetag>` : '') +
      supportedLock +
      // Explorador exige número finito: ilimitado vira 1 PB só aqui no WebDAV.
      (withQuota && quota ? `<D:quota-available-bytes>${quota.unlimited ? 1024 ** 5 : quota.free}</D:quota-available-bytes><D:quota-used-bytes>${quota.usage}</D:quota-used-bytes>` : '') +
      `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  };
  let body = '';
  const entry = fileAt(reqPath);
  if (entry) body += item(entry.path, false, entry.size, entry.mtime, false, `${entry.id}-${entry.size}-${entry.mtime}`);
  else if (reqPath === README_PATH && hasVirtualReadme()) {
    body += item(README_PATH, false, Buffer.byteLength(README_TEXT), Date.now(), false, 'leia-me');
  } else {
    body += item(reqPath, true, 0, Date.now(), reqPath === '/');
    if (!String(depth).startsWith('0')) {
      const { folders, files } = childrenOf(reqPath);
      for (const f of folders) body += item(f, true, 0, Date.now(), false);
      for (const f of files) body += item(f.path, false, f.size, f.mtime, false, `${f.id}-${f.size}-${f.mtime}`);
      if (reqPath === '/' && hasVirtualReadme()) {
        body += item(README_PATH, false, Buffer.byteLength(README_TEXT), Date.now(), false, 'leia-me');
      }
    }
  }
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`;
}
async function handleDav(req, res, url) {
  const prefix = davPrefix();
  const reqPath = normPath(url.pathname.slice(prefix.length) || '/');
  const method = req.method.toUpperCase();
  const send = (code, body, type) => {
    res.writeHead(code, type ? { 'Content-Type': type } : {});
    res.end(body);
  };
  try {
    if (method === 'OPTIONS') {
      res.writeHead(200, {
        DAV: '1, 2', 'MS-Author-Via': 'DAV', 'Content-Length': '0',
        Allow: 'OPTIONS, PROPFIND, GET, HEAD, PUT, DELETE, MKCOL, MOVE, LOCK, UNLOCK, PROPPATCH'
      });
      return res.end();
    }
    if (method === 'PROPFIND') {
      req.resume();
      const entry = fileAt(reqPath);
      if (!entry && !isFolder(reqPath) && !(reqPath === README_PATH && hasVirtualReadme())) return send(404, 'Não encontrado');
      const quota = reqPath === '/' ? await totalQuota() : null;
      return send(207, propfindXml(reqPath, req.headers.depth || '1', quota), 'application/xml; charset=utf-8');
    }
    if (method === 'GET' || method === 'HEAD') {
      if (reqPath === README_PATH && hasVirtualReadme()) {
        const buf = Buffer.from(README_TEXT, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(buf.length) });
        return res.end(method === 'HEAD' ? undefined : buf);
      }
      const entry = fileAt(reqPath);
      if (!entry) {
        if (isFolder(reqPath)) {
          if (method === 'HEAD') { res.writeHead(200, { 'Content-Type': 'httpd/unix-directory' }); return res.end(); }
          return send(405, 'É uma pasta. Abre pelo Explorador de Arquivos.');
        }
        return send(404, 'Não encontrado');
      }
      let range = null;
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (m) range = { start: Number(m[1]), end: m[2] ? Number(m[2]) : entry.size - 1 };
      const len = range ? Math.min(range.end, entry.size - 1) - range.start + 1 : entry.size;
      res.writeHead(range ? 206 : 200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': String(len),
        'Accept-Ranges': 'bytes',
        ...(range ? { 'Content-Range': `bytes ${range.start}-${range.start + len - 1}/${entry.size}` } : {})
      });
      if (method === 'HEAD' || entry.size === 0) return res.end();
      for await (const chunk of fileBytes(entry, range)) {
        if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
      }
      return res.end();
    }
    if (method === 'PUT') {
      if (reqPath === '/' || isFolder(reqPath) && !fileAt(reqPath)) { req.resume(); return send(405, 'Destino é uma pasta'); }
      // confere conta/espaço antes de receber o arquivo, pra recusar com
      // explicação em vez de aceitar e falhar depois
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared >= 0) await planParts(declared);
      const tmp = path.join(TMP_DIR, 'up-' + uid());
      let size = 0;
      const ws = fs.createWriteStream(tmp);
      try {
        for await (const chunk of req) { size += chunk.length; if (!ws.write(chunk)) await new Promise(r => ws.once('drain', r)); }
        await new Promise((resolve, reject) => ws.end(err => err ? reject(err) : resolve()));
        const existed = !!fileAt(reqPath);
        // aceita e responde já; envio pras contas vai em segundo plano
        await acceptUpload(reqPath, tmp, size);
        return send(existed ? 204 : 201, '');
      } catch (e) {
        try { ws.destroy(); } catch {}
        try { fs.unlinkSync(tmp); } catch {}
        throw e;
      }
    }
    if (method === 'DELETE') {
      req.resume();
      if (reqPath === README_PATH && hasVirtualReadme()) {
        return send(403, 'Este LEIA-ME some sozinho quando tu conectar a primeira conta no programa.');
      }
      const entry = fileAt(reqPath);
      if (entry) { await deleteFile(entry); return send(204, ''); }
      if (reqPath !== '/' && isFolder(reqPath)) {
        const inside = state.files.filter(f => f.path.startsWith(reqPath + '/'));
        for (const f of inside) await deleteFile(f);
        state.folders = state.folders.filter(f => f !== reqPath && !f.startsWith(reqPath + '/'));
        saveState();
        return send(204, '');
      }
      return send(404, 'Não encontrado');
    }
    if (method === 'MKCOL') {
      req.resume();
      if (fileAt(reqPath) || isFolder(reqPath)) return send(405, 'Já existe');
      state.folders.push(reqPath);
      ensureParentFolders(reqPath + '/x');
      saveState();
      return send(201, '');
    }
    if (method === 'MOVE') {
      req.resume();
      const dest = req.headers.destination || '';
      const destRaw = new URL(dest, 'http://127.0.0.1').pathname;
      const destPath = normPath((destRaw.startsWith(prefix) ? destRaw.slice(prefix.length)
        : destRaw.startsWith('/dav-upload') ? destRaw.slice('/dav-upload'.length) : destRaw) || '/');
      if (reqPath === README_PATH && hasVirtualReadme()) {
        return send(403, 'Este LEIA-ME some sozinho quando tu conectar a primeira conta no programa.');
      }
      const entry = fileAt(reqPath);
      if (entry) {
        const clash = fileAt(destPath);
        if (clash && clash.id !== entry.id && String(req.headers.overwrite || '').toUpperCase() === 'F') {
          return send(412, 'Já existe um arquivo com esse nome no destino.');
        }
        if (clash && clash.id !== entry.id) await deleteFile(clash);
        entry.path = destPath;
        ensureParentFolders(destPath);
        saveState();
        return send(clash ? 204 : 201, '');
      }
      if (reqPath !== '/' && isFolder(reqPath)) {
        for (const f of state.files) if (f.path.startsWith(reqPath + '/')) f.path = destPath + f.path.slice(reqPath.length);
        state.folders = state.folders.map(f => f === reqPath || f.startsWith(reqPath + '/') ? destPath + f.slice(reqPath.length) : f);
        if (!state.folders.includes(destPath)) state.folders.push(destPath);
        saveState();
        return send(201, '');
      }
      return send(404, 'Não encontrado');
    }
    if (method === 'LOCK') {
      // o Explorador do Windows testa LOCK antes de gravar e pode recusar a
      // cópia se a resposta vier incompleta: lockroot e header Lock-Token
      // são obrigatórios pra ele aceitar
      for await (const chunk of req) { void chunk; }
      const token = 'opaquelocktoken:' + uid();
      const lockRoot = xmlEsc(prefix + reqPath.split('/').map(encodeURIComponent).join('/').replace(/%2F/g, '/'));
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
      return res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>` +
        `<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth>` +
        `<D:owner><D:href>RC Armazenamento</D:href></D:owner><D:timeout>Second-600</D:timeout>` +
        `<D:locktoken><D:href>${token}</D:href></D:locktoken>` +
        `<D:lockroot><D:href>${lockRoot}</D:href></D:lockroot>` +
        `</D:activelock></D:lockdiscovery></D:prop>`);
    }
    if (method === 'UNLOCK') { req.resume(); return send(204, ''); }
    if (method === 'PROPPATCH') {
      req.resume();
      return send(207, `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${xmlEsc(prefix + reqPath)}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`, 'application/xml; charset=utf-8');
    }
    req.resume();
    return send(405, 'Método não suportado');
  } catch (e) {
    logLine(`ERRO na unidade: ${method} ${reqPath} — ${e.message}`);
    if (!res.headersSent) {
      const noSpace = e.message.includes('Espaço livre') || e.message.includes('Nenhuma conta');
      send(noSpace ? 507 : 500, e.message, 'text/plain; charset=utf-8');
    } else res.destroy();
  }
}

// ---------- montar/desmontar unidade (Windows) ----------
function run(cmd, args, timeoutMs = 30000) {
  return new Promise(resolve => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && typeof err.code === 'number' ? err.code : 0,
        out: String(stdout || ''), err: String(stderr || (err && err.message) || '') });
    });
  });
}
let mountedLetter = null;
async function mountDrive(letter) {
  if (!IS_WIN) throw new Error('Montar unidade só funciona no Windows. Aqui o servidor WebDAV está em http://127.0.0.1:' + PORT + davPrefix());
  letter = String(letter || state.settings.letter || 'R').toUpperCase().replace(':', '');
  if (!/^[A-Z]$/.test(letter)) throw new Error('Letra de unidade inválida.');
  await run('net.exe', ['use', letter + ':', '/delete', '/y']);
  const url = `http://127.0.0.1:${PORT}${davPrefix()}`;
  const r = await run('net.exe', ['use', letter + ':', url, '/persistent:no']);
  if (!r.ok) throw new Error('Windows recusou montar a unidade ' + letter + ': ' + (r.err || r.out).trim().slice(0, 300) +
    ' Confere se a letra está livre e se o serviço WebClient está ativo.');
  // nome bonito no Explorador (a chave inclui a porta no formato do Windows)
  for (const host of [`##127.0.0.1@${PORT}`, '##127.0.0.1']) {
    const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MountPoints2\\${host}#dav-${state.settings.token}`;
    await run('reg.exe', ['add', key, '/v', '_LabelFromReg', '/t', 'REG_SZ', '/d', 'RC Armazenamento', '/f']);
  }
  mountedLetter = letter;
  state.settings.letter = letter;
  saveState();
  logLine(`Unidade ${letter}: montada.`);
  return letter;
}
async function unmountDrive() {
  if (!IS_WIN) return;
  const letter = mountedLetter || state.settings.letter || 'R';
  await run('net.exe', ['use', letter + ':', '/delete', '/y']);
  mountedLetter = null;
}
// Limite padrão do WebClient do Windows: arquivo acima de ~50 MB pelo
// Explorador é recusado pelo próprio Windows antes de chegar aqui
// (FileSizeLimitInBytes). Ler o valor real pra avisar em vez de falhar mudo.
let webClientCache = { exp: 0, value: null };
async function readWebClient() {
  if (!IS_WIN) return { known: false, limitBytes: null, timeoutSec: null, ok: true };
  if (webClientCache.value && webClientCache.exp > Date.now()) return webClientCache.value;
  const key = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters';
  const readDword = async name => {
    const r = await run('reg.exe', ['query', key, '/v', name]);
    const m = /0x([0-9a-fA-F]+)/.exec(r.out || '');
    return m ? parseInt(m[1], 16) : null;
  };
  const limitBytes = await readDword('FileSizeLimitInBytes');
  const timeoutSec = await readDword('SendReceiveTimeoutInSec');
  const effective = limitBytes === null ? 50000000 : limitBytes; // padrão do Windows
  const value = {
    known: true, limitBytes: effective, timeoutSec,
    ok: effective >= 1024 ** 3 // liberado de verdade (botão admin já rodou)
  };
  webClientCache = { exp: Date.now() + 30000, value };
  return value;
}
// Script elevado + comando de elevação. EncodedCommand (base64 UTF-16LE)
// elimina o problema clássico de aspas/caminho com espaço no ArgumentList,
// que fazia o PowerShell abrir e fechar sem fazer nada. O script grava
// log em arquivo e, se der erro, mostra a mensagem e espera Enter —
// nunca fecha mudo. Exportado pra teste conferir o comando gerado.
function buildLargeFilesElevation(dataDir) {
  const logPath = path.join(dataDir, 'liberar-arquivos-grandes.log');
  const psQuote = v => "'" + String(v).replace(/'/g, "''") + "'";
  const inner = [
    "$ErrorActionPreference = 'Stop'",
    `$log = ${psQuote(logPath)}`,
    "function Registra($m) { $linha = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $m; Write-Host $linha; Add-Content -LiteralPath $log -Value $linha -Encoding UTF8 }",
    "try {",
    "  Registra 'Liberando arquivos grandes no Windows (administrador)...'",
    "  $key = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters'",
    "  if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }",
    "  $reg = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters', $true)",
    "  if ($null -eq $reg) { throw 'Nao consegui abrir a chave do WebClient no registro.' }",
    // DWord no .NET é Int32 com sinal: 0xffffffff (máximo do
    // FileSizeLimitInBytes) grava como [int]-1. [uint32]4294967295
    // estoura a conversão e o SetValue recusa (bug real na v3.0.2).
    "  $reg.SetValue('FileSizeLimitInBytes', [int]-1, [Microsoft.Win32.RegistryValueKind]::DWord)",
    "  $reg.SetValue('SendReceiveTimeoutInSec', [int]3600, [Microsoft.Win32.RegistryValueKind]::DWord)",
    "  $reg.SetValue('BasicAuthLevel', [int]2, [Microsoft.Win32.RegistryValueKind]::DWord)",
    "  $reg.Close()",
    "  Registra 'Registro ajustado: limite de arquivo pelo Explorador liberado.'",
    "  try { Set-Service WebClient -StartupType Automatic; Restart-Service WebClient -Force; Registra 'Servico WebClient reiniciado.' }",
    "  catch { Registra ('Aviso: nao consegui reiniciar o servico WebClient agora (' + $_.Exception.Message + '). Reinicia o PC pra valer.') }",
    "  Registra 'Pronto. Pode fechar esta janela.'",
    "  Start-Sleep -Seconds 2",
    "  exit 0",
    "} catch {",
    "  Registra ('ERRO: ' + $_.Exception.Message)",
    "  Write-Host ''",
    "  Write-Host 'Deu erro ao liberar. Tira print desta janela e manda pro Pepe.' -ForegroundColor Red",
    "  Read-Host 'Aperta Enter pra fechar'",
    "  exit 1",
    "}"
  ].join('\r\n');
  const innerEncoded = Buffer.from(inner, 'utf16le').toString('base64');
  const outer = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    "  $exe = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'",
    `  $args = @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${innerEncoded}')`,
    "  $p = Start-Process -FilePath $exe -Verb RunAs -Wait -PassThru -WindowStyle Normal -ArgumentList $args",
    "  exit $p.ExitCode",
    "} catch {",
    "  Write-Error ('ELEVACAO_RECUSADA: ' + $_.Exception.Message)",
    "  exit 1223",
    "}"
  ].join('\r\n');
  const outerEncoded = Buffer.from(outer, 'utf16le').toString('base64');
  return { logPath, inner, outer,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', outerEncoded] };
}
async function enableLargeFiles() {
  if (!IS_WIN) throw new Error('Só no Windows.');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const { logPath, args } = buildLargeFilesElevation(DATA_DIR);
  try { fs.writeFileSync(logPath, '', 'utf8'); } catch {}
  logLine('Liberar arquivos grandes: pedindo administrador (UAC)…');
  // UAC + reinício do serviço pode demorar: timeout folgado (o de 30 s
  // matava o processo no meio e parecia que "abriu e fechou").
  const r = await run('powershell.exe', args, 180000);
  webClientCache = { exp: 0, value: null };
  const after = await readWebClient();
  let logTxt = '';
  try { logTxt = fs.readFileSync(logPath, 'utf8').trim(); } catch {}
  if (logTxt) logLine('Liberar arquivos grandes (log): ' + logTxt.replace(/\s*\n\s*/g, ' | '));
  if (!after.ok) {
    const detalhe = (r.err || r.out || '').trim().replace(/\s+/g, ' ').slice(0, 300);
    const cancelado = r.code === 1223 || /ELEVACAO_RECUSADA|cancel/i.test(detalhe);
    logLine(`Liberar arquivos grandes não confirmou (código ${r.code}): limite continua ${fmtBytes(after.limitBytes || 0)}. ${detalhe}`);
    throw new Error(cancelado
      ? 'O aviso de administrador do Windows (UAC) foi cancelado ou negado, então nada foi liberado. Clica de novo e aprova o aviso (Sim).'
      : `O Windows não liberou os arquivos grandes (código ${r.code}). Limite atual pelo Explorador: ${fmtBytes(after.limitBytes || 0)}.` +
        (logTxt ? ` Detalhe do Windows: ${logTxt.split('\n').pop()}` : detalhe ? ` Detalhe: ${detalhe}` : ' Tenta de novo; se repetir, manda print do Registro.'));
  }
  logLine(`Arquivos grandes liberados no Windows: limite agora ${fmtBytes(after.limitBytes)}.`);
  return after;
}
// Avisos em pt-BR claro pra unidade nunca falhar muda
async function computeWarnings() {
  const warnings = [];
  const qs = await allQuotas();
  const total = await totalQuota();
  if (!state.accounts.length) {
    warnings.push('NENHUMA conta conectada: conecta o Telegram (ilimitado) ou outra conta na aba Contas antes de enviar arquivos.');
  } else if (total.ok === 0) {
    warnings.push('Nenhuma conta respondeu agora. Confere o erro em cada conta abaixo (credencial expirada?) — sem conta respondendo, a unidade fica sem espaço e a cópia falha.');
  } else if (!total.unlimited && total.free <= 0) {
    warnings.push('Espaço livre somado é zero. Apaga algo ou conecta outra conta antes de copiar.');
  }
  for (const q of qs) if (q.error) warnings.push(`Conta ${PROVIDER_NAME[q.acc.provider]} (${q.acc.label}) com erro: ${q.error}`);
  const wc = await readWebClient();
  if (wc.known && !wc.ok) {
    warnings.push(`O Windows ainda limita arquivo pelo Explorador a ${fmtBytes(wc.limitBytes)} (limite padrão dele). Pra copiar arquivo maior, clica em "Liberar arquivos grandes (admin)" e aprova o aviso do Windows. Arquivo menor que isso já copia normal.`);
  }
  const pending = state.files.filter(f => f.pendingTmp);
  const failed = state.files.filter(f => f.pendingError);
  if (pending.length) warnings.push(`${pending.length} arquivo(s) ainda enviando pras contas em segundo plano. Não fecha o programa até terminar.`);
  for (const f of failed) warnings.push(`Envio de ${f.path} falhou: ${f.pendingError} O arquivo está guardado neste PC; usa "Tentar de novo" na lista.`);
  return { warnings, total, webClient: wc };
}


const MIME = {
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8', zip: 'application/zip'
};
function mimeOf(name) {
  return MIME[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';
}

// ---------- API local da interface ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
};
// ---------- envio por caminho real do disco (app desktop) ----------
// Na janela do programa, arrastar/selecionar entrega o caminho de verdade:
// o arquivo é copiado (ou linkado) pra fila sem passar bytes pela interface
// e sem tocar no original. Pastas são varridas com subpastas, na ordem.
async function stageLocalPaths(items, destFolder) {
  const destBase = normPath(destFolder || '/');
  const results = [];
  const queue = [];
  for (const item of items) {
    const localPath = String(item?.path || '');
    const rel = String(item?.rel || path.basename(localPath)).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!localPath || !path.isAbsolute(localPath)) { results.push({ rel, ok: false, error: 'Caminho inválido.' }); continue; }
    let st;
    try { st = fs.statSync(localPath); } catch { results.push({ rel, ok: false, error: 'Arquivo não encontrado no disco.' }); continue; }
    if (st.isDirectory()) {
      const walk = dir => {
        for (const name of fs.readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
          const full = path.join(dir, name);
          const s = fs.statSync(full);
          if (s.isDirectory()) walk(full);
          else if (s.isFile()) queue.push({ full, rel: rel + '/' + path.relative(localPath, full).split(path.sep).join('/'), size: s.size });
        }
      };
      try { walk(localPath); } catch (e) { results.push({ rel, ok: false, error: e.message }); }
    } else if (st.isFile()) {
      queue.push({ full: localPath, rel, size: st.size });
    } else {
      results.push({ rel, ok: false, error: 'Não é arquivo nem pasta.' });
    }
  }
  for (const q of queue) { // ordem da lista, um aceite por vez
    const virtualPath = normPath((destBase === '/' ? '' : destBase) + '/' + q.rel);
    const tmp = path.join(TMP_DIR, 'stage-' + crypto.randomBytes(8).toString('hex') + '.bin');
    try {
      try { fs.linkSync(q.full, tmp); } // mesmo disco: instantâneo, original intacto
      catch { await pipeline(fs.createReadStream(q.full), fs.createWriteStream(tmp)); }
      const entry = await acceptUpload(virtualPath, tmp, q.size);
      results.push({ rel: q.rel, path: virtualPath, ok: true, id: entry.id, size: q.size });
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      results.push({ rel: q.rel, path: virtualPath, ok: false, error: e.message });
    }
  }
  return results;
}
async function handleApi(req, res, url) {
  const route = url.pathname;
  try {
    // Identidade do motor: a janela confere isto antes de carregar a
    // interface, pra nunca mostrar a tela de uma versão antiga que
    // ficou aberta ocupando a porta.
    if (route === '/api/health' && req.method === 'GET') {
      return json(res, 200, { app: 'rc-armazenamento', version: VERSION, port: PORT });
    }
    if (route === '/api/state' && req.method === 'GET') {
      const qs = await allQuotas();
      const accounts = qs.map(({ acc, quota, error }) => ({
        id: acc.id, provider: acc.provider, name: PROVIDER_NAME[acc.provider], label: acc.label,
        quota, error: error || null, usedByIndex: indexUsage(acc.id)
      }));
      const { warnings, total, webClient } = await computeWarnings();
      return json(res, 200, {
        version: VERSION, accounts, total, mountedLetter, warnings, webClient,
        letter: state.settings.letter, isWindows: IS_WIN,
        settings: { uploadConcurrency: uploadConcurrency(), updateRepo: updateRepo() },
        update: updateStatus,
        uploadQueue: { active: activeUploads.size, queued: pendingQueue.length, concurrency: uploadConcurrency() },
        log: logTail(40),
        folders: state.folders,
        files: state.files.map(f => ({
          id: f.id, path: f.path, size: f.size, mtime: f.mtime, parts: (f.parts || []).length,
          providers: [...new Set((f.parts || []).map(p => PROVIDER_NAME[accountById(p.accountId)?.provider] || 'conta desconectada'))],
          pending: !!f.pendingTmp, pendingError: f.pendingError || null,
          uploadProgress: f.uploadProgress || null,
          uploadState: activeUploads.has(f.id) ? 'enviando' : pendingQueue.includes(f.id) ? 'na fila' : null,
          queuePosition: pendingQueue.includes(f.id) ? pendingQueue.indexOf(f.id) + 1 : null
        })).sort((a, b) => a.path.localeCompare(b.path))
      });
    }
    if (route === '/api/settings' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.uploadConcurrency !== undefined) {
        const n = Math.floor(Number(b.uploadConcurrency));
        if (!Number.isFinite(n) || n < 1 || n > 10) throw new Error('Quantos enviar ao mesmo tempo precisa ser de 1 a 10.');
        state.settings.uploadConcurrency = n;
      }
      if (b.updateRepo !== undefined) {
        const repo = String(b.updateRepo || '').trim();
        if (!validUpdateRepo(repo)) throw new Error('Repositório de atualização inválido. Usa o formato dono/repo.');
        state.settings.updateRepo = repo;
        updateStatus = { checkedAt: null, available: false, currentVersion: VERSION, repo };
      }
      saveState();
      pumpPending(); // se aumentou, já começa os próximos da fila
      return json(res, 200, { ok: true, settings: { uploadConcurrency: uploadConcurrency(), updateRepo: updateRepo() } });
    }
    if (route === '/api/stage-paths' && req.method === 'POST') {
      const b = await readBody(req);
      const items = Array.isArray(b.items) ? b.items.slice(0, 5000) : [];
      if (!items.length) throw new Error('Nenhum arquivo pra enviar.');
      const results = await stageLocalPaths(items, b.destFolder || '/');
      return json(res, 200, { ok: results.every(r => r.ok), results });
    }
    if (route === '/api/update/check' && req.method === 'POST') {
      await readBody(req).catch(() => ({}));
      const status = await refreshUpdateStatus();
      return json(res, 200, { ok: true, update: status });
    }
    if (route === '/api/update/apply' && req.method === 'POST') {
      if (req.headers['x-rcarm-update'] !== '1') throw new Error('Confirmação de atualização inválida.');
      await readBody(req).catch(() => ({}));
      const status = updateStatus.available ? updateStatus : await refreshUpdateStatus();
      if (!status.available) throw new Error(status.error || 'Nenhuma atualização disponível agora.');
      if (!status.canAutoApply) throw new Error('A release não tem RC-Armazenamento.exe pra atualizar sozinho. Abre a página da release e baixa manualmente.');
      const result = await applyUpdate(status);
      return json(res, 200, { ok: true, ...result });
    }
    if (route === '/api/accounts' && req.method === 'POST') {
      const b = await readBody(req);
      const provider = String(b.provider || '');
      if (!PROVIDERS[provider] || provider === 'google') throw new Error('Plataforma inválida.');
      const acc = { id: uid(), provider, label: String(b.label || PROVIDER_NAME[provider]), creds: b.creds || {} };
      if (provider === 'infinicloud' && !/^https:\/\//.test(acc.creds.base || '')) throw new Error('Cola a URL WebDAV da InfiniCLOUD (https://.../dav).');
      if (provider === 'webdav' && !/^https?:\/\//.test(acc.creds.base || '')) throw new Error('Cola a URL WebDAV (https://...).');
      if (provider === 'local' && !acc.creds.path) throw new Error('Escolhe a pasta.');
      if (provider === 'telegram') throw new Error('Telegram agora conecta na tua conta pessoal pelo QR Code: usa o botão “Conectar pelo QR Code” aqui embaixo.');
      const quota = await providerOf(acc).quota(acc); // valida a credencial de verdade
      if (provider === 'telegram' && quota.chatTitle) acc.label = quota.chatTitle;
      state.accounts.push(acc);
      saveState();
      quotaCache.clear();
      return json(res, 200, { ok: true, quota });
    }
    if (route === '/api/telegram/qr/start' && req.method === 'POST') {
      const b = await readBody(req);
      if (!Number(b.apiId) || !String(b.apiHash || '').trim()) throw new Error('Cola o api_id e o api_hash (cria em my.telegram.org → API development tools).');
      await tgStartQrLogin(Number(b.apiId), String(b.apiHash).trim());
      return json(res, 200, { ok: true });
    }
    if (route === '/api/telegram/qr/status' && req.method === 'GET') {
      const p = pendingTgLogin;
      return json(res, 200, { ok: true, state: p ? p.state : 'idle', qrDataUrl: p ? p.qrDataUrl : null, error: p ? p.error : null, passwordHint: p ? p.passwordHint : '' });
    }
    if (route === '/api/telegram/qr/password' && req.method === 'POST') {
      const b = await readBody(req);
      if (!pendingTgLogin || !pendingTgLogin.passwordResolve) throw new Error('Nenhum login aguardando senha agora.');
      pendingTgLogin.passwordResolve(String(b.password || ''));
      pendingTgLogin.passwordResolve = null;
      pendingTgLogin.state = 'waiting';
      return json(res, 200, { ok: true });
    }
    if (route === '/api/telegram/phone' && req.method === 'POST') {
      const b = await readBody(req);
      if (!Number(b.apiId) || !String(b.apiHash || '').trim()) throw new Error('Cola o api_id e o api_hash (cria em my.telegram.org → API development tools).');
      if (!b.phone || !b.code) throw new Error('Cola o número com DDI (ex.: +55...) e o código que chegou no Telegram.');
      await tgStartPhoneLogin(Number(b.apiId), String(b.apiHash).trim(), String(b.phone).trim(), String(b.code).trim(), String(b.password || ''));
      return json(res, 200, { ok: true });
    }
    if (route === '/api/accounts/delete' && req.method === 'POST') {
      const b = await readBody(req);
      const inUse = state.files.some(f => [...(f.parts || []), ...(f.oldParts || [])].some(p => p.accountId === b.id));
      if (inUse) throw new Error('Esta conta guarda partes de arquivos da unidade. Apaga ou move os arquivos antes de desconectar.');
      state.accounts = state.accounts.filter(a => a.id !== b.id);
      saveState();
      quotaCache.clear();
      return json(res, 200, { ok: true });
    }
    if (route === '/api/google/start' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.clientId || !b.clientSecret) throw new Error('Cola o Client ID e o Client Secret do teu projeto no Google Cloud.');
      pendingGoogle = { clientId: String(b.clientId).trim(), clientSecret: String(b.clientSecret).trim(), label: String(b.label || 'Google Drive') };
      const redirect = `http://127.0.0.1:${PORT}/oauth/callback`;
      const auth = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: pendingGoogle.clientId, redirect_uri: redirect, response_type: 'code',
        scope: 'openid email https://www.googleapis.com/auth/drive.file',
        access_type: 'offline', prompt: 'consent select_account'
      });
      return json(res, 200, { url: auth, redirect });
    }
    if (route === '/api/mount' && req.method === 'POST') {
      const b = await readBody(req);
      const letter = await mountDrive(b.letter);
      const { warnings } = await computeWarnings();
      return json(res, 200, { ok: true, letter, warnings });
    }
    if (route === '/api/unmount' && req.method === 'POST') {
      await unmountDrive();
      return json(res, 200, { ok: true });
    }
    if (route === '/api/large-files' && req.method === 'POST') {
      // desmonta antes (o serviço WebClient reinicia no processo) e remonta
      // depois, pra ele não precisar fazer isso na mão
      const wasMounted = mountedLetter;
      if (wasMounted) await unmountDrive();
      try {
        const after = await enableLargeFiles();
        let letter = null;
        if (wasMounted) letter = await mountDrive(wasMounted).catch(e => { logLine('Remontar após liberar falhou: ' + e.message); return null; });
        return json(res, 200, { ok: true, limitBytes: after.limitBytes, letter });
      } catch (e) {
        if (wasMounted) await mountDrive(wasMounted).catch(() => {});
        throw e;
      }
    }
    if (route === '/api/pending/retry' && req.method === 'POST') {
      const b = await readBody(req);
      const entry = state.files.find(f => f.id === b.id);
      if (!entry || !entry.pendingTmp) throw new Error('Este arquivo não está aguardando envio.');
      entry.pendingError = null;
      saveState();
      queuePending(entry.id);
      return json(res, 200, { ok: true });
    }
    if (route === '/api/log' && req.method === 'GET') {
      return json(res, 200, { log: logTail(80), logFile: LOG_FILE });
    }
    if (route === '/api/files/delete' && req.method === 'POST') {
      const b = await readBody(req);
      const entry = state.files.find(f => f.id === b.id);
      if (!entry) throw new Error('Arquivo não encontrado.');
      await deleteFile(entry);
      return json(res, 200, { ok: true });
    }

    if (route === '/api/files/download' && req.method === 'GET') {
      const entry = state.files.find(f => f.id === url.searchParams.get('id'));
      if (!entry) return json(res, 404, { error: 'Arquivo não encontrado.' });
      const name = entry.path.split('/').pop();
      const inline = url.searchParams.get('inline') === '1';
      let range = null;
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (m && entry.size > 0) range = { start: Number(m[1]), end: m[2] ? Number(m[2]) : entry.size - 1 };
      const len = range ? Math.min(range.end, entry.size - 1) - range.start + 1 : entry.size;
      res.writeHead(range ? 206 : 200, {
        'Content-Type': mimeOf(name),
        'Content-Length': String(Math.max(0, len)),
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
        ...(range ? { 'Content-Range': `bytes ${range.start}-${range.start + len - 1}/${entry.size}` } : {})
      });
      if (entry.size === 0) return res.end();
      for await (const chunk of fileBytes(entry, range)) {
        if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
      }
      return res.end();
    }
    if (route === '/api/folders' && req.method === 'POST') {
      const b = await readBody(req);
      const folder = normPath(b.path || '/');
      if (folder === '/') throw new Error('Nome de pasta inválido.');
      if (fileAt(folder)) throw new Error('Já existe um arquivo com esse nome.');
      if (!state.folders.includes(folder)) state.folders.push(folder);
      ensureParentFolders(folder + '/x');
      saveState();
      scheduleTelegramIndexSync();
      return json(res, 200, { ok: true, folder });
    }
    if (route === '/api/folders/delete' && req.method === 'POST') {
      const b = await readBody(req);
      const folder = normPath(b.path || '/');
      if (folder === '/') throw new Error('Não dá pra apagar a raiz.');
      const inside = state.files.filter(f => f.path.startsWith(folder + '/'));
      for (const f of inside) await deleteFile(f);
      state.folders = state.folders.filter(f => f !== folder && !f.startsWith(folder + '/'));
      saveState();
      scheduleTelegramIndexSync();
      return json(res, 200, { ok: true, deleted: inside.length });
    }
    if (route === '/api/files/move' && req.method === 'POST') {
      const b = await readBody(req);
      const entry = state.files.find(f => f.id === b.id);
      if (!entry) throw new Error('Arquivo não encontrado.');
      const dest = normPath(b.path || '/');
      if (dest === '/') throw new Error('Caminho de destino inválido.');
      const clash = fileAt(dest);
      if (clash && clash.id !== entry.id) throw new Error('Já existe um arquivo nesse caminho.');
      entry.path = dest;
      ensureParentFolders(dest);
      saveState();
      scheduleTelegramIndexSync();
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Rota não encontrada.' });
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
}
let pendingGoogle = null;
async function handleOAuthCallback(req, res, url) {
  const code = url.searchParams.get('code');
  const page = (title, msg) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>${title}</title><body style="font-family:Segoe UI,Arial;background:#0b1220;color:#e8eef7;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1>${title}</h1><p>${msg}</p></div></body></html>`);
  };
  try {
    if (!code || !pendingGoogle) throw new Error('Autorização incompleta. Tenta conectar de novo no programa.');
    const redirect = `http://127.0.0.1:${PORT}/oauth/callback`;
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: pendingGoogle.clientId, client_secret: pendingGoogle.clientSecret,
        redirect_uri: redirect, grant_type: 'authorization_code'
      })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.refresh_token) throw new Error('Google não devolveu a autorização (' + (d.error_description || d.error || r.status) + '). Confere o redirect ' + redirect + ' cadastrado no Google Cloud.');
    const acc = {
      id: uid(), provider: 'google', label: pendingGoogle.label,
      creds: {
        clientId: pendingGoogle.clientId, clientSecret: pendingGoogle.clientSecret,
        refreshToken: d.refresh_token, accessToken: d.access_token,
        expiresAt: Date.now() + (d.expires_in || 3600) * 1000
      }
    };
    const quota = await googleProvider.quota(acc).catch(() => null);
    if (quota?.email) acc.label = quota.email;
    state.accounts.push(acc);
    saveState();
    quotaCache.clear();
    pendingGoogle = null;
    page('Conta conectada', 'Pode fechar esta aba e voltar pro RC Armazenamento.');
  } catch (e) {
    page('Não deu certo', xmlEsc(e.message));
  }
}

// ---------- interface (página local) ----------
const UI_HTML = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>RC Armazenamento</title>
<style>
:root{--bg:#0b1220;--card:#111a2e;--line:#22304d;--txt:#e8eef7;--mut:#93a4bd;--acc:#22c55e;--acc2:#38bdf8;--err:#f87171}
*{box-sizing:border-box}body{margin:0;font-family:Segoe UI,Arial,sans-serif;background:var(--bg);color:var(--txt)}
header{display:flex;align-items:center;gap:12px;padding:14px 22px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--bg);z-index:5}
.logo{width:38px;height:38px;border-radius:10px;background:linear-gradient(135deg,var(--acc),var(--acc2));display:grid;place-items:center;font-weight:800;color:#06240f}
h1{font-size:20px;margin:0}main{max-width:1080px;margin:0 auto;padding:20px}
nav{display:flex;gap:8px;margin-left:auto;flex-wrap:wrap}
nav button{background:#1b2947;color:var(--txt)}nav button.on{background:var(--acc);color:#06240f}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin-bottom:16px}
.bar{height:12px;background:#1b2947;border-radius:99px;overflow:hidden}.bar>i{display:block;height:100%;background:linear-gradient(90deg,var(--acc2),var(--acc));transition:width .2s}
.mut{color:var(--mut)}button{background:var(--acc);color:#06240f;border:0;border-radius:9px;padding:10px 16px;font-weight:700;cursor:pointer}
button.ghost{background:#1b2947;color:var(--txt)}button.danger{background:#3b1d24;color:var(--err)}button:disabled{opacity:.5;cursor:wait}
input,select{background:#0d1628;color:var(--txt);border:1px solid var(--line);border-radius:9px;padding:10px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.grow{flex:1}
label{font-size:13px;color:var(--mut);display:block;margin:10px 0 4px}
table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}
#msg{white-space:pre-wrap}.err{color:var(--err)}.ok{color:var(--acc)}small{color:var(--mut)}
#drop{border:2px dashed var(--line);border-radius:14px;padding:34px;text-align:center;cursor:pointer}
#drop.over{border-color:var(--acc);background:#10241a}
.crumb button{background:none;color:var(--acc2);padding:4px 6px}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.8);display:none;place-items:center;z-index:20;padding:20px}
.modal.open{display:grid}.modal .box{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;max-width:900px;width:100%;max-height:90vh;overflow:auto}
video,audio{width:100%}img.preview{max-width:100%}iframe.preview{width:100%;height:70vh;border:0;background:#fff}
pre.preview{white-space:pre-wrap;max-height:70vh;overflow:auto}
.pill{font-size:12px;border:1px solid var(--line);border-radius:99px;padding:2px 8px;color:var(--mut)}
</style></head><body>
<header><div class="logo">RC</div><div><h1>RC Armazenamento</h1><small>Enviar, guardar e baixar teus arquivos · versão ${VERSION}</small></div>
<nav>
<button data-tab="enviar" class="on">Enviar</button>
<button data-tab="arquivos">Arquivos</button>
<button data-tab="contas">Contas</button>
<button data-tab="unidade">Unidade</button>
<button data-tab="registro">Registro</button>
</nav></header>
<main>
<div id="updateBox"></div>
<div id="warnings"></div>
<p id="msg"></p>

<section id="tab-enviar">
<div class="card">
<strong>Enviar arquivos</strong>
<p class="mut">Seleciona ou arrasta arquivos e pastas pra lista, confere e clica em enviar — igual ao GitHub Desktop. Vai por ordem da lista, um por vez por padrão. Com o Telegram conectado, vai pro teu canal privado (armazenamento ilimitado); arquivo grande é cortado automaticamente em partes de até 1 GB e remontado ao baixar/reproduzir.</p>
<p class="row"><label style="margin:0" for="uploadConcurrency">Enviar ao mesmo tempo</label>
<select id="uploadConcurrency" style="width:90px"></select>
<small>1 = um por um, na ordem da lista. Aumenta só se tua internet aguentar.</small></p>
<div id="drop">📁 Arrasta arquivos ou pastas pra cá<br><small>ou clica pra selecionar</small></div>
<input type="file" id="pickFiles" multiple hidden>
<input type="file" id="pickFolder" webkitdirectory hidden>
<p class="row"><button class="ghost" id="pickFilesBtn">Selecionar arquivos</button>
<button class="ghost" id="pickFolderBtn">Selecionar pasta</button>
<span class="grow"></span>
<label style="margin:0">Pasta de destino</label>
<input id="destFolder" value="/" style="width:220px" placeholder="/Videos">
</p>
<table><thead><tr><th>Estado</th><th>Arquivo</th><th>Tamanho</th><th>Destino</th><th>Progresso</th><th></th></tr></thead><tbody id="stage"></tbody></table>
<p class="row"><span id="stageTotal" class="mut">Nenhum arquivo na lista.</span><span class="grow"></span>
<button class="ghost" id="clearStage">Limpar lista</button>
<button id="sendBtn" disabled>Enviar</button></p>
<div class="bar"><i id="sendBar" style="width:0%"></i></div>
<small>Depois que a lista envia, o programa continua subindo pras contas em segundo plano. Acompanha em Arquivos: “enviando…” vira “guardado”.</small>
</div>
</section>

<section id="tab-arquivos" hidden>
<div class="card">
<div class="row"><strong class="grow">Meus arquivos</strong>
<input id="search" placeholder="Buscar em todas as pastas…" style="width:260px">
<button class="ghost" id="newFolderBtn">Nova pasta</button>
<button class="ghost" id="refreshBtn">Atualizar</button></div>
<p class="crumb" id="crumbs"></p>
<div id="folders" class="grid"></div>
<table><thead><tr><th>Nome</th><th>Tamanho</th><th>Guardado em</th><th>Estado</th><th>Ações</th></tr></thead><tbody id="files"></tbody></table>
</div>
</section>

<section id="tab-contas" hidden>
<div class="card"><strong>Contas conectadas</strong><div id="accounts" class="grid" style="margin-top:12px"></div></div>
<div class="card"><strong>Conectar conta</strong>
<label>Plataforma</label>
<select id="provider" style="width:100%">
<option value="telegram">Telegram — ilimitado (tua conta pessoal, QR Code)</option>
<option value="google">Google Drive (OAuth)</option>
<option value="blomp">Blomp — 40 GB (chave S3)</option>
<option value="drime">Drime — 20 GB (token)</option>
<option value="koofr">Koofr — 10 GB (WebDAV)</option>
<option value="infinicloud">InfiniCLOUD — 20 GB (WebDAV)</option>
<option value="webdav">WebDAV genérico</option>
<option value="local">Pasta deste PC</option>
</select>
<div id="form"></div>
<p><button id="connectBtn">Conectar</button></p>
<small>Credenciais ficam cifradas neste PC (DPAPI do Windows) e o envio vai direto daqui pra plataforma, sem passar por servidor nosso.</small>
</div>
</section>

<section id="tab-unidade" hidden>
<div class="card">
<div class="row"><div class="grow"><strong>Espaço total somado</strong><div class="mut" id="totalTxt">carregando…</div></div>
<select id="letter" style="width:90px"></select>
<button id="mountBtn">Montar unidade</button>
<button id="unmountBtn" class="ghost">Desmontar</button></div>
<div class="bar" style="margin-top:12px"><i id="totalBar" style="width:0%"></i></div>
<p><small>Depois de montar, a unidade aparece em “Este computador”, igual ao Google Drive, com a barra de espaço.
<span id="largeTxt">Pra copiar arquivo maior que 50 MB pelo Explorador, o Windows precisa liberar uma vez:</span>
<button id="largeBtn" class="ghost" style="padding:4px 10px">Liberar arquivos grandes (admin)</button></small></p>
</div>
</section>

<section id="tab-registro" hidden>
<div class="card"><strong>Atualizações</strong>
<p class="mut" id="updateTxt">Versão atual ${VERSION}. O programa confere sozinho se saiu versão nova no GitHub.</p>
<p class="row"><label style="margin:0" for="updateRepo">Repositório</label>
<input id="updateRepo" class="grow" placeholder="Rafael2Ca/rc-armazenamento-app">
<button class="ghost" id="saveUpdateRepoBtn">Salvar</button>
<button id="checkUpdateBtn">Procurar atualização</button></p>
<small>Pra funcionar: criar esse repositório no GitHub e publicar uma release com o arquivo RC-Armazenamento.exe. Quando sair versão maior, aparece o aviso aqui e no topo, com botão pra atualizar.</small></div>
<div class="card"><strong>Registro</strong> <small>se algo falhar, manda print disto junto com o tamanho do arquivo</small>
<pre id="log" style="white-space:pre-wrap;font-size:12px;color:var(--mut);max-height:420px;overflow:auto"></pre></div>
</section>
</main>

<div class="modal" id="previewModal"><div class="box">
<div class="row"><strong class="grow" id="previewTitle"></strong>
<a id="previewDownload" href="#"><button class="ghost">Baixar</button></a>
<button class="ghost" id="previewClose">Fechar</button></div>
<div id="previewBody" style="margin-top:14px"></div>
</div></div>

<script>
const $=id=>document.getElementById(id);
const fmt=n=>n==null||!isFinite(n)?'ilimitado':n>=1099511627776?(n/1099511627776).toFixed(1).replace('.',',')+' TB':n>=1073741824?(n/1073741824).toFixed(1).replace('.',',')+' GB':n>=1048576?(n/1048576).toFixed(1).replace('.',',')+' MB':n>=1024?Math.round(n/1024)+' KB':n+' B';
const esc=s=>String(s).replace(/[<>&"]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[c]));
function msg(t,cls){const m=$('msg');m.textContent=t;m.className=cls||''}
async function api(path,body){const r=await fetch(path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Erro');return d}
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{
 document.querySelectorAll('nav button').forEach(x=>x.classList.toggle('on',x===b));
 for(const t of ['enviar','arquivos','contas','unidade','registro']) $('tab-'+t).hidden=t!==b.dataset.tab;
 if(b.dataset.tab==='arquivos'||b.dataset.tab==='registro') refresh().catch(e=>msg(e.message,'err'));
});
function showTab(t){document.querySelector('nav button[data-tab="'+t+'"]').click()}

// ---------- lista de envio (estilo GitHub Desktop) ----------
let staged=[]; // {file, rel, status, progress, detail}
const STAGE_STATE={
 aguardando:{icon:'⏳',label:'aguardando'},
 fila:{icon:'⏳',label:'na fila'},
 enviando:{icon:'🔄',label:'enviando'},
 subindo:{icon:'🔄',label:'subindo pras contas'},
 sucesso:{icon:'✅',label:'enviado'},
 erro:{icon:'❌',label:'erro'}
};
const desktop=window.rcDesktop||null; // janela do programa (Electron): caminho real do disco
function localPathOf(file){try{return desktop&&desktop.getPathForFile?desktop.getPathForFile(file):''}catch{return ''}}
function addStaged(file,rel){staged.push({file,rel:rel||file.name,localPath:localPathOf(file),status:'aguardando',progress:0,detail:''});renderStage()}
function addStagedPath(p,rel,size){staged.push({file:{name:rel.split('/').pop(),size:size||0},rel,localPath:p,status:'aguardando',progress:0,detail:''});renderStage()}
function destOf(item){
 let d=$('destFolder').value.trim()||'/'; if(!d.startsWith('/'))d='/'+d; if(d.length>1&&d.endsWith('/'))d=d.slice(0,-1);
 return (d==='/'?'':d)+'/'+item.rel.replace(/^\\/+/, '');
}
function partsHint(item){
 const part=1024*1024*1024;
 return item.file.size>part?('será cortado em '+Math.ceil(item.file.size/part)+' partes de até 1 GB no Telegram'):'';
}
function renderStage(){
 $('stage').innerHTML=staged.map((s,i)=>{
  const st=STAGE_STATE[s.status]||STAGE_STATE.aguardando;
  const detail=s.detail||partsHint(s);
  return '<tr><td title="'+esc(st.label)+'"><span style="font-size:20px">'+st.icon+'</span><br><small>'+esc(st.label)+'</small></td>'+
  '<td>'+esc(s.rel)+'</td><td>'+fmt(s.file.size)+'</td><td class="mut">'+esc(destOf(s))+'</td>'+
  '<td><div class="bar" style="width:130px"><i id="prog'+i+'" style="width:'+(s.progress||0)+'%"></i></div><small id="progTxt'+i+'">'+esc(detail)+'</small></td>'+
  '<td><button class="ghost" onclick="unstage('+i+')">Tirar</button></td></tr>';
 }).join('')||'<tr><td colspan="6" class="mut">Lista vazia. Arrasta arquivos pra cá.</td></tr>';
 const total=staged.reduce((a,s)=>a+s.file.size,0);
 const pending=staged.filter(s=>s.status==='aguardando'||s.status==='erro').length;
 const done=staged.filter(s=>s.status==='sucesso').length;
 $('stageTotal').textContent=staged.length?staged.length+' arquivo(s) · '+fmt(total)+(done?' · ✅ '+done+' enviado(s)':''):'Nenhum arquivo na lista.';
 $('sendBtn').disabled=!pending;
 $('sendBtn').textContent=pending?('Enviar '+pending+' arquivo(s)'):'Enviar';
}
function syncStageStates(){
 if(!stateCache||!staged.length)return;
 let changed=false;
 for(const item of staged){
  if(!['subindo','fila','enviando'].includes(item.status))continue;
  const dest=destOf(item);
  const f=stateCache.files.find(x=>x.path===dest)
   ||stateCache.files.filter(x=>x.path.startsWith(dest+'/')).sort((a,b)=>(b.pending?1:0)-(a.pending?1:0))[0]; // pasta inteira
  if(!f)continue;
  if(f.pendingError){item.status='erro';item.detail=f.pendingError;changed=true}
  else if(f.pending){
   item.status=f.uploadState==='na fila'?'fila':'subindo';
   const p=f.uploadProgress;
   item.progress=p?p.percent:item.progress;
   item.detail=p?('parte '+p.partIndex+' de '+p.partCount+' · '+p.percent+'%'+(p.partCount>1?' · cortado automaticamente':'')):(f.queuePosition?'posição '+f.queuePosition+' na fila':'subindo pras contas…');
   changed=true;
  }else{item.status='sucesso';item.progress=100;item.detail='✅ enviado e guardado';changed=true}
 }
 if(changed)renderStage();
}
window.unstage=i=>{staged.splice(i,1);renderStage()};
$('clearStage').onclick=()=>{staged=staged.filter(s=>['enviando','subindo','fila'].includes(s.status));renderStage()};
$('destFolder').oninput=renderStage;
for(let n=1;n<=10;n++)$('uploadConcurrency').innerHTML+='<option value="'+n+'">'+n+'</option>';
$('uploadConcurrency').onchange=async()=>{
 try{
  const d=await api('/api/settings',{uploadConcurrency:Number($('uploadConcurrency').value)});
  msg('Envio configurado: '+d.settings.uploadConcurrency+' item(ns) ao mesmo tempo, sempre na ordem da lista.','ok');
  refresh();
 }catch(e){msg(e.message,'err');refresh()}
};
async function pickNative(kind){
 const picked=await desktop.pick(kind);
 for(const p of picked||[])addStagedPath(p.path,p.rel,p.size);
}
$('drop').onclick=()=>desktop?pickNative('files'):$('pickFiles').click();
$('pickFilesBtn').onclick=()=>desktop?pickNative('files'):$('pickFiles').click();
$('pickFolderBtn').onclick=()=>desktop?pickNative('folder'):$('pickFolder').click();
$('pickFiles').onchange=e=>{for(const f of e.target.files)addStaged(f);e.target.value=''};
$('pickFolder').onchange=e=>{for(const f of e.target.files)addStaged(f,f.webkitRelativePath||f.name);e.target.value=''};
for(const ev of ['dragenter','dragover'])$('drop').addEventListener(ev,e=>{e.preventDefault();$('drop').classList.add('over')});
for(const ev of ['dragleave','drop'])$('drop').addEventListener(ev,e=>{e.preventDefault();$('drop').classList.remove('over')});
async function walkEntry(entry,prefix){
 if(entry.isFile){await new Promise(res=>entry.file(f=>{addStaged(f,prefix+f.name);res()},res))}
 else if(entry.isDirectory){
  const reader=entry.createReader();
  let batch; do{batch=await new Promise(res=>reader.readEntries(res,()=>res([])));
   for(const e of batch)await walkEntry(e,prefix+entry.name+'/');}while(batch.length);
 }
}
$('drop').addEventListener('drop',async e=>{
 if(desktop){ // caminho real: pasta vai inteira, o programa varre as subpastas
  for(const f of e.dataTransfer.files){const p=localPathOf(f);if(p)addStagedPath(p,f.name,f.size);else addStaged(f)}
  return;
 }
 const items=[...(e.dataTransfer.items||[])];
 let used=false;
 for(const it of items){const entry=it.webkitGetAsEntry&&it.webkitGetAsEntry();if(entry){used=true;await walkEntry(entry,'')}}
 if(!used)for(const f of e.dataTransfer.files)addStaged(f);
});
function uploadOne(item,i){
 return new Promise((resolve,reject)=>{
  const xhr=new XMLHttpRequest();
  xhr.open('PUT','/dav-upload'+destOf(item).split('/').map(encodeURIComponent).join('/'));
  xhr.upload.onprogress=e=>{if(e.lengthComputable){const p=Math.round(e.loaded/e.total*100);
   item.progress=p;item.detail='recebendo no programa · '+p+'%';
   const bar=$('prog'+i),txt=$('progTxt'+i);if(bar)bar.style.width=p+'%';if(txt)txt.textContent=item.detail}};
  xhr.onload=()=>xhr.status<300?resolve():reject(new Error(xhr.responseText||('Erro '+xhr.status)));
  xhr.onerror=()=>reject(new Error('Falha de conexão com o programa.'));
  xhr.send(item.file);
 });
}
$('sendBtn').onclick=async()=>{
 const queue=staged.map((item,i)=>({item,i})).filter(x=>x.item.status==='aguardando'||x.item.status==='erro');
 if(!queue.length)return;
 $('sendBtn').disabled=true;
 const total=queue.reduce((a,x)=>a+x.item.file.size,0);let doneBytes=0;
 // Aceita no programa na ordem da lista; o envio pras contas respeita a
 // configuração "ao mesmo tempo" (padrão 1) também na ordem da lista.
 for(let q=0;q<queue.length;q++){
  const {item,i}=queue[q];
  item.status='enviando';item.progress=0;item.detail='enviando pro programa…';renderStage();
  msg('Enviando '+(q+1)+' de '+queue.length+': '+item.rel);
  try{
   if(item.localPath){ // direto do disco, sem passar bytes pela janela
    const d=await api('/api/stage-paths',{items:[{path:item.localPath,rel:item.rel}],destFolder:$('destFolder').value.trim()||'/'});
    const bad=(d.results||[]).find(r=>!r.ok);
    if(bad)throw new Error(bad.error||'Não consegui aceitar o arquivo.');
   }else await uploadOne(item,i);
   item.status='fila';item.progress=0;item.detail='na fila pra subir pras contas…';
  }catch(e){
   item.status='erro';item.detail=e.message;
   msg(e.message,'err');
  }
  doneBytes+=item.file.size;
  $('sendBar').style.width=(total?Math.round(doneBytes/total*100):100)+'%';
  renderStage();
 }
 msg('Lista recebida. Acompanha os ícones: ⏳ na fila, 🔄 enviando, ✅ enviado, ❌ erro.','ok');
 renderStage();
 refresh().catch(()=>{});
};
renderStage();

// ---------- arquivos por pastas ----------
let stateCache=null,currentFolder='/';
const iconFor=name=>{
 const ext=(name.split('.').pop()||'').toLowerCase();
 if(['mp4','mkv','webm','mov','avi'].includes(ext))return '🎬';
 if(['mp3','wav','ogg','flac','m4a'].includes(ext))return '🎵';
 if(['png','jpg','jpeg','gif','webp','bmp'].includes(ext))return '🖼️';
 if(ext==='pdf')return '📕';
 if(['zip','rar','7z'].includes(ext))return '🗜️';
 if(['txt','md','log'].includes(ext))return '📄';
 return '📦';
};
function foldersIn(folder){
 const prefix=folder==='/'?'/':folder+'/';const out=new Set();
 for(const f of (stateCache.folders||[]))if(f.startsWith(prefix)){const rest=f.slice(prefix.length);if(rest)out.add(prefix+rest.split('/')[0])}
 for(const f of stateCache.files)if(f.path.startsWith(prefix)){const rest=f.path.slice(prefix.length);if(rest.includes('/'))out.add(prefix+rest.split('/')[0])}
 return [...out].sort();
}
function fileStateHtml(f){
 if(f.pendingError)return '<span class="err">❌ erro no envio</span><br><small>'+esc(f.pendingError)+'</small> <button class="ghost" onclick="retryFile(\\''+f.id+'\\')">Tentar de novo</button>';
 if(f.pending){
  const p=f.uploadProgress;
  if(f.uploadState==='na fila')return '⏳ na fila'+(f.queuePosition?' · posição '+f.queuePosition:'');
  return '🔄 enviando'+(p?' · parte '+p.partIndex+' de '+p.partCount+' · '+p.percent+'%':'…')+
   (p&&p.partCount>1?'<br><small>cortado automaticamente em '+p.partCount+' partes</small>':'');
 }
 return '✅ guardado'+(f.parts>1?'<br><small>'+f.parts+' partes</small>':'');
}
function renderFiles(){
 const q=$('search').value.trim().toLowerCase();
 const crumbs=currentFolder==='/'?['/']:['/',...currentFolder.split('/').filter(Boolean).map((p,i,a)=>'/'+a.slice(0,i+1).join('/'))];
 $('crumbs').innerHTML=crumbs.map(c=>'<button onclick="goFolder(\\''+esc(c)+'\\')">'+esc(c==='/'?'Início':c.split('/').pop())+'</button>').join(' › ');
 const folders=q?[]:foldersIn(currentFolder);
 $('folders').innerHTML=folders.map(f=>'<div class="card" style="margin:0"><div class="row"><span style="font-size:22px">📁</span><strong class="grow" style="cursor:pointer" onclick="goFolder(\\''+esc(f)+'\\')">'+esc(f.split('/').pop())+'</strong>'+
 '<button class="danger" onclick="delFolder(\\''+esc(f)+'\\')">Apagar</button></div></div>').join('');
 const prefix=currentFolder==='/'?'/':currentFolder+'/';
 const files=stateCache.files.filter(f=>q?f.path.toLowerCase().includes(q):(f.path.startsWith(prefix)&&!f.path.slice(prefix.length).includes('/')));
 $('files').innerHTML=files.map(f=>'<tr><td>'+iconFor(f.path)+' '+esc(q?f.path:f.path.split('/').pop())+'</td><td>'+fmt(f.size)+'</td>'+
 '<td>'+(f.providers&&f.providers.length?f.providers.map(p=>'<span class="pill">'+esc(p)+'</span>').join(' '):'<span class="mut">—</span>')+'</td>'+
  '<td>'+fileStateHtml(f)+'</td>'+
 '<td><div class="row" style="gap:6px"><button class="ghost" onclick="previewFile(\\''+f.id+'\\')">▶ Abrir</button>'+
 '<a href="/api/files/download?id='+f.id+'"><button class="ghost">Baixar</button></a>'+
 '<button class="ghost" onclick="moveFile(\\''+f.id+'\\')">Mover</button>'+
 '<button class="danger" onclick="delFile(\\''+f.id+'\\')">Apagar</button></div></td></tr>').join('')
 ||'<tr><td colspan="5" class="mut">'+(q?'Nada encontrado.':'Pasta vazia. Envia algo na aba Enviar.')+'</td></tr>';
}
window.goFolder=f=>{currentFolder=f;renderFiles()};
$('search').oninput=()=>stateCache&&renderFiles();
$('refreshBtn').onclick=()=>refresh().catch(e=>msg(e.message,'err'));
$('newFolderBtn').onclick=async()=>{
 const name=prompt('Nome da nova pasta dentro de '+currentFolder);if(!name)return;
 try{await api('/api/folders',{path:(currentFolder==='/'?'':currentFolder)+'/'+name});refresh()}catch(e){msg(e.message,'err')}
};
window.delFolder=async f=>{
 if(!confirm('Apagar a pasta '+f+' e tudo dentro dela? Isso apaga das contas também.'))return;
 try{await api('/api/folders/delete',{path:f});if(currentFolder.startsWith(f))currentFolder='/';refresh()}catch(e){msg(e.message,'err')}
};
window.delFile=async id=>{
 const f=stateCache.files.find(x=>x.id===id);
 if(!confirm('Apagar '+(f?f.path:'este arquivo')+'? Isso apaga das contas também.'))return;
 try{await api('/api/files/delete',{id});refresh()}catch(e){msg(e.message,'err')}
};
window.moveFile=async id=>{
 const f=stateCache.files.find(x=>x.id===id);if(!f)return;
 const dest=prompt('Novo caminho completo do arquivo:',f.path);if(!dest||dest===f.path)return;
 try{await api('/api/files/move',{id,path:dest});refresh()}catch(e){msg(e.message,'err')}
};
window.retryFile=async id=>{try{await api('/api/pending/retry',{id});msg('Tentando enviar de novo…','ok');refresh()}catch(e){msg(e.message,'err')}};
window.previewFile=id=>{
 const f=stateCache.files.find(x=>x.id===id);if(!f)return;
 const name=f.path.split('/').pop(),ext=(name.split('.').pop()||'').toLowerCase();
 const url='/api/files/download?id='+id+'&inline=1';
 $('previewTitle').textContent=name;
 $('previewDownload').href='/api/files/download?id='+id;
 const body=$('previewBody');
 if(['mp4','webm','mov','m4v'].includes(ext))body.innerHTML='<video controls autoplay src="'+url+'"></video><small>Se o vídeo não tocar aqui (codec), baixa e abre no teu player.</small>';
 else if(['mp3','wav','ogg','m4a','flac'].includes(ext))body.innerHTML='<audio controls autoplay src="'+url+'"></audio>';
 else if(['png','jpg','jpeg','gif','webp','bmp','svg'].includes(ext))body.innerHTML='<img class="preview" src="'+url+'">';
 else if(ext==='pdf')body.innerHTML='<iframe class="preview" src="'+url+'"></iframe>';
 else if(['txt','md','log','json','ini','cfg'].includes(ext)){body.innerHTML='<pre class="preview">carregando…</pre>';
  fetch(url).then(r=>r.text()).then(t=>{body.querySelector('pre').textContent=t.slice(0,200000)}).catch(e=>{body.textContent=e.message})}
 else body.innerHTML='<p class="mut">Este tipo de arquivo não reproduz aqui dentro. Usa o botão Baixar.</p>';
 $('previewModal').classList.add('open');
};
$('previewClose').onclick=()=>{$('previewBody').innerHTML='';$('previewModal').classList.remove('open')};
$('previewModal').addEventListener('click',e=>{if(e.target.id==='previewModal')$('previewClose').click()});

// ---------- contas ----------
const FORMS={
 telegram:'<p class="mut">Teu armazenamento ilimitado no Telegram, na <strong>tua conta pessoal</strong> (igual ao TeleDrive). Arquivo até 1 GB vai inteiro; maior é cortado em partes de 1 GB.<br>'+
 '1. Entra em <strong>my.telegram.org</strong> → <strong>API development tools</strong> → cria um app qualquer (nome “RC Armazenamento”) e copia o <strong>api_id</strong> e o <strong>api_hash</strong>.<br>'+
 '2. Cola aqui embaixo e clica em <strong>Conectar pelo QR Code</strong>.<br>'+
 '3. No celular: Telegram → Configurações → Dispositivos → <strong>Conectar dispositivo</strong> e escaneia o QR que aparece aqui.</p>'+
 '<label>api_id</label><input id="f_apiId" style="width:100%" inputmode="numeric">'+
 '<label>api_hash</label><input id="f_apiHash" type="password" style="width:100%">'+
 '<p class="row"><button id="tgQrBtn" type="button">Conectar pelo QR Code</button><span id="tgQrMsg" class="mut"></span></p>'+
 '<div id="tgQrBox" style="text-align:center"></div>'+
 '<div id="tgPassBox" hidden><label>Senha de verificação em duas etapas do Telegram</label><input id="f_tgPassword" type="password" style="width:100%"><p><button id="tgPassBtn" type="button">Enviar senha</button></p></div>'+
 '<small>A sessão fica cifrada neste PC (DPAPI). O programa cria um canal privado “RC Armazenamento” na tua conta e guarda os arquivos lá, com índice fixado igual ao TeleDrive. Sem QR? Dá pra conectar por número + código: pede pro Pepe.</small>',
 google:'<label>Client ID</label><input id="f_clientId" style="width:100%"><label>Client Secret</label><input id="f_clientSecret" type="password" style="width:100%"><small>Do teu projeto no Google Cloud. Cadastra o redirect http://127.0.0.1:7788/oauth/callback na credencial, ou cria uma credencial do tipo “Aplicativo para computador”. Repete pra cada conta Google.</small>',
 blomp:'<label>E-mail do Blomp</label><input id="f_email" style="width:100%"><label>Access Key ID</label><input id="f_accessKey" style="width:100%"><label>Secret</label><input id="f_secret" type="password" style="width:100%">',
 drime:'<label>Token pessoal (Configurações → Developers → Create token, permissão All)</label><input id="f_token" type="password" style="width:100%">',
 koofr:'<label>E-mail do Koofr</label><input id="f_username" style="width:100%"><label>Senha de aplicativo (Preferences → Password → App passwords)</label><input id="f_appPassword" type="password" style="width:100%">',
 infinicloud:'<label>URL WebDAV (My Page → Apps Connection)</label><input id="f_base" style="width:100%" placeholder="https://....infini-cloud.net/dav"><label>Connection ID</label><input id="f_username" style="width:100%"><label>Apps Password</label><input id="f_appPassword" type="password" style="width:100%">',
 webdav:'<label>URL WebDAV</label><input id="f_base" style="width:100%" placeholder="https://..."><label>Usuário</label><input id="f_username" style="width:100%"><label>Senha de aplicativo</label><input id="f_appPassword" type="password" style="width:100%">',
 local:'<label>Caminho da pasta</label><input id="f_path" style="width:100%" placeholder="D:\\\\RC Armazenamento"><label>Limite em GB (0 = tamanho do disco)</label><input id="f_limitGB" type="number" value="0" style="width:100%">'
};
function renderForm(){$('form').innerHTML=FORMS[$('provider').value]}
$('provider').onchange=renderForm;renderForm();
let tgPoll=null;
async function tgQrStart(){
 const apiId=$('f_apiId').value.trim(),apiHash=$('f_apiHash').value.trim();
 if(!apiId||!apiHash){msg('Cola o api_id e o api_hash primeiro.','err');return}
 try{
  await api('/api/telegram/qr/start',{apiId:Number(apiId),apiHash});
  $('tgQrMsg').textContent='Gerando QR Code…';
  clearInterval(tgPoll);
  tgPoll=setInterval(async()=>{
   try{
    const d=await api('/api/telegram/qr/status',null,'GET');
    if(d.qrDataUrl)$('tgQrBox').innerHTML='<img src="'+d.qrDataUrl+'" width="280" height="280" alt="QR Code Telegram">';
    if(d.state==='qr')$('tgQrMsg').textContent='Escaneia com o Telegram do celular: Configurações → Dispositivos → Conectar dispositivo.';
    if(d.state==='password'){$('tgPassBox').hidden=false;$('tgQrMsg').textContent='Teu Telegram tem senha em duas etapas. Digita ela aqui embaixo.'}
    if(d.state==='done'){clearInterval(tgPoll);$('tgQrBox').innerHTML='';msg('Telegram conectado na tua conta. Já pode enviar arquivos.','ok');refresh()}
    if(d.state==='error'){clearInterval(tgPoll);msg(d.error||'Login falhou. Tenta de novo.','err')}
   }catch(e){}
  },1500);
 }catch(e){msg(e.message,'err')}
}
document.addEventListener('click',async e=>{
 if(e.target.id==='tgQrBtn')tgQrStart();
 if(e.target.id==='tgPassBtn'){
  try{await api('/api/telegram/qr/password',{password:$('f_tgPassword').value});$('tgPassBox').hidden=true;$('tgQrMsg').textContent='Conferindo senha…'}
  catch(err){msg(err.message,'err')}
 }
});
for(const L of 'RSTUVWXYZFGHIJKLMNOPQ'){$('letter').innerHTML+='<option>'+L+'</option>'}
window.disconnect=async id=>{try{await api('/api/accounts/delete',{id});refresh()}catch(e){msg(e.message,'err')}};
$('connectBtn').onclick=async()=>{
 const p=$('provider').value,creds={};
 document.querySelectorAll('#form input').forEach(i=>creds[i.id.slice(2)]=i.value.trim());
 try{
  msg('Conectando e conferindo a conta…');
  if(p==='google'){const d=await api('/api/google/start',creds);window.open(d.url,'_blank');msg('Autoriza na aba que abriu e depois clica em atualizar a página.','ok');return}
  if(p==='telegram'){tgQrStart();return}
  if(p==='local')creds.limitGB=Number(creds.limitGB||0);
  await api('/api/accounts',{provider:p,creds});
  msg('Conta conectada. Já pode enviar arquivos.','ok');refresh();
 }catch(e){msg(e.message,'err')}
};
$('mountBtn').onclick=async()=>{try{msg('Montando…');const d=await api('/api/mount',{letter:$('letter').value});
 msg('Unidade '+d.letter+': montada. Abre “Este computador” no Explorador.'+((d.warnings&&d.warnings.length)?'\\nATENÇÃO: '+d.warnings.join('\\n'):''),
 (d.warnings&&d.warnings.length)?'err':'ok');refresh()}catch(e){msg(e.message,'err')}};
$('unmountBtn').onclick=async()=>{try{await api('/api/unmount',{});msg('Unidade desmontada.','ok');refresh()}catch(e){msg(e.message,'err')}};
$('largeBtn').onclick=async()=>{try{msg('Aprova o pedido de administrador do Windows (UAC)…');const d=await api('/api/large-files',{});
 msg('Arquivos grandes liberados no Windows (limite agora '+fmt(d.limitBytes)+').'+(d.letter?' Unidade '+d.letter+': remontada, já pode copiar.':' Monta a unidade e copia.'),'ok');refresh()}catch(e){msg(e.message,'err');refresh()}};

function renderUpdate(s){
 const u=s.update||{};
 if(document.activeElement!==$('updateRepo'))$('updateRepo').value=(s.settings&&s.settings.updateRepo)||'Rafael2Ca/rc-armazenamento-app';
 if(u.available){
  $('updateBox').innerHTML='<div class="card" style="border-color:var(--acc)"><div class="row"><strong class="grow">⬆️ Atualização disponível: versão '+esc(u.latestVersion)+'</strong>'+
   (u.canAutoApply?'<button id="applyUpdateBtn">Atualizar agora</button>':'')+
   '<a href="'+esc(u.releaseUrl||'#')+'" target="_blank"><button class="ghost">Ver release</button></a></div>'+
   '<small>Tu está na '+esc(u.currentVersion||s.version)+'. '+(u.canAutoApply?'Clicando em atualizar, baixa do GitHub, fecha e reabre sozinho na versão nova.':'A release não tem RC-Armazenamento.exe, então baixa manualmente pela página da release.')+'</small></div>';
  const b=$('applyUpdateBtn');
  if(b)b.onclick=async()=>{
   if(!confirm('Atualizar agora pra versão '+u.latestVersion+'? O programa vai fechar e reabrir sozinho.'))return;
   b.disabled=true;b.textContent='Baixando atualização…';
   try{
    const r=await fetch('/api/update/apply',{method:'POST',headers:{'Content-Type':'application/json','X-RCArm-Update':'1'},body:'{}'});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||'Erro ao atualizar');
    msg(d.message||'Atualizando…','ok');
   }catch(e){msg(e.message,'err');b.disabled=false;b.textContent='Atualizar agora'}
  };
  $('updateTxt').textContent='⬆️ Versão '+u.latestVersion+' disponível (atual '+s.version+'), no repositório '+u.repo+'.';
 }else{
  $('updateBox').innerHTML='';
  $('updateTxt').textContent='Versão atual '+s.version+'. '+(u.checkedAt?('Última conferência: '+new Date(u.checkedAt).toLocaleString('pt-BR')+'. '):'')+(u.error||'Nenhuma atualização nova encontrada.');
 }
}
$('saveUpdateRepoBtn').onclick=async()=>{
 try{
  const d=await api('/api/settings',{updateRepo:$('updateRepo').value.trim()});
  msg('Repositório de atualização salvo: '+d.settings.updateRepo,'ok');refresh();
 }catch(e){msg(e.message,'err')}
};
$('checkUpdateBtn').onclick=async()=>{
 try{
  msg('Procurando atualização no GitHub…');
  const d=await api('/api/update/check',{});
  msg(d.update.available?('⬆️ Atualização disponível: '+d.update.latestVersion):(d.update.error||'Tu já está na versão mais nova.'),d.update.available?'ok':'');
  refresh();
 }catch(e){msg(e.message,'err')}
};
async function refresh(){
 const s=await api('/api/state');stateCache=s;
 $('letter').value=s.letter;
 if(s.settings)$('uploadConcurrency').value=String(s.settings.uploadConcurrency||1);
 renderUpdate(s);
 $('warnings').innerHTML=(s.warnings||[]).map(w=>'<div class="card" style="border-color:var(--err)"><strong class="err">Atenção:</strong> '+esc(w)+'</div>').join('');
 if(s.webClient&&s.webClient.known){
  $('largeTxt').textContent=s.webClient.ok?'Arquivos grandes já liberados no Windows (limite '+fmt(s.webClient.limitBytes)+').':'O Windows ainda limita arquivo pelo Explorador a '+fmt(s.webClient.limitBytes)+'. Pra copiar maior que isso, libera uma vez:';
  $('largeBtn').style.display=s.webClient.ok?'none':'';
 }
 $('log').textContent=s.log||'';$('log').scrollTop=$('log').scrollHeight;
 $('totalTxt').textContent=!s.total.ok?'nenhuma conta conectada ainda':s.total.unlimited?'♾️ Ilimitado · '+fmt(s.total.usage)+' guardados · '+s.total.ok+' conta(s) somada(s)':fmt(s.total.free)+' livres de '+fmt(s.total.limit)+' · '+s.total.ok+' conta(s) somada(s)';
 $('totalBar').style.width=s.total.unlimited?'0%':s.total.limit?Math.min(100,s.total.usage/s.total.limit*100)+'%':'0%';
 $('mountBtn').textContent=s.mountedLetter?('Unidade '+s.mountedLetter+': montada'):'Montar unidade';
 $('accounts').innerHTML=s.accounts.map(a=>'<div class="card" style="margin:0"><strong>'+esc(a.name)+'</strong><div class="mut">'+esc(a.label)+'</div>'+
  (a.quota?((a.quota.unlimited||a.provider==='telegram')?'<div>♾️ Ilimitado · '+fmt(a.quota.usage)+' guardados pelo programa</div>':'<div>'+fmt(a.quota.free)+' livres de '+fmt(a.quota.limit)+'</div><div class="bar"><i style="width:'+Math.min(100,a.quota.usage/a.quota.limit*100)+'%"></i></div>'):'<div class="err">'+esc(a.error||'')+'</div>')+
  '<p><button class="ghost" onclick="disconnect(\\''+a.id+'\\')">Desconectar</button></p></div>').join('')||'<span class="mut">Nenhuma conta ainda. Conecta o Telegram abaixo pra ter espaço ilimitado.</span>';
 renderFiles();
 syncStageStates();
}
refresh().catch(e=>msg(e.message,'err'));
setInterval(()=>{if(stateCache&&(stateCache.files.some(f=>f.pending)||staged.some(x=>['fila','subindo','enviando'].includes(x.status))))refresh().catch(()=>{})},3000);
</script></body></html>
`;

// ---------- servidor ----------
async function main() {
  await loadKey();
  loadState();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    try {
      if (url.pathname === '/' ) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(UI_HTML);
      }
      if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
      if (url.pathname === '/oauth/callback') return handleOAuthCallback(req, res, url);
      if (url.pathname.startsWith('/dav-upload/')) {
        // upload da própria interface, mesmo motor da unidade
        url.pathname = davPrefix() + '/' + url.pathname.slice('/dav-upload/'.length);
        return handleDav(req, res, url);
      }
      if (url.pathname === davPrefix() || url.pathname.startsWith(davPrefix() + '/')) return handleDav(req, res, url);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Não encontrado');
    } catch (e) {
      console.error(e);
      if (!res.headersSent) { res.writeHead(500); res.end(e.message); }
    }
  });
  server.on('checkContinue', (req, res) => { res.writeContinue(); server.emit('request', req, res); });
  server.on('clientError', (err, socket) => { logLine('Erro de conexão do cliente: ' + err.message); try { socket.destroy(); } catch {} });
  // sem timeout nosso: cópia/download grande não pode morrer no meio
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  // Sobe na porta preferida; ocupada, tenta as próximas (até +50) e, em
  // último caso, uma porta livre qualquer. Erro de listen vira rejeição
  // tratável, nunca exceção crua derrubando o processo.
  await new Promise((resolve, reject) => {
    let tentativas = 0;
    const tentar = porta => {
      const onError = e => {
        if ((e.code === 'EADDRINUSE' || e.code === 'EACCES') && tentativas < 50) {
          tentativas++;
          logLine(`Porta ${porta} ocupada, tentando a ${porta + 1}...`);
          tentar(porta + 1);
        } else if (e.code === 'EADDRINUSE' || e.code === 'EACCES') {
          tentar(0); // porta livre qualquer que o sistema escolher
        } else {
          reject(new Error('Não consegui abrir a porta local do programa: ' + e.message));
        }
      };
      server.once('error', onError);
      server.listen(porta, '127.0.0.1', () => {
        server.removeListener('error', onError);
        PORT = server.address().port;
        resolve();
      });
    };
    tentar(PORT);
  });
  server.on('error', e => logLine('Erro no servidor local: ' + e.message));
  {
    logLine(`RC Armazenamento ${VERSION} rodando em http://127.0.0.1:${PORT} (${state.accounts.length} conta(s), ${state.files.filter(f => f.pendingTmp).length} envio(s) pendente(s))`);
    resumePending();
    refreshUpdateStatus().catch(() => {});
    setInterval(() => refreshUpdateStatus().catch(() => {}), 6 * 60 * 60 * 1000).unref();
    if (!process.env.RCARM_DESKTOP) console.log('Deixa esta janela aberta enquanto usar a unidade. Ctrl+C encerra.');
    if (IS_WIN && !process.env.RCARM_NO_OPEN && !process.env.RCARM_DESKTOP) {
      spawn('cmd.exe', ['/c', 'start', '', `http://127.0.0.1:${PORT}`], { detached: true, windowsHide: true }).unref();
    }
    if (IS_WIN && state.accounts.length) {
      // tenta remontar a unidade automaticamente se já houver conta
      try { const l = await mountDrive(state.settings.letter); console.log(`Unidade ${l}: montada.`); }
      catch (e) { console.log('Não montei a unidade automaticamente:', e.message); }
    }
  }
  if (!process.env.RCARM_DESKTOP) {
    const shutdown = async () => { try { await unmountDrive(); } catch {} process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
  return server;
}
async function shutdownApp() { try { await unmountDrive(); } catch {} }
if (require.main === module) main().catch(e => { console.error('Erro ao iniciar:', e.message); process.exit(1); });
module.exports = { main, shutdownApp, port: () => PORT, version: VERSION, stageLocalPaths, fmtBytes, normPath, childrenOf, propfindXml, planParts, uploadFile, acceptUpload, fileBytes, deleteFile, mimeOf, tgPartCap, syncTelegramIndex, computeWarnings, readWebClient, buildLargeFilesElevation, totalQuota, isUnlimited, freeOf, compareVersions, pickUpdateAsset, checkForUpdate, downloadUpdate, uploadConcurrency, queuePending, _queue: () => ({ queued: [...pendingQueue], active: [...activeUploads] }), _state: () => state, _setState: s => { state = s; }, loadKey, loadState, saveState, encryptJSON, decryptJSON };
