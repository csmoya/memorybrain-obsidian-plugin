// De punta a punta: el código del plugin (src/core.js) contra el servidor de verdad (el worker de memorybrain-app con
// las rutas /mcp/sync), en memoria. El navegador se simula: página de autorizar, email y código.
//   APP_DIR=../memorybrain-obsidian-sync npm run e2e
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerClient, startLogin, finishLogin, syncOnce } from '../src/core.js';

const APP = resolve(process.env.APP_DIR || new URL('../../memorybrain-obsidian-sync', import.meta.url).pathname);
const imp = (p) => import(pathToFileURL(`${APP}/${p}`).href);
const { default: worker } = await imp('src/index.js');
const { memStore } = await imp('src/brain.js');
const { localBrains } = await imp('test/stubs/brains.js');
const { addAccount } = await imp('src/auth.js');

const ORIGIN = 'https://app.memorybrain.ai';
function memKV() {
  const m = new Map();
  return {
    async get(k, o) { const v = m.get(k); if (v == null) return null; return (typeof o === 'string' ? o : o?.type) === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix = '', limit = 1000 } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit).map((name) => ({ name })), list_complete: true }; },
  };
}
function app() {
  const sent = [];
  const env = { SPIKE: memStore(), OAUTH_KV: memKV(), SESSION_SECRET: 'x'.repeat(40), ADMIN_TOKEN: 'admin',
    EMAIL: { async send(msg) { sent.push(msg); return { messageId: String(sent.length) }; } } };
  env.BRAINS = localBrains(env);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const raw = (url, init = {}) => worker.fetch(new Request(url, init), env, ctx);
  // El mismo contrato que requestUrl en el plugin: { status, data }.
  const http = async ({ url, method = 'GET', headers = {}, body }) => {
    const r = await raw(url, { method, headers, body });
    const text = await r.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { status: r.status, data };
  };
  return { env, sent, raw, http };
}

// Lo que hace la persona en el navegador: pone su email, recibe el código y lo escribe. Devuelve los parámetros con los
// que el navegador abre obsidian://memorybrain-auth.
async function browser(a, url, email) {
  const jar = new Map();
  const keep = (res) => { for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
  const cookie = () => [...jar].filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  const p1 = await a.raw(url); keep(p1);
  const handle = (await p1.text()).match(/name="handle" value="([^"]+)"/)[1];
  const p2 = await a.raw(`${ORIGIN}/authorize`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookie() }, body: new URLSearchParams({ handle, email, decision: 'approve' }) });
  keep(p2);
  const state = (await p2.text()).match(/\/login\/verify\?state=([^"]+)"/)[1];
  const code = a.sent.at(-1).text.match(/\d{6}/)[0];
  const done = await a.raw(`${ORIGIN}/login/verify?state=${state}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookie() }, body: new URLSearchParams({ code }) });
  const back = new URL(done.headers.get('location'));
  assert.equal(`${back.protocol}//${back.host}`, 'obsidian://memorybrain-auth');
  return Object.fromEntries(back.searchParams);
}

function vault() {
  const m = new Map();
  return { m, read: async (p) => (m.has(p) ? m.get(p) : null), write: async (p, x) => { m.set(p, x); }, rename: async (x, y) => { m.set(y, m.get(x)); m.delete(x); }, remove: async (p) => { m.delete(p); } };
}

test('el plugin se conecta, baja la memoria a MemoryBrain/ y recoge lo que guarda un agente después', async () => {
  const a = app();
  await addAccount(a.env.SPIKE, { email: 'carmen@example.com' });
  const clientId = await registerClient(a.http, ORIGIN);
  const { verifier, state, url } = await startLogin(ORIGIN, clientId);
  const params = await browser(a, url, 'carmen@example.com');
  const tokens = await finishLogin(a.http, ORIGIN, { clientId, pending: { verifier, state }, params });
  assert.ok(tokens.access && tokens.refresh);
  const auth = { clientId, tokens };

  // Una nota nueva en el servidor (por la subida de la sincronización, que en el servidor es lo mismo que la guarde un agente).
  const push = await a.http({ url: `${ORIGIN}/mcp/sync/push`, method: 'POST', headers: { authorization: `Bearer ${auth.tokens.access}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changes: [{ path: 'MemoryBrain/Notas/Las reuniones cortas deciden más.md', md: 'Una reunión de quince minutos obliga a llegar con la decisión preparada.\n' }] }) });
  assert.equal(push.data.results[0].status, 'created');

  const fs = vault();
  const r1 = await syncOnce({ http: a.http, server: ORIGIN, auth, fs });
  assert.ok(fs.m.has('MemoryBrain/Notas/Las reuniones cortas deciden más.md'), [...fs.m.keys()].join(', '));
  assert.match(fs.m.get('MemoryBrain/Notas/Las reuniones cortas deciden más.md'), /^---\nid: /);
  assert.ok([...fs.m.keys()].some((k) => k.startsWith('MemoryBrain/Fuentes/')), 'y su fuente');

  // Nada cambió: la segunda pasada no reescribe.
  const r2 = await syncOnce({ http: a.http, server: ORIGIN, auth, fs, state: r1.state });
  assert.equal(r2.report.same, true);

  // Llega otra nota; la próxima pasada la baja y deja la primera como estaba.
  await a.http({ url: `${ORIGIN}/mcp/sync/push`, method: 'POST', headers: { authorization: `Bearer ${auth.tokens.access}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changes: [{ path: 'MemoryBrain/Notas/Escribir antes de hablar ordena la reunión.md', md: 'Escribir el orden del día antes de hablar ordena la reunión entera.\n' }] }) });
  const r3 = await syncOnce({ http: a.http, server: ORIGIN, auth, fs, state: r2.state });
  assert.ok(fs.m.has('MemoryBrain/Notas/Escribir antes de hablar ordena la reunión.md'));
  assert.ok(!r3.report.written.includes('MemoryBrain/Notas/Las reuniones cortas deciden más.md'));
});

test('sin token, o con uno de otra persona, el plugin no ve nada ajeno', async () => {
  const a = app();
  await addAccount(a.env.SPIKE, { email: 'carmen@example.com' });
  await addAccount(a.env.SPIKE, { email: 'luis@example.com' });
  const login = async (email) => {
    const clientId = await registerClient(a.http, ORIGIN);
    const { verifier, state, url } = await startLogin(ORIGIN, clientId);
    return { clientId, tokens: await finishLogin(a.http, ORIGIN, { clientId, pending: { verifier, state }, params: await browser(a, url, email) }) };
  };
  const carmen = await login('carmen@example.com');
  const luis = await login('luis@example.com');
  await a.http({ url: `${ORIGIN}/mcp/sync/push`, method: 'POST', headers: { authorization: `Bearer ${carmen.tokens.access}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changes: [{ path: 'MemoryBrain/Notas/Nota de Carmen.md', md: 'Una nota que solo es de Carmen y de nadie más.\n' }] }) });
  const fs = vault();
  await syncOnce({ http: a.http, server: ORIGIN, auth: luis, fs });
  assert.equal([...fs.m.keys()].length, 0);
  await assert.rejects(syncOnce({ http: a.http, server: ORIGIN, auth: { clientId: 'x', tokens: { access: 'falso', refresh: null } }, fs: vault() }), (e) => e.code === 'unauthorized');
});
