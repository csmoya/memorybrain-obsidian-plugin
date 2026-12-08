'use strict';
// MemoryBrain para Obsidian. Generado por scripts/build.mjs desde src/: no editar a mano.

// Lógica del plugin sin Obsidian: el login OAuth con PKCE y la bajada de MemoryBrain/ al vault.
// scripts/build.mjs la mete en main.js; los tests la importan tal cual. No usa Node: solo fetch-like y crypto.subtle,
// así funciona igual en el escritorio y en el móvil.
//
// Dos dependencias que pone quien llama:
//   http({ url, method, headers, body })  → { status, data }   (requestUrl en Obsidian; el worker en los tests)
//   fs.read(path) → string | null · fs.write(path, text) · fs.rename(from, to) · fs.remove(path)
//
// Versión 0.1: solo lectura. El servidor manda, salvo en una cosa: un fichero que el usuario ha editado en el vault
// no se pisa nunca. Se deja como está y se avisa; la ida y vuelta de esas ediciones llega en la 0.2.

const REDIRECT = 'obsidian://memorybrain-auth';
const CLIENT_NAME = 'MemoryBrain para Obsidian';
const MAX_PULL = 200;

// ── Utilidades ────────────────────────────────────────────────────────────────────────────────────────────────
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomB64 = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

// La misma huella que el servidor (src/sync.js de la app): 16 hex de sha-256 del Markdown.
async function sha16(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const form = (o) => Object.entries(o).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

// ── Login ─────────────────────────────────────────────────────────────────────────────────────────────────────
// 1. registerClient una vez por servidor (registro dinámico, cliente público).
// 2. startLogin: verifier y state que se guardan, y la URL que se abre en el navegador.
// 3. El navegador vuelve a obsidian://memorybrain-auth?code=…&state=…; finishLogin cambia el código por tokens.
async function registerClient(http, server) {
  const r = await http({ url: `${trimSlash(server)}/oauth/register`, method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: CLIENT_NAME, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  if (r.status !== 201 && r.status !== 200) throw new Error(`register ${r.status}`);
  if (!r.data?.client_id) throw new Error('register: no client_id');
  return r.data.client_id;
}

async function startLogin(server, clientId) {
  const verifier = randomB64(32);
  const state = randomB64(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const q = form({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, scope: 'mcp offline_access', state,
    code_challenge: challenge, code_challenge_method: 'S256', resource: `${trimSlash(server)}/mcp` });
  return { verifier, state, url: `${trimSlash(server)}/authorize?${q}` };
}

const tokensFrom = (data, now = Date.now()) => ({
  access: data.access_token, refresh: data.refresh_token || null,
  expires: data.expires_in ? now + Number(data.expires_in) * 1000 : null,
});

async function finishLogin(http, server, { clientId, pending, params }) {
  if (params.error) throw new Error(`login: ${params.error}`);
  if (!pending || params.state !== pending.state) throw new Error('login: state does not match');
  if (!params.code) throw new Error('login: no code');
  const r = await http({ url: `${trimSlash(server)}/oauth/token`, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'authorization_code', code: params.code, redirect_uri: REDIRECT, client_id: clientId,
      code_verifier: pending.verifier, resource: `${trimSlash(server)}/mcp` }) });
  if (r.status !== 200 || !r.data?.access_token) throw new Error(`token ${r.status}`);
  return tokensFrom(r.data);
}

async function refreshTokens(http, server, { clientId, refresh }) {
  if (!refresh) return null;
  const r = await http({ url: `${trimSlash(server)}/oauth/token`, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId, resource: `${trimSlash(server)}/mcp` }) });
  if (r.status !== 200 || !r.data?.access_token) return null;
  return { ...tokensFrom(r.data), refresh: r.data.refresh_token || refresh };
}

// Una llamada con el token; si caduca, se renueva una vez. auth = { clientId, tokens }, y onTokens guarda los nuevos.
async function authed(http, server, auth, req, onTokens) {
  const call = () => http({ ...req, headers: { ...(req.headers || {}), authorization: `Bearer ${auth.tokens.access}` } });
  let r = await call();
  if (r.status === 401) {
    const t = await refreshTokens(http, server, { clientId: auth.clientId, refresh: auth.tokens.refresh });
    if (!t) { const e = new Error('unauthorized'); e.code = 'unauthorized'; throw e; }
    auth.tokens = t;
    await onTokens?.(t);
    r = await call();
  }
  if (r.status === 401) { const e = new Error('unauthorized'); e.code = 'unauthorized'; throw e; }
  if (r.status !== 200) throw new Error(`sync ${r.status}`);
  return r.data;
}

