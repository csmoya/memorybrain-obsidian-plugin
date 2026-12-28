// La bajada en solo lectura (src/core.js) con un servidor y un vault de mentira: qué se escribe, qué se mueve, qué se
// borra y, sobre todo, que una edición del usuario no se pisa nunca.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncOnce, sha16, startLogin, finishLogin, authed, REDIRECT, BASE_DIRS, copyToSend, bodyToSend, inFolder } from '../src/core.js';

const SERVER = 'https://app.example';

// Un servidor con notas, fuentes y proyectos como ficheros { id, path, md }.
function fakeServer(initial = {}) {
  const s = { notes: [], sources: [], projects: [], rev: 1, calls: [], ...initial };
  const entries = async (xs) => Promise.all(xs.map(async (x) => ({ id: x.id, path: x.path, h: await sha16(x.md) })));
  const http = async (req) => {
    s.calls.push(req);
    if (req.headers?.authorization !== 'Bearer A1') return { status: 401, data: { error: 'invalid_token' } };
    const u = new URL(req.url);
    if (req.method === 'GET' && u.pathname === '/mcp/sync') {
      if (u.searchParams.get('rev') === String(s.rev)) return { status: 200, data: { rev: String(s.rev), same: true } };
      return { status: 200, data: { rev: String(s.rev), notes: await entries(s.notes), sources: await entries(s.sources), projects: await entries(s.projects) } };
    }
    if (req.method === 'POST' && u.pathname === '/mcp/sync/pull') {
      const b = JSON.parse(req.body);
      const full = async (xs, ids) => Promise.all(xs.filter((x) => (ids || []).includes(x.id)).map(async (x) => ({ ...x, h: await sha16(x.md) })));
      return { status: 200, data: { notes: await full(s.notes, b.ids), ...(b.sources ? { sources: await full(s.sources, b.sources) } : {}), ...(b.projects ? { projects: await full(s.projects, b.projects) } : {}) } };
    }
    return { status: 404, data: null };
  };
  return { s, http };
}
function fakeFs(initial = {}) {
  const m = new Map(Object.entries(initial));
  return { m, read: async (p) => (m.has(p) ? m.get(p) : null), write: async (p, x, expect) => { if (expect === undefined || m.get(p) === expect) m.set(p, x); }, rename: async (a, b) => { m.set(b, m.get(a)); m.delete(a); }, remove: async (p) => { m.delete(p); }, list: async (d) => [...m.keys()].filter((k) => k.startsWith(`${d}/`)) };
}
const auth = () => ({ clientId: 'c1', tokens: { access: 'A1', refresh: 'R1' } });
const N1 = { id: 'n1', path: 'MemoryBrain/Notas/Una idea.md', md: '---\nid: n1\n---\n\nUna idea con cuerpo.\n' };
const N2 = { id: 'n2', path: 'MemoryBrain/Notas/Otra idea.md', md: '---\nid: n2\n---\n\nOtra idea distinta.\n' };
const S1 = { id: 's1', path: 'MemoryBrain/Fuentes/Un libro.md', md: '---\nid: s1\n---\n\n# Un libro\n' };
const P1 = { id: 'p1', path: 'MemoryBrain/Proyectos/Mudanza.md', md: '---\nid: p1\n---\n\n# Mudanza\n' };

test('la primera vez baja notas, fuentes y proyectos; la segunda, con la misma revisión, no pide nada más', async () => {
  const { s, http } = fakeServer({ notes: [N1, N2], sources: [S1], projects: [P1] });
  const fs = fakeFs();
  const r1 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs });
  assert.deepEqual([...fs.m.keys()].sort(), [N1.path, N2.path, S1.path, P1.path].sort());
  assert.equal(fs.m.get(N1.path), N1.md);
  assert.equal(r1.state.rev, '1');
  assert.equal(r1.report.written.length, 4);
  const before = s.calls.length;
  const r2 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs, state: r1.state });
  assert.equal(r2.report.same, true);
  assert.equal(s.calls.length, before + 1, 'solo el índice');
});

test('las carpetas de Literature, Fleeting y Permanent Notes se crean aunque no haya ninguna nota, también si nada cambió', async () => {
  const { http } = fakeServer({ notes: [N1] });
  const dirs = new Set();
  const fs = { ...fakeFs(), mkdir: async (d) => { dirs.add(d); } };
  const r1 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs });
  assert.deepEqual([...dirs].sort(), ['MemoryBrain/Fleeting Notes', 'MemoryBrain/Literature Notes', 'MemoryBrain/Permanent Notes']);
  assert.ok(BASE_DIRS.includes('Permanent Notes'));
  dirs.clear();
  const r2 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs, state: r1.state });
  assert.equal(r2.report.same, true);
  assert.equal(dirs.size, 3, 'si alguien borra la carpeta vacía, vuelve en la siguiente sincronización');
});

