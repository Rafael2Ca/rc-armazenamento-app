'use strict';
/* Teste v3 desktop: envio por caminho real do disco (/api/stage-paths),
 * pasta com subpastas, ordem da lista, original intacto, UI com ponte
 * desktop (rcDesktop) e bundle do Electron. Mock MTProto, sem rede externa. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const APP_PORT = 17793;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'rcarm-stage-test-'));
const SRC = fs.mkdtempSync(path.join(os.tmpdir(), 'rcarm-src-test-'));
let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('ok -', name); }
  else { failed++; console.log('FALHOU -', name, extra); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await fn()) return true; await sleep(120); }
  return false;
}
async function api(pathName, body) {
  const r = await fetch(`http://127.0.0.1:${APP_PORT}${pathName}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

(async () => {
  // arquivos de origem no "disco do Rafael"
  fs.mkdirSync(path.join(SRC, 'Pasta', 'sub'), { recursive: true });
  const f1 = path.join(SRC, 'um.txt'); fs.writeFileSync(f1, 'conteudo-um');
  fs.writeFileSync(path.join(SRC, 'Pasta', 'a.txt'), 'aaa');
  fs.writeFileSync(path.join(SRC, 'Pasta', 'sub', 'b.txt'), 'bbb');
  const f1Hash = crypto.createHash('sha256').update(fs.readFileSync(f1)).digest('hex');

  const app = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'app.js')], {
    env: { ...process.env, RCARM_PORT: String(APP_PORT), RCARM_DATA_DIR: DATA, RCARM_NO_OPEN: '1', RCARM_TG_MOCK: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let appLog = '';
  app.stdout.on('data', d => { appLog += d; });
  app.stderr.on('data', d => { appLog += d; });
  try {
    check('programa sobe', await waitFor(async () => {
      try { return (await fetch(`http://127.0.0.1:${APP_PORT}/`)).ok; } catch { return false; }
    }, 10000));
    const home = await (await fetch(`http://127.0.0.1:${APP_PORT}/`)).text();
    check('UI usa ponte desktop (caminho real + diálogo nativo)',
      home.includes('rcDesktop') && home.includes('getPathForFile') && home.includes('/api/stage-paths') && home.includes('pickNative'));

    let r = await api('/api/telegram/qr/start', { apiId: 12345, apiHash: 'hash-de-teste' });
    check('conecta Telegram via QR (mock)', r.status === 200 &&
      await waitFor(async () => (await api('/api/telegram/qr/status')).d.state === 'done', 15000), JSON.stringify(r.d));

    r = await api('/api/stage-paths', {
      destFolder: '/Desktop',
      items: [
        { path: f1, rel: 'um.txt' },
        { path: path.join(SRC, 'Pasta'), rel: 'Pasta' },
        { path: path.join(SRC, 'nao-existe.txt'), rel: 'nao-existe.txt' },
        { path: 'relativo.txt', rel: 'relativo.txt' }
      ]
    });
    check('stage-paths aceita arquivo + pasta e recusa inválidos',
      r.status === 200 && r.d.results.filter(x => x.ok).length === 3 &&
      r.d.results.filter(x => !x.ok).length === 2, JSON.stringify(r.d.results));
    check('pasta varrida com subpastas',
      r.d.results.some(x => x.path === '/Desktop/Pasta/a.txt') &&
      r.d.results.some(x => x.path === '/Desktop/Pasta/sub/b.txt'), JSON.stringify(r.d.results));

    const done = await waitFor(async () => {
      const st = (await api('/api/state')).d;
      return ['/Desktop/um.txt', '/Desktop/Pasta/a.txt', '/Desktop/Pasta/sub/b.txt']
        .every(p => { const f = st.files.find(x => x.path === p); return f && !f.pending && !f.pendingError; });
    });
    check('envios por caminho concluem (✅)', done);
    check('original intacto no disco',
      fs.existsSync(f1) && crypto.createHash('sha256').update(fs.readFileSync(f1)).digest('hex') === f1Hash);

    const dl = await fetch(`http://127.0.0.1:${APP_PORT}/api/files/download?id=` +
      (await api('/api/state')).d.files.find(x => x.path === '/Desktop/Pasta/sub/b.txt').id);
    check('download de volta idêntico', dl.ok && (await dl.text()) === 'bbb');

    const bundle = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'dist-main', 'main.js'), 'utf8');
    check('bundle desktop tem janela própria + diálogo nativo + download nativo',
      bundle.includes('BrowserWindow') && bundle.includes('showOpenDialog') &&
      bundle.includes('will-download') && bundle.includes('RCARM_DESKTOP'));
    const preload = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'dist-main', 'preload.js'), 'utf8');
    check('preload expõe getPathForFile e pick', preload.includes('getPathForFile') && preload.includes('rcarm:pick'));
  } finally {
    app.kill('SIGTERM');
    await sleep(300);
    console.log(`\n${passed} passaram, ${failed} falharam`);
    if (failed) { console.log(appLog.slice(-2000)); process.exit(1); }
  }
})();
