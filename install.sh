#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
echo "PrismaStudio Server — instalação"
NODE_MAJOR=$(node -e "console.log(parseInt(process.versions.node.split('.')[0],10))" 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "ERRO: precisa do Node 18 ou maior (atual: $(node --version 2>/dev/null || echo 'não encontrado')). Instala o Node e roda de novo."
  exit 1
fi
echo "Node $(node --version) ✓"
mkdir -p data
chmod 700 data 2>/dev/null || true
if [ ! -f .env ]; then
  cp .env.example .env
  echo "Arquivo .env criado (porta 8150)."
fi
echo ""
echo "Pronto! Próximos passos:"
echo "1. Inicia o servidor:  node server.js"
echo "   (no Deploy: site Node com comando 'node server.js' e porta 8150;"
echo "    no PM2:  pm2 start server.js --name prisma-studio)"
echo "2. Abre o endereço no navegador e cria a senha do painel no primeiro acesso."
echo "3. No painel, toca na engrenagem ⚙ → Conectar com a Muse → mostra o código"
echo "   de conexão e cola no chat da Muse."
echo "Os dados ficam em data/ e são preservados nas atualizações."