test('una revisión guardada por una versión anterior del plugin no vale: pide el índice entero y baja lo que faltaba', async () => {
  const { s, http } = fakeServer({ notes: [N1], sources: [S1], projects: [P1] });
  const fs = fakeFs();
  const r1 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs });
  // Como lo dejó la versión 0.3: misma revisión, sin `kinds`. Con ella el servidor diría «nada nuevo».
  const old = { rev: r1.state.rev, files: r1.state.files };
  s.calls.length = 0;
  const r2 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs, state: old });
  assert.equal(new URL(s.calls[0].url).searchParams.get('rev'), null);
  assert.equal(r2.report.same, false);
  assert.ok(r2.state.kinds);
  s.calls.length = 0;
  const r3 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs, state: r2.state });
  assert.equal(r3.report.same, true);
  assert.equal(s.calls.length, 1);
});

test('lo que cambia en el servidor se actualiza, lo renombrado se mueve y lo borrado se borra', async () => {
  const { s, http } = fakeServer({ notes: [N1, N2] });
  const fs = fakeFs();
  const { state } = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs });
  s.notes = [{ ...N1, md: N1.md.replace('Una idea con cuerpo.', 'Una idea con cuerpo, corregida.') }, { ...N2, path: 'MemoryBrain/Notas/Otra idea, renombrada.md' }];
  s.rev = 2;
  let r = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs, state });
  assert.match(fs.m.get(N1.path), /corregida/);
  assert.equal(fs.m.has(N2.path), false);
  assert.equal(fs.m.get('MemoryBrain/Notas/Otra idea, renombrada.md'), N2.md);
  assert.deepEqual(r.report.renamed, [{ from: N2.path, to: 'MemoryBrain/Notas/Otra idea, renombrada.md' }]);
  s.notes = [s.notes[0]]; s.rev = 3;
  r = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs, state: r.state });
  assert.deepEqual(r.report.removed, ['MemoryBrain/Notas/Otra idea, renombrada.md']);
  assert.equal(r.state.files['note:n2'], undefined);
});

test('una edición tuya no se pisa: ni al cambiar en el servidor, ni al renombrarse, ni al borrarse', async () => {
  const { s, http } = fakeServer({ notes: [N1, N2] });
  const fs = fakeFs();
  const { state } = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs });
  fs.m.set(N1.path, `${N1.md}\n## Lo que añado yo\nMío.\n`);
  fs.m.set(N2.path, `${N2.md}\nTambién mío.\n`);
  s.notes = [{ ...N1, md: N1.md.replace('cuerpo', 'cuerpo nuevo') }, { ...N2, path: 'MemoryBrain/Notas/N2 renombrada.md' }];
  s.rev = 2;
  const r = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs, state });
  assert.match(fs.m.get(N1.path), /Mío\./);
  assert.match(fs.m.get(N2.path), /También mío\./);
  assert.equal(fs.m.has('MemoryBrain/Notas/N2 renombrada.md'), false);
  assert.equal(r.report.kept.length, 2);
  assert.equal(r.state.rev, '1', 'la revisión no avanza: se vuelve a intentar en la próxima');
  // Si se borra en el servidor y la tenías editada, se queda.
  s.notes = [s.notes[1]]; s.rev = 3;
  const r2 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs, state: r.state });
  assert.match(fs.m.get(N1.path), /Mío\./);
  assert.ok(r2.report.kept.some((k) => k.why === 'edited-removed'));
});

test('un fichero que ya estaba en MemoryBrain/ y no lo bajó el plugin no se pisa', async () => {
  const { http } = fakeServer({ notes: [N1] });
  const fs = fakeFs({ [N1.path]: 'Una nota que escribí yo antes de instalar el plugin.\n' });
  const r = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs });
  assert.equal(fs.m.get(N1.path), 'Una nota que escribí yo antes de instalar el plugin.\n');
  assert.deepEqual(r.report.kept, [{ path: N1.path, why: 'not-ours' }]);
  // Si coincide con lo del servidor, se adopta sin reescribir.
  const fs2 = fakeFs({ [N1.path]: N1.md });
  const r2 = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs: fs2 });
  assert.equal(r2.report.kept.length, 0);
  assert.ok(r2.state.files['note:n1']);
});

