/* PrismaStudio — service worker mínimo (app instalável).
   Regras de segurança:
   - Cacheia SOMENTE o shell estático (página do painel, manifesto e ícones).
   - NUNCA cacheia /api/*, preview, link público /v/ nem respostas com dados.
   - Navegação é network-first: versão nova aparece na hora; o cache é só
     reserva para abrir o app sem internet.
   - Ao instalar uma versão nova, apaga os caches antigos e assume o
     controle sem travar a versão anterior. */
'use strict';

const CACHE = 'prisma-shell-v1.0.16';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-192.png',
  'icons/icon-maskable-512.png',
  'apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;

  // Caminho relativo ao escopo do app (funciona sob /prisma-studio e na raiz).
  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;
  const rel = url.pathname.slice(scopePath.length);

  // Nunca interceptar API, preview, link público nem autenticação.
  if (rel.startsWith('api/') || rel.startsWith('preview/') || rel.startsWith('v/') || rel.startsWith('auth/')) return;

  const isShellAsset = SHELL.includes(rel) || rel === '';
  const isNavigation = req.mode === 'navigate';

  if (isNavigation) {
    // Network-first: a página nova vem da rede; sem rede, usa o shell guardado.
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put('./', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('./').then((cached) => cached || caches.match('index.html')))
    );
    return;
  }

  if (isShellAsset) {
    // Ícones/manifesto: cache-first (são estáticos e versionados pelo CACHE).
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      }))
    );
    return;
  }

  // Qualquer outra coisa: rede direta, sem cache.
});
