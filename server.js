// PrismaStudio Server v1.0.17 — Node puro, zero dependências.
// Editor de páginas com IA: projetos, preview ao vivo e pedidos para a Muse.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const dns = require('node:dns').promises;

// ---------- supervisor: atualização sem derrubar o site ----------
// O processo principal nunca termina numa atualização: ele supervisiona
// um worker. Atualizar = o worker sai com o código 75 e o supervisor
// sobe o worker novo (código novo do disco). Assim, quem supervisiona
// por fora (Deploy, PM2, systemd) nunca vê o processo terminar — no
// Deploy, processo terminado marca o site como "erro" e exige ativar
// de novo na mão. Worker que cai por erro também volta sozinho, com
// espera crescente; só desiste após várias quedas seguidas.
const RESTART_EXIT_CODE = 75;
if (require.main === module && process.env.PRISMA_WORKER !== '1' && process.env.PRISMA_NO_SUPERVISOR !== '1') {
  const { spawn } = require('node:child_process');
  let worker = null;
  let stopping = false;
  let rapidFails = 0;
  let lastStart = 0;
  function startWorker() {
    lastStart = Date.now();
    worker = spawn(process.execPath, [__filename], { env: Object.assign({}, process.env, { PRISMA_WORKER: '1' }), stdio: 'inherit' });
    worker.on('error', (e) => { console.error('[prisma] falha ao subir o worker: ' + e.message); });
    worker.on('exit', (code, signal) => {
      if (stopping) { process.exit(code === null || code === undefined ? 0 : code); return; }
      if (code === RESTART_EXIT_CODE) {
        console.log('[prisma] atualização aplicada — subindo a versão nova sem derrubar o site');
        setTimeout(startWorker, 300);
        return;
      }
      if (Date.now() - lastStart > 30000) rapidFails = 0;
      rapidFails++;
      if (rapidFails > 5) {
        console.error('[prisma] o worker caiu várias vezes seguidas — encerrando para o erro aparecer no supervisor externo');
        process.exit(code || 1);
        return;
      }
      const wait = Math.min(1000 * rapidFails, 5000);
      console.error('[prisma] worker terminou (código ' + code + (signal ? ', sinal ' + signal : '') + ') — reiniciando em ' + wait + 'ms');
      setTimeout(startWorker, wait);
    });
  }
  function forwardStop(sig) {
    stopping = true;
    if (worker) {
      try { worker.kill(sig); } catch (_) {}
      const t = setTimeout(() => { try { worker.kill('SIGKILL'); } catch (_) {} process.exit(0); }, 2500);
      if (t.unref) t.unref();
    } else process.exit(0);
  }
  process.on('SIGTERM', () => forwardStop('SIGTERM'));
  process.on('SIGINT', () => forwardStop('SIGINT'));
  startWorker();
  return;
}

const VERSION = '1.0.17';
const APP_COLOR = '#a3e635'; // cor do app (lime do painel): as barras usam esta cor
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
const UPDATE_URL = process.env.UPDATE_URL || 'https://raw.githubusercontent.com/sciamponi/prisma-studio-server/main/latest.json';
const GITHUB_API_BASE = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const GITHUB_OAUTH_BASE = (process.env.GITHUB_OAUTH_BASE || 'https://github.com').replace(/\/+$/, '');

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
    settings: { adminHash: '', adminSalt: '', museToken: '', museConnected: false, museLastSeen: 0, githubToken: '', githubLogin: '', githubAvatar: '', githubMethod: '', githubClientId: '', githubClientSecret: '', oauthState: '', oauthStateExp: 0, deploy: { url: 'https://automatizasolucao.com.br', token: '', endpoint: '/api/sites/import' }, systemKeys: { iaUrl: '', iaKey: '' }, pendingUpdateNotice: '', autoUpdate: false },
    counters: { project: 0, file: 0, connection: 0, user: 0, accessRequest: 0 },
    projects: [], files: [], pedidos: [], messages: [], connections: [], melhorias: [],
    users: [], accessRequests: [], accessLog: [], loginFails: {}, notifications: [],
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
    db.settings.deploy = Object.assign({ url: 'https://automatizasolucao.com.br', token: '', endpoint: '/api/sites/import' }, (parsed.settings || {}).deploy || {});
    db.counters = Object.assign({ project: 0, file: 0, connection: 0, user: 0, accessRequest: 0 }, parsed.counters || {});
    for (const k of Object.keys(db.counters)) if (typeof db.counters[k] !== 'number' || Number.isNaN(db.counters[k])) db.counters[k] = 0;
    for (const k of ['projects', 'files', 'pedidos', 'messages', 'connections', 'melhorias', 'users', 'accessRequests', 'accessLog', 'notifications', 'logs']) if (!Array.isArray(db[k])) db[k] = [];
    db.settings.systemKeys = Object.assign({ iaUrl: '', iaKey: '' }, (parsed.settings || {}).systemKeys || {});
    if (!db.loginFails || typeof db.loginFails !== 'object') db.loginFails = {};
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
function sessionRecord(req) {
  const t = parseCookies(req).prisma_session;
  if (!t) return null;
  let s = db.sessions[t];
  if (!s) return null;
  if (typeof s === 'number') { s = { userId: 0, exp: s, criadoEm: Date.now(), ip: '' }; db.sessions[t] = s; }
  if (!s.exp || s.exp < Date.now()) { delete db.sessions[t]; saveDb(); return null; }
  return { token: t, ...s };
}
function sessionUser(req) {
  const s = sessionRecord(req);
  if (!s) return null;
  let u = db.users.find(x => x.id === s.userId);
  if (!u && s.userId === 0) u = db.users.find(x => x.papel === 'master');
  if (!u || u.bloqueado) return null;
  return u;
}
function isAuthed(req) { return !!sessionUser(req); }
function clientIp(req) { return String((req.socket && req.socket.remoteAddress) || ''); }
function maskIp(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) return m[1] + '.' + m[2] + '.' + m[3] + '.•••';
  if (s.includes(':')) return s.split(':').slice(0, 3).join(':') + ':•••';
  return s || '—';
}
function makeSession(res, user, req) {
  const t = randHex(24);
  db.sessions[t] = { userId: user ? user.id : 0, exp: Date.now() + 30 * 24 * 3600 * 1000, criadoEm: Date.now(), ip: clientIp(req) };
  saveDbNow(); // sessão gravada na hora: login sobrevive a reinício/atualização do worker
  res.setHeader('Set-Cookie', 'prisma_session=' + t + '; HttpOnly; Path=/; Max-Age=' + (30 * 24 * 3600) + '; SameSite=Lax');
}
function revokeUserSessions(userId) {
  for (const [t, s] of Object.entries(db.sessions)) {
    const uid = typeof s === 'number' ? 0 : s.userId;
    if (uid === userId) delete db.sessions[t];
  }
  saveDb();
}
function sessionSid(token) { return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12); }

// ---------- usuários, papéis e Área Master ----------
function publicUser(u) {
  if (!u) return null;
  return { id: u.id, login: u.login, nome: u.nome, papel: u.papel, bloqueado: !!u.bloqueado, tempSenha: !!u.tempSenha, ultimoAcesso: u.ultimoAcesso || '', criadoEm: u.criadoEm || '', chaves: userKeys(u), uso: usageNow(u), temGithubProprio: !!u.githubToken, temDeployProprio: !!u.deployToken, sugHintSeen: !!u.sugHintSeen, tourVisto: !!u.tourVisto, layoutPrefs: { codigoAberto: !(u.layoutPrefs && u.layoutPrefs.codigoAberto === false), previewExpandido: !!(u.layoutPrefs && u.layoutPrefs.previewExpandido) } };
}
function userKeys(u) {
  const c = (u && u.chaves) || {};
  if (u && u.papel === 'master') return { ia: true, github: true, deploy: true, iaLimite: 0 };
  return { ia: !!c.ia, github: !!c.github, deploy: !!c.deploy, iaLimite: Number(c.iaLimite) || 0 };
}
function usageNow(u) {
  const mes = new Date().toISOString().slice(0, 7);
  if (!u.uso || u.uso.mes !== mes) u.uso = { mes, ia: 0, pedidos: 0 };
  return { mes, ia: u.uso.ia || 0, pedidos: u.uso.pedidos || 0 };
}
function iaHeldReason(u) {
  if (!u || u.papel === 'master') return '';
  const k = userKeys(u);
  if (!k.ia) return 'Aguardando a administradora habilitar sua chave de IA';
  const uso = usageNow(u);
  if (k.iaLimite > 0 && uso.ia >= k.iaLimite) return 'Você atingiu o limite de IA deste mês (' + k.iaLimite + '). A administradora pode aumentar o limite.';
  return '';
}
function releaseHeldPedidos(userId) {
  const u = db.users.find(x => x.id === userId);
  if (!u || iaHeldReason(u)) return 0;
  let n = 0;
  for (const ped of db.pedidos) {
    if (ped.status !== 'aguardando_chave') continue;
    const proj = getProject(ped.projectId);
    if (!proj || proj.ownerId !== userId) continue;
    ped.status = 'pendente';
    ped.resposta = 'Chave de IA habilitada ✓ Pedido liberado para a fila da Muse.';
    addMessage(proj.id, 'ai', ped.resposta, '');
    n++;
  }
  if (n) saveDbNow();
  return n;
}
function notify(userId, tipo, titulo, texto, link) {
  if (!userId) return;
  db.notifications.push({ id: randHex(8), userId, tipo, titulo: String(titulo || '').slice(0, 120), texto: String(texto || '').slice(0, 400), link: String(link || ''), lida: false, criadaEm: nowIso() });
  const mine = db.notifications.filter(n => n.userId === userId);
  if (mine.length > 100) { const drop = new Set(mine.slice(0, mine.length - 100).map(n => n.id)); db.notifications = db.notifications.filter(n => !drop.has(n.id)); }
  saveDb();
}
function notifyProjectOwner(proj, tipo, titulo, texto, link) { if (proj && proj.ownerId) notify(proj.ownerId, tipo, titulo, texto, link); }
function resolveGithubToken(u) {
  if (!u) return db.settings.githubToken || '';
  if (u.githubToken) return u.githubToken;
  if (u.papel === 'master' || userKeys(u).github) return db.settings.githubToken || '';
  return '';
}
function resolveDeployToken(u) {
  if (!u) return deployCfg().token;
  if (u.deployToken) return u.deployToken;
  if (u.papel === 'master' || userKeys(u).deploy) return deployCfg().token;
  return '';
}
function findUserByLogin(login) {
  const l = String(login || '').trim().toLowerCase();
  return db.users.find(u => u.login.toLowerCase() === l) || null;
}
function addAccessLog(tipo, login, detalhe) {
  db.accessLog.push({ id: randHex(6), ts: Date.now(), tipo, login: String(login || ''), detalhe: String(detalhe || '').slice(0, 200) });
  if (db.accessLog.length > 200) db.accessLog = db.accessLog.slice(-200);
  saveDb();
}
function tempCode() { return String(Math.floor(100000 + Math.random() * 900000)); }
function createUser(nome, login, papel, senha, tempSenha) {
  const salt = randHex(16);
  const u = { id: ++db.counters.user, login: String(login).trim().toLowerCase().slice(0, 40), nome: String(nome || login).slice(0, 80), papel: ['master', 'editor', 'visualizador'].includes(papel) ? papel : 'editor', senhaHash: hashPassword(senha, salt), senhaSalt: salt, tempSenha: !!tempSenha, bloqueado: false, ultimoAcesso: '', criadoEm: nowIso(), chaves: { ia: false, github: false, deploy: false, iaLimite: 0 }, uso: { mes: '', ia: 0, pedidos: 0 }, githubToken: '', githubLogin: '', deployToken: '' };
  db.users.push(u); saveDb();
  return u;
}
function ensureUsers() {
  if (db.users.length) return;
  if (db.settings.adminHash) {
    const u = { id: ++db.counters.user, login: 'master', nome: 'Master', papel: 'master', senhaHash: db.settings.adminHash, senhaSalt: db.settings.adminSalt, tempSenha: false, bloqueado: false, ultimoAcesso: '', criadoEm: nowIso() };
    db.users.push(u);
    db.settings.migratedMaster = true;
    for (const p of db.projects) { if (!p.ownerId) p.ownerId = u.id; if (!Array.isArray(p.compartilhadoCom)) p.compartilhadoCom = []; }
    saveDbNow();
    addAccessLog('migracao', 'master', 'Senha antiga do painel virou a conta master');
  }
}
function activeMasters() { return db.users.filter(u => u.papel === 'master' && !u.bloqueado); }
function canViewProject(user, proj) {
  if (!user || !proj) return false;
  if (user.papel === 'master') return true;
  if (proj.ownerId === user.id) return true;
  return (proj.compartilhadoCom || []).some(c => c.userId === user.id);
}
function canEditProject(user, proj) {
  if (!user || !proj || user.papel === 'visualizador') return false;
  if (user.papel === 'master') return true;
  if (proj.ownerId === user.id) return true;
  return (proj.compartilhadoCom || []).some(c => c.userId === user.id && c.nivel === 'editar');
}
const MSG_VISUALIZADOR = 'Seu acesso é só de visualização — você pode ver os projetos e o preview, mas não editar.';
const MSG_SEM_ACESSO = 'Você não tem acesso a este projeto.';
const MSG_SO_MASTER = 'Esta área é só da master.';
const MSG_CONFIG_MASTER = 'Só a master pode mudar as configurações do sistema.';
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
  const dono = db.users.find(u => u.id === p.ownerId);
  return { id: p.id, name: p.name, slug: p.slug, template: p.template, version: p.version, ownerId: p.ownerId || 0, dono: dono ? { id: dono.id, nome: dono.nome, login: dono.login } : null, compartilhadoCom: Array.isArray(p.compartilhadoCom) ? p.compartilhadoCom : [], githubUser: p.githubUser || '', githubRepo: p.githubRepo || '', githubBranch: p.githubBranch || 'main', deploy: p.deploy || null, deployHistory: Array.isArray(p.deployHistory) ? p.deployHistory : [], viewEnabled: !!p.viewEnabled, createdAt: p.createdAt, updatedAt: p.updatedAt };
}

