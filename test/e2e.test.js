// De punta a punta: el código del plugin (src/core.js) contra el servidor de verdad (el worker de memorybrain-app con
// las rutas /mcp/sync), en memoria. El navegador se simula: página de autorizar, email y código.
//   APP_DIR=../memorybrain-obsidian-sync npm run e2e
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerClient, startLogin, finishLogin, syncOnce, accountOf, copyToSend } from '../src/core.js';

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
  return { m, read: async (p) => (m.has(p) ? m.get(p) : null), write: async (p, x, expect) => { if (expect === undefined || m.get(p) === expect) m.set(p, x); }, rename: async (x, y) => { m.set(y, m.get(x)); m.delete(x); }, remove: async (p) => { m.delete(p); }, list: async (d) => [...m.keys()].filter((k) => k.startsWith(`${d}/`)) };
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
    body: JSON.stringify({ changes: [{ path: 'MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md', md: 'Una reunión de quince minutos obliga a llegar con la decisión preparada.\n' }] }) });
  assert.equal(push.data.results[0].status, 'created');

  const fs = vault();
  const r1 = await syncOnce({ http: a.http, server: ORIGIN, auth, fs });
  assert.ok(fs.m.has('MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md'), [...fs.m.keys()].join(', '));
  assert.match(fs.m.get('MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md'), /^---\ntype: fleeting\n[\s\S]*\nmb_id: n\d+\n/);
  assert.match(fs.m.get('MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md'), /\ncaptured_during: "/, 'de dónde salió, sin dossier: un dossier es una fuente de fuera');

  // Nada cambió: la segunda pasada no reescribe.
  const r2 = await syncOnce({ http: a.http, server: ORIGIN, auth, fs, state: r1.state });
  assert.equal(r2.report.same, true);

  // Llega otra nota; la próxima pasada la baja y deja la primera como estaba.
  await a.http({ url: `${ORIGIN}/mcp/sync/push`, method: 'POST', headers: { authorization: `Bearer ${auth.tokens.access}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changes: [{ path: 'MemoryBrain/Fleeting Notes/Escribir antes de hablar ordena la reunión.md', md: 'Escribir el orden del día antes de hablar ordena la reunión entera.\n' }] }) });
  const first = fs.m.get('MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md');
  const r3 = await syncOnce({ http: a.http, server: ORIGIN, auth, fs, state: r2.state });
  assert.ok(fs.m.has('MemoryBrain/Fleeting Notes/Escribir antes de hablar ordena la reunión.md'));
  // La primera no cambia salvo, si acaso, sus enlaces.
  const now = fs.m.get('MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md');
  const plain = (t) => t.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1');
  assert.equal(plain(now), plain(first), 'solo cambian los enlaces');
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
    body: JSON.stringify({ changes: [{ path: 'MemoryBrain/Fleeting Notes/Nota de Carmen.md', md: 'Una nota que solo es de Carmen y de nadie más.\n' }] }) });
  const fs = vault();
  await syncOnce({ http: a.http, server: ORIGIN, auth: luis, fs });
  assert.equal([...fs.m.keys()].length, 0);
  await assert.rejects(syncOnce({ http: a.http, server: ORIGIN, auth: { clientId: 'x', tokens: { access: 'falso', refresh: null } }, fs: vault() }), (e) => e.code === 'unauthorized');
});

// ── Ida y vuelta (0.2) ────────────────────────────────────────────────────────────────────────────────────────
async function connected(email = 'carmen@example.com') {
  const a = app();
  await addAccount(a.env.SPIKE, { email });
  const clientId = await registerClient(a.http, ORIGIN);
  const { verifier, state, url } = await startLogin(ORIGIN, clientId);
  const auth = { clientId, tokens: await finishLogin(a.http, ORIGIN, { clientId, pending: { verifier, state }, params: await browser(a, url, email) }) };
  const push = (changes) => a.http({ url: `${ORIGIN}/mcp/sync/push`, method: 'POST', headers: { authorization: `Bearer ${auth.tokens.access}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
  const mcp = (name, args) => a.http({ url: `${ORIGIN}/mcp`, method: 'POST', headers: { authorization: `Bearer ${auth.tokens.access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const run = (fs, st) => syncOnce({ http: a.http, server: ORIGIN, auth, fs, state: st });
  // Lo que hay en el servidor, visto desde un vault limpio.
  const server = async () => { const fs = vault(); await syncOnce({ http: a.http, server: ORIGIN, auth, fs, push: false }); return fs.m; };
  return { a, auth, push, mcp, run, server };
}
const NOTA = (t) => `${t}\n`;

test('lo editado en Obsidian vuelve: cuerpo, «Lo que añado yo», renombrar, nota nueva y borrar', async () => {
  const c = await connected();
  await c.push([{ path: 'MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md', md: NOTA('Una reunión de quince minutos obliga a llegar con la decisión preparada.') },
    { path: 'MemoryBrain/Fleeting Notes/Escribir antes de hablar.md', md: NOTA('Escribir el orden del día antes de hablar ordena la reunión entera.') }]);
  const fs = vault();
  let { state } = await c.run(fs);
  const A = 'MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md', B = 'MemoryBrain/Fleeting Notes/Escribir antes de hablar.md';
  // Edición: «Lo que añado yo».
  fs.m.set(A, `${fs.m.get(A)}\n## Lo que añado yo\nEn mi equipo funcionó con un límite de 15 minutos.\n`);
  let r = await c.run(fs, state); state = r.state;
  assert.deepEqual(r.report.pushed.map((x) => x.status), ['updated']);
  assert.match((await c.server()).get(A), /## Lo que añado yo\nEn mi equipo funcionó/);
  // Lo que queda en el vault es lo que tiene el servidor: la siguiente pasada no sube ni baja nada.
  r = await c.run(fs, state); state = r.state;
  assert.equal(r.report.pushed.length, 0);
  assert.equal(r.report.written.length, 0);
  // Renombrar el fichero cambia el título.
  fs.m.set('MemoryBrain/Fleeting Notes/El orden del día escrito ordena la reunión.md', fs.m.get(B)); fs.m.delete(B);
  r = await c.run(fs, state); state = r.state;
  let srv = await c.server();
  assert.ok(srv.has('MemoryBrain/Fleeting Notes/El orden del día escrito ordena la reunión.md'));
  assert.ok(!srv.has(B));
  assert.ok(!fs.m.has(B));
  // Nota nueva escrita a mano, sin frontmatter: entra y el fichero recibe su id.
  const N = 'MemoryBrain/Fleeting Notes/Decidir por escrito evita reabrir.md';
  fs.m.set(N, NOTA('Lo que se decide por escrito no se vuelve a discutir en la reunión siguiente.'));
  r = await c.run(fs, state); state = r.state;
  assert.ok(r.report.pushed.some((x) => x.status === 'created'));
  assert.match(fs.m.get(N), /\nmb_id: n\d+\n/);
  assert.ok((await c.server()).has(N));
  // Borrar el fichero borra la nota.
  fs.m.delete(N);
  r = await c.run(fs, state); state = r.state;
  assert.ok(r.report.pushed.some((x) => x.status === 'deleted'));
  assert.ok(!(await c.server()).has(N));
  assert.ok(!fs.m.has(N), 'no vuelve a bajar');
});

test('si una nota cambió en los dos sitios, gana el vault y la del servidor queda en Pending/', async () => {
  const c = await connected();
  await c.push([{ path: 'MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md', md: NOTA('Una reunión de quince minutos obliga a llegar con la decisión preparada.') }]);
  const fs = vault();
  let { state } = await c.run(fs);
  const A = 'MemoryBrain/Fleeting Notes/Las reuniones cortas deciden más.md';
  // Otro dispositivo (o un agente) cambia la nota en el servidor.
  const other = vault(); const o = await c.run(other);
  other.m.set(A, `${other.m.get(A)}\n## Lo que añado yo\nDesde el móvil.\n`);
  await c.run(other, o.state);
  // Y aquí también se edita.
  fs.m.set(A, `${fs.m.get(A)}\n## Lo que añado yo\nDesde el portátil.\n`);
  const r = await c.run(fs, state);
  assert.equal(r.report.pending.length, 1);
  assert.match(r.report.pending[0], /^MemoryBrain\/Pending\/Las reuniones cortas deciden más \(servidor /);
  assert.match(fs.m.get(r.report.pending[0]), /Desde el móvil/);
  assert.match((await c.server()).get(A), /Desde el portátil/);
});

test('un proyecto: marcar una casilla y añadir una tarea en Obsidian llega al proyecto', async () => {
  const c = await connected();
  const res = await c.mcp('update_project', { title: 'Mudanza', next: 'Llamar a la inmobiliaria', add_tasks: [{ text: 'Pedir presupuesto de la mudanza' }] });
  assert.equal(res.status, 200);
  const fs = vault();
  let { state } = await c.run(fs);
  const P = 'MemoryBrain/Projects/Mudanza/Mudanza.md';
  assert.ok(fs.m.has(P), [...fs.m.keys()].join(', '));
  fs.m.set(P, fs.m.get(P).replace('- [ ] Pedir presupuesto de la mudanza', '- [x] Pedir presupuesto de la mudanza').replace('## Tareas\n', '## Tareas\n- [ ] Contratar el seguro de hogar\n'));
  const r = await c.run(fs, state); state = r.state;
  assert.deepEqual(r.report.pushed.map((x) => x.status), ['updated']);
  const srv = (await c.server()).get(P);
  assert.match(srv, /- \[x\] Pedir presupuesto de la mudanza \^t1/);
  assert.match(srv, /- \[ \] Contratar el seguro de hogar \^t2/);
  assert.equal(fs.m.get(P), srv);
  // Una fuente editada no se sube.
  const fuente = [...fs.m.keys()].find((k) => k.startsWith('MemoryBrain/Dossiers/'));
  if (fuente) { fs.m.set(fuente, `${fs.m.get(fuente)}\nAñadido a mano.\n`); const r2 = await c.run(fs, state); assert.equal(r2.report.pushed.length, 0); }
});

test('si desaparecen muchas notas de golpe no se borran: se vuelven a bajar', async () => {
  const c = await connected();
  await c.push(Array.from({ length: 8 }, (_, i) => ({ path: `MemoryBrain/Fleeting Notes/Idea número ${i + 1} sobre reuniones.md`, md: NOTA(`La idea número ${i + 1} dice algo distinto sobre cómo preparar reuniones.`) })));
  const fs = vault();
  const { state } = await c.run(fs);
  for (let i = 1; i <= 7; i++) fs.m.delete(`MemoryBrain/Fleeting Notes/Idea número ${i} sobre reuniones.md`);
  const r = await c.run(fs, state);
  assert.equal(r.report.held.length, 7);
  assert.equal(r.report.pushed.length, 0);
  assert.equal([...(await c.server()).keys()].filter((k) => k.startsWith('MemoryBrain/Fleeting Notes/')).length, 8);
  assert.equal([...fs.m.keys()].filter((k) => k.startsWith('MemoryBrain/Fleeting Notes/')).length, 8, 'vuelven al vault');
});

test('lo suyo de un proyecto vive en Projects/<proyecto>/Context/: moverla con project:, crearla allí y las trampas en solo lectura', async () => {
  const c = await connected();
  await c.mcp('update_project', { title: 'Web', why: 'La web del producto.', add_gotchas: [{ text: 'La caché disimula un deploy roto.', avoid: 'Comparar lo servido.' }] });
  await c.push([{ path: 'MemoryBrain/Fleeting Notes/Despliego desde la rama buena.md', md: '---\nsearch_terms: ["deploy", "ramas"]\n---\nAntes de desplegar compruebo qué rama sirve producción.\n' }]);
  const fs = vault();
  let { state } = await c.run(fs);
  const F = 'MemoryBrain/Fleeting Notes/Despliego desde la rama buena.md';
  const G = 'MemoryBrain/Projects/Web/Context/Tech/gotchas/Got-La caché disimula un deploy roto.md';
  assert.ok(fs.m.has(F) && fs.m.has(G), [...fs.m.keys()].join(', '));
  assert.equal([...fs.m.keys()].some((k) => k.startsWith('MemoryBrain/Search Terms/')), false, 'sin páginas de términos');
  // project: la lleva al proyecto.
  fs.m.set(F, fs.m.get(F).replace('captured_during', 'project: "[[Web]]"\ncaptured_during'));
  let r = await c.run(fs, state); state = r.state;
  const T = 'MemoryBrain/Projects/Web/Context/Tech/Despliego desde la rama buena.md';
  assert.ok(fs.m.has(T) && !fs.m.has(F), [...fs.m.keys()].join(', '));
  assert.match(fs.m.get(T), /^---\ntype: reference\n/);
  // Una nota nueva escrita en Context/Tech/ entra en el proyecto; una trampa editada no se sube.
  fs.m.set('MemoryBrain/Projects/Web/Context/Tech/Las imágenes van sin lazy arriba.md', 'La imagen del primer pliegue sin lazy mejora el LCP de la portada.\n');
  fs.m.set(G, `${fs.m.get(G)}\nAñadido a mano.\n`);
  r = await c.run(fs, state);
  assert.deepEqual(r.report.pushed.map((x) => x.status), ['created']);
  assert.ok((await c.server()).has('MemoryBrain/Projects/Web/Context/Tech/Las imágenes van sin lazy arriba.md'));
  assert.match(fs.m.get(G), /Añadido a mano/, 'no se pisa');
});

// ── Lo que falló al preparar la 1.0.0 (22-dic) ──────────────────────────────────────────────────────
const TRES = [['Las reuniones cortas deciden más', 'Una reunión de quince minutos obliga a llegar con la decisión preparada.'],
  ['El café frío', 'El café frío conserva mejor el sabor cuando se hace con agua a temperatura ambiente.'],
  ['Trenes de noche', 'Los trenes nocturnos vuelven porque ahorran una noche de hotel.']].map(([t, b]) => [`MemoryBrain/Fleeting Notes/${t}.md`, NOTA(b)]);
async function conTres() {
  const c = await connected();
  const fs = vault();
  for (const [p, md] of TRES) fs.m.set(p, md);
  const { state } = await c.run(fs);
  return { c, fs, state };
}
const CAFE = TRES[1][0];

test('un segundo dispositivo, o el plugin reinstalado, con los ficheros ya en el vault no duplica nada', async () => {
  const { c, fs } = await conTres();
  const r = await c.run(fs);
  assert.equal(r.report.pushed.length, 0);
  assert.deepEqual([...(await c.server()).keys()].sort(), TRES.map(([p]) => p).sort());
  // Una nota que llega por Obsidian Sync antes de que este dispositivo se entere tampoco es nueva.
  await c.push([{ path: 'MemoryBrain/Fleeting Notes/Otra más.md', md: NOTA('Otra idea que guardó el chat desde el móvil esta tarde.') }]);
  const otro = await c.server();
  fs.m.set('MemoryBrain/Fleeting Notes/Otra más.md', otro.get('MemoryBrain/Fleeting Notes/Otra más.md'));
  const r2 = await c.run(fs, r.state);
  assert.equal(r2.report.pushed.length, 0);
  assert.equal((await c.server()).size, 4);
});

test('en un segundo dispositivo, una nota distinta de la del servidor se sube y la del servidor queda en Pending/', async () => {
  const { c, fs } = await conTres();
  fs.m.set(CAFE, `${fs.m.get(CAFE)}\nEditada sin conexión.\n`);
  const r = await c.run(fs);
  assert.equal(r.report.pending.length, 1);
  assert.equal((await c.server()).size, 3);
  assert.match((await c.server()).get(CAFE), /Editada sin conexión/);
});

test('lo que editó otro dispositivo y ya está en el servidor no se sube ni deja copia en Pending/', async () => {
  const { c, fs, state } = await conTres();
  const movil = vault();
  const m = await c.run(movil);
  movil.m.set(CAFE, `${movil.m.get(CAFE)}\nDesde el móvil.\n`);
  await c.run(movil, m.state);
  fs.m.set(CAFE, movil.m.get(CAFE));   // lo trae Obsidian Sync
  const r = await c.run(fs, state);
  assert.equal(r.report.pushed.length + r.report.pending.length, 0);
});

test('vaciar la carpeta no vacía la memoria, aunque haya pocas notas', async () => {
  const { c, fs, state } = await conTres();
  fs.m.clear();
  const r = await c.run(fs, state);
  assert.equal(r.report.held.length, 3);
  assert.equal((await c.server()).size, 3);
  assert.equal(fs.m.size, 3, 'vuelven al vault');
});

test('lo que se escribe mientras se sube no se pierde y sube en la pasada siguiente', async () => {
  const { c, fs, state } = await conTres();
  fs.m.set(CAFE, `${fs.m.get(CAFE)}\nUno.\n`);
  const http = async (q) => { const r = await c.a.http(q); if (q.url.endsWith('/push')) fs.m.set(CAFE, `${fs.m.get(CAFE)}Dos.\n`); return r; };
  const r = await syncOnce({ http, server: ORIGIN, auth: c.auth, fs, state });
  assert.match(fs.m.get(CAFE), /Dos\./);
  await c.run(fs, r.state);
  assert.match((await c.server()).get(CAFE), /Uno\.\nDos\./);
});

test('el token dice de qué cuenta es, y es la misma al volver a entrar', async () => {
  const c = await connected();
  const again = await login2(c.a, 'carmen@example.com');
  assert.equal(accountOf(again), accountOf(c.auth.tokens));
  await addAccount(c.a.env.SPIKE, { email: 'luis@example.com' });
  assert.notEqual(accountOf(await login2(c.a, 'luis@example.com')), accountOf(c.auth.tokens));
});
async function login2(a, email) {
  const clientId = await registerClient(a.http, ORIGIN);
  const { verifier, state, url } = await startLogin(ORIGIN, clientId);
  return finishLogin(a.http, ORIGIN, { clientId, pending: { verifier, state }, params: await browser(a, url, email) });
}

test('una nota enviada con el comando llega entera: larga, con «---» dentro y con una cita al principio', async () => {
  const a = app();
  await addAccount(a.env.SPIKE, { email: 'carmen@example.com' });
  const clientId = await registerClient(a.http, ORIGIN);
  const { verifier, state, url } = await startLogin(ORIGIN, clientId);
  const tokens = await finishLogin(a.http, ORIGIN, { clientId, pending: { verifier, state }, params: await browser(a, url, 'carmen@example.com') });
  const fs = vault();
  const largo = `---\nIntroducción\n\n---\n\n${'palabra '.repeat(900).trim()}`;
  await copyToSend(fs, 'Trabajo/Informe #1.md', `---\ntags: x\n---\n${largo}`);
  await copyToSend(fs, 'Cita.md', '> El tiempo es oro para todos');
  const { report } = await syncOnce({ http: a.http, server: ORIGIN, auth: { clientId, tokens }, fs, state: {} });
  assert.deepEqual(report.errors, []);
  assert.equal(report.pushed.length, 2);
  assert.ok(fs.m.get('MemoryBrain/Fleeting Notes/Informe 1.md').includes(largo));
  assert.match(fs.m.get('MemoryBrain/Fleeting Notes/Cita.md'), /El tiempo es oro para todos/);
  assert.equal((await copyToSend(fs, 'Trabajo/Informe #1.md', 'Otro texto ya cambiado')).error, 'exists');
});
