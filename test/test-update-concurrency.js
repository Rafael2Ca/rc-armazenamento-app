'use strict';
/* Teste v2: atualização via GitHub Releases (mock), fila em ordem com
 * paralelismo configurável (padrão 1), progresso por parte e estados/ícones.
 * Sem credencial real e sem rede externa. */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const vm = require('vm');

const APP_PORT = 17790;
const TG_PORT = 17791;
const GH_PORT = 17792;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'rcarm-update-test-'));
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

// ---------- mock GitHub Releases ----------
const exeBytes = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(4096)]);
const exeSha = crypto.createHash('sha256').update(exeBytes).digest('hex');
const ghServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/repos/Rafael2Ca/rc-armazenamento-app/releases/latest') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      tag_name: 'v3.1.0', name: 'RC Armazenamento 3.1.0',
      html_url: 'https://github.com/Rafael2Ca/rc-armazenamento-app/releases/tag/v3.1.0',
      published_at: '2026-12-29T22:00:00Z', body: 'Teste de atualização',
      assets: [
        { name: 'rc-armazenamento.zip', size: 10, browser_download_url: `http://127.0.0.1:${GH_PORT}/download/zip` },
        { name: 'RC-Armazenamento.exe', size: exeBytes.length, digest: 'sha256:' + exeSha,
          browser_download_url: `http://127.0.0.1:${GH_PORT}/download/RC-Armazenamento.exe` }
      ]
    }));
  }
  if (url.pathname === '/download/RC-Armazenamento.exe') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(exeBytes.length) });
    return res.end(exeBytes);
  }
  res.writeHead(404); res.end('not found');
});

// ---------- mock MTProto embutido (RCARM_TG_MOCK=1) com atraso ----------
let tgStarts = [], tgMaxActive = 0;
function refreshTg() {
  tgStarts = []; tgMaxActive = 0; let active = 0;
  try {
    for (const line of fs.readFileSync(path.join(DATA, 'tg-mock', 'events.jsonl'), 'utf8').trim().split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.ev === 'start') { active++; tgMaxActive = Math.max(tgMaxActive, active);
        try { tgStarts.push(JSON.parse(e.caption.slice('rcarm_file:'.length)).path); } catch {} }
      if (e.ev === 'end') active--;
    }
  } catch {}
}
function resetTg() { try { fs.unlinkSync(path.join(DATA, 'tg-mock', 'events.jsonl')); } catch {} tgStarts = []; tgMaxActive = 0; }