const BASE_CSS = `:root { --accent: #2563eb; --cor-app: #a3e635; }
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #0b1220; color: #e2e8f0; }
.container { max-width: 1100px; margin: 0 auto; padding: 0 20px; }
.header { display: flex; align-items: center; justify-content: space-between; gap: 18px; flex-wrap: wrap; padding: 18px 20px; max-width: 1100px; margin: 0 auto; border-bottom: 3px solid var(--cor-app); }
.logo { font-size: 22px; font-weight: 800; color: #fff; }
.logo span { color: var(--accent); }
.nav { display: flex; gap: 20px; flex-wrap: wrap; }
.nav a { color: #cbd5e1; text-decoration: none; font-size: 15px; }
.nav a:hover { color: #fff; }
.hero { text-align: center; padding: 90px 20px 100px; border-bottom: 4px solid var(--cor-app); background: radial-gradient(ellipse 80% 60% at 50% 110%, rgba(37,99,235,.55), transparent), radial-gradient(ellipse 60% 50% at 80% 100%, rgba(147,51,234,.45), transparent), linear-gradient(180deg, #0b1220, #101a33); }
.hero h1 { font-size: clamp(34px, 6vw, 56px); line-height: 1.12; color: #fff; max-width: 760px; margin: 0 auto 18px; }
.hero h1 span { color: #3b82f6; }
.hero p { color: #cbd5e1; font-size: 18px; line-height: 1.55; max-width: 620px; margin: 0 auto 32px; }
.btn { display: inline-block; background: var(--accent); color: #fff; padding: 15px 34px; border-radius: 6px; text-decoration: none; font-weight: 700; font-size: 16px; border: 0; cursor: pointer; }
.btn:hover { filter: brightness(1.15); }
.section { padding: 70px 0; text-align: center; }
.section h2 { font-size: clamp(26px, 4vw, 36px); color: #fff; margin-bottom: 14px; }
.section h2::after { content: ""; display: block; width: 72px; height: 4px; background: var(--cor-app); border-radius: 2px; margin: 12px auto 0; }
.section > .container > p { color: #a8b6c8; max-width: 560px; margin: 0 auto 40px; line-height: 1.6; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 18px; text-align: center; }
.card { background: #111c30; border: 1px solid #1e2c47; border-top: 4px solid var(--cor-app); border-radius: 6px; padding: 30px 22px; }
.card .icon { font-size: 34px; color: #3b82f6; margin-bottom: 14px; }
.card h3 { color: #fff; margin-bottom: 10px; font-size: 18px; }
.card p { color: #a8b6c8; line-height: 1.55; font-size: 15px; }
.footer { padding: 30px 20px; text-align: center; color: #8fa3bd; border-top: 3px solid var(--cor-app); font-size: 14px; }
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
  <header class="header" data-prisma-secao="cabecalho-seed">
    <div class="logo">Meu<span>Projeto</span></div>
    <nav class="nav">
      <a href="#inicio">Início</a>
      <a href="about.html">Sobre</a>
      <a href="#servicos">Serviços</a>
      <a href="contato.html">Contato</a>
    </nav>
  </header>

  <section class="hero" id="inicio" data-prisma-secao="hero-seed">
    <h1>Transforme suas ideias em <span>projetos reais</span></h1>
    <p>Edite, visualize e publique com o Prisma Studio. Mais produtividade, menos limites.</p>
    <a href="#contato" class="btn">Começar agora →</a>
  </section>

  <section class="section" id="sobre" data-prisma-secao="sobre-seed">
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

  <footer class="footer" data-prisma-secao="rodape-seed">${escHtml(nome)} — feito com PrismaStudio</footer>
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
  <section class="section" data-prisma-secao="conteudo-seed">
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
    files.push({ path: 'index.html', content: `<!DOCTYPE html>\n<html lang="pt-BR">\n<head>\n  <meta charset="UTF-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n  <title>${escHtml(nome)}</title>\n  <link rel="stylesheet" href="css/styles.css" />\n</head>\n<body>\n  <section class="section" data-prisma-secao="inicio-seed">\n    <div class="container">\n      <h2>${escHtml(nome)}</h2>\n      <p>Comece a construir aqui. Peça no chat da Prisma AI ou edite o código.</p>\n    </div>\n  </section>\n  <script src="js/script.js"></script>\n</body>\n</html>\n` });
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
function createProject(nome, template, filesOverride, ownerId) {
  const master = db.users.find(u => u.papel === 'master');
  const proj = { id: ++db.counters.project, name: String(nome || 'Meu Projeto').slice(0, 80), slug: slugify(nome), template: template || 'landing', version: 1, ownerId: ownerId || (master ? master.id : 0), compartilhadoCom: [], githubUser: '', githubRepo: '', githubBranch: 'main', createdAt: nowIso(), updatedAt: nowIso() };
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
// Cor das barras: a cor do projeto (se ele tiver uma) ou a cor do app.
function appColorFor(proj) {
  const cssF = getFile(proj.id, 'css/styles.css');
  const css = cssF ? cssF.content : '';
  for (const nome of ['--cor-app', '--primary', '--cor', '--accent']) {
    const m = css.match(new RegExp(nome.replace(/[-]/g, '\\-') + '\\s*:\\s*(#[0-9a-fA-F]{3,8})'));
    if (m) return m[1];
  }
  return APP_COLOR;
}
function setCssVar(css, nome, hex) {
  const re = new RegExp(nome.replace(/[-]/g, '\\-') + '\\s*:\\s*#[0-9a-fA-F]{3,8}');
  if (re.test(css)) return css.replace(re, nome + ': ' + hex);
  if (/:root\s*\{/.test(css)) return css.replace(/:root\s*\{/, ':root { ' + nome + ': ' + hex + ';');
  return ':root { ' + nome + ': ' + hex + '; }\n' + css;
}
function psStyle(cor) {
  return `<style>
.ps-section{--cor-app:${cor};padding:70px 20px;text-align:center}
.ps-section h2{font-size:clamp(26px,4vw,36px);margin-bottom:12px}
.ps-section h2::after{content:"";display:block;width:72px;height:4px;background:var(--cor-app);border-radius:2px;margin:12px auto 0}
.ps-section .ps-sub{opacity:.75;max-width:560px;margin:0 auto 36px;line-height:1.6}
.ps-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:18px;max-width:1100px;margin:0 auto;text-align:left}
.ps-card{background:rgba(127,150,190,.12);border:1px solid rgba(127,150,190,.35);border-top:4px solid var(--cor-app);border-radius:6px;padding:26px 22px}
.ps-card h3{margin-bottom:8px}
.ps-card p{opacity:.85;line-height:1.55;font-size:15px}
.ps-price{font-size:34px;font-weight:800;margin:10px 0}
.ps-btn{display:inline-block;background:var(--accent,#2563eb);color:#fff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:700;border:0;cursor:pointer}
.ps-form{max-width:520px;margin:0 auto;display:grid;gap:12px;text-align:left;border-top:4px solid var(--cor-app);padding-top:22px}
.ps-form input,.ps-form textarea{padding:14px;border-radius:6px;border:1px solid rgba(127,150,190,.5);font-size:16px;width:100%;box-sizing:border-box}
.ps-wa{position:fixed;right:18px;bottom:18px;background:#22c55e;color:#fff;padding:14px 20px;border-radius:6px;text-decoration:none;font-weight:800;box-shadow:0 8px 24px rgba(0,0,0,.35);z-index:50}
.ps-gallery{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;max-width:1100px;margin:0 auto}
.ps-gallery div{aspect-ratio:4/3;border-radius:6px;border-bottom:6px solid var(--cor-app);background:linear-gradient(135deg,#2563eb,#9333ea);display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700}
.ps-faq{max-width:760px;margin:0 auto;text-align:left;display:grid;gap:10px}
.ps-faq details{border:1px solid rgba(127,150,190,.35);border-left:4px solid var(--cor-app);border-radius:6px;padding:16px 18px}
.ps-faq summary{cursor:pointer;font-weight:700}
.ps-faq p{opacity:.85;line-height:1.55;margin-top:8px}
</style>`;
}
function insertBeforeBody(html, snippet) {
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, snippet + '\n</body>');
  return html + '\n' + snippet;
}
let currentAppColor = APP_COLOR;
function sectionSnippet(inner) { return psStyle(currentAppColor) + '\n' + inner; }
function applyLocalPedido(proj, textoRaw) {
  const t = normTxt(textoRaw);
  const index = getFile(proj.id, 'index.html');
  if (!index) return null;
  let html = index.content;
  let snippet = '', resposta = '';
  currentAppColor = appColorFor(proj);
  const sid = () => randHex(3);
  const done = (respostaTxt, codigo) => ({ resposta: respostaTxt + ' As barras vieram na cor do app.', codigo: codigo || snippet });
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
  // cor / tema (se o pedido também pede uma seção, aplica a cor e continua para a seção)
  const cores = { azul: '#2563eb', verde: '#16a34a', rosa: '#db2777', roxo: '#7c3aed', vermelho: '#dc2626', laranja: '#ea580c' };
  let corNota = '';
  if (/cor|tema|escuro|claro/.test(t)) {
    const cssF = getFile(proj.id, 'css/styles.css');
    if (cssF) {
      let css = cssF.content;
      let mudou = '';
      for (const [nome, hex] of Object.entries(cores)) {
        if (t.includes(nome)) { css = setCssVar(setCssVar(css, '--accent', hex), '--cor-app', hex); mudou = 'cor ' + nome; break; }
      }
      if (/\bclaro\b/.test(t)) { css = css.replace(/background:\s*#0b1220/, 'background: #f6f8fc').replace(/color:\s*#e2e8f0/, 'color: #16213a'); mudou = mudou || 'tema claro'; }
      if (/\bescuro\b/.test(t)) { css = css.replace(/background:\s*#f6f8fc/, 'background: #0b1220').replace(/color:\s*#16213a/, 'color: #e2e8f0'); mudou = mudou || 'tema escuro'; }
      if (mudou) {
        saveFile(proj.id, 'css/styles.css', css);
        currentAppColor = appColorFor(proj);
        const querSecao = /depoimento|plano|preco|preço|assinatura|galeria|foto|imagem|contato|formulario|formulário|orcamento|orçamento|servico|serviço|faq|pergunta|duvida|dúvida|whatsapp|zap|sobre/.test(t);
        if (!querSecao) return done('Apliquei o ' + mudou + ' no site.', '--accent atualizado em css/styles.css');
        corNota = 'Apliquei o ' + mudou + '. ';
      }
    }
  }
  if (/depoimento/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="depoimentos" data-prisma-secao="depoimentos-${sid()}">
  <h2>O que dizem nossos clientes</h2>
  <p class="ps-sub">Histórias reais de quem já confiou no nosso trabalho.</p>
  <div class="ps-grid">
    <div class="ps-card"><p>"Atendimento excelente do começo ao fim. Recomendo de olhos fechados!"</p><h3>— Cliente satisfeito</h3></div>
    <div class="ps-card"><p>"Qualidade acima do esperado e entrega no prazo. Virou meu fornecedor oficial."</p><h3>— Cliente fiel</h3></div>
    <div class="ps-card"><p>"Resolveu meu problema rápido e com preço justo. Nota dez!"</p><h3>— Cliente novo</h3></div>
  </div>
</section>`);
    resposta = 'Criei a seção de depoimentos com três avaliações. É só trocar os textos pelos depoimentos reais.';
  } else if (/servico|serviço/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="servicos" data-prisma-secao="servicos-${sid()}">
  <h2>Nossos serviços</h2>
  <p class="ps-sub">Soluções completas para o que você precisa.</p>
  <div class="ps-grid">
    <div class="ps-card"><h3>Serviço 1</h3><p>Descrição curta do primeiro serviço e o benefício para o cliente.</p></div>
    <div class="ps-card"><h3>Serviço 2</h3><p>Descrição curta do segundo serviço e o benefício para o cliente.</p></div>
    <div class="ps-card"><h3>Serviço 3</h3><p>Descrição curta do terceiro serviço e o benefício para o cliente.</p></div>
  </div>
</section>`);
    resposta = 'Criei a seção de serviços com três cards. Troque pelos seus serviços reais quando quiser.';
  } else if (/plano|preco|preço|assinatura/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="planos" data-prisma-secao="planos-${sid()}">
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
    snippet = sectionSnippet(`<section class="ps-section" id="galeria" data-prisma-secao="galeria-${sid()}">
  <h2>Galeria</h2>
  <p class="ps-sub">Um pouco do nosso trabalho em imagens.</p>
  <div class="ps-gallery"><div>Foto 1</div><div>Foto 2</div><div>Foto 3</div><div>Foto 4</div><div>Foto 5</div><div>Foto 6</div></div>
</section>`);
    resposta = 'Criei a galeria com seis espaços. Depois trocamos pelos seus arquivos de imagem.';
  } else if (/contato|formulario|formulário|orcamento|orçamento/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="contato" data-prisma-secao="contato-${sid()}">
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
  } else if (/faq|pergunta|duvida|dúvida/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="faq" data-prisma-secao="faq-${sid()}">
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
    snippet = sectionSnippet(`<a class="ps-wa" data-prisma-secao="whatsapp-${sid()}" href="https://wa.me/5511999999999" target="_blank" rel="noopener">💬 WhatsApp</a>`);
    resposta = 'Coloquei o botão flutuante de WhatsApp. Troque o número 5511999999999 pelo seu no index.html.';
  } else if (/sobre/.test(t)) {
    snippet = sectionSnippet(`<section class="ps-section" id="sobre-nos" data-prisma-secao="sobre-${sid()}">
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
  return done(corNota + resposta, snippet.slice(0, 1200));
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
  const proj = getProject(p.projectId);
  const dono = proj ? db.users.find(u => u.id === proj.ownerId) : null;
  return { id: p.id, projectId: p.projectId, ownerId: proj ? (proj.ownerId || 0) : 0, dono: dono ? { id: dono.id, nome: dono.nome, login: dono.login } : null, texto: p.texto, tipo: p.tipo || 'pedido', status: p.status, resposta: p.resposta || '', codigo: p.codigo || '', versao: p.versao || '', criadoEm: p.criadoEm, posicao: q.posicao || 0, fila: p.status === 'aguardando_chave' ? 'aguardandoChave' : (q.fila || '') };
}
function completePedidoUsage(ped) {
  const proj = getProject(ped.projectId);
  if (!proj) return;
  const dono = db.users.find(u => u.id === proj.ownerId);
  if (dono && dono.papel !== 'master') { const uso = usageNow(dono); uso.ia = (uso.ia || 0) + 1; uso.pedidos = (uso.pedidos || 0) + 1; dono.uso = uso; }
  notifyProjectOwner(proj, 'pedido-pronto', 'Seu pedido ficou pronto', '"' + String(ped.texto).slice(0, 90) + '" — veja no preview do projeto ' + proj.name + '.', '');
}
function listPedidos(projectId) {
  const q = queueInfo();
  return db.pedidos.filter(p => !projectId || p.projectId === Number(projectId))
    .sort((a, b) => String(b.criadoEm).localeCompare(String(a.criadoEm)))
    .map(p => publicPedido(p, q));
}
function createPedido(projectId, texto, tipo, requester) {
  const proj = getProject(projectId);
  const ped = { id: randHex(8), projectId: proj.id, ownerId: proj.ownerId || 0, requesterId: requester ? requester.id : 0, texto: String(texto).slice(0, 2000), tipo: tipo || 'pedido', status: 'pendente', resposta: '', codigo: '', versao: '', criadoEm: nowIso() };
  db.pedidos.push(ped);
  addMessage(proj.id, 'user', ped.texto, '');
  let applied = null;
  if (ped.tipo === 'pedido') { try { applied = applyLocalPedido(proj, ped.texto); } catch (e) { log('erro', 'Builder local falhou: ' + e.message); } }
  if (applied) {
    ped.status = 'pronto'; ped.resposta = applied.resposta; ped.codigo = applied.codigo;
    addMessage(proj.id, 'ai', applied.resposta, applied.codigo);
    notifyProjectOwner(proj, 'pedido-pronto', 'Seu pedido ficou pronto', '"' + String(ped.texto).slice(0, 90) + '" — veja no preview do projeto ' + proj.name + '.', '');
  } else {
    const dono = db.users.find(u => u.id === proj.ownerId);
    const held = ped.tipo === 'pedido' ? iaHeldReason(dono) : '';
    if (held) {
      ped.status = 'aguardando_chave';
      ped.resposta = held + '. Os pedidos simples continuam aplicando na hora.';
    } else {
      ped.resposta = db.settings.museConnected
        ? 'Pedido na fila para a Muse construir. Você vê o andamento aqui e o preview atualiza quando ficar pronto.'
        : 'Pedido guardado na fila. Para a Muse construir, conecte: engrenagem ⚙ → Conectar com a Muse → copie o código e cole no chat dela.';
    }
    addMessage(proj.id, 'ai', ped.resposta, '');
  }
  saveDb();
  return ped;
}

// ---------- 💡 Melhorias do PrismaStudio (pedidos sobre o sistema, fila própria) ----------
const MELHORIAS_MEDIA_DIR = path.join(DATA_DIR, 'melhorias-media');
const FOTO_TIPOS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
function melhoriaQueueInfo() {
  const ativos = db.melhorias.filter(m => m.status === 'em_construcao' || m.status === 'pendente')
    .sort((a, b) => (a.status === b.status ? String(a.criadoEm).localeCompare(String(b.criadoEm)) : (a.status === 'em_construcao' ? -1 : 1)));
  const map = {};
  ativos.forEach((m, i) => {
    let fila = 'naFila';
    if (m.status === 'em_construcao') fila = 'fazendoAgora';
    else if (ativos.slice(0, i).filter(x => x.status === 'pendente').length === 0) fila = 'proxima';
    map[m.id] = { posicao: i + 1, fila };
  });
  return map;
}
function publicMelhoria(m, qmap) {
  const q = (qmap || {})[m.id] || {};
  return { id: m.id, texto: m.texto, foto: m.foto ? '/api/melhorias/foto/' + m.id : '', temFoto: !!m.foto, status: m.status, versao: m.versao || '', resposta: m.resposta || '', respostas: Array.isArray(m.respostas) ? m.respostas : [], criadoEm: m.criadoEm, posicao: q.posicao || 0, fila: q.fila || '' };
}
function listMelhorias() {
  const q = melhoriaQueueInfo();
  return db.melhorias.slice().sort((a, b) => String(a.criadoEm).localeCompare(String(b.criadoEm))).map(m => publicMelhoria(m, q));
}
function saveMelhoriaFoto(base64In, tipoIn) {
  let b64 = String(base64In || '');
  let tipo = String(tipoIn || '').toLowerCase();
  const dm = b64.match(/^data:([^;]+);base64,(.*)$/s);
  if (dm) { tipo = tipo || dm[1].toLowerCase(); b64 = dm[2]; }
  const ext = FOTO_TIPOS[tipo];
  if (!ext) return { ok: false, erro: 'Formato de foto não aceito. Manda PNG, JPG, WEBP ou GIF.' };
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch (_) { return { ok: false, erro: 'Não consegui ler essa foto. Tenta outra.' }; }
  if (!buf.length) return { ok: false, erro: 'Não consegui ler essa foto. Tenta outra.' };
  if (buf.length > 5 * 1024 * 1024) return { ok: false, erro: 'A foto é grande demais (máximo 5 MB). Manda uma menor.' };
  const fotoId = randHex(8);
  try {
    fs.mkdirSync(MELHORIAS_MEDIA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(MELHORIAS_MEDIA_DIR, fotoId + '.' + ext), buf);
  } catch (e) { return { ok: false, erro: 'Não consegui guardar a foto (' + e.message + ').' }; }
  return { ok: true, fotoId, ext };
}
function findMelhoriaFoto(id) {
  const m = db.melhorias.find(x => x.id === id);
  const fotoId = m ? m.foto : id;
  if (!fotoId || !/^[a-f0-9]+$/i.test(fotoId)) return null;
  for (const [mime, ext] of Object.entries(FOTO_TIPOS)) {
    const f = path.join(MELHORIAS_MEDIA_DIR, fotoId + '.' + ext);
    if (fs.existsSync(f)) return { file: f, mime };
  }
  return null;
}
function createMelhoria(texto, fotoId) {
  const m = { id: randHex(8), texto: String(texto || '').slice(0, 2000), foto: fotoId || '', status: 'pendente', versao: '', resposta: '', respostas: [], criadoEm: nowIso() };
  m.respostas.push({ texto: db.settings.museConnected
    ? 'Pedido na fila 💡 A Muse constrói um por vez e publica a atualização — você aplica aqui na ⚙ 🔄.'
    : 'Pedido guardado na fila 💡 Para a Muse construir, conecta: ⚙ → Conectar com a Muse → cola o código no chat dela.', criadoEm: nowIso() });
  db.melhorias.push(m); saveDb();
  return m;
}
function setMelhoriaStatus(m, status, versao, resposta) {
  m.status = status;
  if (status === 'em_construcao') m.respostas.push({ texto: '🔨 Sua melhoria entrou em construção.', criadoEm: nowIso() });
  if (status === 'publicada') { m.versao = String(versao || ''); m.respostas.push({ texto: 'Publicada na v' + m.versao + ' — atualize pela ⚙ 🔄', criadoEm: nowIso() }); for (const mu of db.users.filter(u => u.papel === 'master')) notify(mu.id, 'melhoria-publicada', 'Melhoria publicada na v' + m.versao, '"' + String(m.texto).slice(0, 90) + '" — atualize pela ⚙ 🔄', ''); }
  if (status === 'erro') { m.resposta = String(resposta || 'Deu um erro na construção.'); m.respostas.push({ texto: '⚠️ ' + m.resposta, criadoEm: nowIso() }); }
  if (resposta && status !== 'erro') { m.resposta = String(resposta); m.respostas.push({ texto: String(resposta), criadoEm: nowIso() }); }
  saveDbNow();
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
      headers: Object.assign({ 'Authorization': 'Bearer ' + (o.token !== undefined ? o.token : (db.settings.githubToken || '')), 'Accept': 'application/vnd.github+json', 'User-Agent': 'PrismaStudio-Server', 'Content-Type': 'application/json' }, o.headers || {}),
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
// ---------- autenticação Git (OAuth, token manual e CLI) ----------
function originOf(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost');
  return proto + '://' + host;
}
function gitCallbackUrl(req) { return originOf(req) + baseOf(req) + '/auth/github/callback'; }
function gitStatus(req) {
  const s = db.settings;
  return {
    conectado: !!s.githubToken,
    login: s.githubLogin || '',
    avatar: s.githubAvatar || '',
    metodo: s.githubMethod || '',
    tokenMascarado: maskKey(s.githubToken),
    clientId: s.githubClientId || '',
    clientSecretSalvo: !!s.githubClientSecret,
    clientSecretMascarado: maskKey(s.githubClientSecret),
    callbackUrl: gitCallbackUrl(req)
  };
}
async function testGithubToken(token) {
  const me = await ghFetch('/user', { token });
  if (me.status === 200 && me.json && me.json.login) return { ok: true, login: me.json.login, avatar: me.json.avatar_url || '' };
  return { ok: false, erro: ghErrorPt(me, 'testar o token') };
}
function storeGithubAuth(token, login, avatar, metodo) {
  db.settings.githubToken = token;
  db.settings.githubLogin = login || '';
  db.settings.githubAvatar = avatar || '';
  db.settings.githubMethod = metodo || '';
  saveDbNow();
}
async function exchangeOAuthCode(code, redirectUri) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(GITHUB_OAUTH_BASE + '/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'PrismaStudio-Server' },
      body: JSON.stringify({ client_id: db.settings.githubClientId, client_secret: db.settings.githubClientSecret, code, redirect_uri: redirectUri }),
      signal: ctrl.signal
    });
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch (_) {}
    if (j && j.access_token) return { ok: true, token: j.access_token };
    const motivo = (j && (j.error_description || j.error)) || ('HTTP ' + r.status);
    return { ok: false, erro: 'O GitHub não autorizou (' + motivo + '). Confere o Client ID e o Client Secret do OAuth App e tenta de novo.' };
  } catch (e) {
    return { ok: false, erro: 'Não consegui falar com o GitHub para autorizar (' + (e.name === 'AbortError' ? 'tempo esgotado' : e.message) + ').' };
  } finally { clearTimeout(timer); }
}
function checkGhCli() {
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process');
    execFile('gh', ['auth', 'status'], { timeout: 5000 }, (err, stdout, stderr) => {
      const out = String(stdout || '') + String(stderr || '');
      if (err && err.code === 'ENOENT') {
        return resolve({ instalado: false, conectado: false, login: '', mensagem: 'O gh (GitHub CLI) não está instalado neste servidor. Para instalar: https://cli.github.com — depois roda gh auth login aqui no servidor.' });
      }
      const m = out.match(/Logged in to \S+ account (\S+)/) || out.match(/account (\S+)/);
      if (m) return resolve({ instalado: true, conectado: true, login: m[1], mensagem: 'CLI conectado como @' + m[1] + ' ✓' });
      if (/not logged in|You are not logged/i.test(out)) return resolve({ instalado: true, conectado: false, login: '', mensagem: 'O gh está instalado, mas ainda não está conectado. Roda gh auth login no servidor.' });
      if (err && err.killed) return resolve({ instalado: true, conectado: false, login: '', mensagem: 'O gh demorou demais para responder. Tenta de novo.' });
      return resolve({ instalado: true, conectado: false, login: '', mensagem: 'O gh respondeu, mas não consegui confirmar a conexão. Roda gh auth status no servidor para ver o detalhe.' });
    });
  });
}
async function publishGithub(proj, tokenArg) {
  const token = tokenArg !== undefined ? tokenArg : (db.settings.githubToken || '');
  if (!token) return { ok: false, erro: 'Falta a conexão com o GitHub. Conecta o seu GitHub em ⚙ ou pede para a administradora habilitar a chave do GitHub do sistema.' };
  const me = await ghFetch('/user', { token });
  if (me.status !== 200) return { ok: false, erro: ghErrorPt(me, 'conferir o token') };
  if (me.json && me.json.login && token === db.settings.githubToken) { db.settings.githubLogin = me.json.login; db.settings.githubAvatar = me.json.avatar_url || db.settings.githubAvatar; if (!db.settings.githubMethod) db.settings.githubMethod = 'token'; }
  const owner = (proj.githubUser || me.json.login || '').trim();
  const repo = (proj.githubRepo || proj.slug || 'prisma-projeto').trim();
  const branch = (proj.githubBranch || 'main').trim() || 'main';
  let repoInfo = await ghFetch('/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo), { token });
  if (repoInfo.status === 404) {
    const created = await ghFetch('/user/repos', { method: 'POST', token, body: { name: repo, private: false, auto_init: false, description: proj.name + ' — feito com PrismaStudio' } });
    if (created.status !== 201) return { ok: false, erro: ghErrorPt(created, 'criar o repositório') };
    repoInfo = created;
  } else if (repoInfo.status !== 200) return { ok: false, erro: ghErrorPt(repoInfo, 'abrir o repositório') };
  const files = projectFiles(proj.id);
  let enviados = 0;
  for (const f of files) {
    const encPath = f.path.split('/').map(encodeURIComponent).join('/');
    const cur = await ghFetch('/repos/' + owner + '/' + repo + '/contents/' + encPath + '?ref=' + encodeURIComponent(branch), { token });
    const body = { message: 'PrismaStudio: ' + proj.name + ' v' + proj.version, content: Buffer.from(f.content, 'utf8').toString('base64'), branch };
    if (cur.status === 200 && cur.json && cur.json.sha) body.sha = cur.json.sha;
    const put = await ghFetch('/repos/' + owner + '/' + repo + '/contents/' + encPath, { method: 'PUT', token, body });
    if (put.status !== 200 && put.status !== 201) return { ok: false, erro: ghErrorPt(put, 'enviar ' + f.path), enviados };
    enviados++;
  }
  proj.githubUser = owner; proj.githubRepo = repo; proj.githubBranch = branch; saveDb();
  const url = (repoInfo.json && repoInfo.json.html_url) || ('https://github.com/' + owner + '/' + repo);
  log('info', 'Publicado no GitHub: ' + url + ' (' + enviados + ' arquivos)');
  return { ok: true, repoUrl: url, arquivos: enviados, owner, repo, branch };
}

// ---------- Automatiza Deploy ----------
function deployCfg() {
  const d = db.settings.deploy || {};
  return { url: String(d.url || 'https://automatizasolucao.com.br').replace(/\/+$/, ''), token: String(d.token || ''), endpoint: String(d.endpoint || '/api/sites/import') };
}
function deployStatus() {
  const d = deployCfg();
  return { conectado: !!d.token, url: d.url, endpoint: d.endpoint, tokenMascarado: maskKey(d.token) };
}
async function deployFetch(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
  try {
    const r = await fetch(url, Object.assign({ headers: { 'User-Agent': 'PrismaStudio-Server' } }, opts || {}, { signal: ctrl.signal }));
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch (_) {}
    return { status: r.status, json: j, text: txt.slice(0, 400) };
  } catch (e) {
    return { status: 0, json: null, text: '', error: e.name === 'AbortError' ? 'tempo esgotado' : e.message };
  } finally { clearTimeout(timer); }
}
async function testDeploy() {
  const d = deployCfg();
  const health = await deployFetch(d.url + '/api/health', {}, 8000);
  if (health.status >= 200 && health.status < 300) return { ok: true, mensagem: 'Deploy respondeu (' + health.status + ')' };
  const root = await deployFetch(d.url + '/', {}, 8000);
  if (root.status >= 200 && root.status < 400) return { ok: true, mensagem: 'Deploy respondeu (' + root.status + ')' + (health.error ? '' : ' — a página inicial abriu; /api/health respondeu ' + health.status) };
  const motivo = health.error || root.error || ('HTTP ' + (root.status || health.status));
  return { ok: false, mensagem: 'Não consegui falar com o Deploy: ' + motivo + '. Confere o endereço do Deploy e se ele está no ar.' };
}
function deployFallback(proj, erro) {
  const d = deployCfg();
  return {
    ok: false, erro,
    fallback: {
      zipUrl: 'api/github/zip?projectId=' + proj.id,
      deployUrl: d.url,
      passos: [
        'No Deploy, cria ou abre o site "' + proj.slug + '".',
        'Envia este ZIP do projeto (ou puxa do GitHub, se você publicar lá).',
        'Confere a prévia e publica.'
      ]
    }
  };
}
async function publishDeploy(proj, nome, tokenArg) {
  const d = deployCfg();
  const token = tokenArg !== undefined ? tokenArg : d.token;
  const slug = slugify(nome || proj.slug || proj.name);
  if (!token) return deployFallback(proj, 'O Deploy ainda não está conectado para você. Conecta sua chave em ⚙ ou pede para a administradora habilitar a chave do Deploy do sistema — ou publica pelo teste grátis.');
  const files = projectFiles(proj.id);
  const zip = buildZip(files.map(f => ({ path: f.path, content: f.content })));
  const form = new FormData();
  form.append('file', new Blob([zip], { type: 'application/zip' }), slug + '.zip');
  form.append('nome', String(nome || proj.name));
  form.append('slug', slug);
  const r = await deployFetch(d.url + (d.endpoint.startsWith('/') ? d.endpoint : '/' + d.endpoint), {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'User-Agent': 'PrismaStudio-Server' },
    body: form
  }, 30000);
  if (r.error) return deployFallback(proj, 'Não consegui falar com o Deploy: ' + r.error + '.');
  if (r.status < 200 || r.status >= 300) {
    const msg = (r.json && (r.json.message || r.json.erro || r.json.error)) || r.text || '';
    return deployFallback(proj, 'O Deploy recusou a publicação (HTTP ' + r.status + ')' + (msg ? ': ' + msg : '') + '. Confere o endereço de publicação e a chave de acesso.');
  }
  const siteUrl = (r.json && (r.json.url || r.json.siteUrl || r.json.link)) || '';
  const record = { slug, url: String(siteUrl || ''), via: 'chave', versao: proj.version, publicadoEm: nowIso() };
  proj.deploy = record;
  proj.deployHistory = [record].concat(Array.isArray(proj.deployHistory) ? proj.deployHistory : []).slice(0, 10);
  saveDbNow();
  log('info', 'Publicado no Deploy: ' + slug + (siteUrl ? ' → ' + siteUrl : ''));
  notifyProjectOwner(proj, 'site-publicado', 'Site publicado no Deploy', proj.name + ' foi publicado' + (siteUrl ? ': ' + siteUrl : ' — confere a prévia no Deploy.'), siteUrl);
  return { ok: true, deploy: record, abrirSite: record.url, abrirDeploy: d.url, message: 'Publicado no Deploy ✓' + (record.url ? ' Site: ' + record.url : ' Confere a prévia no Deploy e publica.') };
}

// Publicação pública de teste do Deploy (POST /api/teste-publicar, sem login):
// site estático em meusite.localapp.online/<nome>/, até 10 MB, 1 teste ativo por conexão.
async function publishDeployTeste(proj, nomeRaw) {
  const d = deployCfg();
  const nome = String(nomeRaw || proj.slug || proj.name || '').trim().toLowerCase();
  if (!/^[a-z0-9-]+$/.test(nome)) return { ok: false, nomeInvalido: true, erro: 'O nome do site só pode ter letras minúsculas, números e hífen (ex.: minha-loja).' };
  const files = projectFiles(proj.id);
  const pkg = files.find(f => f.path === 'package.json');
  let temStart = false;
  if (pkg) { try { const pj = JSON.parse(pkg.content); temStart = !!(pj.scripts && pj.scripts.start); } catch (_) {} }
  if (files.some(f => f.path === 'server.js') || temStart) {
    return deployFallback(proj, 'Este caminho publica só sites estáticos (HTML, CSS e JS) — o seu projeto tem servidor Node. Usa a chave do Deploy ou o ZIP.');
  }
  const zip = buildZip(files.map(f => ({ path: f.path, content: f.content })));
  if (zip.length > 10 * 1024 * 1024) return deployFallback(proj, 'O ZIP do projeto passou de 10 MB (' + (zip.length / 1048576).toFixed(1) + ' MB) e o teste grátis aceita até 10 MB. Usa a chave do Deploy ou o ZIP.');
  const form = new FormData();
  form.append('nome', nome);
  form.append('arquivo', new Blob([zip], { type: 'application/zip' }), nome + '.zip');
  const r = await deployFetch(d.url + '/api/teste-publicar', { method: 'POST', headers: { 'User-Agent': 'PrismaStudio-Server' }, body: form }, 30000);
  if (r.error) return deployFallback(proj, 'Não consegui falar com o Deploy: ' + r.error + '.');
  if (r.status === 409) return { ok: false, nomeEmUso: true, erro: 'Esse nome já está em uso no Deploy — escolha outro nome.' };
  if (r.status < 200 || r.status >= 300) {
    const msg = (r.json && (r.json.message || r.json.erro || r.json.error)) || r.text || '';
    return deployFallback(proj, 'O Deploy recusou a publicação de teste (HTTP ' + r.status + ')' + (msg ? ': ' + msg : '') + '.');
  }
  const siteUrl = String((r.json && (r.json.url || r.json.endereco || r.json.siteUrl || r.json.link)) || ('https://meusite.localapp.online/' + nome + '/'));
  const record = { slug: nome, url: siteUrl, via: 'teste-publicar', versao: proj.version, publicadoEm: nowIso() };
  proj.deploy = record;
  proj.deployHistory = [record].concat(Array.isArray(proj.deployHistory) ? proj.deployHistory : []).slice(0, 10);
  saveDbNow();
  log('info', 'Publicado no Deploy (teste): ' + nome + ' → ' + siteUrl);
  notifyProjectOwner(proj, 'site-publicado', 'Site no ar (teste grátis)', proj.name + ' está no ar: ' + siteUrl, siteUrl);
  return { ok: true, deploy: record, abrirSite: siteUrl, abrirDeploy: d.url, message: 'Site no ar ✓ ' + siteUrl };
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
    for (const rel of ['server.js', 'package.json', 'install.sh', 'INSTALACAO.md', 'public/index.html', 'public/manifest.webmanifest', 'public/service-worker.js', 'public/apple-touch-icon.png', 'public/favicon.ico', 'public/icons/icon-192.png', 'public/icons/icon-512.png', 'public/icons/icon-maskable-192.png', 'public/icons/icon-maskable-512.png']) {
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
  db.settings.pendingUpdateNotice = chk.nova;
  saveDbNow();
  setTimeout(() => process.exit(process.env.PRISMA_WORKER === '1' ? RESTART_EXIT_CODE : 0), 600);
  return { ok: true, nova: chk.nova, message: 'Atualização aplicada ✓ O servidor está reiniciando e volta sozinho em alguns segundos — não precisa ativar o site de novo. A página recarrega sozinha quando a versão nova entrar.' };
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
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon' };
// ---------- preview como site de verdade (runtime + editor injetados, nunca salvos nos arquivos) ----------
const PREVIEW_RUNTIME_JS = [
  '(function(){',
  'function externo(a){var h=a.getAttribute("href")||""; if(/^(mailto:|tel:)/i.test(h))return true; try{var u=new URL(h,location.href); if(u.origin!==location.origin)return true; if(/^https?:$/.test(u.protocol)&&u.pathname.indexOf("/preview/")===-1)return true;}catch(e){} return false;}',
  'function preparar(){document.querySelectorAll("a[href]").forEach(function(a){ if(externo(a)){a.setAttribute("target","_blank"); a.setAttribute("rel","noopener");} });}',
  'document.addEventListener("DOMContentLoaded",preparar); preparar();',
  'document.addEventListener("submit",function(e){var f=e.target; var act=(f.getAttribute("action")||"").trim(); if(!act||act==="#"){e.preventDefault(); try{parent.postMessage({prismaPreview:true,type:"form-demo"},"*");}catch(_){} return;} try{var u=new URL(act,location.href); if(u.origin!==location.origin)f.setAttribute("target","_blank");}catch(_){} },true);',
  '})();'
].join('\n');
const SECTION_EDITOR_CSS = '.ps-ed-sel{outline:2px solid #a3e635!important;outline-offset:-2px}' +
  '#ps-ed-bar{position:fixed;z-index:99999;display:none;gap:6px;background:#0f172a;border:1px solid #a3e635;border-radius:6px;padding:6px;box-shadow:0 8px 24px rgba(0,0,0,.5);font-family:system-ui,sans-serif}' +
  '.ps-ed-btn{min-height:44px;min-width:44px;padding:10px 14px;border-radius:6px;border:1px solid #1f2b42;background:#16213a;color:#e8eef7;font-size:14px;font-weight:700;cursor:pointer;touch-action:none}' +
  '.ps-ed-btn:active{background:#365314}' +
  '#ps-ed-ind{position:absolute;left:0;right:0;height:4px;background:#a3e635;z-index:99998;display:none;pointer-events:none}' +
  '#ps-ed-pop{position:fixed;z-index:100000;display:none;background:#0f172a;border:1px solid #a3e635;border-radius:6px;padding:14px;box-shadow:0 10px 30px rgba(0,0,0,.55);font-family:system-ui,sans-serif;color:#e8eef7;width:min(320px,92vw)}' +
  '#ps-ed-pop label{display:block;font-size:12px;color:#a8b6c8;margin:8px 0 4px}' +
  '#ps-ed-pop input{width:100%;box-sizing:border-box;padding:11px;border-radius:6px;border:1px solid #1f2b42;background:#0b1220;color:#e8eef7;font-size:16px}' +
  '#ps-ed-pop .row{display:flex;gap:8px;margin-top:12px}' +
  '[contenteditable="true"]{outline:2px dashed #a3e635;outline-offset:2px}';
const SECTION_EDITOR_JS = [
  '(function(){',
  'if(window.__prismaEditor)return; window.__prismaEditor=true;',
  'var sel=null, editando=null, editingEl=null, originalHTML="", cancelEdit=false;',
  'function sid(){return Math.random().toString(16).slice(2,8);}',
  'function tipoDe(el){var t=(el.id||"").toLowerCase().replace(/[^a-z0-9-]/g,"").slice(0,20); if(t)return t; var tag=el.tagName.toLowerCase(); if(tag==="header")return"cabecalho"; if(tag==="footer")return"rodape"; if(tag==="nav")return"menu"; return"secao";}',
  'function anotar(){var cands=[]; Array.prototype.forEach.call(document.body.children,function(el){ if(el.hasAttribute("data-prisma-editor")||el.hasAttribute("data-prisma-runtime"))return; var tag=el.tagName; if(tag==="MAIN"){Array.prototype.forEach.call(el.children,function(c){cands.push(c);});} else if(["HEADER","SECTION","FOOTER","NAV","DIV","ASIDE","ARTICLE","FORM"].indexOf(tag)>=0)cands.push(el); }); cands.forEach(function(el){ if(!el.hasAttribute("data-prisma-secao"))el.setAttribute("data-prisma-secao",tipoDe(el)+"-"+sid()); });}',
  'function secoes(){return Array.prototype.slice.call(document.querySelectorAll("[data-prisma-secao]"));}',
  'function serializar(){var clone=document.documentElement.cloneNode(true);',
  'Array.prototype.forEach.call(clone.querySelectorAll("[data-prisma-editor],[data-prisma-runtime]"),function(n){n.remove();});',
  'Array.prototype.forEach.call(clone.querySelectorAll("[contenteditable]"),function(n){n.removeAttribute("contenteditable");});',
  'Array.prototype.forEach.call(clone.querySelectorAll(".ps-ed-sel"),function(n){n.classList.remove("ps-ed-sel"); if(!n.className)n.removeAttribute("class");});',
  'return "<!DOCTYPE html>\\n"+clone.outerHTML;}',
  'function salvar(acao){try{parent.postMessage({prismaEditor:true,type:"salvar-secoes",acao:acao,html:serializar()},"*");}catch(e){}}',
  'var bar=document.createElement("div"); bar.id="ps-ed-bar"; bar.setAttribute("data-prisma-editor","1"); document.body.appendChild(bar);',
  'var ind=document.createElement("div"); ind.id="ps-ed-ind"; ind.setAttribute("data-prisma-editor","1"); document.body.appendChild(ind);',
  'var pop=document.createElement("div"); pop.id="ps-ed-pop"; pop.setAttribute("data-prisma-editor","1"); document.body.appendChild(pop);',
  'function btn(txt,fn){var b=document.createElement("button"); b.type="button"; b.className="ps-ed-btn"; b.textContent=txt; b.addEventListener("click",function(e){e.stopPropagation(); fn();}); return b;}',
  'function posicionar(){ if(!sel){bar.style.display="none"; return;} var r=sel.getBoundingClientRect(); bar.style.display="flex"; bar.style.top=Math.max(6,r.top+6)+"px"; bar.style.right="8px"; bar.style.left="auto"; }',
  'function montarBarra(){ bar.innerHTML=""; var drag=btn("⠿ Arrastar",function(){}); drag.addEventListener("pointerdown",iniciarDrag); bar.appendChild(drag); bar.appendChild(btn("✏️ Editar",function(){ editando=sel; montarBarra(); })); bar.appendChild(btn("✕ Fechar",confirmarFechar)); posicionar(); }',
  'function confirmarFechar(){ bar.innerHTML=""; var t=document.createElement("span"); t.textContent="Fechar esta seção?"; t.style.cssText="color:#e8eef7;font-size:14px;font-weight:700;align-self:center;padding:0 4px"; bar.appendChild(t); bar.appendChild(btn("Fechar",function(){ if(sel){sel.remove(); sel=null; editando=null; bar.style.display="none"; salvar("fechar");} })); bar.appendChild(btn("Cancelar",montarBarra)); posicionar(); }',
  'function selecionar(el){ secoes().forEach(function(s){s.classList.remove("ps-ed-sel");}); sel=el; if(sel)sel.classList.add("ps-ed-sel"); if(editando&&editando!==sel)editando=null; montarBarra(); }',
  'var dragSec=null, dragAlvo=null;',
  'function iniciarDrag(e){ e.preventDefault(); dragSec=sel; if(!dragSec)return; dragSec.style.opacity="0.55"; document.addEventListener("pointermove",moverDrag); document.addEventListener("pointerup",soltarDrag,{once:true}); }',
  'function moverDrag(e){ if(!dragSec)return; var lista=secoes().filter(function(s){return s!==dragSec;}); dragAlvo=null; var topo=null; for(var i=0;i<lista.length;i++){ var r=lista[i].getBoundingClientRect(); if(e.clientY<r.top+r.height/2){dragAlvo=lista[i]; topo=r.top+window.scrollY; break;} } if(!dragAlvo&&lista.length){var lr=lista[lista.length-1].getBoundingClientRect(); topo=lr.bottom+window.scrollY;} if(topo!==null){ind.style.display="block"; ind.style.top=topo+"px";} }',
  'function soltarDrag(){ document.removeEventListener("pointermove",moverDrag); ind.style.display="none"; if(!dragSec)return; dragSec.style.opacity=""; if(dragAlvo&&dragAlvo!==dragSec){dragAlvo.parentNode.insertBefore(dragSec,dragAlvo);} else {var lista=secoes().filter(function(s){return s!==dragSec;}); var ultimo=lista[lista.length-1]; if(ultimo&&ultimo!==dragSec)ultimo.parentNode.insertBefore(dragSec,ultimo.nextSibling);} selecionar(dragSec); dragSec=null; salvar("mover"); }',
  'function fecharPop(){pop.style.display="none"; pop.innerHTML="";}',
  'function abrirPop(html){ pop.innerHTML=html; pop.style.display="block"; pop.style.top="70px"; pop.style.right="8px"; pop.style.left="auto"; }',
  'function popLink(el){ var ehBotao=el.tagName==="BUTTON"; abrirPop("<b style=\\"font-size:15px\\">Editar "+(ehBotao?"botão":"link")+"</b><label>Texto</label><input id=\\"ps-pop-txt\\"><label>URL (endereço)</label><input id=\\"ps-pop-url\\"><div class=\\"row\\"><button type=\\"button\\" class=\\"ps-ed-btn\\" id=\\"ps-pop-ok\\">Salvar</button><button type=\\"button\\" class=\\"ps-ed-btn\\" id=\\"ps-pop-no\\">Cancelar</button></div>"); var ti=document.getElementById("ps-pop-txt"), ui=document.getElementById("ps-pop-url"); ti.value=el.textContent.trim(); ui.value=el.getAttribute("href")||""; document.getElementById("ps-pop-ok").addEventListener("click",function(){ el.textContent=ti.value; if(!ehBotao&&ui.value)el.setAttribute("href",ui.value); fecharPop(); salvar("texto"); }); document.getElementById("ps-pop-no").addEventListener("click",fecharPop); }',
  'function popImagem(el){ abrirPop("<b style=\\"font-size:15px\\">Trocar imagem</b><label>URL da imagem</label><input id=\\"ps-pop-url\\"><div class=\\"row\\"><button type=\\"button\\" class=\\"ps-ed-btn\\" id=\\"ps-pop-ok\\">Salvar</button><button type=\\"button\\" class=\\"ps-ed-btn\\" id=\\"ps-pop-no\\">Cancelar</button></div>"); var ui=document.getElementById("ps-pop-url"); ui.value=el.getAttribute("src")||""; document.getElementById("ps-pop-ok").addEventListener("click",function(){ if(ui.value)el.setAttribute("src",ui.value); fecharPop(); salvar("texto"); }); document.getElementById("ps-pop-no").addEventListener("click",fecharPop); }',
  'function editarTexto(el){ if(editingEl===el)return; concluirTexto(false); editingEl=el; originalHTML=el.innerHTML; cancelEdit=false; el.setAttribute("contenteditable","true"); el.focus(); el.addEventListener("blur",function h(){el.removeEventListener("blur",h); concluirTexto(true);}); el.addEventListener("keydown",function h2(e){ if(e.key==="Enter"&&!e.shiftKey){e.preventDefault(); el.blur();} else if(e.key==="Escape"){cancelEdit=true; el.innerHTML=originalHTML; el.blur();} }); }',
  'function concluirTexto(salvarAgora){ if(!editingEl)return; var el=editingEl; editingEl=null; el.removeAttribute("contenteditable"); if(salvarAgora&&!cancelEdit&&el.innerHTML!==originalHTML)salvar("texto"); cancelEdit=false; }',
  'document.addEventListener("click",function(e){ if(e.target.closest("[data-prisma-editor]"))return; var sec=e.target.closest?e.target.closest("[data-prisma-secao]"):null; if(!sec){fecharPop(); return;} if(sel!==sec)selecionar(sec); if(editando===sec){ var alvo=e.target.closest?e.target.closest("a,button,img,h1,h2,h3,h4,h5,h6,p,li,span,strong,em,label,td,th"):null; if(alvo&&alvo!==sec){ e.preventDefault(); if(alvo.tagName==="IMG")popImagem(alvo); else if(alvo.tagName==="A"||alvo.tagName==="BUTTON")popLink(alvo); else editarTexto(alvo); } } },true);',
  'document.addEventListener("mouseover",function(e){ var sec=e.target.closest?e.target.closest("[data-prisma-secao]"):null; if(sec&&sec!==sel&&!editingEl)selecionar(sec); });',
  'window.addEventListener("scroll",posicionar,true); window.addEventListener("resize",posicionar);',
  'anotar();',
  '})();'
].join('\n');
function injectPreview(html, visual) {
  let inj = '<script id="prisma-preview-runtime" data-prisma-runtime="1">' + PREVIEW_RUNTIME_JS + '<\/script>';
  if (visual) inj += '<style id="prisma-editor-style" data-prisma-editor="1">' + SECTION_EDITOR_CSS + '</style><script id="prisma-editor-script" data-prisma-editor="1">' + SECTION_EDITOR_JS + '<\/script>';
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, inj + '</body>') : html + inj;
}
function preview404Html() {
  return '<!DOCTYPE html>\n<html lang="pt-BR"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>Página não encontrada</title></head>' +
    '<body data-prisma-404="1" style="font-family:system-ui,sans-serif;background:#0b1220;color:#e2e8f0;text-align:center;padding:80px 20px">' +
    '<h1 style="color:#fff;margin-bottom:12px">Página não encontrada neste projeto</h1>' +
    '<p style="color:#a8b6c8;margin-bottom:26px">O endereço que você abriu não existe nos arquivos deste projeto.</p>' +
    '<a href="index.html" style="display:inline-block;background:#a3e635;color:#141210;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:700">Voltar para a página inicial</a></body></html>';
}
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
    const user = sessionUser(req);
    const authed = !!user;
    const requireAuth = () => { if (!authed) { sendJson(res, 401, { ok: false, code: 'sem-login', message: 'Entra no painel para continuar.' }); return false; } return true; };
    const requireMaster = () => { if (!requireAuth()) return false; if (user.papel !== 'master') { sendJson(res, 403, { ok: false, message: MSG_SO_MASTER }); return false; } return true; };
    const requireSystemConfig = () => { if (!requireAuth()) return false; if (user.papel !== 'master') { sendJson(res, 403, { ok: false, message: MSG_CONFIG_MASTER }); return false; } return true; };
    const requireEdit = (proj) => { if (!requireAuth()) return false; if (user.papel === 'visualizador') { sendJson(res, 403, { ok: false, message: MSG_VISUALIZADOR }); return false; } if (!canEditProject(user, proj)) { sendJson(res, 403, { ok: false, message: MSG_SEM_ACESSO }); return false; } return true; };
    const requireView = (proj) => { if (!requireAuth()) return false; if (!canViewProject(effUser, proj)) { sendJson(res, 403, { ok: false, message: MSG_SEM_ACESSO }); return false; } return true; };
    const viewAsUser = (user && user.papel === 'master' && Number(req.headers['x-view-as'] || 0)) ? (db.users.find(u => u.id === Number(req.headers['x-view-as'])) || null) : null;
    const effUser = viewAsUser || user;
    if (viewAsUser && method !== 'GET' && route !== '/api/auth/logout') {
      return sendJson(res, 403, { ok: false, message: 'Você está vendo o painel de ' + viewAsUser.nome + ' (somente leitura) — saia da visualização para agir.' });
    }
    const requireToken = () => { if (!museTokenOk(req)) { sendJson(res, 401, { ok: false, code: 'codigo-invalido', message: 'Código de conexão inválido.' }); return false; } return true; };

    // painel
    if (method === 'GET' && (route === '/' || route === '/index.html')) {
      if (pathname !== '/' && !pathname.endsWith('/')) { res.writeHead(302, { Location: base + '/' }); return res.end(); }
      const html = panelHtml(base);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-cache' });
      return res.end(html);
    }
    if (method === 'GET' && route === '/api/health') return sendJson(res, 200, { ok: true, versao: VERSION, version: VERSION, node: process.versions.node });

    // app instalável (PWA): manifesto, service worker e ícones — públicos,
    // sem login e sem dados, para o navegador conseguir instalar o app.
    if ((method === 'GET' || method === 'HEAD') && (route === '/manifest.webmanifest' || route === '/service-worker.js' || route === '/apple-touch-icon.png' || route === '/favicon.ico' || route.startsWith('/icons/'))) {
      const rel = safeRelPath(route.slice(1));
      const file = rel ? path.join(PUBLIC_DIR, rel) : '';
      let buf = null;
      try { if (file && file.startsWith(PUBLIC_DIR)) buf = fs.readFileSync(file); } catch (_) {}
      if (!buf) return sendJson(res, 404, { ok: false, message: 'Arquivo não encontrado.' });
      const headers = { 'Content-Type': MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream', 'Content-Length': buf.length };
      if (route === '/service-worker.js') {
        headers['Cache-Control'] = 'no-cache';
        headers['Service-Worker-Allowed'] = (base || '') + '/';
      } else if (route === '/manifest.webmanifest') {
        headers['Cache-Control'] = 'public, max-age=3600';
      } else {
        headers['Cache-Control'] = 'public, max-age=86400';
      }
      res.writeHead(200, headers);
      return res.end(method === 'HEAD' ? undefined : buf);
    }

    // link público de visualização /v/<token> (sem login, só leitura)
    const viewMatch = route.match(/^\/v\/([a-f0-9]+)(\/.*)?$/);
    if (method === 'GET' && viewMatch) {
      const proj = db.projects.find(p => p.viewEnabled && p.viewToken === viewMatch[1]);
      if (!proj) {
        const h = '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Link não encontrado — PrismaStudio</title><style>body{font-family:system-ui;background:#0b1220;color:#e5e7eb;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:20px}h1{font-size:22px}p{color:#9ca3af}</style></head><body><div><h1>Link não encontrado</h1><p>Este link de visualização foi revogado ou não existe.</p></div></body></html>';
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(h) });
        return res.end(h);
      }
      let rel = (viewMatch[2] || '/index.html').replace(/^\//, '') || 'index.html';
      try { rel = decodeURIComponent(rel); } catch (_) {}
      rel = safeRelPath(rel) || 'index.html';
      let file = getFile(proj.id, rel);
      if (!file && !/\.[a-z0-9]+$/i.test(rel)) { rel = rel.replace(/\/$/, '') + '/index.html'; file = getFile(proj.id, rel); }
      if (!file) {
        const h = preview404Html();
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(h), 'Cache-Control': 'no-store' });
        return res.end(h);
      }
      const mime = MIME[path.extname(rel).toLowerCase()] || 'text/plain';
      const content = mime.startsWith('text/html') ? injectPreview(file.content, false) : file.content;
      res.writeHead(200, { 'Content-Type': mime + (mime.startsWith('text/') || mime.includes('json') || mime.includes('javascript') ? '; charset=utf-8' : ''), 'Cache-Control': 'no-store' });
      return res.end(content);
    }

    // preview real do projeto (funciona como um site: navega entre as páginas)
    const pm = route.match(/^\/preview\/(\d+)(\/.*)?$/);
    if (method === 'GET' && pm) {
      if (!requireAuth()) return;
      const proj = getProject(pm[1]);
      const notFound = () => { const h = preview404Html(); res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(h), 'Cache-Control': 'no-store' }); return res.end(h); };
      if (!proj) return notFound();
      if (!canViewProject(effUser, proj)) return sendJson(res, 403, { ok: false, message: MSG_SEM_ACESSO });
      let rel = safeRelPath((pm[2] || '/').replace(/^\//, '')) || 'index.html';
      let f = getFile(proj.id, rel);
      if (!f && !/\.[a-z0-9]+$/i.test(rel)) { f = getFile(proj.id, rel + '/index.html'); if (f) rel = rel + '/index.html'; }
      if (!f) return notFound();
      const ext = path.extname(rel).toLowerCase();
      let content = f.content;
      if (ext === '.html' || ext === '.htm') content = injectPreview(content, url.searchParams.get('visual') === '1');
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(content), 'Cache-Control': 'no-store' });
      return res.end(content);
    }

    // autenticação (usuários e papéis)
    if (method === 'GET' && route === '/api/auth/state') {
      return sendJson(res, 200, { ok: true, needsSetup: db.users.length === 0, authed, user: publicUser(user), migrated: !!db.settings.migratedMaster, mustChangePassword: !!(user && user.tempSenha), versao: VERSION });
    }
    if (method === 'POST' && route === '/api/auth/setup') {
      if (db.users.length) return sendJson(res, 400, { ok: false, message: 'A conta master já existe. Entra com seu login.' });
      const body = await readBody(req);
      const senha = String(body.senha || '');
      if (senha.length < 6) return sendJson(res, 400, { ok: false, message: 'A senha precisa de pelo menos 6 caracteres (pode ser só números).' });
      const login = String(body.login || 'master').trim().toLowerCase() || 'master';
      if (!/^[a-z0-9._-]+$/.test(login)) return sendJson(res, 400, { ok: false, message: 'O login só pode ter letras, números, ponto, hífen e underline.' });
      const u = createUser(String(body.nome || 'Master'), login, 'master', senha, false);
      db.settings.adminSalt = u.senhaSalt; db.settings.adminHash = u.senhaHash;
      ensureMuseToken(); ensureSeed(); saveDbNow();
      makeSession(res, u, req);
      addAccessLog('setup', u.login, 'Conta master criada');
      log('info', 'Conta master criada: ' + u.login);
      return sendJson(res, 200, { ok: true, user: publicUser(u), message: 'Conta master criada ✓ Bem-vinda ao PrismaStudio!' });
    }
    if (method === 'POST' && route === '/api/auth/login') {
      const body = await readBody(req);
      const login = String(body.login || '').trim().toLowerCase();
      const senha = String(body.senha || '');
      if (!db.users.length) return sendJson(res, 400, { ok: false, message: 'Ainda não há conta: cria a conta master primeiro.' });
      const fails = db.loginFails[login] || { count: 0, lockedUntil: 0 };
      if (fails.lockedUntil && fails.lockedUntil > Date.now()) {
        const mins = Math.max(1, Math.ceil((fails.lockedUntil - Date.now()) / 60000));
        return sendJson(res, 403, { ok: false, message: 'Muitas tentativas erradas. Tenta de novo em ' + mins + ' min.' });
      }
      const u = findUserByLogin(login);
      if (u && u.bloqueado) { addAccessLog('login-bloqueado', login, 'Usuário bloqueado tentou entrar'); return sendJson(res, 403, { ok: false, message: 'Seu acesso foi bloqueado pela administradora. Fala com ela para liberar.' }); }
      if (!u || !hashEq(hashPassword(senha, u.senhaSalt), u.senhaHash)) {
        fails.count = (fails.count || 0) + 1;
        if (fails.count >= 5) { fails.lockedUntil = Date.now() + 15 * 60 * 1000; fails.count = 0; }
        db.loginFails[login] = fails; saveDb();
        addAccessLog('login-erro', login, 'Senha incorreta');
        if (fails.lockedUntil && fails.lockedUntil > Date.now()) return sendJson(res, 403, { ok: false, message: 'Muitas tentativas erradas. Tenta de novo em 15 min.' });
        return sendJson(res, 401, { ok: false, message: 'Login ou senha incorretos. Tenta de novo.' });
      }
      delete db.loginFails[login];
      u.ultimoAcesso = nowIso(); saveDbNow();
      makeSession(res, u, req);
      addAccessLog('login-ok', u.login, 'Entrou no painel');
      return sendJson(res, 200, { ok: true, user: publicUser(u), mustChangePassword: !!u.tempSenha, message: 'Entrou ✓' });
    }
    if (method === 'POST' && route === '/api/auth/logout') {
      const t = parseCookies(req).prisma_session;
      if (t) { delete db.sessions[t]; saveDb(); }
      if (user) addAccessLog('logout', user.login, 'Saiu do painel');
      res.setHeader('Set-Cookie', 'prisma_session=; HttpOnly; Path=/; Max-Age=0');
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && route === '/api/auth/password') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const atual = String(body.atual || ''), nova = String(body.nova || '');
      if (!nova) return sendJson(res, 400, { ok: false, message: 'Escreve a nova senha (campo vazio não apaga a atual).' });
      if (nova.length < 6) return sendJson(res, 400, { ok: false, message: 'A nova senha precisa de pelo menos 6 caracteres.' });
      if (!user.tempSenha && !hashEq(hashPassword(atual, user.senhaSalt), user.senhaHash)) return sendJson(res, 401, { ok: false, message: 'A senha atual não confere.' });
      user.senhaSalt = randHex(16);
      user.senhaHash = hashPassword(nova, user.senhaSalt);
      user.tempSenha = false;
      if (user.papel === 'master') { db.settings.adminSalt = user.senhaSalt; db.settings.adminHash = user.senhaHash; }
      saveDbNow();
      addAccessLog('senha', user.login, 'Trocou a senha');
      return sendJson(res, 200, { ok: true, message: 'Senha trocada ✓' });
    }
    if (method === 'POST' && route === '/api/auth/profile') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const nome = String(body.nome || '').trim();
      const login = String(body.login || '').trim().toLowerCase();
      if (login && login !== user.login) {
        if (!/^[a-z0-9._-]+$/.test(login)) return sendJson(res, 400, { ok: false, message: 'O login só pode ter letras, números, ponto, hífen e underline.' });
        if (findUserByLogin(login)) return sendJson(res, 400, { ok: false, message: 'Esse login já está em uso. Escolhe outro.' });
        user.login = login;
        if (user.papel === 'master') db.settings.migratedMaster = false;
      }
      if (nome) user.nome = nome.slice(0, 80);
      saveDbNow();
      return sendJson(res, 200, { ok: true, user: publicUser(user), message: 'Perfil salvo ✓' });
    }
    if (method === 'POST' && route === '/api/auth/request-access') {
      const body = await readBody(req);
      const nome = String(body.nome || '').trim();
      const contato = String(body.contato || '').trim();
      const mensagem = String(body.mensagem || '').trim();
      if (!nome || !contato) return sendJson(res, 400, { ok: false, message: 'Preenche seu nome e um WhatsApp ou e-mail para a administradora te responder.' });
      const contatoNorm = contato.toLowerCase().replace(/\s+/g, '');
      const jaPendente = db.accessRequests.find(x => x.status === 'pendente' && String(x.contato || '').toLowerCase().replace(/\s+/g, '') === contatoNorm);
      if (jaPendente) return sendJson(res, 200, { ok: true, message: 'Sua solicitação já foi recebida ✓ A administradora vai te responder nesse contato — não precisa enviar de novo.' });
      const r = { id: ++db.counters.accessRequest, nome: nome.slice(0, 80), contato: contato.slice(0, 120), mensagem: mensagem.slice(0, 500), status: 'pendente', nota: '', criadoEm: nowIso() };
      db.accessRequests.push(r); saveDb();
      addAccessLog('solicitacao', '', 'Nova solicitação de acesso: ' + nome);
      return sendJson(res, 201, { ok: true, message: 'Solicitação enviada ✓ A administradora vai analisar e te passar o acesso.' });
    }
    if (method === 'GET' && route === '/api/users') {
      if (!requireAuth()) return;
      return sendJson(res, 200, { ok: true, users: db.users.filter(u => !u.bloqueado).map(u => ({ id: u.id, nome: u.nome, login: u.login, papel: u.papel })) });
    }

    // 👑 Área Master
    if (method === 'GET' && route === '/api/master/users') {
      if (!requireMaster()) return;
      return sendJson(res, 200, { ok: true, users: db.users.map(publicUser), counts: { ativos: db.users.filter(u => !u.bloqueado).length, solicitacoesPendentes: db.accessRequests.filter(r => r.status === 'pendente').length } });
    }
    if (method === 'POST' && route === '/api/master/users') {
      if (!requireMaster()) return;
      const body = await readBody(req);
      const login = String(body.login || '').trim().toLowerCase();
      const nome = String(body.nome || '').trim();
      const papel = ['master', 'editor', 'visualizador'].includes(body.papel) ? body.papel : 'editor';
      if (!nome || !login) return sendJson(res, 400, { ok: false, message: 'Preenche nome e login do usuário.' });
      if (!/^[a-z0-9._-]+$/.test(login)) return sendJson(res, 400, { ok: false, message: 'O login só pode ter letras, números, ponto, hífen e underline.' });
      if (findUserByLogin(login)) return sendJson(res, 400, { ok: false, message: 'Esse login já está em uso. Escolhe outro.' });
      const code = tempCode();
      const u = createUser(nome, login, papel, code, true);
      addAccessLog('master-criou-usuario', user.login, 'Criou ' + login + ' (' + papel + ')');
      return sendJson(res, 201, { ok: true, user: publicUser(u), tempCode: code, message: 'Usuário criado ✓ Passa o código temporário para a pessoa — ela troca a senha no primeiro acesso.' });
    }
    const masterUserMatch = route.match(/^\/api\/master\/users\/(\d+)(?:\/(block|reset-password))?$/);
    if (masterUserMatch && (method === 'POST' || method === 'DELETE')) {
      if (!requireMaster()) return;
      const target = db.users.find(u => u.id === Number(masterUserMatch[1]));
      if (!target) return sendJson(res, 404, { ok: false, message: 'Usuário não encontrado.' });
      const action = masterUserMatch[2] || '';
      const body = await readBody(req);
      if (method === 'DELETE') {
        if (target.id === user.id) return sendJson(res, 400, { ok: false, message: 'Você não pode excluir a si mesma.' });
        if (target.papel === 'master' && activeMasters().length <= 1) return sendJson(res, 400, { ok: false, message: 'Não dá para excluir a última master do sistema.' });
        db.users = db.users.filter(u => u.id !== target.id);
        revokeUserSessions(target.id); saveDbNow();
        addAccessLog('master-excluiu-usuario', user.login, 'Excluiu ' + target.login);
        return sendJson(res, 200, { ok: true, message: 'Usuário excluído.' });
      }
      if (action === 'block') {
        const bloquear = !!body.bloquear;
        if (bloquear && target.papel === 'master' && activeMasters().length <= 1) return sendJson(res, 400, { ok: false, message: 'Não dá para bloquear a última master do sistema.' });
        if (bloquear && target.id === user.id) return sendJson(res, 400, { ok: false, message: 'Você não pode bloquear a si mesma.' });
        target.bloqueado = bloquear;
        if (bloquear) revokeUserSessions(target.id);
        saveDbNow();
        addAccessLog(bloquear ? 'master-bloqueou' : 'master-desbloqueou', user.login, (bloquear ? 'Bloqueou ' : 'Desbloqueou ') + target.login);
        return sendJson(res, 200, { ok: true, user: publicUser(target), message: bloquear ? 'Usuário bloqueado.' : 'Usuário desbloqueado ✓' });
      }
      if (action === 'reset-password') {
        const code = tempCode();
        target.senhaSalt = randHex(16);
        target.senhaHash = hashPassword(code, target.senhaSalt);
        target.tempSenha = true;
        revokeUserSessions(target.id); saveDbNow();
        addAccessLog('master-resetou-senha', user.login, 'Resetou a senha de ' + target.login);
        return sendJson(res, 200, { ok: true, tempCode: code, message: 'Senha resetada ✓ Passa o código temporário para a pessoa.' });
      }
      // editar nome/login/papel
      if (body.papel && ['master', 'editor', 'visualizador'].includes(body.papel)) {
        if (target.papel === 'master' && body.papel !== 'master' && activeMasters().length <= 1) return sendJson(res, 400, { ok: false, message: 'Não dá para tirar o papel da última master do sistema.' });
        target.papel = body.papel;
      }
      if (String(body.nome || '').trim()) target.nome = String(body.nome).trim().slice(0, 80);
      const novoLogin = String(body.login || '').trim().toLowerCase();
      if (novoLogin && novoLogin !== target.login) {
        if (!/^[a-z0-9._-]+$/.test(novoLogin)) return sendJson(res, 400, { ok: false, message: 'O login só pode ter letras, números, ponto, hífen e underline.' });
        if (findUserByLogin(novoLogin)) return sendJson(res, 400, { ok: false, message: 'Esse login já está em uso. Escolhe outro.' });
        target.login = novoLogin;
      }
      saveDbNow();
      addAccessLog('master-editou-usuario', user.login, 'Editou ' + target.login);
      return sendJson(res, 200, { ok: true, user: publicUser(target), message: 'Usuário salvo ✓' });
    }
    if (method === 'GET' && route === '/api/master/requests') {
      if (!requireMaster()) return;
      return sendJson(res, 200, { ok: true, requests: db.accessRequests.slice().reverse() });
    }
    const reqMatch = route.match(/^\/api\/master\/requests\/(\d+)\/(approve|reject)$/);
    if (method === 'POST' && reqMatch) {
      if (!requireMaster()) return;
      const r = db.accessRequests.find(x => x.id === Number(reqMatch[1]));
      if (!r) return sendJson(res, 404, { ok: false, message: 'Solicitação não encontrada.' });
      const body = await readBody(req);
      if (reqMatch[2] === 'reject') {
        r.status = 'recusada'; r.nota = String(body.nota || '').slice(0, 300); saveDbNow();
        addAccessLog('master-recusou-solicitacao', user.login, 'Recusou ' + r.nome);
        return sendJson(res, 200, { ok: true, message: 'Solicitação recusada.' });
      }
      if (r.status === 'aprovada') return sendJson(res, 400, { ok: false, message: 'Essa solicitação já foi aprovada.' });
      let login = slugify(r.nome).replace(/-/g, '.') || 'usuario';
      let baseLogin = login, n = 2;
      while (findUserByLogin(login)) login = baseLogin + (n++);
      const code = tempCode();
      const u = createUser(r.nome, login, 'editor', code, true);
      r.status = 'aprovada'; r.userId = u.id; saveDbNow();
      addAccessLog('master-aprovou-solicitacao', user.login, 'Aprovou ' + r.nome + ' como ' + login);
      return sendJson(res, 200, { ok: true, user: publicUser(u), tempCode: code, message: 'Acesso aprovado ✓ Login: ' + login + ' — passa o código temporário para a pessoa.' });
    }
    if (method === 'GET' && route === '/api/master/sessions') {
      if (!requireMaster()) return;
      const current = sessionRecord(req);
      const list = [];
      for (const [t, s] of Object.entries(db.sessions)) {
        const rec = typeof s === 'number' ? { userId: 0, exp: s, criadoEm: 0, ip: '' } : s;
        if (!rec.exp || rec.exp < Date.now()) continue;
        const u = db.users.find(x => x.id === rec.userId) || null;
        list.push({ sid: sessionSid(t), usuario: u ? { id: u.id, nome: u.nome, login: u.login, papel: u.papel } : { id: 0, nome: 'Sessão antiga', login: '', papel: '' }, desde: rec.criadoEm ? new Date(rec.criadoEm).toISOString() : '', ip: maskIp(rec.ip), atual: current ? current.token === t : false });
      }
      return sendJson(res, 200, { ok: true, sessions: list });
    }
    if (method === 'POST' && route === '/api/master/sessions/revoke') {
      if (!requireMaster()) return;
      const body = await readBody(req);
      const current = sessionRecord(req);
      let removidas = 0;
      for (const t of Object.keys(db.sessions)) {
        if (body.todas) { if (current && t === current.token) continue; delete db.sessions[t]; removidas++; }
        else if (sessionSid(t) === String(body.sid || '')) { delete db.sessions[t]; removidas++; }
      }
      saveDbNow();
      addAccessLog('master-encerrou-sessoes', user.login, 'Encerrou ' + removidas + ' sessão(ões)');
      return sendJson(res, 200, { ok: true, removidas, message: removidas ? 'Sessão encerrada ✓' : 'Nenhuma sessão encontrada.' });
    }
    if (method === 'GET' && route === '/api/master/log') {
      if (!requireMaster()) return;
      return sendJson(res, 200, { ok: true, log: db.accessLog.slice(-100).reverse() });
    }
    if (method === 'GET' && route === '/api/master/counts') {
      if (!requireMaster()) return;
      return sendJson(res, 200, { ok: true, counts: { ativos: db.users.filter(u => !u.bloqueado).length, solicitacoesPendentes: db.accessRequests.filter(r => r.status === 'pendente').length } });
    }
    if (method === 'GET' && route === '/api/master/keys') {
      if (!requireMaster()) return;
      const sk = db.settings.systemKeys || {};
      return sendJson(res, 200, { ok: true, systemKeys: { iaUrl: sk.iaUrl || '', iaKeyMascarada: maskKey(sk.iaKey), githubMascarado: maskKey(db.settings.githubToken), githubLogin: db.settings.githubLogin || '', deployMascarado: maskKey(deployCfg().token) }, users: db.users.map(u => ({ id: u.id, nome: u.nome, login: u.login, papel: u.papel, chaves: userKeys(u), uso: usageNow(u) })) });
    }
    if (method === 'POST' && route === '/api/master/keys') {
      if (!requireMaster()) return;
      const body = await readBody(req);
      if (!db.settings.systemKeys) db.settings.systemKeys = { iaUrl: '', iaKey: '' };
      const iaUrl = String(body.iaUrl || '').trim();
      if (iaUrl) db.settings.systemKeys.iaUrl = iaUrl.slice(0, 300);
      const iaKey = String(body.iaKey || '').trim();
      if (iaKey) db.settings.systemKeys.iaKey = iaKey.slice(0, 500);
      const ghTok = String(body.githubToken || '').trim();
      if (ghTok) {
        const teste = await testGithubToken(ghTok.slice(0, 300));
        if (!teste.ok) return sendJson(res, 400, { ok: false, message: teste.erro });
        storeGithubAuth(ghTok.slice(0, 300), teste.login, teste.avatar, 'token');
      }
      const depTok = String(body.deployToken || '').trim();
      if (depTok) db.settings.deploy.token = depTok.slice(0, 300);
      saveDbNow();
      addAccessLog('master-chaves', user.login, 'Atualizou as chaves do sistema');
      return sendJson(res, 200, { ok: true, message: 'Chaves do sistema salvas ✓' });
    }
    const userKeysMatch = route.match(/^\/api\/master\/users\/(\d+)\/keys$/);
    if (method === 'POST' && userKeysMatch) {
      if (!requireMaster()) return;
      const target = db.users.find(u => u.id === Number(userKeysMatch[1]));
      if (!target) return sendJson(res, 404, { ok: false, message: 'Usuário não encontrado.' });
      const body = await readBody(req);
      const antes = userKeys(target);
      target.chaves = { ia: !!body.ia, github: !!body.github, deploy: !!body.deploy, iaLimite: Math.max(0, parseInt(body.iaLimite, 10) || 0) };
      saveDbNow();
      const depois = userKeys(target);
      if (!antes.ia && depois.ia) notify(target.id, 'chave-habilitada', 'Sua chave de IA foi habilitada', 'Agora seus pedidos complexos vão para a fila da Muse.', '');
      if (!antes.github && depois.github) notify(target.id, 'chave-habilitada', 'Sua chave do GitHub foi habilitada', 'Você já pode publicar no GitHub com a chave do sistema.', '');
      if (!antes.deploy && depois.deploy) notify(target.id, 'chave-habilitada', 'Sua chave do Deploy foi habilitada', 'Você já pode publicar no Deploy com a chave do sistema.', '');
      const liberados = releaseHeldPedidos(target.id);
      addAccessLog('master-chaves-usuario', user.login, 'Chaves de ' + target.login + ': IA ' + (depois.ia ? 'on' : 'off') + ', GitHub ' + (depois.github ? 'on' : 'off') + ', Deploy ' + (depois.deploy ? 'on' : 'off'));
      return sendJson(res, 200, { ok: true, user: publicUser(target), liberados, message: 'Chaves salvas ✓' + (liberados ? ' ' + liberados + ' pedido(s) liberado(s) para a fila.' : '') });
    }
    if (method === 'GET' && route === '/api/me/keys') {
      if (!requireAuth()) return;
      return sendJson(res, 200, { ok: true, chaves: userKeys(user), uso: usageNow(user), temGithubProprio: !!user.githubToken, githubLogin: user.githubLogin || '', temDeployProprio: !!user.deployToken, githubMascarado: maskKey(user.githubToken), deployMascarado: maskKey(user.deployToken) });
    }
    if (method === 'POST' && route === '/api/me/github-token') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const tok = String(body.token || '').trim();
      if (!tok) return sendJson(res, 400, { ok: false, message: user.githubToken ? 'Campo vazio: seu token salvo foi mantido.' : 'Cola o seu token do GitHub.' });
      const teste = await testGithubToken(tok.slice(0, 300));
      if (!teste.ok) return sendJson(res, 400, { ok: false, message: teste.erro });
      user.githubToken = tok.slice(0, 300); user.githubLogin = teste.login; saveDbNow();
      return sendJson(res, 200, { ok: true, message: 'Seu GitHub conectado como @' + teste.login + ' ✓' });
    }
    if (method === 'POST' && route === '/api/me/deploy-token') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const tok = String(body.token || '').trim();
      if (!tok) return sendJson(res, 400, { ok: false, message: user.deployToken ? 'Campo vazio: sua chave salva foi mantida.' : 'Cola a sua chave do Deploy.' });
      user.deployToken = tok.slice(0, 300); saveDbNow();
      return sendJson(res, 200, { ok: true, message: 'Sua chave do Deploy foi salva ✓' });
    }
    if (method === 'POST' && route === '/api/me/hint') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      user.sugHintSeen = !!body.seen; saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && route === '/api/me/layout') {
      const body = await readBody(req);
      user.layoutPrefs = { codigoAberto: body.codigoAberto !== false, previewExpandido: !!body.previewExpandido };
      saveDb();
      return sendJson(res, 200, { ok: true, layoutPrefs: user.layoutPrefs });
    }
    if (method === 'POST' && route === '/api/me/tour') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      user.tourVisto = !!body.visto; saveDb();
      return sendJson(res, 200, { ok: true, tourVisto: !!user.tourVisto });
    }
    if (method === 'GET' && route === '/api/notifications') {
      if (!requireAuth()) return;
      const mine = db.notifications.filter(n => n.userId === user.id).slice().reverse();
      return sendJson(res, 200, { ok: true, notifications: mine.slice(0, 50), naoLidas: mine.filter(n => !n.lida).length });
    }
    if (method === 'POST' && route === '/api/notifications/read') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      for (const n of db.notifications) {
        if (n.userId !== user.id) continue;
        if (body.todas || n.id === String(body.id || '')) n.lida = true;
      }
      saveDb();
      return sendJson(res, 200, { ok: true, naoLidas: db.notifications.filter(n => n.userId === user.id && !n.lida).length });
    }
    const viewLinkMatch = route.match(/^\/api\/projects\/(\d+)\/view-link$/);
    if (method === 'POST' && viewLinkMatch) {
      if (!requireAuth()) return;
      const proj = getProject(viewLinkMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireEdit(proj)) return;
      const body = await readBody(req);
      if (body.enabled) {
        proj.viewToken = randHex(12); proj.viewEnabled = true;
        saveDbNow();
        return sendJson(res, 200, { ok: true, viewUrl: originOf(req) + baseOf(req) + '/v/' + proj.viewToken + '/', message: 'Link de visualização ativo ✓ Qualquer pessoa com o link vê o site (sem editar).' });
      }
      proj.viewEnabled = false; saveDbNow();
      return sendJson(res, 200, { ok: true, message: 'Link de visualização revogado. Quem tinha o link não vê mais.' });
    }
    if (method === 'GET' && viewLinkMatch) {
      if (!requireAuth()) return;
      const proj = getProject(viewLinkMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireView(proj)) return;
      return sendJson(res, 200, { ok: true, enabled: !!proj.viewEnabled, viewUrl: proj.viewEnabled && proj.viewToken ? originOf(req) + baseOf(req) + '/v/' + proj.viewToken + '/' : '' });
    }

    // conexão com a Muse
    if (method === 'GET' && route === '/api/conexao') { if (!requireAuth()) return; return sendJson(res, 200, { ok: true, conexao: conexaoState() }); }
    if (method === 'POST' && route === '/api/conexao/reveal') {
      if (!requireSystemConfig()) return;
      await readBody(req);
      const tok = ensureMuseToken();
      return sendJson(res, 200, { ok: true, codigo: 'PRISMA-' + tok.slice(0, 6).toUpperCase(), token: tok, conexao: conexaoState() });
    }
    if (method === 'POST' && route === '/api/conexao/rotate') {
      if (!requireSystemConfig()) return;
      await readBody(req);
      db.settings.museToken = randHex(16); db.settings.museConnected = false; saveDbNow();
      return sendJson(res, 200, { ok: true, codigo: 'PRISMA-' + db.settings.museToken.slice(0, 6).toUpperCase(), token: db.settings.museToken, message: 'Código novo gerado ✓ O antigo não vale mais — cola o novo no chat da Muse.' });
    }

    // autenticação Git
    if (method === 'GET' && route === '/api/git/status') { if (!requireAuth()) return; return sendJson(res, 200, { ok: true, git: gitStatus(req) }); }
    if (method === 'POST' && route === '/api/git/oauth-config') {
      if (!requireSystemConfig()) return;
      const body = await readBody(req);
      const cid = String(body.clientId || '').trim();
      const sec = String(body.clientSecret || '').trim();
      if (cid) db.settings.githubClientId = cid.slice(0, 120);
      if (sec) db.settings.githubClientSecret = sec.slice(0, 200);
      saveDbNow();
      return sendJson(res, 200, { ok: true, git: gitStatus(req), message: 'OAuth App salvo ✓ Agora toca em Autorizar com GitHub.' });
    }
    if (method === 'GET' && route === '/auth/github') {
      if (!authed) { res.writeHead(302, { Location: base + '/' }); return res.end(); }
      if (!db.settings.githubClientId || !db.settings.githubClientSecret) { res.writeHead(302, { Location: base + '/?git=erro&motivo=' + encodeURIComponent('Salva o Client ID e o Client Secret do OAuth App antes de autorizar.') }); return res.end(); }
      db.settings.oauthState = randHex(16);
      db.settings.oauthStateExp = Date.now() + 10 * 60 * 1000;
      saveDbNow();
      const q = new URLSearchParams({ client_id: db.settings.githubClientId, scope: 'repo', redirect_uri: gitCallbackUrl(req), state: db.settings.oauthState });
      res.writeHead(302, { Location: GITHUB_OAUTH_BASE + '/login/oauth/authorize?' + q.toString() });
      return res.end();
    }
    if (method === 'GET' && route === '/auth/github/callback') {
      if (!authed) { res.writeHead(302, { Location: base + '/?git=erro&motivo=' + encodeURIComponent('Sua sessão expirou durante a autorização. Entra de novo e autoriza outra vez.') }); return res.end(); }
      const back = (qs) => { res.writeHead(302, { Location: base + '/?' + qs }); return res.end(); };
      const code = String(url.searchParams.get('code') || '');
      const state = String(url.searchParams.get('state') || '');
      const savedState = db.settings.oauthState || '';
      const stateOk = !!savedState && state === savedState && Date.now() < (db.settings.oauthStateExp || 0);
      db.settings.oauthState = ''; db.settings.oauthStateExp = 0; saveDbNow();
      if (!stateOk) return back('git=erro&motivo=' + encodeURIComponent('A autorização expirou ou não confere. Tenta autorizar de novo.'));
      if (!code) return back('git=erro&motivo=' + encodeURIComponent('O GitHub não devolveu o código de autorização. Tenta de novo.'));
      const troca = await exchangeOAuthCode(code, gitCallbackUrl(req));
      if (!troca.ok) return back('git=erro&motivo=' + encodeURIComponent(troca.erro));
      const teste = await testGithubToken(troca.token);
      if (!teste.ok) return back('git=erro&motivo=' + encodeURIComponent(teste.erro));
      storeGithubAuth(troca.token, teste.login, teste.avatar, 'oauth');
      log('info', 'GitHub conectado via OAuth: @' + teste.login);
      return back('git=ok');
    }
    if (method === 'POST' && route === '/api/git/token') {
      if (!requireSystemConfig()) return;
      const body = await readBody(req);
      const token = String(body.token || '').trim();
      if (!token) return sendJson(res, 400, { ok: false, message: db.settings.githubToken ? 'Campo vazio: o token salvo foi mantido.' : 'Cola o token do GitHub para conectar.' });
      const teste = await testGithubToken(token);
      if (!teste.ok) return sendJson(res, 400, { ok: false, message: teste.erro });
      storeGithubAuth(token, teste.login, teste.avatar, 'token');
      log('info', 'GitHub conectado via token: @' + teste.login);
      return sendJson(res, 200, { ok: true, git: gitStatus(req), message: 'Conectado como @' + teste.login + ' ✓' });
    }
    if (method === 'POST' && route === '/api/git/disconnect') {
      if (!requireSystemConfig()) return;
      await readBody(req);
      db.settings.githubToken = ''; db.settings.githubLogin = ''; db.settings.githubAvatar = ''; db.settings.githubMethod = '';
      saveDbNow();
      return sendJson(res, 200, { ok: true, git: gitStatus(req), message: 'GitHub desconectado. O token foi apagado do servidor.' });
    }
    if (method === 'GET' && route === '/api/git/cli') {
      if (!requireSystemConfig()) return;
      const cli = await checkGhCli();
      return sendJson(res, 200, { ok: true, cli });
    }

    // Automatiza Deploy
    if (method === 'GET' && route === '/api/deploy/status') { if (!requireAuth()) return; return sendJson(res, 200, { ok: true, deploy: deployStatus() }); }
    if (method === 'POST' && route === '/api/deploy/config') {
      if (!requireSystemConfig()) return;
      const body = await readBody(req);
      const d = db.settings.deploy;
      const urlIn = String(body.url || '').trim().replace(/\/+$/, '');
      if (urlIn) {
        if (!/^https?:\/\//i.test(urlIn)) return sendJson(res, 400, { ok: false, message: 'O endereço do Deploy precisa começar com http:// ou https://.' });
        d.url = urlIn.slice(0, 300);
      }
      const tok = String(body.token || '').trim();
      if (tok) d.token = tok.slice(0, 300);
      const ep = String(body.endpoint || '').trim();
      if (ep) d.endpoint = (ep.startsWith('/') ? ep : '/' + ep).slice(0, 200);
      saveDbNow();
      return sendJson(res, 200, { ok: true, deploy: deployStatus(), message: 'Deploy salvo ✓' });
    }
    if (method === 'POST' && route === '/api/deploy/test') {
      if (!requireSystemConfig()) return;
      await readBody(req);
      const r = await testDeploy();
      return sendJson(res, 200, { ok: r.ok, mensagem: r.mensagem, deploy: deployStatus() });
    }
    if (method === 'POST' && route === '/api/deploy/teste-publicar') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = getProject(body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireEdit(proj)) return;
      const r = await publishDeployTeste(proj, String(body.nome || ''));
      if (!r.ok) return sendJson(res, 200, { ok: false, message: r.erro, nomeEmUso: !!r.nomeEmUso, nomeInvalido: !!r.nomeInvalido, fallback: r.fallback || null, deploy: deployStatus() });
      return sendJson(res, 200, { ok: true, message: r.message, deploy: r.deploy, abrirSite: r.abrirSite, abrirDeploy: r.abrirDeploy, project: publicProject(proj) });
    }
    if (method === 'POST' && route === '/api/deploy/publish') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = getProject(body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireEdit(proj)) return;
      const r = await publishDeploy(proj, String(body.nome || ''), resolveDeployToken(user));
      if (!r.ok) return sendJson(res, 200, { ok: false, message: r.erro, fallback: r.fallback, deploy: deployStatus() });
      return sendJson(res, 200, { ok: true, message: r.message, deploy: r.deploy, abrirSite: r.abrirSite, abrirDeploy: r.abrirDeploy, project: publicProject(proj) });
    }

    // 💡 Melhorias do PrismaStudio
    if (method === 'GET' && route === '/api/melhorias') {
      if (!((user && user.papel === 'master')) && !museTokenOk(req)) return sendJson(res, authed ? 403 : 401, { ok: false, message: authed ? MSG_SO_MASTER : 'Entra no painel para continuar.' });
      return sendJson(res, 200, { ok: true, melhorias: listMelhorias(), versao: VERSION });
    }
    if (method === 'POST' && route === '/api/melhorias/foto') {
      if (!requireMaster()) return;
      const body = await readBody(req, 8 * 1024 * 1024);
      const r = saveMelhoriaFoto(body.base64 || body.foto || '', body.tipo || body.mime || '');
      if (!r.ok) return sendJson(res, 400, { ok: false, message: r.erro });
      return sendJson(res, 201, { ok: true, fotoId: r.fotoId, message: 'Foto guardada ✓' });
    }
    if (method === 'POST' && route === '/api/melhorias') {
      if (!requireMaster()) return;
      const body = await readBody(req);
      const texto = String(body.texto || '').trim();
      const fotoId = String(body.fotoId || '').trim();
      if (!texto && !fotoId) return sendJson(res, 400, { ok: false, message: 'Escreve a melhoria ou anexa uma foto.' });
      if (fotoId && !findMelhoriaFoto(fotoId)) return sendJson(res, 400, { ok: false, message: 'Essa foto não foi encontrada. Anexa de novo.' });
      const m = createMelhoria(texto || '(foto da melhoria)', fotoId);
      return sendJson(res, 201, { ok: true, melhoria: publicMelhoria(m, melhoriaQueueInfo()), message: 'Melhoria na fila 💡' });
    }
    const melFotoMatch = route.match(/^\/api\/melhorias\/foto\/([a-zA-Z0-9]+)$/);
    if (method === 'GET' && melFotoMatch) {
      if (!((user && user.papel === 'master')) && !museTokenOk(req)) return sendJson(res, authed ? 403 : 401, { ok: false, message: authed ? MSG_SO_MASTER : 'Entra no painel para ver a foto.' });
      const found = findMelhoriaFoto(melFotoMatch[1]);
      if (!found) return sendJson(res, 404, { ok: false, message: 'Foto não encontrada.' });
      const buf = fs.readFileSync(found.file);
      res.writeHead(200, { 'Content-Type': found.mime, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600' });
      return res.end(buf);
    }
    const melMatch = route.match(/^\/api\/melhorias\/([a-zA-Z0-9]+)$/);
    if (method === 'GET' && melMatch) {
      if (!((user && user.papel === 'master')) && !museTokenOk(req)) return sendJson(res, authed ? 403 : 401, { ok: false, message: authed ? MSG_SO_MASTER : 'Entra no painel para continuar.' });
      const m = db.melhorias.find(x => x.id === melMatch[1]);
      if (!m) return sendJson(res, 404, { ok: false, message: 'Melhoria não encontrada.' });
      return sendJson(res, 200, { ok: true, melhoria: publicMelhoria(m, melhoriaQueueInfo()) });
    }
    if (method === 'POST' && route === '/api/melhorias/status') {
      if (!requireToken()) return;
      const body = await readBody(req);
      const m = db.melhorias.find(x => x.id === String(body.id || ''));
      if (!m) return sendJson(res, 404, { ok: false, message: 'Melhoria não encontrada.' });
      const status = String(body.status || '');
      if (!['pendente', 'em_construcao', 'publicada', 'erro'].includes(status)) return sendJson(res, 400, { ok: false, message: 'Status inválido. Usa pendente, em_construcao, publicada ou erro.' });
      if (status === 'em_construcao') {
        const outra = db.melhorias.find(x => x.status === 'em_construcao' && x.id !== m.id);
        if (outra) return sendJson(res, 409, { ok: false, message: 'Já tem uma melhoria em construção. Termina ela antes de começar outra — um pedido por vez.' });
      }
      if (status === 'publicada' && !String(body.versao || '').trim()) return sendJson(res, 400, { ok: false, message: 'Para marcar publicada, informa a versão (ex.: 1.0.7).' });
      setMelhoriaStatus(m, status, body.versao, body.resposta);
      return sendJson(res, 200, { ok: true, melhoria: publicMelhoria(m, melhoriaQueueInfo()) });
    }

    // projetos
    if (method === 'GET' && route === '/api/projects') {
      if (!requireAuth()) return;
      ensureSeed();
      return sendJson(res, 200, { ok: true, projects: db.projects.filter(pr => canViewProject(effUser, pr)).map(publicProject), conexao: conexaoState(), user: publicUser(user), versao: VERSION });
    }
    if (method === 'POST' && route === '/api/projects') {
      if (!requireAuth()) return;
      if (user.papel === 'visualizador') return sendJson(res, 403, { ok: false, message: MSG_VISUALIZADOR });
      const body = await readBody(req);
      const proj = createProject(String(body.nome || 'Novo Projeto'), ['landing', 'loja', 'portfolio', 'branco'].includes(body.template) ? body.template : 'landing', null, user.id);
      return sendJson(res, 201, { ok: true, project: publicProject(proj) });
    }
    const projMatch = route.match(/^\/api\/projects\/(\d+)$/);
    if (method === 'GET' && projMatch) {
      if (!requireAuth()) return;
      const proj = getProject(projMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireView(proj)) return;
      return sendJson(res, 200, { ok: true, project: publicProject(proj), files: projectFiles(proj.id).map(f => ({ id: f.id, path: f.path, content: f.content })), messages: db.messages.filter(m => m.projectId === proj.id).slice(-60), pedidos: listPedidos(proj.id).slice(0, 30) });
    }
    if (method === 'DELETE' && projMatch) {
      if (!requireAuth()) return;
      const proj = getProject(projMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (user.papel !== 'master' && proj.ownerId !== user.id) return sendJson(res, 403, { ok: false, message: 'Só quem criou o projeto (ou a master) pode excluir.' });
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
      if (!requireEdit(proj)) return;
      const body = await readBody(req);
      proj.githubUser = String(body.user || '').trim().slice(0, 80);
      proj.githubRepo = slugify(String(body.repo || proj.slug));
      proj.githubBranch = String(body.branch || 'main').trim().slice(0, 60) || 'main';
      saveDb();
      return sendJson(res, 200, { ok: true, project: publicProject(proj), message: 'GitHub do projeto salvo ✓' });
    }
    const shareMatch = route.match(/^\/api\/projects\/(\d+)\/share$/);
    if (shareMatch && (method === 'POST' || method === 'DELETE')) {
      if (!requireAuth()) return;
      const proj = getProject(shareMatch[1]);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (user.papel !== 'master' && proj.ownerId !== user.id) return sendJson(res, 403, { ok: false, message: 'Só quem criou o projeto (ou a master) pode compartilhar.' });
      const body = await readBody(req);
      const target = db.users.find(u => u.id === Number(body.userId));
      if (!target) return sendJson(res, 404, { ok: false, message: 'Usuário não encontrado.' });
      if (!Array.isArray(proj.compartilhadoCom)) proj.compartilhadoCom = [];
      if (method === 'DELETE') {
        proj.compartilhadoCom = proj.compartilhadoCom.filter(c => c.userId !== target.id);
        saveDb();
        return sendJson(res, 200, { ok: true, project: publicProject(proj), message: 'Compartilhamento removido.' });
      }
      const nivel = body.nivel === 'editar' ? 'editar' : 'ver';
      const existente = proj.compartilhadoCom.find(c => c.userId === target.id);
      if (existente) existente.nivel = nivel; else proj.compartilhadoCom.push({ userId: target.id, nivel });
      saveDb();
      notify(target.id, 'compartilhado', 'Projeto compartilhado com você', '"' + proj.name + '" foi compartilhado com você (' + (nivel === 'editar' ? 'pode editar' : 'só ver') + ').', '');
      addAccessLog('compartilhou', user.login, 'Compartilhou ' + proj.name + ' com ' + target.login + ' (' + nivel + ')');
      return sendJson(res, 200, { ok: true, project: publicProject(proj), message: 'Projeto compartilhado com ' + target.nome + ' ✓' });
    }

    // arquivos
    if (method === 'POST' && route === '/api/files/save') {
      if (!requireAuth()) return;
      const body = await readBody(req, 2097152);
      const projSave = getProject(body.projectId);
      if (!projSave) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireEdit(projSave)) return;
      const p = safeRelPath(body.path);
      if (!p) return sendJson(res, 400, { ok: false, message: 'Caminho de arquivo inválido.' });
      const f = saveFile(body.projectId, p, body.content || '');
      if (!f) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      return sendJson(res, 200, { ok: true, file: { id: f.id, path: f.path }, version: getProject(body.projectId).version });
    }
    if (method === 'POST' && route === '/api/files/create') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const projCreate = getProject(body.projectId);
      if (!projCreate) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireEdit(projCreate)) return;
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
      if (proj && !requireEdit(proj)) return;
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
      if (!requireEdit(proj)) return;
      const texto = String(body.texto || '').trim();
      if (!texto) return sendJson(res, 400, { ok: false, message: 'Escreve o pedido antes de enviar.' });
      const ped = createPedido(proj.id, texto, body.tipo === 'github' ? 'github' : 'pedido', user);
      const q = queueInfo();
      return sendJson(res, 201, { ok: true, pedido: publicPedido(ped, q), version: proj.version });
    }
    if (method === 'GET' && route === '/api/pedidos') {
      const viaToken = museTokenOk(req);
      if (!authed && !viaToken) return sendJson(res, 401, { ok: false, message: 'Código de conexão inválido.' });
      const pid = url.searchParams.get('projectId');
      let lista = listPedidos(pid ? Number(pid) : null);
      if (!viaToken) lista = lista.filter(ped => { const pr = getProject(ped.projectId); return pr && canViewProject(effUser, pr); });
      return sendJson(res, 200, { ok: true, versao: VERSION, pedidos: lista });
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
      const eraPronto = ped.status === 'pronto';
      ped.status = status;
      if (body.versao) ped.versao = String(body.versao).slice(0, 20);
      if (body.resposta) { ped.resposta = String(body.resposta).slice(0, 3000); addMessage(ped.projectId, 'ai', ped.resposta, ped.codigo || ''); }
      if (status === 'pronto' && !eraPronto) completePedidoUsage(ped);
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
        if (ped) { const eraPronto = ped.status === 'pronto'; ped.status = 'pronto'; ped.resposta = resposta; if (body.codigo) ped.codigo = String(body.codigo).slice(0, 3000); if (!eraPronto) completePedidoUsage(ped); }
      }
      addMessage(proj.id, 'ai', resposta, body.codigo || '');
      saveDb();
      return sendJson(res, 200, { ok: true, salvos, version: proj.version, pedido: ped ? publicPedido(ped, queueInfo()) : null });
    }
    if (method === 'GET' && route === '/api/updates') {
      if (!requireAuth()) return;
      const proj = getProject(url.searchParams.get('projectId'));
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireView(proj)) return;
      const since = String(url.searchParams.get('sinceMsg') || '');
      let msgs = db.messages.filter(m => m.projectId === proj.id);
      if (since) { const idx = msgs.findIndex(m => m.id === since); if (idx >= 0) msgs = msgs.slice(idx + 1); }
      const mineN = db.notifications.filter(n => n.userId === user.id);
      return sendJson(res, 200, { ok: true, version: proj.version, pedidos: listPedidos(proj.id).slice(0, 30), messages: msgs.slice(-20), conexao: conexaoState(), melhorias: user.papel === 'master' ? listMelhorias() : [], notificacoes: { naoLidas: mineN.filter(n => !n.lida).length, recentes: mineN.slice(-5).reverse() } });
    }

    // importar site
    if (method === 'POST' && route === '/api/import') {
      if (!requireAuth()) return;
      if (user.papel === 'visualizador') return sendJson(res, 403, { ok: false, message: MSG_VISUALIZADOR });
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
      ], user.id);
      return sendJson(res, 201, { ok: true, project: publicProject(proj), message: 'Site importado ✓' });
    }

    // GitHub
    if (method === 'GET' && route === '/api/github/zip') {
      if (!requireAuth()) return;
      const proj = getProject(url.searchParams.get('projectId'));
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireView(proj)) return;
      const zip = buildZip(projectFiles(proj.id).map(f => ({ path: f.path, content: f.content })));
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="' + proj.slug + '.zip"', 'Content-Length': zip.length });
      return res.end(zip);
    }
    if (method === 'POST' && route === '/api/github/publish') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = getProject(body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireEdit(proj)) return;
      const ghToken = resolveGithubToken(user);
      if (!ghToken) return sendJson(res, 400, { ok: false, message: 'Conecta seu GitHub em ⚙ ou pede para a administradora habilitar a chave do GitHub do sistema.' });
      const r = await publishGithub(proj, ghToken);
      if (!r.ok) { log('erro', 'GitHub: ' + r.erro); return sendJson(res, 400, { ok: false, message: r.erro }); }
      addMessage(proj.id, 'ai', 'Publiquei no GitHub ✓ ' + r.repoUrl + ' (' + r.arquivos + ' arquivos).', '');
      notifyProjectOwner(proj, 'site-publicado', 'Site publicado no GitHub', proj.name + ' está no GitHub: ' + r.repoUrl, r.repoUrl);
      return sendJson(res, 200, { ok: true, repoUrl: r.repoUrl, arquivos: r.arquivos, message: 'Publicado no GitHub ✓' });
    }
    if (method === 'POST' && route === '/api/github/pedido') {
      if (!requireAuth()) return;
      const body = await readBody(req);
      const proj = getProject(body.projectId);
      if (!proj) return sendJson(res, 404, { ok: false, message: 'Projeto não encontrado.' });
      if (!requireEdit(proj)) return;
      const ped = createPedido(proj.id, 'Publicar o projeto "' + proj.name + '" no GitHub' + (proj.githubRepo ? ' (repositório ' + (proj.githubUser ? proj.githubUser + '/' : '') + proj.githubRepo + ', branch ' + (proj.githubBranch || 'main') + ')' : '') + ' e devolver o link.', 'github', user);
      return sendJson(res, 201, { ok: true, pedido: publicPedido(ped, queueInfo()), message: 'Pedido de publicação na fila para a Muse ✓' });
    }
    if (method === 'POST' && route === '/api/settings/github-token') {
      if (!requireSystemConfig()) return;
      const body = await readBody(req);
      const tok = String(body.token || '').trim();
      if (!tok) return sendJson(res, 400, { ok: false, message: 'Cola o token (campo vazio não apaga o token salvo).' });
      const teste = await testGithubToken(tok.slice(0, 300));
      if (!teste.ok) return sendJson(res, 400, { ok: false, message: teste.erro });
      storeGithubAuth(tok.slice(0, 300), teste.login, teste.avatar, 'token');
      return sendJson(res, 200, { ok: true, mascarado: maskKey(tok), message: 'Conectado como @' + teste.login + ' ✓' });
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
      if (!requireSystemConfig()) return;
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
      if (!requireSystemConfig()) return;
      const body = await readBody(req);
      db.connections = db.connections.filter(c => c.id !== Number(body.id));
      saveDb();
      return sendJson(res, 200, { ok: true, message: 'Conexão excluída.' });
    }
    if (method === 'POST' && route === '/api/conexoes/test') {
      if (!requireSystemConfig()) return;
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
      if (!requireSystemConfig()) return;
      await readBody(req);
      const r = await applyUpdate();
      return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, message: r.message, nova: r.nova } : { ok: false, message: r.erro });
    }
    if (method === 'POST' && route === '/api/update/auto') {
      if (!requireSystemConfig()) return;
      const body = await readBody(req);
      db.settings.autoUpdate = !!body.enabled; saveDb();
      return sendJson(res, 200, { ok: true, autoUpdate: db.settings.autoUpdate });
    }
    if (method === 'GET' && route === '/api/logs') {
      if (!requireMaster()) return;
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
ensureUsers();
if (db.settings.pendingUpdateNotice && db.settings.pendingUpdateNotice === VERSION) {
  for (const u of db.users) notify(u.id, 'atualizacao', 'PrismaStudio atualizado para v' + VERSION, 'O sistema foi atualizado. Novidades já estão no seu painel.', '');
  db.settings.pendingUpdateNotice = '';
  saveDbNow();
}
server.on('error', (e) => { console.error('[prisma] erro no servidor HTTP: ' + e.message); process.exit(1); });
server.listen(PORT, () => {
  console.log('[prisma] PrismaStudio Server v' + VERSION + ' na porta ' + PORT + (BASE_PATH_ENV ? ' (base ' + BASE_PATH_ENV + ')' : ''));
  if (db.settings.autoUpdate) {
    setTimeout(async () => { const r = await checkUpdate(); if (r.ok && r.disponivel) { console.log('[prisma] auto-update: aplicando v' + r.nova); await applyUpdate(); } }, 8000);
  }
});
process.on('SIGTERM', () => { saveDbNow(); process.exit(0); });
process.on('SIGINT', () => { saveDbNow(); process.exit(0); });

module.exports = { buildZip, unzipEntries, crc32, cmpSemver, safeRelPath, isPrivateIp, slugify, normTxt };
