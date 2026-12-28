'use strict';
// Memory Brain para Obsidian. Generado por scripts/build.mjs desde src/: no editar a mano.

// Lógica del plugin sin Obsidian: el login OAuth con PKCE y la bajada de MemoryBrain/ al vault.
// scripts/build.mjs la mete en main.js; los tests la importan tal cual. No usa Node: solo fetch-like y crypto.subtle,
// así funciona igual en el escritorio y en el móvil.
//
// Dos dependencias que pone quien llama:
//   http({ url, method, headers, body })  → { status, data }   (requestUrl en Obsidian; el worker en los tests)
//   fs.read(path) → string | null · fs.write(path, text, expect) · fs.rename(from, to) · fs.remove(path)
//
// Versión 0.2: ida y vuelta. Cada pasada sube primero lo cambiado en el vault (notas editadas, renombradas, nuevas
// en MemoryBrain/Literature Notes/ y borradas; proyectos editados) y después baja lo cambiado en el servidor. Si una nota cambió
// en los dos sitios, gana el vault y la versión del servidor queda en MemoryBrain/Pending/. Las fuentes son de
// solo lectura: una fuente editada no se sube ni se pisa. Un fichero que no se pudo subir tampoco se pisa.
//
// fs.write con `expect` solo escribe si el fichero sigue siendo ese: lo que se teclea durante una pasada no se pisa.
// fs, además: fs.list(dir) → rutas .md bajo dir · fs.mkdir(dir), opcional: crea la carpeta si no existe.

const REDIRECT = 'obsidian://memorybrain-auth';
const CLIENT_NAME = 'Memory Brain (Obsidian)';
const MAX_PULL = 200;
const MAX_PUSH = 100;
const READ_ONLY = new Set(['source', 'term', 'mentor', 'context']);   // Dossiers/, Mentors/ y las decisiones, trampas y aprendizajes de Context/
// Dónde se crean notas nuevas: las carpetas de cada tipo y el Context/Tech/ de cada proyecto (no sus gotchas/).
const NOTE_DIRS = ['Literature Notes', 'Fleeting Notes', 'Permanent Notes', 'Research'];
// Las carpetas de los tres tipos de nota están siempre, aunque estén vacías.
const BASE_DIRS = ['Literature Notes', 'Fleeting Notes', 'Permanent Notes'];
const isNotePath = (path) => NOTE_DIRS.some((d) => path.startsWith(`${DIR}/${d}/`)) || new RegExp(`^${DIR}/Projects/[^/]+/Context/Tech/[^/]+\\.md$`).test(path);
const DIR = 'MemoryBrain';
// Enviar una nota del vault (28-dic): se copia el cuerpo a Fleeting Notes/ y sube como cualquier nota nueva. Sin su
// frontmatter: un id o un confirmed de otro sitio cambiarían qué nota es, y son datos que el usuario no ha pedido mandar.
const inFolder = (path) => path === DIR || path.startsWith(`${DIR}/`);
const bodyToSend = (md) => String(md).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/^---[ \t]*\n(?:[\s\S]*?\n)??---[ \t]*(\n|$)/, '').trim();
async function copyToSend(fs, path, md) {
  // Con el nombre que le pondrá el servidor (fileName de src/sync.js de la app): si no, la segunda vez no se reconoce.
  const same = (p) => p.split('/').pop().replace(/\.md$/i, '').normalize('NFC').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
  const title = same(path) || 'Sin título';
  const body = bodyToSend(md);
  if (body.split(/\s+/).filter(Boolean).length < 3) return { error: 'short' };
  // Con ese nombre ya hay una: ni se pisa (puede tener cambios) ni se duplica.
  const there = ((await fs.list(DIR)) || []).find((p) => isNotePath(p) && same(p).toLowerCase() === title.toLowerCase());
  if (there) return { error: 'exists', path: there };
  const to = `${DIR}/Fleeting Notes/${title}.md`;
  // Con unas propiedades propias delante, un «---» del texto no se toma por propiedades y no se pierde nada.
  await fs.write(to, `---\ntitle: ${JSON.stringify(title)}\n---\n\n${body}\n`);
  return { path: to };
}
// Si desaparecen de golpe muchas notas (otro dispositivo a medio sincronizar, una carpeta movida), no se borran en el
// servidor: se vuelven a bajar y se avisa. Borrar más de esto a la vez, o todas, se hace desde el chat.
const MASS_DELETE = 5;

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