async function api(pathName, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${APP_PORT}${pathName}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
async function upload(name, data) {
  const r = await fetch(`http://127.0.0.1:${APP_PORT}/dav-upload${name}`, { method: 'PUT', body: data });
  if (!r.ok) throw new Error('upload recusado ' + r.status + ' ' + await r.text());
}
async function state() { return (await api('/api/state')).d; }
async function waitDone(paths, timeout = 30000) {
  return waitFor(async () => {
    const st = await state();
    return paths.every(p => {
      const f = st.files.find(x => x.path === p);
      return f && !f.pending && !f.pendingError;
    });
  }, timeout);
}

(async () => {
  await new Promise(r => ghServer.listen(GH_PORT, '127.0.0.1', r));
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'app.js')], {
    env: {
      ...process.env, RCARM_PORT: String(APP_PORT), RCARM_DATA_DIR: DATA, RCARM_NO_OPEN: '1',
      RCARM_UPDATE_API_BASE: `http://127.0.0.1:${GH_PORT}`, RCARM_TG_MOCK: '1', RCARM_TG_MOCK_DELAY_MS: '400', RCARM_TG_PART_BYTES: String(11 * 1024 * 1024)
    },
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
    let uiScriptOk = true;
    try { new vm.Script(/<script>\n([\s\S]*)\n<\/script>/.exec(home)[1]); } catch { uiScriptOk = false; }
    check('JavaScript da interface renderizada é válido', uiScriptOk);
    check('UI tem ícones de estado distintos',
      home.includes('✅') && home.includes('⏳') && home.includes('🔄') && home.includes('❌') &&
      home.includes('enviado e guardado') && home.includes('fileStateHtml'));
    check('UI tem configuração de simultaneidade', home.includes('Enviar ao mesmo tempo') && home.includes('uploadConcurrency'));
    check('UI avisa corte automático em partes', home.includes('cortado automaticamente') && home.includes('partes de até 1 GB'));
    check('UI tem atualização via GitHub', home.includes('Atualizações') && home.includes('Rafael2Ca/rc-armazenamento-app'));

    let st = await state();
    check('padrão é enviar 1 por vez', st.settings.uploadConcurrency === 1, JSON.stringify(st.settings));
    check('repo padrão de atualização', st.settings.updateRepo === 'Rafael2Ca/rc-armazenamento-app');
    check('detecta atualização na abertura', await waitFor(async () => {
      st = await state();
      return st.update.available && st.update.latestVersion === '3.1.0' && st.update.canAutoApply;
    }, 10000), JSON.stringify(st.update));

    let r = await api('/api/update/check', {});
    check('verificação manual de atualização', r.status === 200 && r.d.update.available && r.d.update.asset.name === 'RC-Armazenamento.exe');
    r = await api('/api/update/apply', {}, { 'X-RCArm-Update': '1' });
    const downloaded = path.join(DATA, 'atualizacao', 'RC-Armazenamento-3.1.0.exe');
    check('baixa e confere o .exe da release (mock)',
      r.status === 200 && fs.existsSync(downloaded) &&
      crypto.createHash('sha256').update(fs.readFileSync(downloaded)).digest('hex') === exeSha,
      JSON.stringify(r.d));

    r = await api('/api/settings', { uploadConcurrency: 99 });
    check('simultaneidade fora de 1..10 recusada', r.status === 400);
    r = await api('/api/settings', { updateRepo: 'repo-invalido' });
    check('repo inválido recusado', r.status === 400);

    r = await api('/api/telegram/qr/start', { apiId: 12345, apiHash: 'hash-de-teste' });
    check('conecta Telegram conta pessoal via QR (mock)', r.status === 200 &&
      await waitFor(async () => (await api('/api/telegram/qr/status')).d.state === 'done', 15000), JSON.stringify(r.d));

    // padrão: ordem da lista, um por um
    resetTg();
    await upload('/Fila/a.txt', Buffer.from('a'.repeat(1000)));
    await upload('/Fila/b.txt', Buffer.from('b'.repeat(1000)));
    check('fila padrão conclui', await waitDone(['/Fila/a.txt', '/Fila/b.txt'])); refreshTg();
    check('padrão envia um por vez', tgMaxActive === 1, 'max=' + tgMaxActive);
    check('padrão respeita ordem da lista', JSON.stringify(tgStarts) === JSON.stringify(['/Fila/a.txt', '/Fila/b.txt']), tgStarts.join(','));
    st = await state();
    check('sucesso fica marcado no estado (✅ na UI)',
      st.files.filter(f => ['/Fila/a.txt', '/Fila/b.txt'].includes(f.path)).every(f => !f.pending && !f.pendingError && !f.uploadState));

    // configurável: 2 ao mesmo tempo, ainda começando na ordem
    r = await api('/api/settings', { uploadConcurrency: 2 });
    check('salva simultaneidade 2', r.status === 200 && r.d.settings.uploadConcurrency === 2);
    resetTg();
    await upload('/Fila/c.txt', Buffer.from('c'.repeat(1000)));
    await upload('/Fila/d.txt', Buffer.from('d'.repeat(1000)));
    await upload('/Fila/e.txt', Buffer.from('e'.repeat(1000)));
    check('fila paralela conclui', await waitDone(['/Fila/c.txt', '/Fila/d.txt', '/Fila/e.txt'])); refreshTg();
    check('envia 2 ao mesmo tempo quando configurado', tgMaxActive === 2, 'max=' + tgMaxActive);
    check('paralelo ainda começa na ordem da lista',
      JSON.stringify(tgStarts) === JSON.stringify(['/Fila/c.txt', '/Fila/d.txt', '/Fila/e.txt']), tgStarts.join(','));

    // arquivo grande: cortado automaticamente, progresso por parte visível
    await api('/api/settings', { uploadConcurrency: 1 });
    const big = crypto.randomBytes(20 * 1024 * 1024 + 999);
    await upload('/Videos/grande.mp4', big);
    let sawProgress = null;
    const bigDone = await waitFor(async () => {
      st = await state();
      const f = st.files.find(x => x.path === '/Videos/grande.mp4');
      if (f?.uploadProgress?.partCount === 2) sawProgress = f.uploadProgress;
      return f && !f.pending && !f.pendingError;
    }, 60000);
    check('arquivo grande conclui cortado', bigDone);
    check('progresso mostra parte 1/2 ou 2/2 durante envio', !!sawProgress, JSON.stringify(sawProgress));
    st = await state();
    check('arquivo grande guardado em 2 partes', st.files.find(x => x.path === '/Videos/grande.mp4')?.parts === 2);

    // erro: estado distinto, arquivo continua pendente com erro
    await upload('/Erro/falha.txt', Buffer.from('x'.repeat(100)));
    check('erro fica registrado', await waitFor(async () => {
      st = await state();
      const f = st.files.find(x => x.path === '/Erro/falha.txt');
      return f && f.pending && !!f.pendingError;
    }, 30000));
  } catch (e) {
    failed++;
    console.log('ERRO no teste:', e.message);
    console.log(appLog.slice(-3000));
  } finally {
    app.kill('SIGTERM');
    ghServer.close();
    await sleep(300);
    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed ? 1 : 0);
  }
})();
