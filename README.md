# RC Armazenamento

Aplicativo desktop Windows (janela própria, sem navegador) que unifica
contas de armazenamento e guarda arquivos no Telegram da própria conta
(login por QR Code, partes de até 1 GB, armazenamento ilimitado), com
fila de envio estilo GitHub Desktop, aba de arquivos por pastas com
reprodução de vídeo/áudio/imagem/PDF, unidade no Explorador de
Arquivos (WebDAV local) e atualização automática via GitHub Releases.

## Download

Baixe `RC-Armazenamento.exe` na release mais recente (portátil, sem
instalar). Na primeira vez o Windows pode avisar por falta de
assinatura digital: "Mais informações" → "Executar assim mesmo".

## Como funciona

- Motor em `src/app.js`, janela Electron em `desktop/`.
- Credenciais e sessão ficam cifradas no PC do usuário (DPAPI).
- Arquivos grandes são cortados em partes de até 1 GB e remontados
  ao baixar/reproduzir.
- Atualização: o programa confere as releases deste repositório e,
  havendo versão maior com asset `RC-Armazenamento.exe`, oferece
  atualizar (confere tamanho e SHA-256).

Uso pessoal. Sem licença de redistribuição.