// El token es usuario:permiso:secreto. La primera parte dice si quien entra es la misma cuenta que antes.
const accountOf = (tokens) => String(tokens?.access || '').split(':')[0] || null;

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

// ── Subida ────────────────────────────────────────────────────────────────────────────────────────────────────
// mb_id es el nombre desde la 0.3 (frontmatter como un vault de Open Brain); id, el de antes.
const idInFrontmatter = (text) => (String(text).match(/^---\r?\n[\s\S]*?^(?:mb_)?id:\s*["']?([A-Za-z0-9_-]+)["']?\s*$/m) || [])[1] || null;
const kindOfKey = (key) => key.split(':')[0];
const idOfKey = (key) => key.slice(key.indexOf(':') + 1);

// Qué ha cambiado en el vault desde la última pasada, contra las huellas guardadas. `remote` da el índice del servidor
// ('note:n7' → { h, path }) y solo se pide si algo parece cambiado: con el vault en dos dispositivos, un fichero que
// trajo Obsidian Sync o iCloud no es una edición ni una nota nueva, aunque aquí no conste. Sin esto se duplicaba.
async function localChanges(fs, files, remote) {
  const changes = [], missing = [];
  const inServer = async (key, h) => (await remote()).get(key)?.h === h;
  const known = new Set(Object.values(files).map((f) => f.path));
  for (const [key, k] of Object.entries(files)) {
    const kind = kindOfKey(key);
    if (READ_ONLY.has(kind)) continue;                     // solo lectura
    const text = await fs.read(k.path);
    if (text === null || text === undefined) { if (kind === 'note') missing.push(key); continue; }  // un proyecto que falta se vuelve a bajar
    const h = await sha16(text);
    if (h === k.h) continue;
    if (await inServer(key, h)) files[key] = { h, path: k.path };
    else changes.push({ key, kind, id: idOfKey(key), base: k.h, path: k.path, md: text });
  }
  for (const path of (await fs.list(DIR)) || []) {
    if (known.has(path) || !path.endsWith('.md') || !isNotePath(path)) continue;
    const text = await fs.read(path);
    if (text === null || !text.trim()) continue;
    const id = idInFrontmatter(text);
    const key = `note:${id}`;
    const at = id ? missing.indexOf(key) : -1;
    const there = id && (at >= 0 || !files[key]) ? (await remote()).get(key) : null;
    if (there?.path === path) {                             // la trajo otro dispositivo, o se reinstaló el plugin
      const h = await sha16(text);
      if (at >= 0) missing.splice(at, 1);
      files[key] = { h: there.h, path };
      // Distinta de la del servidor y sin saber cuál es más nueva: con esta base, la del servidor queda en Pending/.
      if (h !== there.h) changes.push({ key, kind: 'note', id, base: 'unknown', path, md: text });
    } else if (at >= 0) {                                   // la misma nota con otro nombre: renombrada
      missing.splice(at, 1);
      changes.push({ key, kind: 'note', id, base: files[key].h, path, md: text });
    } else changes.push({ key: null, kind: 'note', id: null, path, md: text });   // nueva (o copia de otra)
  }
  const notes = Object.keys(files).filter((k) => kindOfKey(k) === 'note').length;
  const held = missing.length > MASS_DELETE || (notes > 1 && missing.length === notes);
  if (!held) for (const key of missing) changes.push({ key, kind: 'note', id: idOfKey(key), base: files[key].h, deleted: true });
  return { changes, held: held ? missing.map((k) => files[k].path) : [] };
}

const wire = (c) => (c.kind === 'project' ? { kind: 'project', id: c.id, base: c.base, path: c.path, md: c.md }
  : c.deleted ? { id: c.id, base: c.base, deleted: true }
    : c.id ? { id: c.id, base: c.base, path: c.path, md: c.md } : { path: c.path, md: c.md });

async function freePath(fs, path) {
  if ((await fs.read(path)) === null) return path;
  for (let i = 2; i < 100; i++) { const p = path.replace(/\.md$/, ` ${i}.md`); if ((await fs.read(p)) === null) return p; }
  return path.replace(/\.md$/, ` ${Date.now()}.md`);
}

async function pushLocal({ call, base, fs, files, report }) {
  let idx = null;
  const remote = async () => {
    if (!idx) {
      const r = await call({ url: `${base}/mcp/sync`, method: 'GET' });
      idx = new Map([...(r.notes || []).map((e) => [`note:${e.id}`, e]), ...(r.projects || []).map((e) => [`project:${e.id}`, e])]);
    }
    return idx;
  };
  const { changes, held } = await localChanges(fs, files, remote);
  report.held = held;
  for (let i = 0; i < changes.length; i += MAX_PUSH) {
    const batch = changes.slice(i, i + MAX_PUSH);
    const r = await call({ url: `${base}/mcp/sync/push`, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes: batch.map(wire) }) });
    for (const res of r.results || []) {
      const c = batch[res.i];
      if (!c) continue;
      if (res.pending) { const p = await freePath(fs, res.pending.path); await fs.write(p, res.pending.md); report.pending.push(p); }
      if (res.status === 'error' || res.status === 'readonly') { report.errors.push({ path: c.path, error: res.error || res.status }); continue; }
      if (res.status === 'deleted' || (c.deleted && res.status === 'unchanged')) { const gone = files[c.key]?.path || c.key; delete files[c.key]; report.pushed.push({ path: gone, status: 'deleted' }); continue; }
      if (res.status === 'kept') continue;
      if (c.key && res.was) delete files[c.key];
      if (c.key && res.id && `${c.kind}:${res.id}` !== c.key) delete files[c.key];
      if (!res.path || !res.md) continue;
      // Lo que devuelve el servidor es la versión buena: misma ruta y misma huella que verá la próxima bajada.
      let at = c.path;
      if (res.path !== c.path && (await fs.read(res.path)) === null) { await fs.rename(c.path, res.path); at = res.path; report.renamed.push({ from: c.path, to: res.path }); }
      // Si se ha seguido escribiendo mientras subía, se deja: la próxima pasada lo ve como editado y lo sube.
      if (c.md !== res.md) await fs.write(at, res.md, c.md);
      files[`${c.kind}:${res.id}`] = { h: res.h, path: at };
      report.pushed.push({ path: at, status: res.status });
    }
  }
}

// ── Bajada ────────────────────────────────────────────────────────────────────────────────────────────────────
// state = { rev, files: { 'note:n7': { h, path }, 'source:s2': …, 'project:p1': … } }: lo último que se bajó.
// Un fichero está «editado en local» si su huella ya no es la que se bajó. Esos no se tocan: ni se pisan, ni se
// mueven, ni se borran. Mientras quede alguno sin bajar, la revisión no avanza, para volver a intentarlo.
const KINDS = [['notes', 'note'], ['sources', 'source'], ['projects', 'project'], ['context', 'context'], ['mentors', 'mentor']];
const keyOf = (kind, id) => `${kind}:${id}`;
// Los tipos que sabe bajar esta versión. Si la revisión guardada es de una versión que bajaba otros, no vale:
// el servidor diría «nada nuevo» y lo que antes no se bajaba (Context/, Mentors/) no llegaría nunca.
const KINDS_SIG = KINDS.map(([list]) => list).join(',');

async function localState(fs, path, known) {
  const text = await fs.read(path);
  if (text === null || text === undefined) return { exists: false };
  const h = await sha16(text);
  return { exists: true, text, h, edited: known ? h !== known.h : true };
}

async function syncOnce({ http, server, auth, onTokens, fs, state = {}, push = true }) {
  const prev = { rev: state.kinds === KINDS_SIG ? state.rev || null : null, files: { ...(state.files || {}) } };
  const call = (req) => authed(http, server, auth, req, onTokens);
  const base = trimSlash(server);
  const report = { written: [], renamed: [], removed: [], kept: [], pushed: [], pending: [], errors: [], held: [], same: false };
  if (push) {
    await pushLocal({ call, base, fs, files: prev.files, report });
    if (report.pushed.length) prev.rev = null;   // algo cambió en el servidor: índice completo
  }
  // Notas que desaparecieron de golpe y no se han borrado en el servidor: se olvidan para volver a bajarlas.
  for (const p of report.held) for (const [k, f] of Object.entries(prev.files)) if (f.path === p) delete prev.files[k];
  if (report.held.length) prev.rev = null;
  const idx = await call({ url: `${base}/mcp/sync${prev.rev ? `?rev=${encodeURIComponent(prev.rev)}` : ''}`, method: 'GET' });
  if (fs.mkdir) for (const d of BASE_DIRS) await fs.mkdir(`${DIR}/${d}`);
  if (idx.same) return { state: { ...prev, kinds: KINDS_SIG }, report: { ...report, same: !report.pushed.length } };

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
  const want = Object.fromEntries(KINDS.map(([list]) => [list, []]));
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
    if (!here.exists || here.text !== item.md) { await fs.write(item.path, item.md, here.text); report.written.push(item.path); }
    files[key] = { h: item.h, path: item.path };
  }
  return { state: { rev: blocked ? prev.rev : idx.rev, kinds: KINDS_SIG, files }, report };
}

