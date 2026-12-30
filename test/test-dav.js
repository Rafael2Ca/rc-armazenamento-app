'use strict';
// Correção 1.1.0: unidade recusava arquivo sem explicar.
// Testa: nenhuma conta (aviso + LEIA-ME na unidade + PUT recusado com
// explicação), métodos que o Explorador do Windows exige (OPTIONS, LOCK
// com lockroot, UNLOCK, PROPFIND com supportedlock/quota), MKCOL, PUT
// aceito na hora com envio em segundo plano, MOVE Overwrite:F, DELETE.
const fs = require('fs'); const path = require('path'); const os = require('os');
const crypto = require('crypto'); const { spawn } = require('child_process');
const APP = path.join(__dirname, '..', 'src', 'app.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcarm-dav-'));
const PORT = 17790, base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n) => { c ? pass++ : fail++; console.log(c ? 'OK  ' : 'FAIL', n); };
(async () => {
  const proc = spawn(process.execPath, [APP], {
    env: { ...process.env, RCARM_PORT: String(PORT), RCARM_DATA_DIR: path.join(tmp, 'data'), RCARM_NO_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stderr.on('data', d => process.stderr.write('[app] ' + d));
  try {
    for (let i = 0; i < 50; i++) { try { if ((await fetch(base + '/')).ok) break; } catch {} await sleep(200); }

    // --- nenhuma conta conectada ---
    let st = await (await fetch(base + '/api/state')).json();
    ok(st.version === '3.0.2', 'versão 3.0.2');
    ok(Array.isArray(st.warnings) && st.warnings.some(w => w.includes('NENHUMA conta')), 'aviso claro de nenhuma conta');
    ok(st.webClient && st.webClient.known === false, 'fora do Windows, limite do WebClient é desconhecido (sem inventar)');

    let r = await fetch(base + '/dav-upload/', { method: 'PROPFIND', headers: { Depth: '1' } });
    let xml = await r.text();
    ok(r.status === 207 && xml.includes('LEIA-ME'), 'LEIA-ME aparece na unidade sem conta');
    ok(xml.includes('quota-available-bytes>0<'), 'quota zero sem conta (Explorador mostra cheio)');
    ok(xml.includes('supportedlock'), 'PROPFIND traz supportedlock');

    r = await fetch(base + '/dav-upload/' + encodeURIComponent('LEIA-ME - conecte uma conta.txt'));
    const readme = await r.text();
    ok(r.ok && readme.includes('NENHUMA conta'), 'LEIA-ME abre e explica');

    r = await fetch(base + '/dav-upload/arquivo.bin', { method: 'PUT', body: crypto.randomBytes(1024) });
    const putErr = await r.text();
    ok(r.status === 507 && putErr.includes('Nenhuma conta conectada'), 'PUT sem conta recusado com explicação (' + r.status + ')');

    // --- métodos do Explorador do Windows ---
    r = await fetch(base + '/dav-upload/', { method: 'OPTIONS' });
    ok(r.ok && (r.headers.get('dav') || '').includes('2') && r.headers.get('ms-author-via') === 'DAV', 'OPTIONS com DAV 1,2 e MS-Author-Via');

    r = await fetch(base + '/dav-upload/novo.bin', {
      method: 'LOCK', headers: { 'Content-Type': 'application/xml' },
      body: '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>'
    });
    xml = await r.text();
    ok(r.ok && xml.includes('lockroot') && xml.includes('opaquelocktoken:'), 'LOCK com lockroot e token');
    ok((r.headers.get('lock-token') || '').includes('opaquelocktoken:'), 'LOCK com header Lock-Token');
    r = await fetch(base + '/dav-upload/novo.bin', { method: 'UNLOCK', headers: { 'Lock-Token': '<opaquelocktoken:x>' } });
    ok(r.status === 204, 'UNLOCK 204');

    // --- com conta: copiar funciona, envio em segundo plano ---
    const accDir = path.join(tmp, 'conta'); fs.mkdirSync(accDir);
    r = await fetch(base + '/api/accounts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'local', label: 'Conta', creds: { path: accDir, limitGB: 1 } })
    });
    ok(r.ok, 'conecta conta');
    st = await (await fetch(base + '/api/state')).json();
    ok(!st.warnings.some(w => w.includes('NENHUMA conta')), 'aviso some depois de conectar');

    r = await fetch(base + '/dav-upload/', { method: 'PROPFIND', headers: { Depth: '1' } });
    xml = await r.text();
    ok(!xml.includes('LEIA-ME'), 'LEIA-ME some depois de conectar conta');
    ok(/quota-available-bytes>[1-9]/.test(xml), 'quota com espaço livre depois de conectar');

    r = await fetch(base + '/dav-upload/pasta', { method: 'MKCOL' });
    ok(r.status === 201, 'MKCOL cria pasta');

    const data = crypto.randomBytes(2 * 1024 * 1024 + 7);
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    const t0 = Date.now();
    r = await fetch(base + '/dav-upload/pasta/arquivo.bin', { method: 'PUT', body: data });
    ok(r.status === 201 && Date.now() - t0 < 5000, 'PUT aceito rápido (' + r.status + ')');

    // leitura imediata (ainda enviando ou já enviado) devolve os mesmos bytes
    r = await fetch(base + '/dav-upload/pasta/arquivo.bin');
    const got = Buffer.from(await r.arrayBuffer());
    ok(crypto.createHash('sha256').update(got).digest('hex') === sha, 'GET idêntico logo após copiar');

    for (let i = 0; i < 50; i++) {
      st = await (await fetch(base + '/api/state')).json();
      if (st.files[0] && !st.files[0].pending) break;
      await sleep(200);
    }
    ok(st.files[0] && !st.files[0].pending && st.files[0].parts === 1, 'envio em segundo plano concluiu (1 parte)');
    ok(fs.readdirSync(path.join(accDir, 'RC Armazenamento')).length === 1, 'arquivo chegou na conta');

    // MOVE com Overwrite: F em cima de existente = 412
    r = await fetch(base + '/dav-upload/outro.bin', { method: 'PUT', body: Buffer.from('x') });
    ok(r.status === 201, 'segundo arquivo');
    r = await fetch(base + '/dav-upload/outro.bin', {
      method: 'MOVE', headers: { Destination: base + '/dav-upload/pasta/arquivo.bin', Overwrite: 'F' }
    });
    ok(r.status === 412, 'MOVE Overwrite:F recusado com 412');

    r = await fetch(base + '/dav-upload/pasta/arquivo.bin', { method: 'DELETE' });
    ok(r.status === 204, 'DELETE remove');
    const log = await (await fetch(base + '/api/log')).json();
    ok(typeof log.log === 'string' && log.log.includes('Arquivo aceito'), 'registro local legível via API');
  } finally {
    proc.kill('SIGTERM'); await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${pass} passaram, ${fail} falharam`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
