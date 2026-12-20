# PrismaStudio Server — instalação

Editor de páginas com IA no seu servidor: arquivos, código, preview ao vivo e
chat de pedidos. O painel gera um código de conexão; você cola no chat da
Muse e tudo que pedir (no chat ou no painel) volta aplicado no preview,
um pedido por vez, em fila visível.

## Requisitos
- Node 18 ou maior. Nenhuma dependência para instalar (só Node puro).

## Instalar pelo Deploy (recomendado)
1. Publica esta pasta como um site **Node** no Deploy, comando de início
   `node server.js`, porta **8150**.
2. Roda `bash install.sh` uma vez na pasta do site (cria `data/` e `.env`).
3. Abre o endereço do site e **cria a senha do painel** no primeiro acesso.

## Instalar manual na VPS
1. Copia a pasta para o servidor e entra nela.
2. `bash install.sh`
3. `node server.js` — ou com PM2: `pm2 start server.js --name prisma-studio`
   (o PM2/systemd reinicia o processo sozinho depois de uma atualização).
4. Para servir num caminho (ex.: `seu-dominio.com/prisma`), aponta o
   reverse-proxy para a porta 8150 e define `BASE_PATH=/prisma` no `.env`
   (ou manda o cabeçalho `x-forwarded-prefix`).

## Primeiros passos
1. Cria a senha do painel (mínimo 6 caracteres; pode ser só números).
2. Engrenagem ⚙ → **Conectar com a Muse** → mostra o código de conexão,
   copia e cola no chat da Muse.
3. Pede no chat do painel ou no chat da Muse — o preview atualiza sozinho.
4. Para publicar no GitHub: ⚙ → GitHub, cola seu token do GitHub (fica só
   no servidor) e usa o botão **Publicar no GitHub** no card Sincronizar.

## Usar como app no celular
O painel é instalável como aplicativo (PWA): abre o endereço no Chrome do
celular, toca em **📲 Instalar app** no topo do painel e confirma — o ícone
**Prisma** fica na tela inicial e abre em tela cheia, sem barra do navegador.
No iPhone/iPad (Safari): **Compartilhar → Adicionar à Tela de Início**.
O app guarda só a casca do painel para abrir rápido; projetos, pedidos e
login continuam vindo do servidor, como sempre.

## Atualizar
- **Pela engrenagem**: ⚙ → Atualização → Verificar atualização → Atualizar
  agora. A pasta `data/` e o `.env` são preservados e o servidor volta
  sozinho em alguns segundos, sem precisar ativar o site de novo no
  Deploy (o processo principal supervisiona a troca de versão por
  dentro). A página do painel recarrega sozinha quando a versão nova
  entra.
- **Republicando**: publica a pasta nova por cima da mesma pasta/porta —
  `data/` continua intacta.

## Dados
Tudo fica em `data/db.json` (projetos, arquivos, pedidos, conexões e a
senha em forma protegida). Faça backup dessa pasta de vez em quando.