// ── Bajada ────────────────────────────────────────────────────────────────────────────────────────────────────
// state = { rev, files: { 'note:n7': { h, path }, 'source:s2': …, 'project:p1': … } }: lo último que se bajó.
// Un fichero está «editado en local» si su huella ya no es la que se bajó. Esos no se tocan: ni se pisan, ni se
// mueven, ni se borran. Mientras quede alguno sin bajar, la revisión no avanza, para volver a intentarlo.
const KINDS = [['notes', 'note'], ['sources', 'source'], ['projects', 'project']];
const keyOf = (kind, id) => `${kind}:${id}`;

async function localState(fs, path, known) {
  const text = await fs.read(path);
  if (text === null || text === undefined) return { exists: false };
  const h = await sha16(text);
  return { exists: true, text, h, edited: known ? h !== known.h : true };
}

async function syncOnce({ http, server, auth, onTokens, fs, state = {} }) {
  const prev = { rev: state.rev || null, files: { ...(state.files || {}) } };
  const call = (req) => authed(http, server, auth, req, onTokens);
  const base = trimSlash(server);
  const idx = await call({ url: `${base}/mcp/sync${prev.rev ? `?rev=${encodeURIComponent(prev.rev)}` : ''}`, method: 'GET' });
  const report = { written: [], renamed: [], removed: [], kept: [], same: false };
  if (idx.same) return { state: prev, report: { ...report, same: true } };

  const files = { ...prev.files };
  const remote = new Map();
  for (const [list, kind] of KINDS) for (const e of idx[list] || []) remote.set(keyOf(kind, e.id), { ...e, kind, list });

  // Lo que ya no está en el servidor: se borra si no se ha tocado.
  for (const [key, known] of Object.entries(prev.files)) {
    if (remote.has(key)) continue;
    const loc = await localState(fs, known.path, known);
    if (!loc.exists) { delete files[key]; continue; }
    if (loc.edited) { report.kept.push({ path: known.path, why: 'edited-removed' }); delete files[key]; continue; }
    await fs.remove(known.path);
    report.removed.push(known.path);
    delete files[key];
  }

  // Lo que hay que bajar: nuevo, con otra huella, en otra ruta o que falta en el vault.
  const want = { notes: [], sources: [], projects: [] };
  for (const [key, e] of remote) {
    const known = prev.files[key];
    if (known && known.h === e.h && known.path === e.path && (await fs.read(e.path)) !== null) continue;
    want[e.list].push(e.id);
  }
  const pulled = [];
  for (const [list, kind] of KINDS) {
    for (let i = 0; i < want[list].length; i += MAX_PULL) {
      const ids = want[list].slice(i, i + MAX_PULL);
      const body = list === 'notes' ? { ids } : { ids: [], [list]: ids };
      const r = await call({ url: `${base}/mcp/sync/pull`, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      for (const item of r[list] || []) pulled.push({ ...item, kind });
    }
  }

  let blocked = false;
  for (const item of pulled) {
    const key = keyOf(item.kind, item.id);
    const known = prev.files[key];
    // Cambió de ruta (título nuevo): se mueve el fichero viejo si no se ha tocado; así no queda un duplicado.
    if (known && known.path !== item.path) {
      const old = await localState(fs, known.path, known);
      if (old.exists && old.edited) { report.kept.push({ path: known.path, why: 'edited-renamed' }); blocked = true; continue; }
      if (old.exists && (await fs.read(item.path)) === null) { await fs.rename(known.path, item.path); report.renamed.push({ from: known.path, to: item.path }); }
      else if (old.exists) { await fs.remove(known.path); report.removed.push(known.path); }
    }
    const here = await localState(fs, item.path, known && known.path === item.path ? known : (known ? { h: known.h } : null));
    if (here.exists && here.h !== item.h) {
      // Un fichero que no bajó el plugin, o que el usuario ha editado: no se pisa.
      if (!known || here.edited) { report.kept.push({ path: item.path, why: known ? 'edited' : 'not-ours' }); blocked = true; continue; }
    }
    if (!here.exists || here.text !== item.md) { await fs.write(item.path, item.md); report.written.push(item.path); }
    files[key] = { h: item.h, path: item.path };
  }
  return { state: { rev: blocked ? prev.rev : idx.rev, files }, report };
}

// La parte que habla con Obsidian. scripts/build.mjs pone delante src/core.js y lo deja todo en main.js.
// Sin APIs de Node (isDesktopOnly: false): requestUrl, Vault y FileManager, como piden las normas de Obsidian.
const { Plugin, PluginSettingTab, Setting, Notice, requestUrl, TFile, normalizePath, moment } = require('obsidian');

const DEFAULTS = { server: 'https://app.memorybrain.ai', intervalMin: 10 };

const T = {
  es: {
    connect: 'Conectar con MemoryBrain', connected: 'Conectado', disconnected: 'Sin conectar', disconnect: 'Desconectar',
    server: 'Servidor', serverDesc: 'Déjalo como está salvo que uses otro servidor de MemoryBrain.',
    interval: 'Sincronizar cada (minutos)', intervalDesc: '0 para solo a mano, con el comando «Sincronizar ahora».',
    account: 'Cuenta', accountDesc: 'Se abre el navegador para entrar con tu cuenta de MemoryBrain y vuelves aquí.',
    syncNow: 'Sincronizar ahora', openBrowser: 'Entra en el navegador y vuelve a Obsidian.',
    loginOk: 'MemoryBrain conectado. Bajando tu memoria…', loginFail: 'No se pudo conectar con MemoryBrain',
    needLogin: 'MemoryBrain: conecta tu cuenta en los ajustes del plugin.', expired: 'MemoryBrain: la sesión caducó. Vuelve a conectar en los ajustes.',
    same: 'MemoryBrain: sin cambios.', failed: 'MemoryBrain: no se pudo sincronizar',
    done: (r) => `MemoryBrain: ${r.written.length} actualizados, ${r.renamed.length} movidos, ${r.removed.length} borrados.`,
    kept: (n) => `${n} con cambios tuyos, sin tocar (en esta versión los cambios no vuelven al servidor).`,
    readOnly: 'Versión de solo lectura: la carpeta MemoryBrain/ se rellena desde tu memoria. Lo que edites ahí no se pisa, pero todavía no vuelve al servidor.',
  },
  en: {
    connect: 'Connect to MemoryBrain', connected: 'Connected', disconnected: 'Not connected', disconnect: 'Disconnect',
    server: 'Server', serverDesc: 'Leave it as is unless you use another MemoryBrain server.',
    interval: 'Sync every (minutes)', intervalDesc: '0 to sync only by hand, with the “Sync now” command.',
    account: 'Account', accountDesc: 'Your browser opens to sign in to MemoryBrain, then you come back here.',
    syncNow: 'Sync now', openBrowser: 'Sign in in your browser and come back to Obsidian.',
    loginOk: 'MemoryBrain connected. Downloading your memory…', loginFail: 'Could not connect to MemoryBrain',
    needLogin: 'MemoryBrain: connect your account in the plugin settings.', expired: 'MemoryBrain: your session expired. Connect again in the settings.',
    same: 'MemoryBrain: no changes.', failed: 'MemoryBrain: sync failed',
    done: (r) => `MemoryBrain: ${r.written.length} updated, ${r.renamed.length} moved, ${r.removed.length} deleted.`,
    kept: (n) => `${n} with your edits, left untouched (edits do not go back to the server in this version).`,
    readOnly: 'Read-only version: the MemoryBrain/ folder is filled from your memory. Your edits there are never overwritten, but they do not go back to the server yet.',
  },
};
const t = () => T[String(moment?.locale?.() || 'en').startsWith('es') ? 'es' : 'en'];

// requestUrl no pasa por CORS y funciona en el móvil. Con throw: false, un 401 llega como respuesta y no como error.
async function http({ url, method = 'GET', headers = {}, body }) {
  const r = await requestUrl({ url, method, headers, body, throw: false });
  let data = null;
  try { data = r.text ? JSON.parse(r.text) : null; } catch { data = null; }
  return { status: r.status, data };
}

class MemoryBrainPlugin extends Plugin {
  async onload() {
    this.data = Object.assign({ settings: { ...DEFAULTS }, auth: null, pending: null, sync: { rev: null, files: {} } }, await this.loadData());
    this.data.settings = { ...DEFAULTS, ...this.data.settings };
    this.running = false;
    this.addSettingTab(new MemoryBrainSettings(this.app, this));
    this.addCommand({ id: 'sync-now', name: t().syncNow, callback: () => this.sync({ manual: true }) });
    this.registerObsidianProtocolHandler('memorybrain-auth', (params) => this.completeLogin(params));
    this.app.workspace.onLayoutReady(() => { if (this.data.auth) this.sync({ manual: false }); });
    this.schedule();
  }

  async save() { await this.saveData(this.data); }

  schedule() {
    if (this.timer) window.clearInterval(this.timer);
    this.timer = null;
    const min = Number(this.data.settings.intervalMin) || 0;
    if (min > 0) this.timer = this.registerInterval(window.setInterval(() => { if (this.data.auth) this.sync({ manual: false }); }, min * 60000));
  }

  async login() {
    try {
      const server = this.data.settings.server;
      if (!this.data.auth?.clientId || this.data.auth.server !== server) {
        this.data.auth = { server, clientId: await registerClient(http, server), tokens: null };
      }
      const { verifier, state, url } = await startLogin(server, this.data.auth.clientId);
      this.data.pending = { verifier, state };
      await this.save();
      new Notice(t().openBrowser);
      window.open(url);
    } catch (e) {
      new Notice(`${t().loginFail}: ${e.message}`);
    }
  }

  async completeLogin(params) {
    try {
      const a = this.data.auth;
      if (!a?.clientId) throw new Error('no client');
      a.tokens = await finishLogin(http, this.data.settings.server, { clientId: a.clientId, pending: this.data.pending, params });
      this.data.pending = null;
      await this.save();
      new Notice(t().loginOk);
      this.settingsTab?.display();
      await this.sync({ manual: true });
    } catch (e) {
      new Notice(`${t().loginFail}: ${e.message}`);
    }
  }

  async logout() {
    this.data.auth = null;
    this.data.pending = null;
    await this.save();
  }

  // Ficheros del vault, solo dentro de MemoryBrain/ (las rutas que da el servidor ya empiezan así; se comprueba).
  fs() {
    const vault = this.app.vault;
    const inside = (p) => { const n = normalizePath(p); if (!n.startsWith('MemoryBrain/')) throw new Error(`fuera de MemoryBrain/: ${p}`); return n; };
    const file = (p) => { const f = vault.getAbstractFileByPath(inside(p)); return f instanceof TFile ? f : null; };
    const ensureDir = async (p) => {
      const parts = inside(p).split('/').slice(0, -1);
      for (let i = 1; i <= parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (!vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
      }
    };
    return {
      read: async (p) => { const f = file(p); return f ? vault.read(f) : null; },
      write: async (p, text) => {
        const f = file(p);
        if (f) await vault.process(f, () => text);
        else { await ensureDir(p); await vault.create(inside(p), text); }
      },
      rename: async (from, to) => { const f = file(from); if (!f) return; await ensureDir(to); await this.app.fileManager.renameFile(f, inside(to)); },
      remove: async (p) => { const f = file(p); if (f) await this.app.fileManager.trashFile(f); },
    };
  }

  async sync({ manual }) {
    if (this.running) return;
    if (!this.data.auth?.tokens) { if (manual) new Notice(t().needLogin); return; }
    this.running = true;
    try {
      const { state, report } = await syncOnce({
        http, server: this.data.settings.server, auth: this.data.auth, fs: this.fs(), state: this.data.sync,
        onTokens: async () => { await this.save(); },
      });
      this.data.sync = state;
      this.data.lastSync = new Date().toISOString();
      await this.save();
      const changed = report.written.length + report.renamed.length + report.removed.length;
      if (report.same || !changed) { if (manual) new Notice(t().same); }
      else new Notice(t().done(report));
      if (report.kept.length && (manual || changed)) new Notice(t().kept(report.kept.length));
    } catch (e) {
      if (e.code === 'unauthorized') { this.data.auth.tokens = null; await this.save(); new Notice(t().expired); }
      else if (manual) new Notice(`${t().failed}: ${e.message}`);
    } finally {
      this.running = false;
    }
  }
}

class MemoryBrainSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; plugin.settingsTab = this; }
  display() {
    const { containerEl } = this;
    const s = this.plugin.data.settings;
    containerEl.empty();
    containerEl.createEl('p', { text: t().readOnly });
    const on = Boolean(this.plugin.data.auth?.tokens);
    new Setting(containerEl).setName(t().account).setDesc(on ? t().connected : `${t().disconnected}. ${t().accountDesc}`)
      .addButton((b) => (on
        ? b.setButtonText(t().disconnect).onClick(async () => { await this.plugin.logout(); this.display(); })
        : b.setButtonText(t().connect).setCta().onClick(() => this.plugin.login())));
    if (on) new Setting(containerEl).setName(t().syncNow).addButton((b) => b.setButtonText(t().syncNow).onClick(() => this.plugin.sync({ manual: true })));
    new Setting(containerEl).setName(t().interval).setDesc(t().intervalDesc).addText((x) => x.setValue(String(s.intervalMin)).onChange(async (v) => {
      s.intervalMin = Math.max(0, Math.min(1440, Number(v) || 0)); await this.plugin.save(); this.plugin.schedule();
    }));
    new Setting(containerEl).setName(t().server).setDesc(t().serverDesc).addText((x) => x.setValue(s.server).onChange(async (v) => {
      s.server = v.trim().replace(/\/+$/, '') || DEFAULTS.server; await this.plugin.save();
    }));
  }
}

module.exports = MemoryBrainPlugin;
