'use strict';
/* Teste v2: Telegram conta pessoal (mock MTProto RCARM_TG_MOCK=1, sem rede).
 * Login QR, canal privado, partes (teto reduzido no teste), pastas/preview. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');

const APP_PORT = 17788;
const PART = 1024 * 1024; // teto de teste; produção = 1 GB
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'rcarm-test-'));
let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('ok -', name); }
  else { failed++; console.log('FALHOU -', name, extra); }
}
async function api(pathName, body) {
  const r = await fetch(`http://127.0.0.1:${APP_PORT}${pathName}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await fn()) return true; await sleep(300); }
  return false;
}
const mockMeta = () => JSON.parse(fs.readFileSync(path.join(DATA, 'tg-mock', 'msgs.json'), 'utf8'));
const mockData = id => fs.readFileSync(path.join(DATA, 'tg-mock', 'msg-' + id));

(async () => {
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'app.js')], {
    env: { ...process.env, RCARM_PORT: String(APP_PORT), RCARM_DATA_DIR: DATA, RCARM_NO_OPEN: '1',
      RCARM_TG_MOCK: '1', RCARM_TG_PART_BYTES: String(PART) },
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
    check('interface tem lista de envio (arrastar)', home.includes('Arrasta arquivos ou pastas'));
    check('interface tem aba Arquivos e reprodução', home.includes('Meus arquivos') && home.includes('previewFile'));
    check('interface tem login Telegram por QR Code', home.includes('Conectar pelo QR Code') && home.includes('my.telegram.org'));
    check('interface avisa partes de até 1 GB', home.includes('partes de até 1 GB'));

    let r = await api('/api/accounts', { provider: 'telegram', creds: { botToken: 'x', chatId: '-1001' } });
    check('credencial antiga de bot recusada (agora é QR)', r.status === 400 && /QR Code/.test(r.d.error), JSON.stringify(r.d));
    r = await api('/api/telegram/qr/start', {});
    check('QR sem api_id/api_hash recusado', r.status === 400 && /api_id/.test(r.d.error));

    r = await api('/api/telegram/qr/start', { apiId: 12345, apiHash: 'hash-de-teste' });
    check('login QR inicia', r.status === 200, JSON.stringify(r.d));
    check('login QR conclui (mock) e cria canal', await waitFor(async () =>
      (await api('/api/telegram/qr/status')).d.state === 'done', 15000));
    let st = (await api('/api/state')).d;
    check('conta Telegram pessoal aparece ilimitada (sem teto inventado)', st.accounts[0]?.provider === 'telegram' && st.accounts[0].quota.unlimited === true && st.accounts[0].quota.free === null && st.accounts[0].quota.limit === null);
    check('total somado ilimitado, nao 1 TB', st.total.unlimited === true && st.total.free === null && st.total.limit === null);
    check('rótulo conta pessoal', st.accounts[0]?.label === 'Telegram (conta pessoal)');

    const small = Buffer.from('conteudo de teste rc armazenamento\n'.repeat(100));
    let up = await fetch(`http://127.0.0.1:${APP_PORT}/dav-upload/Documentos/nota.txt`, { method: 'PUT', body: small });
    check('upload aceito na lista', up.ok);
    check('upload conclui em segundo plano', await waitFor(async () => {
      st = (await api('/api/state')).d;
      const f = st.files.find(x => x.path === '/Documentos/nota.txt');
      return f && !f.pending && !f.pendingError;
    }));
    st = (await api('/api/state')).d;
    const nota = st.files.find(x => x.path === '/Documentos/nota.txt');
    check('arquivo listado com provedor Telegram', nota?.providers?.includes('Telegram'));
    check('pasta criada automaticamente', st.folders.includes('/Documentos'));
    let meta = mockMeta();
    const partEntry = Object.entries(meta.msgs).find(([, m]) => m.caption.startsWith('rcarm_file:'));
    check('parte postada no canal com legenda de caminho', !!partEntry && partEntry[1].caption.includes('/Documentos/nota.txt'));
    check('bytes da parte idênticos', partEntry && mockData(partEntry[0]).equals(small));

    let dl = await fetch(`http://127.0.0.1:${APP_PORT}/api/files/download?id=${nota.id}`);
    check('download volta idêntico', Buffer.from(await dl.arrayBuffer()).equals(small));
    check('download como anexo', /attachment/.test(dl.headers.get('content-disposition') || ''));
    let pv = await fetch(`http://127.0.0.1:${APP_PORT}/api/files/download?id=${nota.id}&inline=1`, { headers: { Range: 'bytes=10-19' } });
    check('preview inline com Range 206', pv.status === 206 && Buffer.from(await pv.arrayBuffer()).equals(small.subarray(10, 20)));
    check('mime de texto', /text\/plain/.test(pv.headers.get('content-type') || ''));

    // maior que o teto -> fatia (produção: 1 GB; aqui teto de teste 1 MB)
    const big = crypto.randomBytes(2 * PART + 12345);
    up = await fetch(`http://127.0.0.1:${APP_PORT}/dav-upload/Videos/filme.mp4`, { method: 'PUT', body: big });
    check('upload grande aceito', up.ok);
    check('upload grande conclui', await waitFor(async () => {
      st = (await api('/api/state')).d;
      const f = st.files.find(x => x.path === '/Videos/filme.mp4');
      return f && !f.pending && !f.pendingError;
    }, 60000));
    st = (await api('/api/state')).d;
    const filme = st.files.find(x => x.path === '/Videos/filme.mp4');
    check('arquivo grande fatiado em 3 partes', filme?.parts === 3, 'parts=' + filme?.parts);
    dl = await fetch(`http://127.0.0.1:${APP_PORT}/api/files/download?id=${filme.id}`);
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    check('download grande remontado idêntico (sha256)',
      crypto.createHash('sha256').update(dlBuf).digest('hex') === crypto.createHash('sha256').update(big).digest('hex'));
    check('mime de vídeo pra reproduzir', /video\/mp4/.test(dl.headers.get('content-type') || ''));
    pv = await fetch(`http://127.0.0.1:${APP_PORT}/api/files/download?id=${filme.id}&inline=1`,
      { headers: { Range: `bytes=${PART - 100}-${PART + 100}` } });
    check('range atravessando partes (seek do player)',
      Buffer.from(await pv.arrayBuffer()).equals(big.subarray(PART - 100, PART + 101)));

    check('índice fixado no canal', await waitFor(async () => {
      meta = mockMeta();
      return meta.pinned !== null && Object.values(meta.msgs).some(m => m.caption.startsWith('rcarm_index:'));
    }, 15000));
    meta = mockMeta();
    const idxEntry = Object.entries(meta.msgs).find(([, m]) => m.caption.startsWith('rcarm_index:'));
    const idx = JSON.parse(zlib.gunzipSync(mockData(idxEntry[0])).toString());
    check('índice guarda árvore de pastas/arquivos',
      idx.folders.includes('/Videos') && idx.files.some(f => f.path === '/Videos/filme.mp4' && f.parts.length === 3));

    r = await api('/api/folders', { path: '/Backup' });
    check('cria pasta', r.status === 200);
    r = await api('/api/files/move', { id: nota.id, path: '/Backup/nota.txt' });
    check('move arquivo de pasta', r.status === 200);
    const msgsBefore = Object.keys(mockMeta().msgs).length;
    r = await api('/api/folders/delete', { path: '/Backup' });
    check('apaga pasta com arquivo dentro', r.status === 200 && r.d.deleted === 1);
    check('mensagem da parte apagada do canal', Object.keys(mockMeta().msgs).length < msgsBefore);

    r = await api('/api/files/delete', { id: filme.id });
    check('apaga arquivo', r.status === 200);
    st = (await api('/api/state')).d;
    check('lista vazia depois de apagar', st.files.length === 0);

    const configRaw = fs.readFileSync(path.join(DATA, 'config.enc'), 'utf8');
    check('api_hash/sessão não ficam em texto puro', !configRaw.includes('hash-de-teste') && !configRaw.includes('mock-session'));
  } catch (e) {
    failed++;
    console.log('ERRO no teste:', e.message);
    console.log(appLog.slice(-2000));
  } finally {
    app.kill('SIGTERM');
    await sleep(300);
    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed ? 1 : 0);
  }
})();
