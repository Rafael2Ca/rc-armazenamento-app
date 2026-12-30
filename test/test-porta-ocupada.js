'use strict';
/* Cenário do bug do Rafael: uma cópia antiga (v2.0.0) ficou aberta
 * ocupando a porta preferida e servindo interface velha. O motor novo
 * tem que subir na próxima porta livre, o /api/health tem que dizer a
 * versão nova, e a interface servida tem que ser a nova — nunca a velha. */
const http = require('http');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const get = url => new Promise((resolve, reject) => {
  http.get(url, res => {
    let d = ''; res.on('data', c => d += c);
    res.on('end', () => resolve({ status: res.statusCode, d }));
  }).on('error', reject);
});

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcarm-porta-'));
  process.env.RCARM_DATA_DIR = dataDir;
  process.env.RCARM_DESKTOP = '1';
  process.env.RCARM_NO_OPEN = '1';

  // Motor antigo fake: responde health de versão velha e HTML quebrado.
  const bloqueios = [];
  const ocuparAntigo = porta => new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ app: 'rc-armazenamento', version: '2.0.0', port: porta }));
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>versão 2.0.0 interface velha</body></html>');
    });
    s.once('error', reject);
    s.listen(porta, '127.0.0.1', () => { bloqueios.push(s); resolve(); });
  });
  let base = 0;
  for (let p = 18788; p < 18888; p++) {
    try { await ocuparAntigo(p); await ocuparAntigo(p + 1); base = p; break; }
    catch { for (const s of bloqueios.splice(0)) s.close(); }
  }
  assert(base, 'não achei portas pro teste');
  process.env.RCARM_PORT = String(base);

  const core = require('../src/app.js');
  const server = await core.main();
  const real = core.port();
  assert.notStrictEqual(real, base, 'não podia subir na porta do motor antigo');
  assert.notStrictEqual(real, base + 1, 'não podia subir na segunda ocupada');
  assert.strictEqual(real, server.address().port, 'port() tem que ser a porta real');

  const health = JSON.parse((await get(`http://127.0.0.1:${real}/api/health`)).d);
  assert.strictEqual(health.app, 'rc-armazenamento');
  assert.strictEqual(health.version, core.version, 'health tem que dizer a versão nova');
  assert.notStrictEqual(health.version, '2.0.0');

  const home = await get(`http://127.0.0.1:${real}/`);
  assert.strictEqual(home.status, 200);
  assert(home.d.includes('versão ' + core.version), 'interface servida tem que ser a nova');
  assert(!home.d.includes('interface velha'), 'nunca servir a interface do motor antigo');
  assert(home.d.includes('<style>') && home.d.includes('</style>'), 'CSS dentro de <style>');

  server.close();
  for (const s of bloqueios) s.close();
  console.log(`OK porta ocupada: motor antigo fake em ${base}/${base + 1}, novo subiu na ${real}, health v${health.version}, interface nova servida`);
  process.exit(0);
})().catch(e => { console.error('FALHOU:', e.message); process.exit(1); });
