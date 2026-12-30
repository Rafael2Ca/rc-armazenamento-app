'use strict';
/* RC Armazenamento — aplicativo desktop Windows com janela própria.
 * O motor (contas, Telegram, fila, unidade WebDAV, atualização) é o mesmo
 * src/app.js, rodando dentro deste processo. A janela é do programa:
 * nada abre no navegador do Rafael. Arrastar/selecionar entrega o caminho
 * real do disco (webUtils + diálogo nativo), sem passar bytes pela tela.
 */
process.env.RCARM_DESKTOP = '1';
process.env.RCARM_NO_OPEN = '1';
const path = require('path');
const fs = require('fs');
const http = require('http');
const { app, BrowserWindow, dialog, ipcMain, shell, Menu } = require('electron');

// Nenhuma exceção do processo principal pode virar a caixa crua
// "A JavaScript error occurred in the main process": tudo vira diálogo
// amigável em português, com o detalhe técnico só pra ele mandar print.
let erroMostrado = false;
function mostrarErroAmigavel(titulo, e) {
  if (erroMostrado) return;
  erroMostrado = true;
  const detalhe = e && e.message ? e.message : String(e || 'erro desconhecido');
  try {
    dialog.showErrorBox('RC Armazenamento',
      titulo + '\n\nFecha o programa e abre de novo. Se continuar, manda um print desta tela pro Pepe.\n\nDetalhe: ' + detalhe);
  } catch {}
}
process.on('uncaughtException', e => { mostrarErroAmigavel('Deu um erro inesperado no programa.', e); try { app.quit(); } catch {} });
process.on('unhandledRejection', e => { mostrarErroAmigavel('Deu um erro inesperado no programa.', e); });

let core;
try {
  core = require('../src/app.js');
} catch (e) {
  app.whenReady().then(() => { mostrarErroAmigavel('Não consegui carregar o programa.', e); app.quit(); });
}

// A porta real é a que o motor conseguiu abrir (a 7788 pode estar ocupada
// por uma versão antiga ainda aberta — aí ele sobe na próxima livre).
let URL_LOCAL = `http://127.0.0.1:${Number(process.env.RCARM_PORT || 7788)}/`;

let win = null;
let quitting = false;

// Só carrega a janela se quem respondeu na porta for ESTE motor, nesta
// versão. Se uma cópia antiga ficou aberta servindo interface velha, a
// janela não mostra aquela tela quebrada: avisa em português.
function waitServer(timeoutMs = 30000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const req = http.get(URL_LOCAL + 'api/health', res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          let h = null;
          try { h = JSON.parse(d); } catch {}
          if (h && h.app === 'rc-armazenamento' && h.version === core.version) return resolve();
          if (h && h.app === 'rc-armazenamento') {
            return reject(new Error(`Quem respondeu na porta local é a versão ${h.version} do programa, não a ${core.version}. Fecha a cópia antiga do RC Armazenamento que ficou aberta e abre de novo.`));
          }
          if (Date.now() - t0 > timeoutMs) reject(new Error('O motor do programa não respondeu como esperado.'));
          else setTimeout(tryOnce, 250);
        });
      });
      req.on('error', () => {
        if (Date.now() - t0 > timeoutMs) reject(new Error('O motor do programa não respondeu.'));
        else setTimeout(tryOnce, 250);
      });
    };
    tryOnce();
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 860,
    minHeight: 600,
    title: 'RC Armazenamento',
    autoHideMenuBar: true,
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  Menu.setApplicationMenu(null);
  win.loadURL(URL_LOCAL);
  // Links externos (autorização Google, página da release) abrem no
  // navegador padrão; a janela do programa fica só no programa.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.startsWith(URL_LOCAL)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(URL_LOCAL)) { e.preventDefault(); shell.openExternal(url); }
  });
  // Baixar arquivo da aba Arquivos: diálogo nativo de salvar.
  win.webContents.session.on('will-download', (e, item) => {
    const suggested = item.getFilename() || 'arquivo';
    const chosen = dialog.showSaveDialogSync(win, {
      title: 'Salvar arquivo',
      defaultPath: path.join(app.getPath('downloads'), suggested)
    });
    if (!chosen) { item.cancel(); return; }
    item.setSavePath(chosen);
  });
  win.on('closed', () => { win = null; });
}

// Seleção nativa: devolve caminho real + tamanho (pasta: tamanho somado).
ipcMain.handle('rcarm:pick', async (_e, kind) => {
  const opts = kind === 'folder'
    ? { title: 'Escolher pasta pra enviar', properties: ['openDirectory'] }
    : { title: 'Escolher arquivos pra enviar', properties: ['openFile', 'multiSelections'] };
  const r = await dialog.showOpenDialog(win, opts);
  if (r.canceled) return [];
  const sizeOf = p => {
    try {
      const st = fs.statSync(p);
      if (!st.isDirectory()) return st.size;
      let total = 0;
      for (const name of fs.readdirSync(p)) total += sizeOf(path.join(p, name));
      return total;
    } catch { return 0; }
  };
  return r.filePaths.map(p => ({ path: p, rel: path.basename(p), size: sizeOf(p) }));
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Já tem uma cópia aberta: ela recebe o foco pelo evento second-instance
  // e esta fecha em silêncio, sem erro.
  app.quit();
} else if (core) {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(async () => {
    try {
      await core.main();
      URL_LOCAL = `http://127.0.0.1:${core.port()}/`;
      await waitServer();
    } catch (e) {
      mostrarErroAmigavel('Não consegui iniciar o programa.', e);
      app.quit();
      return;
    }
    createWindow();
    app.on('activate', () => { if (!win) createWindow(); });
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', async e => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    try { await core.shutdownApp(); } catch {}
    app.quit();
  });
}
