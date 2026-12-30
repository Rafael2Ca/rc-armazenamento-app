'use strict';
/* Ponte mínima e segura entre a janela e o programa:
 * caminho real do arquivo arrastado/selecionado e diálogo nativo. */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('rcDesktop', {
  getPathForFile: file => {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
  pick: kind => ipcRenderer.invoke('rcarm:pick', kind === 'folder' ? 'folder' : 'files')
});