test('un fichero borrado a mano en el vault vuelve a bajarse', async () => {
  const { http } = fakeServer({ notes: [N1] });
  const fs = fakeFs();
  const { state } = await syncOnce({ push: false, http, server: SERVER, auth: auth(), fs });
  fs.m.delete(N1.path);
  const { s: s2, http: http2 } = fakeServer({ notes: [N1], rev: 2 });
  await syncOnce({ push: false, http: http2, server: SERVER, auth: auth(), fs, state });
  assert.equal(fs.m.get(N1.path), N1.md);
  assert.ok(s2);
});

test('el token caducado se renueva una vez y se guarda; sin renovación, unauthorized', async () => {
  let saved = null;
  const http = async (req) => {
    if (req.url.endsWith('/oauth/token')) return req.body.includes('refresh_token=R1') ? { status: 200, data: { access_token: 'A2', refresh_token: 'R2', expires_in: 3600 } } : { status: 400, data: {} };
    return req.headers.authorization === 'Bearer A2' ? { status: 200, data: { ok: 1 } } : { status: 401, data: {} };
  };
  const a = auth();
  assert.deepEqual(await authed(http, SERVER, a, { url: `${SERVER}/mcp/sync`, method: 'GET' }, (t) => { saved = t; }), { ok: 1 });
  assert.equal(a.tokens.access, 'A2');
  assert.equal(saved.refresh, 'R2');
  const b = { clientId: 'c1', tokens: { access: 'X', refresh: 'mal' } };
  await assert.rejects(authed(http, SERVER, b, { url: `${SERVER}/mcp/sync`, method: 'GET' }), (e) => e.code === 'unauthorized');
});

test('el login: URL con PKCE S256 y vuelta a obsidian://; el state tiene que coincidir', async () => {
  const { verifier, state, url } = await startLogin(SERVER, 'c1');
  const u = new URL(url);
  assert.equal(u.pathname, '/authorize');
  assert.equal(u.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('resource'), `${SERVER}/mcp`);
  assert.ok(verifier.length >= 43);
  const http = async (req) => ({ status: 200, data: { access_token: 'A', refresh_token: 'R', expires_in: 60, echo: req.body } });
  await assert.rejects(finishLogin(http, SERVER, { clientId: 'c1', pending: { verifier, state }, params: { code: 'x', state: 'otro' } }), /state/);
  const tok = await finishLogin(http, SERVER, { clientId: 'c1', pending: { verifier, state }, params: { code: 'x', state } });
  assert.equal(tok.access, 'A');
});

test('enviar una nota copia solo el cuerpo, y no pisa ni duplica la que ya está', async () => {
  const files = {};
  const fs = { list: async () => Object.keys(files), write: async (p, x) => { files[p] = x; } };
  const md = '---\nid: n7\nconfirmed: true\n---\nCobrar por adelantado funciona.\n\n---\n\nSigue.';
  assert.deepEqual(await copyToSend(fs, 'Trabajo/Cobros.md', md), { path: 'MemoryBrain/Fleeting Notes/Cobros.md' });
  assert.equal(files['MemoryBrain/Fleeting Notes/Cobros.md'], '---\ntitle: "Cobros"\n---\n\nCobrar por adelantado funciona.\n\n---\n\nSigue.\n');
  assert.equal(bodyToSend('\uFEFF---\r\na: b\r\n---\r\nUno\r\ndos'), 'Uno\ndos');
  assert.equal(bodyToSend('---\n---\nIntro\n\n---\nResto'), 'Intro\n\n---\nResto');
  assert.deepEqual(await copyToSend(fs, 'Otra/cobros.md', 'Otro texto distinto aquí'), { error: 'exists', path: 'MemoryBrain/Fleeting Notes/Cobros.md' });
  assert.deepEqual(await copyToSend(fs, 'Corta.md', '---\na: b\n---\ndos palabras'), { error: 'short' });
  assert.equal(Object.keys(files).length, 1);
  assert.equal((await copyToSend(fs, 'Idea #1.md', 'Una idea que tengo')).path, 'MemoryBrain/Fleeting Notes/Idea 1.md');
  assert.equal((await copyToSend(fs, 'Idea #1.md', 'Otra versión de ella')).error, 'exists');
  assert.equal(inFolder('MemoryBrain/a.md'), true);
  assert.equal(inFolder('MemoryBrainX/a.md'), false);
});
