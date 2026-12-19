// PrismaStudio Server v1.0.0 — Node puro, zero dependências.
// Editor de páginas com IA: projetos, preview ao vivo e pedidos para a Muse.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const dns = require('node:dns').promises;

const VERSION = '1.0.0';
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
const UPDATE_URL = process.env.UPDATE_URL || 'https://raw.githubusercontent.com/sciamponi/prisma-studio-server/main/latest.json';
const GITHUB_API_BASE = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');

// ---------- .env simples ----------
(function loadEnv() {
  try {
    const txt = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"|"$/g, '');
    }
  } catch (_) {}
})();
const PORT = parseInt(process.env.PORT || '8150', 10) || 8150;
const BASE_PATH_ENV = String(process.env.BASE_PATH || '').replace(/\/+$/, '');

// ---------- banco (data/db.json, escrita atômica, nunca apaga dado bom) ----------
function emptyDb() {
  return {
    settings: { adminHash: '', adminSalt: '', museToken: '', museConnected: false, museLastSeen: 0, githubToken: '', autoUpdate: false },
    counters: { project: 0, file: 0, connection: 0 },
    projects: [], files: [], pedidos: [], messages: [], connections: [],
    sessions: {}, logs: []
  };
}
let db = emptyDb();
function loadDb() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }); } catch (_) {}
  let raw = '';
  try { raw = fs.readFileSync(DB_FILE, 'utf8'); } catch (_) { return; }
  if (!raw.trim()) return;
  try {
    const parsed = JSON.parse(raw);
    const base = emptyDb();
    db = Object.assign(base, parsed);
    db.settings = Object.assign(base.settings, parsed.settings || {});
    db.counters = Object.assign(base.counters, parsed.counters || {});
    for (const k of ['projects', 'files', 'pedidos', 'messages', 'connections', 'logs']) if (!Array.isArray(db[k])) db[k] = [];
    if (!db.sessions || typeof db.sessions !== 'object') db.sessions = {};
  } catch (e) {
    // arquivo corrompido: preserva a cópia e NÃO sobrescreve na abertura
    try { fs.copyFileSync(DB_FILE, DB_FILE + '.corrompido-' + Date.now()); } catch (_) {}
    console.error('[prisma] db.json corrompido — cópia preservada, começando vazio:', e.message);
    db = emptyDb();
  }
}
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
      fs.renameSync(tmp, DB_FILE);
    } catch (e) { console.error('[prisma] falha ao salvar db:', e.message); }
  }, 30);
}
function saveDbNow() {
  try {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) { console.error('[prisma] falha ao salvar db:', e.message); }
}
function log(tipo, texto) {
  db.logs.push({ ts: Date.now(), tipo, texto: String(texto).slice(0, 300) });
  if (db.logs.length > 200) db.logs = db.logs.slice(-200);
  saveDb();
}

// ---------- utilidades ----------
function nowIso() { return new Date().toISOString(); }
function randHex(n) { return crypto.randomBytes(n).toString('hex'); }
function slugify(s) {
  return String(s || 'projeto').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'projeto';
}
function normTxt(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
function escHtml(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function safeRelPath(p) {
  const clean = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = clean.split('/').filter(x => x && x !== '.' && x !== '..');
  const out = parts.join('/');
  if (!out || out.length > 200 || /[\0<>:"|?*]/.test(out)) return '';
  return out;
}
function maskKey(k) { const s = String(k || ''); return s ? '••••' + s.slice(-4) : ''; }
function hashEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || '')).digest();
  const hb = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function hashPassword(senha, salt) { return crypto.scryptSync(String(senha), salt, 64).toString('hex'); }
function cmpSemver(a, b) {
  const pa = String(a).split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }
  return 0;
}

// ---------- sessões / autenticação ----------
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function isAuthed(req) {
  const t = parseCookies(req).prisma_session;
  if (!t) return false;
  const exp = db.sessions[t];
  if (!exp || exp < Date.now()) { if (exp) { delete db.sessions[t]; saveDb(); } return false; }
  return true;
}
function makeSession(res) {
  const t = randHex(24);
  db.sessions[t] = Date.now() + 30 * 24 * 3600 * 1000;
  saveDb();
  res.setHeader('Set-Cookie', 'prisma_session=' + t + '; HttpOnly; Path=/; Max-Age=' + (30 * 24 * 3600) + '; SameSite=Lax');
}
function ensureMuseToken() {
  if (!db.settings.museToken) { db.settings.museToken = randHex(16); saveDb(); }
  return db.settings.museToken;
}
function museTokenOk(req) {
  const given = String(req.headers['x-prisma-token'] || '');
  if (!given || !db.settings.museToken) return false;
  const ok = hashEq(given, db.settings.museToken);
  if (ok) { db.settings.museConnected = true; db.settings.museLastSeen = Date.now(); saveDb(); }
  return ok;
}
function conexaoState() {
  const tok = db.settings.museToken || '';
  return {
    status: !tok ? 'sem_codigo' : (db.settings.museConnected ? 'conectado' : 'aguardando'),
    codigo: tok ? 'PRISMA-' + tok.slice(0, 6).toUpperCase() : '',
    mascarado: tok ? '••••' + tok.slice(-4) : ''
  };
}

// ---------- projetos / arquivos ----------
function getProject(id) { return db.projects.find(p => p.id === Number(id)) || null; }
function projectFiles(pid) { return db.files.filter(f => f.projectId === Number(pid)).sort((a, b) => a.path.localeCompare(b.path)); }
function getFile(pid, p) { return db.files.find(f => f.projectId === Number(pid) && f.path === p) || null; }
function bumpProject(p) { p.version = (p.version || 1) + 1; p.updatedAt = nowIso(); }
function saveFile(pid, p, content) {
  const proj = getProject(pid); if (!proj) return null;
  let f = getFile(pid, p);
  if (f) f.content = String(content);
  else { f = { id: ++db.counters.file, projectId: proj.id, path: p, content: String(content) }; db.files.push(f); }
  bumpProject(proj); saveDb();
  return f;
}
function publicProject(p) {
  return { id: p.id, name: p.name, slug: p.slug, template: p.template, version: p.version, githubUser: p.githubUser || '', githubRepo: p.githubRepo || '', githubBranch: p.githubBranch || 'main', createdAt: p.createdAt, updatedAt: p.updatedAt };
}

const BASE_CSS = `:root { --accent: #2563eb; }
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #0b1220; color: #e2e8f0; }
.container { max-width: 1100px; margin: 0 auto; padding: 0 20px; }
.header { display: flex; align-items: center; justify-content: space-between; gap: 18px; flex-wrap: wrap; padding: 18px 20px; max-width: 1100px; margin: 0 auto; }
.logo { font-size: 22px; font-weight: 800; color: #fff; }
.logo span { color: var(--accent); }
.nav { display: flex; gap: 20px; flex-wrap: wrap; }
.nav a { color: #cbd5e1; text-decoration: none; font-size: 15px; }
.nav a:hover { color: #fff; }
.hero { text-align: center; padding: 90px 20px 100px; background: radial-gradient(ellipse 80% 60% at 50% 110%, rgba(37,99,235,.55), transparent), radial-gradient(ellipse 60% 50% at 80% 100%, rgba(147,51,234,.45), transparent), linear-gradient(180deg, #0b1220, #101a33); }
.hero h1 { font-size: clamp(34px, 6vw, 56px); line-height: 1.12; color: #fff; max-width: 760px; margin: 0 auto 18px; }
.hero h1 span { color: #3b82f6; }
.hero p { color: #cbd5e1; font-size: 18px; line-height: 1.55; max-width: 620px; margin: 0 auto 32px; }
.btn { display: inline-block; background: var(--accent); color: #fff; padding: 15px 34px; border-radius: 6px; text-decoration: none; font-weight: 700; font-size: 16px; border: 0; cursor: pointer; }
.btn:hover { filter: brightness(1.15); }
.section { padding: 70px 0; text-align: center; }
.section h2 { font-size: clamp(26px, 4vw, 36px); color: #fff; margin-bottom: 14px; }
.section > .container > p { color: #a8b6c8; max-width: 560px; margin: 0 auto 40px; line-height: 1.6; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 18px; text-align: center; }
.card { background: #111c30; border: 1px solid #1e2c47; border-radius: 6px; padding: 30px 22px; }
.card .icon { font-size: 34px; color: #3b82f6; margin-bottom: 14px; }
.card h3 { color: #fff; margin-bottom: 10px; font-size: 18px; }
.card p { color: #a8b6c8; line-height: 1.55; font-size: 15px; }
.footer { padding: 30px 20px; text-align: center; color: #8fa3bd; border-top: 1px solid #1e2c47; font-size: 14px; }
@media (max-width: 640px) { .header { gap: 10px; } .nav { gap: 13px; } .logo { font-size: 19px; } .nav a { font-size: 14px; } .hero { padding: 60px 16px 70px; } }
`;
function landingIndex(nome) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(nome)}</title>
  <link rel="stylesheet" href="css/styles.css" />
