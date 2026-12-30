'use strict';
/* v3.0.2: comando de elevação (UAC) bem formado + Telegram ilimitado. */
const assert = require('assert');
const os = require('os');
const path = require('path');
process.env.RCARM_DATA_DIR = require('fs').mkdtempSync(path.join(os.tmpdir(), 'rcarm-unit-'));
process.env.RCARM_NO_OPEN = '1';
const core = require('../src/app.js');
let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('ok -', m); };

// caminho com espaço e apóstrofo: o bug antigo quebrava aqui
const dir = "C:\\Users\\Rafael Caetano\\AppData\\Roaming\\RC Armazenamento d'este";
const { logPath, inner, outer, args } = core.buildLargeFilesElevation(dir);
ok(args.includes('-EncodedCommand'), 'elevação usa EncodedCommand (sem briga de aspas)');
const outerDecoded = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
ok(outerDecoded === outer, 'EncodedCommand externo decodifica igual ao script gerado');
ok(/Start-Process/.test(outer) && /-Verb RunAs/.test(outer) && /-Wait/.test(outer) && /-PassThru/.test(outer), 'Start-Process RunAs com espera e código de saída');
ok(/ELEVACAO_RECUSADA/.test(outer) && /exit 1223/.test(outer), 'UAC cancelado vira código 1223 identificável');
const innerEncoded = outer.match(/-EncodedCommand','([A-Za-z0-9+/=]+)'/)[1];
const innerDecoded = Buffer.from(innerEncoded, 'base64').toString('utf16le');
ok(innerDecoded === inner, 'EncodedCommand interno decodifica igual');
ok(inner.includes('FileSizeLimitInBytes') && inner.includes('4294967295'), 'script ajusta FileSizeLimitInBytes pro máximo');
ok(inner.includes('Restart-Service WebClient'), 'script reinicia o WebClient');
ok(inner.includes("Read-Host 'Aperta Enter pra fechar'"), 'erro não fecha mudo: mostra e espera Enter');
ok(inner.includes(logPath.replace(/'/g, "''")), 'log gravado em caminho escapado corretamente');
ok(!/'-File',/.test(outer), 'sem -File com caminho sem aspas (causa do abre-e-fecha)');

// ilimitado nos cálculos
ok(core.isUnlimited({ unlimited: true, free: null }), 'isUnlimited reconhece conta ilimitada');
ok(core.freeOf({ unlimited: true, free: null }) === Infinity, 'espaço livre ilimitado = Infinity no cálculo');
ok(core.freeOf({ free: 5 }) === 5 && core.freeOf(null) === 0, 'conta normal mantém número');
ok(core.fmtBytes(Infinity) === 'ilimitado', 'fmtBytes(Infinity) = ilimitado');
ok(core.fmtBytes(2 * 1024 ** 4) === '2,0 TB', 'fmtBytes mostra TB');
console.log(`OK elevacao+ilimitado: ${n}/${n}`);
