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

export const REDIRECT = 'obsidian://memorybrain-auth';
export const CLIENT_NAME = 'MemoryBrain para Obsidian';
const MAX_PULL = 200;

// ── Utilidades ────────────────────────────────────────────────────────────────────────────────────────────────
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomB64 = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

// La misma huella que el servidor (src/sync.js de la app): 16 hex de sha-256 del Markdown.
export async function sha16(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const form = (o) => Object.entries(o).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

// ── Login ─────────────────────────────────────────────────────────────────────────────────────────────────────
// 1. registerClient una vez por servidor (registro dinámico, cliente público).
// 2. startLogin: verifier y state que se guardan, y la URL que se abre en el navegador.
// 3. El navegador vuelve a obsidian://memorybrain-auth?code=…&state=…; finishLogin cambia el código por tokens.
export async function registerClient(http, server) {
  const r = await http({ url: `${trimSlash(server)}/oauth/register`, method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: CLIENT_NAME, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  if (r.status !== 201 && r.status !== 200) throw new Error(`register ${r.status}`);
  if (!r.data?.client_id) throw new Error('register: no client_id');
  return r.data.client_id;
}

export async function startLogin(server, clientId) {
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

export async function finishLogin(http, server, { clientId, pending, params }) {
  if (params.error) throw new Error(`login: ${params.error}`);
  if (!pending || params.state !== pending.state) throw new Error('login: state does not match');
  if (!params.code) throw new Error('login: no code');
  const r = await http({ url: `${trimSlash(server)}/oauth/token`, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'authorization_code', code: params.code, redirect_uri: REDIRECT, client_id: clientId,
      code_verifier: pending.verifier, resource: `${trimSlash(server)}/mcp` }) });
  if (r.status !== 200 || !r.data?.access_token) throw new Error(`token ${r.status}`);
  return tokensFrom(r.data);
}

export async function refreshTokens(http, server, { clientId, refresh }) {
  if (!refresh) return null;
  const r = await http({ url: `${trimSlash(server)}/oauth/token`, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId, resource: `${trimSlash(server)}/mcp` }) });
  if (r.status !== 200 || !r.data?.access_token) return null;
  return { ...tokensFrom(r.data), refresh: r.data.refresh_token || refresh };
}

// Una llamada con el token; si caduca, se renueva una vez. auth = { clientId, tokens }, y onTokens guarda los nuevos.
export async function authed(http, server, auth, req, onTokens) {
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

export async function syncOnce({ http, server, auth, onTokens, fs, state = {} }) {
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