</head>
<body>
  <header class="header">
    <div class="logo">Meu<span>Projeto</span></div>
    <nav class="nav">
      <a href="#inicio">Início</a>
      <a href="#sobre">Sobre</a>
      <a href="#servicos">Serviços</a>
      <a href="#contato">Contato</a>
    </nav>
  </header>

  <section class="hero" id="inicio">
    <h1>Transforme suas ideias em <span>projetos reais</span></h1>
    <p>Edite, visualize e publique com o Prisma Studio. Mais produtividade, menos limites.</p>
    <a href="#contato" class="btn">Começar agora →</a>
  </section>

  <section class="section" id="sobre">
    <div class="container">
      <h2>Sobre</h2>
      <p>Tudo o que você precisa para criar, editar e publicar seus projetos em um só lugar.</p>
      <div class="cards">
        <div class="card">
          <div class="icon">&lt;/&gt;</div>
          <h3>Editor Inteligente</h3>
          <p>Código com destaque, atalhos e muito mais.</p>
        </div>
        <div class="card">
          <div class="icon">▣</div>
          <h3>Preview em Tempo Real</h3>
          <p>Veja suas alterações instantaneamente.</p>
        </div>
        <div class="card">
          <div class="icon">☁</div>
          <h3>Publique Fácil</h3>
          <p>Integrações com GitHub, Vercel e Lovable.</p>
        </div>
      </div>
    </div>
  </section>

  <footer class="footer">${escHtml(nome)} — feito com PrismaStudio</footer>
  <script src="js/script.js"></script>