// La parte que habla con Obsidian. scripts/build.mjs pone delante src/core.js y lo deja todo en main.js.
// Sin APIs de Node (isDesktopOnly: false): requestUrl, Vault y FileManager, como piden las normas de Obsidian.
const { Plugin, PluginSettingTab, Setting, Notice, requestUrl, TFile, normalizePath, moment } = require('obsidian');

const DEFAULTS = { server: 'https://app.memorybrain.ai', intervalMin: 10 };

const T = {
  es: {
    connect: 'Conectar con Memory Brain', connected: 'Conectado', disconnected: 'Sin conectar', disconnect: 'Desconectar',
    server: 'Servidor', serverDesc: 'Déjalo como está salvo que uses otro servidor de Memory Brain.',
    interval: 'Sincronizar cada (minutos)', intervalDesc: '0 para solo a mano, con el comando «Sincronizar ahora».',
    account: 'Cuenta', accountDesc: 'Se abre el navegador para entrar con tu cuenta de Memory Brain y vuelves aquí.',
    sendNote: 'Enviar esta nota a Memory Brain',
    sendShort: 'Memory Brain: la nota tiene menos de 3 palabras y no se ha enviado.',
    sendExists: (p) => `Memory Brain: ya hay una nota con ese nombre en ${p} y no se ha enviado. Edita esa, o cambia el nombre de la tuya.`,
    sent: 'Memory Brain: nota enviada. La copia está en MemoryBrain/Fleeting Notes/.',
    sendQueued: 'Memory Brain: la nota está copiada y sube en la próxima sincronización.',
    syncNow: 'Sincronizar ahora', openBrowser: 'Entra en el navegador y vuelve a Obsidian.',
    loginOk: 'Memory Brain conectado. Bajando tu memoria…', loginFail: 'No se pudo conectar con Memory Brain',
    needLogin: 'Memory Brain: conecta tu cuenta en los ajustes del plugin.',
    otherAccount: 'este vault tiene la memoria de otra cuenta. Saca de aquí la carpeta MemoryBrain/ y vuelve a conectar, o usa otro vault', expired: 'Memory Brain: la sesión caducó. Vuelve a conectar en los ajustes.',
    same: 'Memory Brain: sin cambios.', failed: 'Memory Brain: no se pudo sincronizar',
    done: (r) => `Memory Brain: ${r.pushed.length} subidos, ${r.written.length} bajados, ${r.renamed.length} movidos, ${r.removed.length} borrados.`,
    kept: (n) => `${n} sin sincronizar: fuentes editadas (son de solo lectura) o ficheros que no se pudieron subir.`,
    pending: (n) => `${n} con cambios en los dos sitios: ganó tu versión y la del servidor está en MemoryBrain/Pending/.`,
    held: (n) => `Han desaparecido ${n} notas de golpe: no se borran en tu memoria y se vuelven a bajar. Para borrar muchas a la vez, pídeselo al chat.`,
    errors: (e) => `No se pudo subir: ${e.map((x) => `${x.path.split('/').pop()} (${x.error})`).slice(0, 3).join('; ')}`,
    readOnly: 'La carpeta MemoryBrain/ es tu memoria en Markdown. Lo que edites en tus notas y proyectos vuelve a Memory Brain; si algo cambió en los dos sitios, gana tu versión y la otra queda en Pending/. Dossiers/, Mentors/ y las decisiones, trampas y aprendizajes de cada proyecto son de solo lectura.',
  },
  en: {
    connect: 'Connect to Memory Brain', connected: 'Connected', disconnected: 'Not connected', disconnect: 'Disconnect',
    server: 'Server', serverDesc: 'Leave it as is unless you use another Memory Brain server.',
    interval: 'Sync every (minutes)', intervalDesc: '0 to sync only by hand, with the “Sync now” command.',
    account: 'Account', accountDesc: 'Your browser opens to sign in to Memory Brain, then you come back here.',
    sendNote: 'Send this note to Memory Brain',
    sendShort: 'Memory Brain: the note has fewer than 3 words and was not sent.',
    sendExists: (p) => `Memory Brain: there is already a note with that name at ${p}, so it was not sent. Edit that one, or rename yours.`,
    sent: 'Memory Brain: note sent. The copy is in MemoryBrain/Fleeting Notes/.',
    sendQueued: 'Memory Brain: the note was copied and goes up on the next sync.',
    syncNow: 'Sync now', openBrowser: 'Sign in in your browser and come back to Obsidian.',
    loginOk: 'Memory Brain connected. Downloading your memory…', loginFail: 'Could not connect to Memory Brain',
    needLogin: 'Memory Brain: connect your account in the plugin settings.',
    otherAccount: 'this vault holds another account\'s memory. Move the MemoryBrain/ folder out and connect again, or use another vault', expired: 'Memory Brain: your session expired. Connect again in the settings.',
    same: 'Memory Brain: no changes.', failed: 'Memory Brain: sync failed',
    done: (r) => `Memory Brain: ${r.pushed.length} sent, ${r.written.length} received, ${r.renamed.length} moved, ${r.removed.length} deleted.`,
    kept: (n) => `${n} not synced: edited sources (they are read-only) or files that could not be sent.`,
    pending: (n) => `${n} changed in both places: your version won and the server's is in MemoryBrain/Pending/.`,
    held: (n) => `${n} notes disappeared at once: they are not deleted from your memory and are downloaded again. To delete many at once, ask the chat.`,
    errors: (e) => `Could not send: ${e.map((x) => `${x.path.split('/').pop()} (${x.error})`).slice(0, 3).join('; ')}`,
    readOnly: 'The MemoryBrain/ folder is your memory in Markdown. Edits to your notes and projects go back to Memory Brain; if something changed in both places, your version wins and the other goes to Pending/. Dossiers/, Mentors/ and each project\'s decisions, gotchas and learnings are read-only.',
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
    this.data.account ||= accountOf(this.data.auth?.tokens);
    this.running = false;
    this.addSettingTab(new MemoryBrainSettings(this.app, this));
    this.addCommand({ id: 'sync-now', name: t().syncNow, callback: () => this.sync({ manual: true }) });
    this.addCommand({ id: 'send-note', name: t().sendNote, checkCallback: (checking) => {
      const f = this.sendable();
      if (f && !checking) this.sendNote(f);
      return Boolean(f);
    } });
    // El menú de los tres puntos. Solo la nota abierta: es la única que decimos que se lee fuera de MemoryBrain/.
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file && file === this.sendable()) menu.addItem((i) => i.setTitle(t().sendNote).setIcon('send').setSection('action').onClick(() => this.sendNote(file)));
    }));
    this.registerObsidianProtocolHandler('memorybrain-auth', (params) => this.completeLogin(params));
    this.app.workspace.onLayoutReady(() => {
      if (this.data.auth) this.sync({ manual: false });
      // Lo que se edita en MemoryBrain/ sube a los pocos segundos de dejar de escribir. Lo que escribe el propio
      // plugin también dispara eventos: mientras sincroniza se ignoran.
      const touch = (file, old) => { if (!this.running && [file?.path, old].some((p) => String(p || '').startsWith('MemoryBrain/'))) this.soon(); };
      this.registerEvent(this.app.vault.on('modify', (f) => touch(f)));
      this.registerEvent(this.app.vault.on('create', (f) => touch(f)));
      this.registerEvent(this.app.vault.on('delete', (f) => touch(f)));
      this.registerEvent(this.app.vault.on('rename', (f, old) => touch(f, old)));
    });
    this.schedule();
  }

  // La nota abierta, si es de fuera de MemoryBrain/.
  sendable() { const f = this.app.workspace.getActiveFile(); return f?.extension === 'md' && !inFolder(f.path) ? f : null; }

  // Los tokens son del servidor que los dio: si se cambia la dirección, no se mandan a la nueva.
  connected() { const a = this.data.auth; return Boolean(a?.tokens) && (a.server || this.data.settings.server) === this.data.settings.server; }

  async save() { await this.saveData(this.data); }

  soon() {
    if (!this.connected()) return;
    if (this.debounce) window.clearTimeout(this.debounce);
    this.debounce = window.setTimeout(() => { this.debounce = null; this.sync({ manual: false }); }, 8000);
  }

  onunload() { if (this.debounce) window.clearTimeout(this.debounce); }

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
      const tokens = await finishLogin(http, a.server || this.data.settings.server, { clientId: a.clientId, pending: this.data.pending, params });
      const account = accountOf(tokens);
      if (this.data.account && this.data.account !== account) {
        // Con los ficheros de otra cuenta delante, la sincronización subiría o borraría notas en la cuenta que no es.
        if (Object.values(this.data.sync.files || {}).some((f) => this.app.vault.getAbstractFileByPath(f.path))) throw new Error(t().otherAccount);
        this.data.sync = { rev: null, files: {} };
      }
      this.data.account = account;
      a.tokens = tokens;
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
    const inside = (p) => { const n = normalizePath(p); if (n !== 'MemoryBrain' && !n.startsWith('MemoryBrain/')) throw new Error(`fuera de MemoryBrain/: ${p}`); return n; };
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
      write: async (p, text, expect) => {
        const f = file(p);
        if (f) await vault.process(f, (now) => (expect === undefined || now === expect ? text : now));
        else { await ensureDir(p); await vault.create(inside(p), text); }
      },
      rename: async (from, to) => { const f = file(from); if (!f) return; await ensureDir(to); await this.app.fileManager.renameFile(f, inside(to)); },
      remove: async (p) => { const f = file(p); if (f) await this.app.fileManager.trashFile(f); },
      mkdir: async (dir) => { await ensureDir(`${dir}/x`); },
      list: async (dir) => { const d = `${inside(dir)}/`; return vault.getMarkdownFiles().map((f) => f.path).filter((p) => p.startsWith(d)); },
    };
  }

  // La única lectura fuera de MemoryBrain/: la nota abierta, y solo cuando el usuario ejecuta el comando. La suya no se toca.
  async sendNote(file) {
    if (!this.connected()) { new Notice(t().needLogin); return; }
    try {
      const r = await copyToSend(this.fs(), file.path, await this.app.vault.read(file));
      if (r.error) { new Notice(r.error === 'short' ? t().sendShort : t().sendExists(r.path), 10000); return; }
      // Con una pasada en marcha, sync() no haría nada: se programa otra.
      if (this.running) { this.soon(); new Notice(t().sendQueued); } else await this.sync({ manual: true, sent: r.path });
    } catch (e) {
      console.error('Memory Brain send', e);
      new Notice(`${t().failed}: ${e.message}`, 10000);
    }
  }

  async sync({ manual, sent }) {
    if (this.running) return;
    if (!this.connected()) { if (manual) new Notice(t().needLogin); return; }
    this.running = true;
    try {
      const { state, report } = await syncOnce({
        http, server: this.data.settings.server, auth: this.data.auth, fs: this.fs(), state: this.data.sync,
        onTokens: async () => { await this.save(); },
      });
      this.data.sync = state;
      this.data.lastSync = new Date().toISOString();
      await this.save();
      const changed = report.written.length + report.renamed.length + report.removed.length + report.pushed.length;
      if (sent && report.pushed.some((x) => x.path === sent)) new Notice(t().sent);
      else if (report.same || !changed) { if (manual) new Notice(t().same); }
      else new Notice(t().done(report));
      if (report.pending.length) new Notice(t().pending(report.pending.length), 10000);
      if (report.held.length) new Notice(t().held(report.held.length), 15000);
      if (report.errors.length) new Notice(t().errors(report.errors), 10000);
      if (report.kept.length && manual) new Notice(t().kept(report.kept.length));
    } catch (e) {
      if (e.code === 'unauthorized') { this.data.auth.tokens = null; await this.save(); new Notice(t().expired); }
      else {
        // Sin aviso, un fallo de la sincronización automática no lo ve nadie (pasó el 9-dic): se avisa siempre y queda en la consola.
        console.error('Memory Brain sync', e);
        new Notice(`${t().failed}: ${e.message}`, manual ? 5000 : 10000);
      }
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
    const on = this.plugin.connected();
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
