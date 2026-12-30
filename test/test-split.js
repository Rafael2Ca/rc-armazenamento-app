'use strict';
// Fatiamento entre contas: 2 contas de ~2 MB, arquivo de 3 MB.
const fs = require('fs'); const path = require('path'); const os = require('os');
const crypto = require('crypto'); const { spawn } = require('child_process');
const BIN = process.env.RCARM_BIN || process.execPath;
const APP = path.join(__dirname, '..', 'src', 'app.js');
const args = process.env.RCARM_BIN ? [] : [APP];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcarm-split-'));
const PORT = 17789, base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n) => { c ? pass++ : fail++; console.log(c ? 'OK  ' : 'FAIL', n); };
(async () => {
  const proc = spawn(BIN, args, { env: { ...process.env, RCARM_PORT: String(PORT), RCARM_DATA_DIR: path.join(tmp, 'data'), RCARM_NO_OPEN: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stderr.on('data', d => process.stderr.write('[app] ' + d));
  try {
    for (let i = 0; i < 50; i++) { try { if ((await fetch(base + '/')).ok) break; } catch {} await sleep(200); }
    for (const name of ['A', 'B']) {
      const dir = path.join(tmp, name); fs.mkdirSync(dir);
      const r = await fetch(base + '/api/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'local', label: name, creds: { path: dir, limitGB: 0.002 } }) });
      ok(r.ok, 'conta ' + name + ' (~2 MB)');
    }
    const data = crypto.randomBytes(3 * 1024 * 1024);
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    let r = await fetch(base + '/dav-upload/grande.bin', { method: 'PUT', body: data });
    ok(r.status === 201, 'PUT 3 MB aceito na hora (' + r.status + ')');
    // envio pras contas é em segundo plano: espera terminar
    let st;
    for (let i = 0; i < 50; i++) {
      st = await (await fetch(base + '/api/state')).json();
      if (st.files[0] && !st.files[0].pending) break;
      await sleep(200);
    }
    ok(st.files[0].parts === 2, 'arquivo em 2 partes');
    const inA = fs.readdirSync(path.join(tmp, 'A', 'RC Armazenamento')).length;
    const inB = fs.readdirSync(path.join(tmp, 'B', 'RC Armazenamento')).length;
    ok(inA === 1 && inB === 1, 'uma parte em cada conta');
    r = await fetch(base + '/dav-upload/grande.bin');
    const got = Buffer.from(await r.arrayBuffer());
    ok(crypto.createHash('sha256').update(got).digest('hex') === sha, 'download remontado idêntico');
    r = await fetch(base + '/dav-upload/grande.bin', { headers: { Range: 'bytes=2097000-2098000' } });
    const slice = Buffer.from(await r.arrayBuffer());
    ok(slice.equals(data.subarray(2097000, 2098001)), 'Range atravessando a fronteira das partes');
    // arquivo maior que o espaço somado: 507
    r = await fetch(base + '/dav-upload/enorme.bin', { method: 'PUT', body: crypto.randomBytes(5 * 1024 * 1024) });
    ok(r.status === 507, 'sem espaço somado devolve 507 (' + r.status + ')');
  } finally { proc.kill('SIGTERM'); await sleep(300); fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log(`\n${pass} passaram, ${fail} falharam`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