</body>
</html>
`;
}
function simplePage(titulo, texto) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(titulo)}</title>
  <link rel="stylesheet" href="css/styles.css" />
</head>
<body>
  <section class="section">
    <div class="container">
      <h2>${escHtml(titulo)}</h2>
      <p>${escHtml(texto)}</p>
      <a href="index.html" class="btn">Voltar para a página inicial</a>
    </div>
  </section>
</body>
</html>
`;
}
function templateFiles(nome, template) {
  const files = [];
  if (template === 'branco') {
    files.push({ path: 'index.html', content: `<!DOCTYPE html>\n<html lang="pt-BR">\n<head>\n  <meta charset="UTF-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n  <title>${escHtml(nome)}</title>\n  <link rel="stylesheet" href="css/styles.css" />\n</head>\n<body>\n  <section class="section">\n    <div class="container">\n      <h2>${escHtml(nome)}</h2>\n      <p>Comece a construir aqui. Peça no chat da Prisma AI ou edite o código.</p>\n    </div>\n  </section>\n  <script src="js/script.js"></script>\n</body>\n</html>\n` });
  } else if (template === 'loja') {
    files.push({ path: 'index.html', content: landingIndex(nome).replace('Transforme suas ideias em <span>projetos reais</span>', 'Sua loja <span>online</span>').replace('Edite, visualize e publique com o Prisma Studio. Mais produtividade, menos limites.', 'Produtos em destaque, compra fácil pelo WhatsApp e entrega rápida.').replace('Começar agora →', 'Ver produtos →') });
  } else if (template === 'portfolio') {
    files.push({ path: 'index.html', content: landingIndex(nome).replace('Transforme suas ideias em <span>projetos reais</span>', 'Meu <span>portfólio</span>').replace('Edite, visualize e publique com o Prisma Studio. Mais produtividade, menos limites.', 'Trabalhos recentes, sobre mim e contato em um só lugar.').replace('Começar agora →', 'Ver trabalhos →') });
  } else {
    files.push({ path: 'index.html', content: landingIndex(nome) });
  }
  files.push({ path: 'css/styles.css', content: BASE_CSS });
  files.push({ path: 'js/script.js', content: '// ' + nome + '\nconsole.log("' + nome.replace(/"/g, '') + ' carregado");\n' });
  files.push({ path: 'about.html', content: simplePage('Sobre — ' + nome, 'Conte aqui a história do seu projeto.') });
  files.push({ path: 'contato.html', content: simplePage('Contato — ' + nome, 'Coloque aqui seu WhatsApp, e-mail e endereço.') });
  files.push({ path: 'README.md', content: '# ' + nome + '\n\nProjeto criado no PrismaStudio.\n\n## Como publicar\n\nUse o botão Sincronizar no painel para publicar no GitHub, baixar o ZIP ou copiar os comandos CLI.\n' });
  files.push({ path: 'package.json', content: JSON.stringify({ name: slugify(nome), version: '1.0.0', private: true, scripts: { dev: 'npx serve .' } }, null, 2) + '\n' });
  return files;
}
function createProject(nome, template, filesOverride) {
  const proj = { id: ++db.counters.project, name: String(nome || 'Meu Projeto').slice(0, 80), slug: slugify(nome), template: template || 'landing', version: 1, githubUser: '', githubRepo: '', githubBranch: 'main', createdAt: nowIso(), updatedAt: nowIso() };
  db.projects.push(proj);
  const files = filesOverride || templateFiles(proj.name, proj.template);
  for (const f of files) db.files.push({ id: ++db.counters.file, projectId: proj.id, path: f.path, content: f.content });
  saveDb();
  return proj;
}
function ensureSeed() {
  if (!db.projects.length) createProject('Meu Projeto', 'landing');
}

// ---------- builders locais de pedidos ----------
const PS_STYLE = `<style>
.ps-section{padding:70px 20px;text-align:center}
.ps-section h2{font-size:clamp(26px,4vw,36px);margin-bottom:12px}
.ps-section .ps-sub{opacity:.75;max-width:560px;margin:0 auto 36px;line-height:1.6}
.ps-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:18px;max-width:1100px;margin:0 auto;text-align:left}
.ps-card{background:rgba(127,150,190,.12);border:1px solid rgba(127,150,190,.35);border-radius:6px;padding:26px 22px}
.ps-card h3{margin-bottom:8px}
.ps-card p{opacity:.85;line-height:1.55;font-size:15px}
.ps-price{font-size:34px;font-weight:800;margin:10px 0}
.ps-btn{display:inline-block;background:var(--accent,#2563eb);color:#fff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:700;border:0;cursor:pointer}
.ps-form{max-width:520px;margin:0 auto;display:grid;gap:12px;text-align:left}
.ps-form input,.ps-form textarea{padding:14px;border-radius:6px;border:1px solid rgba(127,150,190,.5);font-size:16px;width:100%;box-sizing:border-box}
.ps-wa{position:fixed;right:18px;bottom:18px;background:#22c55e;color:#fff;padding:14px 20px;border-radius:6px;text-decoration:none;font-weight:800;box-shadow:0 8px 24px rgba(0,0,0,.35);z-index:50}
.ps-gallery{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;max-width:1100px;margin:0 auto}
.ps-gallery div{aspect-ratio:4/3;border-radius:6px;background:linear-gradient(135deg,#2563eb,#9333ea);display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700}
.ps-faq{max-width:760px;margin:0 auto;text-align:left;display:grid;gap:10px}
.ps-faq details{border:1px solid rgba(127,150,190,.35);border-radius:6px;padding:16px 18px}
.ps-faq summary{cursor:pointer;font-weight:700}
.ps-faq p{opacity:.85;line-height:1.55;margin-top:8px}
</style>`;
function insertBeforeBody(html, snippet) {
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, snippet + '\n</body>');
  return html + '\n' + snippet;
}
function sectionSnippet(inner) { return PS_STYLE + '\n' + inner; }
function applyLocalPedido(proj, textoRaw) {
  const t = normTxt(textoRaw);
  const index = getFile(proj.id, 'index.html');
  if (!index) return null;
  let html = index.content;
  let snippet = '', resposta = '';
  const done = (respostaTxt, codigo) => ({ resposta: respostaTxt, codigo: codigo || snippet });
  // trocar título
  const mt = String(textoRaw).match(/t[ií]tulo[^:]*?(?:para|:)\s*["“]?(.+?)["”]?\s*$/i);
  if (mt && /titulo|t[ií]tulo/.test(t)) {
    const novo = mt[1].trim().slice(0, 120);
    if (/<h1[^>]*>[\s\S]*?<\/h1>/i.test(html)) {
      html = html.replace(/<h1[^>]*>[\s\S]*?<\/h1>/i, '<h1>' + escHtml(novo) + '</h1>');
      saveFile(proj.id, 'index.html', html);
      return done('Troquei o título principal para "' + novo + '".', '<h1>' + escHtml(novo) + '</h1>');
    }
  }
  // cor / tema
  const cores = { azul: '#2563eb', verde: '#16a34a', rosa: '#db2777', roxo: '#7c3aed', vermelho: '#dc2626', laranja: '#ea580c' };
  if (/cor|tema|escuro|claro/.test(t)) {
    const cssF = getFile(proj.id, 'css/styles.css');
    if (cssF) {
      let css = cssF.content;
      let mudou = '';
      for (const [nome, hex] of Object.entries(cores)) {
        if (t.includes(nome)) { css = css.replace(/--accent:\s*#[0-9a-fA-F]{3,8}/, '--accent: ' + hex); mudou = 'cor ' + nome; break; }
      }
      if (/\bclaro\b/.test(t)) { css = css.replace(/background:\s*#0b1220/, 'background: #f6f8fc').replace(/color:\s*#e2e8f0/, 'color: #16213a'); mudou = mudou || 'tema claro'; }
      if (/\bescuro\b/.test(t)) { css = css.replace(/background:\s*#f6f8fc/, 'background: #0b1220').replace(/color:\s*#16213a/, 'color: #e2e8f0'); mudou = mudou || 'tema escuro'; }
      if (mudou) { saveFile(proj.id, 'css/styles.css', css); return done('Apliquei o ' + mudou + ' no site.', '--accent atualizado em css/styles.css'); }
    }
  }
  if (/depoimento/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="depoimentos">
  <h2>O que dizem nossos clientes</h2>
  <p class="ps-sub">Histórias reais de quem já confiou no nosso trabalho.</p>
  <div class="ps-grid">
    <div class="ps-card"><p>"Atendimento excelente do começo ao fim. Recomendo de olhos fechados!"</p><h3>— Cliente satisfeito</h3></div>
    <div class="ps-card"><p>"Qualidade acima do esperado e entrega no prazo. Virou meu fornecedor oficial."</p><h3>— Cliente fiel</h3></div>
    <div class="ps-card"><p>"Resolveu meu problema rápido e com preço justo. Nota dez!"</p><h3>— Cliente novo</h3></div>
  </div>
</section>`);
    resposta = 'Criei a seção de depoimentos com três avaliações. É só trocar os textos pelos depoimentos reais.';
  } else if (/plano|preco|preço|valor|assinatura/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="planos">
  <h2>Planos e preços</h2>
  <p class="ps-sub">Escolha o plano ideal para você. Sem taxa escondida.</p>
  <div class="ps-grid">
    <div class="ps-card"><h3>Básico</h3><div class="ps-price">R$ 49</div><p>Para começar: o essencial para o seu dia a dia.</p><p><a class="ps-btn" href="#contato">Assinar</a></p></div>
    <div class="ps-card"><h3>Profissional</h3><div class="ps-price">R$ 99</div><p>Para quem quer mais: recursos completos e suporte prioritário.</p><p><a class="ps-btn" href="#contato">Assinar</a></p></div>
    <div class="ps-card"><h3>Premium</h3><div class="ps-price">R$ 199</div><p>Tudo liberado, atendimento VIP e novidades em primeira mão.</p><p><a class="ps-btn" href="#contato">Assinar</a></p></div>
  </div>
</section>`);
    resposta = 'Criei a seção de planos com três opções. Ajuste os valores e textos no código quando quiser.';
  } else if (/galeria|foto|imagem/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="galeria">
  <h2>Galeria</h2>
  <p class="ps-sub">Um pouco do nosso trabalho em imagens.</p>
  <div class="ps-gallery"><div>Foto 1</div><div>Foto 2</div><div>Foto 3</div><div>Foto 4</div><div>Foto 5</div><div>Foto 6</div></div>
</section>`);
    resposta = 'Criei a galeria com seis espaços. Depois trocamos pelos seus arquivos de imagem.';
  } else if (/contato|formulario|formulário|orcamento|orçamento/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="contato">
  <h2>Fale com a gente</h2>
  <p class="ps-sub">Preencha e retornamos rapidinho.</p>
  <form class="ps-form" onsubmit="event.preventDefault();this.querySelector('button').textContent='Enviado ✓';">
    <input type="text" placeholder="Seu nome" required />
    <input type="tel" placeholder="Seu WhatsApp" required />
    <textarea rows="4" placeholder="Como podemos ajudar?"></textarea>
    <button class="ps-btn" type="submit">Enviar</button>
  </form>
</section>`);
    resposta = 'Criei a seção de contato com formulário (nome, WhatsApp e mensagem).';
  } else if (/servico|serviço/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="servicos">
  <h2>Nossos serviços</h2>
  <p class="ps-sub">Soluções completas para o que você precisa.</p>
  <div class="ps-grid">
    <div class="ps-card"><h3>Serviço 1</h3><p>Descrição curta do primeiro serviço e o benefício para o cliente.</p></div>
    <div class="ps-card"><h3>Serviço 2</h3><p>Descrição curta do segundo serviço e o benefício para o cliente.</p></div>
    <div class="ps-card"><h3>Serviço 3</h3><p>Descrição curta do terceiro serviço e o benefício para o cliente.</p></div>
  </div>
</section>`);
    resposta = 'Criei a seção de serviços com três cards. Troque pelos seus serviços reais quando quiser.';
  } else if (/faq|pergunta|duvida|dúvida/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="faq">
  <h2>Perguntas frequentes</h2>
  <p class="ps-sub">Tire suas dúvidas mais comuns.</p>
  <div class="ps-faq">
    <details><summary>Como funciona?</summary><p>Você escolhe, a gente cuida de todo o resto e acompanha você em cada etapa.</p></details>
    <details><summary>Quais as formas de pagamento?</summary><p>Aceitamos Pix e cartão. Fale com a gente para condições especiais.</p></details>
    <details><summary>Vocês atendem minha cidade?</summary><p>Atendemos toda a região. Chame no WhatsApp e confirmamos na hora.</p></details>
  </div>
</section>`);
    resposta = 'Criei a seção de perguntas frequentes com três dúvidas comuns.';
  } else if (/whatsapp|zap/.test(t)) {
    snippet = sectionSnippet(`<a class="ps-wa" href="https://wa.me/5511999999999" target="_blank" rel="noopener">💬 WhatsApp</a>`);
    resposta = 'Coloquei o botão flutuante de WhatsApp. Troque o número 5511999999999 pelo seu no index.html.';
  } else if (/sobre/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="sobre-nos">
  <h2>Sobre nós</h2>
  <p class="ps-sub">Nossa história, nossos valores e o compromisso com cada cliente.</p>
  <div class="ps-grid">
    <div class="ps-card"><h3>Nossa história</h3><p>Começamos com um objetivo simples: fazer bem feito e atender cada pessoa como única.</p></div>
    <div class="ps-card"><h3>Nossos valores</h3><p>Transparência, qualidade e respeito em tudo que entregamos.</p></div>
    <div class="ps-card"><h3>Nosso compromisso</h3><p>Você acompanha cada etapa e fala direto com quem faz.</p></div>
  </div>
</section>`);
    resposta = 'Criei a seção Sobre nós com história, valores e compromisso.';
  }
  if (!snippet) return null;
  html = insertBeforeBody(html, snippet);
  saveFile(proj.id, 'index.html', html);
  return done(resposta, snippet.slice(0, 1200));
}

// ---------- pedidos / fila ----------
function addMessage(projectId, role, texto, codigo) {
  const m = { id: randHex(8), projectId: Number(projectId), role, texto: String(texto).slice(0, 3000), codigo: String(codigo || '').slice(0, 3000), criadoEm: nowIso() };
  db.messages.push(m); saveDb();
  return m;
}
function queueInfo() {
  const ativos = db.pedidos.filter(p => p.status === 'em_construcao' || p.status === 'pendente')
    .sort((a, b) => (a.status === b.status ? String(a.criadoEm).localeCompare(String(b.criadoEm)) : (a.status === 'em_construcao' ? -1 : 1)));
  const map = {};
  ativos.forEach((p, i) => {
    map[p.id] = { posicao: i + 1, fila: p.status === 'em_construcao' ? 'fazendoAgora' : (i === 0 || ativos[0].status === 'em_construcao' && i === 1 ? 'proxima' : 'naFila') };
    if (p.status === 'pendente') {
      const pendAntes = ativos.slice(0, i).filter(x => x.status === 'pendente').length;
      map[p.id].fila = pendAntes === 0 ? 'proxima' : 'naFila';
    }
  });
  return map;
}
function publicPedido(p, qmap) {
  const q = (qmap || {})[p.id] || {};
  return { id: p.id, projectId: p.projectId, texto: p.texto, tipo: p.tipo || 'pedido', status: p.status, resposta: p.resposta || '', codigo: p.codigo || '', versao: p.versao || '', criadoEm: p.criadoEm, posicao: q.posicao || 0, fila: q.fila || '' };
}
function listPedidos(projectId) {
  const q = queueInfo();
  return db.pedidos.filter(p => !projectId || p.projectId === Number(projectId))
    .sort((a, b) => String(b.criadoEm).localeCompare(String(a.criadoEm)))
    .map(p => publicPedido(p, q));
}
function createPedido(projectId, texto, tipo) {
  const proj = getProject(projectId);
  const ped = { id: randHex(8), projectId: proj.id, texto: String(texto).slice(0, 2000), tipo: tipo || 'pedido', status: 'pendente', resposta: '', codigo: '', versao: '', criadoEm: nowIso() };
  db.pedidos.push(ped);
  addMessage(proj.id, 'user', ped.texto, '');
  let applied = null;
  if (ped.tipo === 'pedido') { try { applied = applyLocalPedido(proj, ped.texto); } catch (e) { log('erro', 'Builder local falhou: ' + e.message); } }
  if (applied) {
    ped.status = 'pronto'; ped.resposta = applied.resposta; ped.codigo = applied.codigo;
    addMessage(proj.id, 'ai', applied.resposta, applied.codigo);
  } else {
    ped.resposta = db.settings.museConnected
      ? 'Pedido na fila para a Muse construir. Você vê o andamento aqui e o preview atualiza quando ficar pronto.'
      : 'Pedido guardado na fila. Para a Muse construir, conecte: engrenagem ⚙ → Conectar com a Muse → copie o código e cole no chat dela.';
    addMessage(proj.id, 'ai', ped.resposta, '');
  }
  saveDb();
  return ped;
}

// ---------- ZIP (escritor e leitor mínimos, sem dependências) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function buildZip(entries) {
  const chunks = [], central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.path, 'utf8');
    const data = Buffer.isBuffer(e.content) ? e.content : Buffer.from(String(e.content), 'utf8');
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(0, 8); head.writeUInt16LE(0, 10); head.writeUInt16LE(0x21, 12);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26); head.writeUInt16LE(0, 28);
    chunks.push(head, name, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += head.length + name.length + data.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cenBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cenBuf, end]);
}
function unzipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 66000; i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw new Error('zip inválido');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + csize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) data = zlib.inflateRawSync(comp);
    else throw new Error('método de zip não suportado: ' + method);
    out.push({ path: name, content: data });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// ---------- GitHub ----------
async function ghFetch(pathname, opts) {
  const o = opts || {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs || 20000);
  try {
    const r = await fetch(GITHUB_API_BASE + pathname, {
      method: o.method || 'GET',
      headers: Object.assign({ 'Authorization': 'Bearer ' + (db.settings.githubToken || ''), 'Accept': 'application/vnd.github+json', 'User-Agent': 'PrismaStudio-Server', 'Content-Type': 'application/json' }, o.headers || {}),
      body: o.body ? JSON.stringify(o.body) : undefined,
      signal: ctrl.signal
    });
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch (_) {}
    return { status: r.status, json: j, text: txt.slice(0, 500) };
  } catch (e) {
    return { status: 0, json: null, text: '', error: e.name === 'AbortError' ? 'tempo esgotado' : e.message };
  } finally { clearTimeout(timer); }
}
function ghErrorPt(r, ctx) {
  if (r.error) return 'Não consegui falar com o GitHub (' + r.error + '). Confere a internet do servidor e tenta de novo.';
  const msg = (r.json && r.json.message) || '';
  if (r.status === 401) return 'O GitHub recusou o token (401). Cola um token válido em ⚙ → GitHub e tenta de novo.' + (msg ? ' GitHub disse: ' + msg : '');
  if (r.status === 403) return 'O GitHub recusou (403). Confere se o token tem permissão de repositórios.' + (msg ? ' GitHub disse: ' + msg : '');
  if (r.status === 404) return 'Não encontrado no GitHub (404) em ' + ctx + '. Confere usuário e repositório.';
  if (r.status === 422) return 'O GitHub recusou os dados (422) em ' + ctx + '.' + (msg ? ' GitHub disse: ' + msg : '');
  return 'O GitHub respondeu ' + r.status + ' em ' + ctx + '.' + (msg ? ' GitHub disse: ' + msg : '');
}
async function publishGithub(proj) {
  if (!db.settings.githubToken) return { ok: false, erro: 'Falta o token do GitHub. Cola em ⚙ → GitHub (fica só no servidor) e tenta de novo.' };
  const me = await ghFetch('/user');
  if (me.status !== 200) return { ok: false, erro: ghErrorPt(me, 'conferir o token') };
  const owner = (proj.githubUser || me.json.login || '').trim();
  const repo = (proj.githubRepo || proj.slug || 'prisma-projeto').trim();
  const branch = (proj.githubBranch || 'main').trim() || 'main';
  let repoInfo = await ghFetch('/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo));
  if (repoInfo.status === 404) {
    const created = await ghFetch('/user/repos', { method: 'POST', body: { name: repo, private: false, auto_init: false, description: proj.name + ' — feito com PrismaStudio' } });
    if (created.status !== 201) return { ok: false, erro: ghErrorPt(created, 'criar o repositório') };
    repoInfo = created;
  } else if (repoInfo.status !== 200) return { ok: false, erro: ghErrorPt(repoInfo, 'abrir o repositório') };
  const files = projectFiles(proj.id);
  let enviados = 0;
  for (const f of files) {
    const encPath = f.path.split('/').map(encodeURIComponent).join('/');
    const cur = await ghFetch('/repos/' + owner + '/' + repo + '/contents/' + encPath + '?ref=' + encodeURIComponent(branch));
    const body = { message: 'PrismaStudio: ' + proj.name + ' v' + proj.version, content: Buffer.from(f.content, 'utf8').toString('base64'), branch };
    if (cur.status === 200 && cur.json && cur.json.sha) body.sha = cur.json.sha;
    const put = await ghFetch('/repos/' + owner + '/' + repo + '/contents/' + encPath, { method: 'PUT', body });
    if (put.status !== 200 && put.status !== 201) return { ok: false, erro: ghErrorPt(put, 'enviar ' + f.path), enviados };
    enviados++;
  }
  proj.githubUser = owner; proj.githubRepo = repo; proj.githubBranch = branch; saveDb();
  const url = (repoInfo.json && repoInfo.json.html_url) || ('https://github.com/' + owner + '/' + repo);
  log('info', 'Publicado no GitHub: ' + url + ' (' + enviados + ' arquivos)');
  return { ok: true, repoUrl: url, arquivos: enviados, owner, repo, branch };
}

// ---------- importar site (SSRF guard) ----------
function isPrivateIp(ip) {
  const s = String(ip || '');
  if (s === '::1' || s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd')) return true;
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return true;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224;
}
async function fetchImportUrl(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch (_) { return { ok: false, erro: 'Endereço inválido. Confere a URL e tenta de novo.' }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, erro: 'Só aceito endereços http ou https.' };
  let addrs;
  try { addrs = await dns.lookup(u.hostname, { all: true }); } catch (_) { return { ok: false, erro: 'Não consegui resolver esse endereço. Confere a URL.' }; }
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) return { ok: false, erro: 'Esse endereço aponta para rede interna e foi bloqueado por segurança.' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(u.toString(), { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'PrismaStudio-Server' } });
    if (!r.ok) return { ok: false, erro: 'O site respondeu ' + r.status + '. Cola o HTML direto se preferir.' };
    const txt = await r.text();
    if (txt.length > 2 * 1024 * 1024) return { ok: false, erro: 'Página grande demais (limite 2 MB). Cola o HTML direto se preferir.' };
    return { ok: true, html: txt };
  } catch (e) {
    return { ok: false, erro: 'Não consegui baixar a página (' + (e.name === 'AbortError' ? 'tempo esgotado' : e.message) + '). Cola o HTML direto se preferir.' };
  } finally { clearTimeout(timer); }
}

// ---------- atualização ----------
async function checkUpdate() {
  try {
    const r = await fetch(UPDATE_URL, { headers: { 'User-Agent': 'PrismaStudio-Server' } });
    if (!r.ok) return { ok: false, erro: 'Não consegui conferir a atualização (HTTP ' + r.status + ').' };
    const j = await r.json();
    const nova = String(j.versao || j.version || '');
    return { ok: true, atual: VERSION, nova, disponivel: !!nova && cmpSemver(nova, VERSION) > 0, notas: String(j.notas || ''), zip: String(j.zip || '') };
  } catch (e) { return { ok: false, erro: 'Não consegui conferir a atualização (' + e.message + ').' }; }
}
async function applyUpdate() {
  const chk = await checkUpdate();
  if (!chk.ok) return chk;
  if (!chk.disponivel) return { ok: false, erro: 'Você já está na versão mais nova (' + VERSION + ').' };
  if (!chk.zip) return { ok: false, erro: 'A atualização não trouxe o endereço do pacote.' };
  let buf;
  try {
    const r = await fetch(chk.zip, { headers: { 'User-Agent': 'PrismaStudio-Server' } });
    if (!r.ok) return { ok: false, erro: 'Não consegui baixar o pacote (HTTP ' + r.status + ').' };
    buf = Buffer.from(await r.arrayBuffer());
  } catch (e) { return { ok: false, erro: 'Não consegui baixar o pacote (' + e.message + ').' }; }
  let entries;
  try { entries = unzipEntries(buf); } catch (e) { return { ok: false, erro: 'O pacote baixado está inválido (' + e.message + ').' }; }
  const backupDir = path.join(DATA_DIR, 'backup-' + new Date().toISOString().replace(/[:.]/g, '-'));
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    for (const rel of ['server.js', 'package.json', 'install.sh', 'INSTALACAO.md', 'public/index.html']) {
      const src = path.join(ROOT, rel);
      if (fs.existsSync(src)) { fs.mkdirSync(path.dirname(path.join(backupDir, rel)), { recursive: true }); fs.copyFileSync(src, path.join(backupDir, rel)); }
    }
    for (const e of entries) {
      const rel = safeRelPath(e.path);
      if (!rel || rel.startsWith('data/') || rel === '.env') continue;
      const dest = path.join(ROOT, rel);
      if (!dest.startsWith(ROOT)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, e.content);
    }
  } catch (e) { return { ok: false, erro: 'Falha ao aplicar a atualização (' + e.message + '). Backup em data/.' }; }
  log('info', 'Atualizado para v' + chk.nova + ' — reiniciando');
  saveDbNow();
  setTimeout(() => process.exit(0), 600);
  return { ok: true, nova: chk.nova, message: 'Atualização aplicada ✓ O servidor está reiniciando — espera alguns segundos e recarrega a página.' };
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size <= (limit || 1048576)) chunks.push(c); });
    req.on('end', () => {
      if (size > (limit || 1048576)) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (_) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon' };
let indexCache = '';
function panelHtml(base) {
  if (!indexCache) { try { indexCache = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'); } catch (_) { indexCache = '<h1>PrismaStudio</h1>'; } }
  return indexCache.replace(/__BASE__/g, base || '');
}
function baseOf(req) {
  const fwd = String(req.headers['x-forwarded-prefix'] || '').replace(/\/+$/, '');
  return BASE_PATH_ENV || fwd || '';
}

const server = http.createServer(async (req, res) => {
  try {
    const base = baseOf(req);
    const url = new URL(req.url, 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if (base && pathname.startsWith(base)) pathname = pathname.slice(base.length) || '/';
    const method = req.method;
    const route = pathname.replace(/\/+$/, '') || '/';
    const authed = isAuthed(req);
    const requireAuth = () => { if (!authed) { sendJson(res, 401, { ok: false, code: 'sem-login', message: 'Entra no painel para continuar.' }); return false; } return true; };
    const requireToken = () => { if (!museTokenOk(req)) { sendJson(res, 401, { ok: false, code: 'codigo-invalido', message: 'Código de conexão inválido.' }); return false; } return true; };

    // painel
    if (method === 'GET' && (route === '/' || route === '/index.html')) {
      if (pathname !== '/' && !pathname.endsWith('/')) { res.writeHead(302, { Location: base + '/' }); return res.end(); }
      const html = panelHtml(base);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
      return res.end(html);
    }
    if (method === 'GET' && route === '/api/health') return sendJson(res, 200, { ok: true, versao: VERSION, version: VERSION, node: process.versions.node });

    // preview real do projeto
    const pm = route.match(/^\/preview\/(\d+)(\/.*)?$/);
    if (method === 'GET' && pm) {
      if (!requireAuth()) return;
      const proj = getProject(pm[1]);
      if (!proj) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Projeto não encontrado.'); }
      let rel = safeRelPath((pm[2] || '/').replace(/^\//, '')) || 'index.html';
      let f = getFile(proj.id, rel);
      if (!f && !/\.[a-z0-9]+$/i.test(rel)) { f = getFile(proj.id, rel + '/index.html'); rel = rel + '/index.html'; }
      if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Arquivo não encontrado no projeto.'); }
      const ext = path.extname(rel).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(f.content) });
      return res.end(f.content);
    }

    // autenticação
    if (method === 'GET' && route === '/api/auth/state') return sendJson(res, 200, { ok: true, needsSetup: !db.settings.adminHash, authed, versao: VERSION });
    if (method === 'POST' && route === '/api/auth/setup') {
      if (db.settings.adminHash) return sendJson(res, 400, { ok: false, message: 'A senha do painel já existe. Entra com ela.' });
      const body = await readBody(req);
      const senha = String(body.senha || '');
      if (senha.length < 6) return sendJson(res, 400, { ok: false, message: 'A senha precisa de pelo menos 6 caracteres (pode ser só números).' });
      db.settings.adminSalt = randHex(16);
      db.settings.adminHash = hashPassword(senha, db.settings.adminSalt);
      ensureMuseToken(); ensureSeed(); saveDbNow();
      makeSession(res);
      log('info', 'Senha do painel criada');
      return sendJson(res, 200, { ok: true, message: 'Senha criada ✓ Bem-vinda ao PrismaStudio!' });
    }
    if (method === 'POST' && route === '/api/auth/login') {
      const body = await readBody(req);
      const senha = String(body.senha || '');
      if (!db.settings.adminHash) return sendJson(res, 400, { ok: false, message: 'Ainda não há senha: cria a senha do painel primeiro.' });
      if (!hashEq(hashPassword(senha, db.settings.adminSalt), db.settings.adminHash)) return sendJson(res, 401, { ok: false, message: 'Senha incorreta. Tenta de novo.' });
      makeSession(res);
      return sendJson(res, 200, { ok: true, message: 'Entrou ✓' });
    }
    if (method === 'POST' && route === '/api/auth/logout') {
      const t = parseCookies(req).prisma_session;
      if (t) { delete db.sessions[t]; saveDb(); }
      res.setHeader('Set-Cookie', 'prisma_session=; HttpOnly; Path=/; Max-Age=0');
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && route === '/api/auth/password') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const atual = String(body.atual || ''), nova = String(body.nova || '');
      if (!nova) return sendJson(res, 400, { ok: false, message: 'Escreve a nova senha (campo vazio não apaga a atual).' });
      if (nova.length < 6) return sendJson(res, 400, { ok: false, message: 'A nova senha precisa de pelo menos 6 caracteres.' });
      if (!hashEq(hashPassword(atual, db.settings.adminSalt), db.settings.adminHash)) return sendJson(res, 401, { ok: false, message: 'A senha atual não confere.' });
      db.settings.adminSalt = randHex(16);
      db.settings.adminHash = hashPassword(nova, db.settings.adminSalt);
      saveDbNow();
      return sendJson(res, 200, { ok: true, message: 'Senha trocada ✓' });
    }

    // conexão com a Muse
    if (method === 'GET' && route === '/api/conexao') { if (!requireAuth()) return; return sendJson(res, 200, { ok: true, conexao: conexaoState() }); }
    if (method === 'POST' && route === '/api/conexao/reveal') {
      if (!requireAuth()) return;
      await readBody(req);
      const tok = ensureMuseToken();
      return sendJson(res, 200, { ok: true, codigo: 'PRISMA-' + tok.slice(0, 6).toUpperCase(), token: tok, conexao: conexaoState() });
    }
    if (method === 'POST' && route === '/api/conexao/rotate') {
      if (!requireAuth()) return;
      await readBody(req);
      db.settings.museToken = randHex(16); db.settings.museConnected = false; saveDbNow();
      return sendJson(res, 200, { ok: true, codigo: 'PRISMA-' + db.settings.museToken.slice(0, 6).toUpperCase(), token: db.settings.museToken, message: 'Código novo gerado ✓ O antigo não vale mais — cola o novo no chat da Muse.' });
    }

    // projetos
    if (method === 'GET' && route === '/api/projects') {
      if (!requireAuth()) return;
      ensureSeed();
      return sendJson(res, 200, { ok: true, projects: db.projects.map(publicProject), conexao: conexaoState(), versao: VERSION });
    }
    if (method === 'POST' && route === '/api/projects') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = createProject(String(body.nome || 'Novo Projeto'), ['landing', 'loja', 'portfolio', 'branco'].includes(body.template) ? body.template : 'landing');
      return sendJson(res, 201, { ok: true, project: publicProject(proj) });
    }
    const projMatch = route.match(/^\/api\/projects\/(\d+)$/);
    if (method === 'GET' && projMatch) {
      if (!requireAuth()) return;
      const proj = getProject(projMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      return sendJson(res, 200, { ok: true, project: publicProject(proj), files: projectFiles(proj.id).map(f => ({ id: f.id, path: f.path, content: f.content })), messages: db.messages.filter(m => m.projectId === proj.id).slice(-60), pedidos: listPedidos(proj.id).slice(0, 30) });
    }
    if (method === 'DELETE' && projMatch) {
      if (!requireAuth()) return;
      const proj = getProject(projMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      db.projects = db.projects.filter(p => p.id !== proj.id);
      db.files = db.files.filter(f => f.projectId !== proj.id);
      db.pedidos = db.pedidos.filter(p => p.projectId !== proj.id);
      db.messages = db.messages.filter(m => m.projectId !== proj.id);
      saveDb();
      return sendJson(res, 200, { ok: true, message: 'Projeto excluído.' });
    }
    const projClaudeMatch = route.match(/^\/api\/projetos\/(\d+)$/);
    if (method === 'GET' && projClaudeMatch) {
      if (!requireToken()) return;
      const proj = getProject(projClaudeMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      return sendJson(res, 200, { ok: true, project: publicProject(proj), files: projectFiles(proj.id).map(f => ({ path: f.path, content: f.content })) });
    }
    const ghCfgMatch = route.match(/^\/api\/projects\/(\d+)\/github$/);
    if (method === 'POST' && ghCfgMatch) {
      if (!requireAuth()) return;
      const proj = getProject(ghCfgMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      const body = await readBody(req);
      proj.githubUser = String(body.user || '').trim().slice(0, 80);
      proj.githubRepo = slugify(String(body.repo || proj.slug));
      proj.githubBranch = String(body.branch || 'main').trim().slice(0, 60) || 'main';
      saveDb();
      return sendJson(res, 200, { ok: true, project: publicProject(proj), message: 'GitHub do projeto salvo ✓' });
    }

    // arquivos
    if (method === 'POST' && route === '/api/files/save') {
      if (!requireAuth()) return;
      const body = await readBody(req, 2097152);
      const p = safeRelPath(body.path);
      if (!p) return sendJson(res, 400, { ok: false, message: 'Caminho de arquivo inválido.' });
      const f = saveFile(body.projectId, p, body.content || '');
      if (!f) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      return sendJson(res, 200, { ok: true, file: { id: f.id, path: f.path }, version: getProject(body.projectId).version });
    }
    if (method === 'POST' && route === '/api/files/create') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const p = safeRelPath(body.path);
      if (!p) return sendJson(res, 400, { ok: false, message: 'Caminho de arquivo inválido.' });
      if (getFile(body.projectId, p)) return sendJson(res, 400, { ok: false, message: 'Já existe um arquivo com esse caminho.' });
      const f = saveFile(body.projectId, p, body.content || '');
      if (!f) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      return sendJson(res, 201, { ok: true, file: { id: f.id, path: f.path, content: f.content } });
    }
    if (method === 'POST' && route === '/api/files/delete') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = getProject(body.projectId);
      const f = proj && getFile(proj.id, safeRelPath(body.path));
      if (!f) return sendJson(res, 404, { ok: false, message: 'Arquivo não encontrado.' });
      db.files = db.files.filter(x => x.id !== f.id);
      bumpProject(proj); saveDb();
      return sendJson(res, 200, { ok: true, message: 'Arquivo excluído.', version: proj.version });
    }

    // pedidos / fila
    if (method === 'POST' && route === '/api/pedidos') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = getProject(body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      const texto = String(body.texto || '').trim();
      if (!texto) return sendJson(res, 400, { ok: false, message: 'Escreve o pedido antes de enviar.' });
      const ped = createPedido(proj.id, texto, body.tipo === 'github' ? 'github' : 'pedido');
      const q = queueInfo();
      return sendJson(res, 201, { ok: true, pedido: publicPedido(ped, q), version: proj.version });
    }
    if (method === 'GET' && route === '/api/pedidos') {
      if (!authed && !requireToken()) return;
      const pid = url.searchParams.get('projectId');
      return sendJson(res, 200, { ok: true, versao: VERSION, pedidos: listPedidos(pid ? Number(pid) : null) });
    }
    if (method === 'POST' && route === '/api/pedidos/status') {
      if (!requireToken()) return;
      const body = await readBody(req);
      const ped = db.pedidos.find(p => p.id === String(body.id || ''));
      if (!ped) return sendJson(res, 404, { ok: false, message: 'Pedido não encontrado.' });
      const status = String(body.status || '');
      if (!['em_construcao', 'pronto', 'erro', 'pendente'].includes(status)) return sendJson(res, 400, { ok: false, message: 'Status inválido: usa em_construcao, pronto, erro ou pendente.' });
      if (status === 'em_construcao') {
        const outro = db.pedidos.find(p => p.status === 'em_construcao' && p.id !== ped.id);
        if (outro) return sendJson(res, 409, { ok: false, code: 'fila-ocupada', message: 'Já há um pedido em construção (' + outro.id + '). Um por vez: termina ele antes de começar outro.' });
      }
      ped.status = status;
      if (body.versao) ped.versao = String(body.versao).slice(0, 20);
      if (body.resposta) { ped.resposta = String(body.resposta).slice(0, 3000); addMessage(ped.projectId, 'ai', ped.resposta, ped.codigo || ''); }
      saveDb();
      return sendJson(res, 200, { ok: true, pedido: publicPedido(ped, queueInfo()) });
    }
    if (method === 'POST' && route === '/api/apply') {
      if (!requireToken()) return;
      const body = await readBody(req, 4194304);
      const proj = getProject(body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      const files = Array.isArray(body.files) ? body.files : [];
      let salvos = 0;
      for (const f of files) {
        const p = safeRelPath(f && f.path);
        if (!p) continue;
        saveFile(proj.id, p, (f && f.content) || '');
        salvos++;
      }
      const resposta = String(body.resposta || 'Pronto! Apliquei a alteração — olha o preview.').slice(0, 3000);
      let ped = null;
      if (body.pedidoId) {
        ped = db.pedidos.find(p => p.id === String(body.pedidoId)) || null;
        if (ped) { ped.status = 'pronto'; ped.resposta = resposta; if (body.codigo) ped.codigo = String(body.codigo).slice(0, 3000); }
      }
      addMessage(proj.id, 'ai', resposta, body.codigo || '');
      saveDb();
      return sendJson(res, 200, { ok: true, salvos, version: proj.version, pedido: ped ? publicPedido(ped, queueInfo()) : null });
    }
    if (method === 'GET' && route === '/api/updates') {
      if (!requireAuth()) return;
      const proj = getProject(url.searchParams.get('projectId'));
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      const since = String(url.searchParams.get('sinceMsg') || '');
      let msgs = db.messages.filter(m => m.projectId === proj.id);
      if (since) { const idx = msgs.findIndex(m => m.id === since); if (idx >= 0) msgs = msgs.slice(idx + 1); }
      return sendJson(res, 200, { ok: true, version: proj.version, pedidos: listPedidos(proj.id).slice(0, 30), messages: msgs.slice(-20), conexao: conexaoState() });
    }

    // importar site
    if (method === 'POST' && route === '/api/import') {
      if (!requireAuth()) return;
      const body = await readBody(req, 3145728);
      let html = String(body.html || '');
      if (!html && body.url) {
        const r = await fetchImportUrl(String(body.url));
        if (!r.ok) return sendJson(res, 400, { ok: false, message: r.erro });
        html = r.html;
      }
      if (!html.trim()) return sendJson(res, 400, { ok: false, message: 'Cola o HTML ou informa a URL do site.' });
      const nome = String(body.nome || 'Site importado').slice(0, 80);
      const proj = createProject(nome, 'landing', [
        { path: 'index.html', content: html },
        { path: 'css/styles.css', content: BASE_CSS },
        { path: 'js/script.js', content: '// ' + nome + '\n' },
        { path: 'README.md', content: '# ' + nome + '\n\nSite importado para o PrismaStudio.\n' }
      ]);
      return sendJson(res, 201, { ok: true, project: publicProject(proj), message: 'Site importado ✓' });
    }

    // GitHub
    if (method === 'GET' && route === '/api/github/zip') {
      if (!requireAuth()) return;
      const proj = getProject(url.searchParams.get('projectId'));
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      const zip = buildZip(projectFiles(proj.id).map(f => ({ path: f.path, content: f.content })));
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="' + proj.slug + '.zip"', 'Content-Length': zip.length });
      return res.end(zip);
    }
    if (method === 'POST' && route === '/api/github/publish') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = getProject(body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      const r = await publishGithub(proj);
      if (!r.ok) { log('erro', 'GitHub: ' + r.erro); return sendJson(res, 400, { ok: false, message: r.erro }); }
      addMessage(proj.id, 'ai', 'Publiquei no GitHub ✓ ' + r.repoUrl + ' (' + r.arquivos + ' arquivos).', '');
      return sendJson(res, 200, { ok: true, repoUrl: r.repoUrl, arquivos: r.arquivos, message: 'Publicado no GitHub ✓' });
    }
    if (method === 'POST' && route === '/api/github/pedido') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = getProject(body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      const ped = createPedido(proj.id, 'Publicar o projeto "' + proj.name + '" no GitHub' + (proj.githubRepo ? ' (repositório ' + (proj.githubUser ? proj.githubUser + '/' : '') + proj.githubRepo + ', branch ' + (proj.githubBranch || 'main') + ')' : '') + ' e devolver o link.', 'github');
      return sendJson(res, 201, { ok: true, pedido: publicPedido(ped, queueInfo()), message: 'Pedido de publicação na fila para a Muse ✓' });
    }
    if (method === 'POST' && route === '/api/settings/github-token') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const tok = String(body.token || '').trim();
      if (!tok) return sendJson(res, 400, { ok: false, message: 'Cola o token (campo vazio não apaga o token salvo).' });
      db.settings.githubToken = tok.slice(0, 300); saveDbNow();
      return sendJson(res, 200, { ok: true, mascarado: maskKey(tok), message: 'Token do GitHub salvo ✓' });
    }
    if (method === 'GET' && route === '/api/settings') {
      if (!requireAuth()) return;
      return sendJson(res, 200, { ok: true, versao: VERSION, githubTokenMascarado: maskKey(db.settings.githubToken), autoUpdate: !!db.settings.autoUpdate, conexao: conexaoState() });
    }

    // conexões
    if (method === 'GET' && route === '/api/conexoes') {
      if (!requireAuth()) return;
      return sendJson(res, 200, { ok: true, conexoes: db.connections.map(c => ({ id: c.id, nome: c.nome, tipo: c.tipo, url: c.url, chaveMascarada: maskKey(c.chave) })) });
    }
    if (method === 'POST' && route === '/api/conexoes') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const nome = String(body.nome || '').trim().slice(0, 80);
      if (!nome) return sendJson(res, 400, { ok: false, message: 'Dá um nome para a conexão.' });
      const tipo = ['github', 'vercel', 'api', 'cli', 'outra'].includes(body.tipo) ? body.tipo : 'outra';
      let c = body.id ? db.connections.find(x => x.id === Number(body.id)) : null;
      if (c) {
        c.nome = nome; c.tipo = tipo; c.url = String(body.url || '').trim().slice(0, 500);
        if (String(body.chave || '').trim()) c.chave = String(body.chave).trim().slice(0, 500);
      } else {
        c = { id: ++db.counters.connection, nome, tipo, url: String(body.url || '').trim().slice(0, 500), chave: String(body.chave || '').trim().slice(0, 500) };
        db.connections.push(c);
      }
      saveDb();
      return sendJson(res, 200, { ok: true, conexao: { id: c.id, nome: c.nome, tipo: c.tipo, url: c.url, chaveMascarada: maskKey(c.chave) }, message: 'Conexão salva ✓' });
    }
    if (method === 'POST' && route === '/api/conexoes/delete') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      db.connections = db.connections.filter(c => c.id !== Number(body.id));
      saveDb();
      return sendJson(res, 200, { ok: true, message: 'Conexão excluída.' });
    }
    if (method === 'POST' && route === '/api/conexoes/test') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const c = db.connections.find(x => x.id === Number(body.id));
      if (!c) return sendJson(res, 404, { ok: false, message: 'Conexão não encontrada.' });
      if (c.tipo === 'cli') {
        return sendJson(res, 200, { ok: true, comando: 'ssh ' + (c.url || 'usuario@seu-servidor') + '  # depois: cd ~/prisma-studio-server && node server.js', message: 'Comando de conexão pronto para copiar.' });
      }
      if (!c.url) return sendJson(res, 400, { ok: false, message: 'Essa conexão não tem URL para testar.' });
      const t0 = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      try {
        const headers = { 'User-Agent': 'PrismaStudio-Server' };
        if (c.chave) headers.Authorization = 'Bearer ' + c.chave;
        const r = await fetch(c.url, { headers, signal: ctrl.signal });
        clearTimeout(timer);
        return sendJson(res, 200, { ok: r.status < 500, status: r.status, ms: Date.now() - t0, message: r.status < 500 ? 'Conexão respondeu (HTTP ' + r.status + ') em ' + (Date.now() - t0) + ' ms ✓' : 'O serviço respondeu com erro (HTTP ' + r.status + ').' });
      } catch (e) {
        clearTimeout(timer);
        return sendJson(res, 200, { ok: false, status: 0, ms: Date.now() - t0, message: 'Não consegui conectar (' + (e.name === 'AbortError' ? 'tempo esgotado' : e.message) + '). Confere a URL e a internet do servidor.' });
      }
    }

    // atualização
    if (method === 'GET' && route === '/api/update/check') {
      if (!requireAuth()) return;
      const r = await checkUpdate();
      return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, atual: r.atual, nova: r.nova, disponivel: r.disponivel, notas: r.notas } : { ok: false, message: r.erro });
    }
    if (method === 'POST' && route === '/api/update/apply') {
      if (!requireAuth()) return;
      await readBody(req);
      const r = await applyUpdate();
      return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, message: r.message, nova: r.nova } : { ok: false, message: r.erro });
    }
    if (method === 'POST' && route === '/api/update/auto') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      db.settings.autoUpdate = !!body.enabled; saveDb();
      return sendJson(res, 200, { ok: true, autoUpdate: db.settings.autoUpdate });
    }
    if (method === 'GET' && route === '/api/logs') {
      if (!requireAuth()) return;
      return sendJson(res, 200, { ok: true, logs: db.logs.slice(-80) });
    }

    if (route.startsWith('/api/')) return sendJson(res, 404, { ok: false, message: 'Rota não encontrada.' });
    res.writeHead(302, { Location: base + '/' });
    return res.end();
  } catch (e) {
    console.error('[prisma] erro:', e && e.stack || e);
    try { sendJson(res, 500, { ok: false, message: 'Erro interno do servidor. Tenta de novo.' }); } catch (_) {}
  }
});

loadDb();
server.listen(PORT, () => {
  console.log('[prisma] PrismaStudio Server v' + VERSION + ' na porta ' + PORT + (BASE_PATH_ENV ? ' (base ' + BASE_PATH_ENV + ')' : ''));
  if (db.settings.autoUpdate) {
    setTimeout(async () => { const r = await checkUpdate(); if (r.ok && r.disponivel) { console.log('[prisma] auto-update: aplicando v' + r.nova); await applyUpdate(); } }, 8000);
  }
});
process.on('SIGTERM', () => { saveDbNow(); process.exit(0); });
process.on('SIGINT', () => { saveDbNow(); process.exit(0); });

module.exports = { buildZip, unzipEntries, crc32, cmpSemver, safeRelPath, isPrivateIp, slugify, normTxt };
