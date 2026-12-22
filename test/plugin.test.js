// El main.js que carga Obsidian, con un módulo `obsidian` de mentira: que compila y que el acceso al vault de
// src/plugin.js deja leer MemoryBrain/ entera y nada de fuera. La 0.4.0 no cargaba (un apóstrofo) y después
// rechazaba la carpeta MemoryBrain sin barra: ninguno de los dos lo veían los tests de core.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

execFileSync(process.execPath, [new URL('../scripts/build.mjs', import.meta.url).pathname], { stdio: 'ignore' });
class TFile { constructor(path) { this.path = path; } }
let reply = () => ({});
const fake = { Plugin: class { constructor(app) { this.app = app; } }, PluginSettingTab: class {}, Setting: class {}, Notice: class {},
  requestUrl: async (q) => reply(q), TFile, normalizePath: (p) => p.replace(/\/+$/, ''), moment: { locale: () => 'es' } };
// main.js es CommonJS y el paquete es ES: se ejecuta como lo hace Obsidian, con su propio require y module.
const src = readFileSync(new URL('../main.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('require', 'module', 'exports', 'window', src)((n) => { if (n === 'obsidian') return fake; throw new Error(n); }, mod, mod.exports, globalThis);
const Plugin = mod.exports;

test('el acceso al vault lista MemoryBrain/ entera y rechaza lo de fuera', async () => {
  const files = ['MemoryBrain/Fleeting Notes/a.md', 'MemoryBrain/Projects/X/Context/Tech/b.md', 'Otra/c.md'].map((p) => new TFile(p));
  const vault = { getMarkdownFiles: () => files, getAbstractFileByPath: (p) => files.find((f) => f.path === p) || null, read: async () => '' };
  const fs = new Plugin({ vault }).fs();
  assert.deepEqual(await fs.list('MemoryBrain'), ['MemoryBrain/Fleeting Notes/a.md', 'MemoryBrain/Projects/X/Context/Tech/b.md']);
  await assert.rejects(fs.read('Otra/c.md'), /fuera de MemoryBrain/);
  await assert.rejects(fs.read('MemoryBrainX/c.md'), /fuera de MemoryBrain/);
});

test('mkdir crea la carpeta vacía (y la de arriba) solo si falta, y no sale de MemoryBrain/', async () => {
  const made = [];
  const have = new Set(['MemoryBrain']);
  const vault = { getMarkdownFiles: () => [], getAbstractFileByPath: (p) => (have.has(p) ? {} : null), createFolder: async (p) => { made.push(p); have.add(p); } };
  const fs = new Plugin({ vault }).fs();
  await fs.mkdir('MemoryBrain/Permanent Notes');
  await fs.mkdir('MemoryBrain/Permanent Notes');
  assert.deepEqual(made, ['MemoryBrain/Permanent Notes']);
  await assert.rejects(fs.mkdir('Otra'), /fuera de MemoryBrain/);
});

// Un plugin conectado como la cuenta u1, con una nota suya en el vault.
function conectado() {
  const p = new Plugin({ vault: { getAbstractFileByPath: (x) => (x === 'MemoryBrain/a.md' ? new TFile(x) : null) } });
  Object.assign(p, { saveData: async () => {}, sync: async () => {} });
  p.data = { settings: { server: 'https://uno.example' }, account: 'u1', pending: { state: 's', verifier: 'v' }, sync: { rev: '1', files: { 'note:n1': { h: 'x', path: 'MemoryBrain/a.md' } } },
    auth: { server: 'https://uno.example', clientId: 'c', tokens: { access: 'u1:g:x' } } };
  return p;
}

test('entrar con otra cuenta teniendo los ficheros de la primera no conecta ni toca el estado', async () => {
  const p = conectado();
  reply = () => ({ status: 200, text: JSON.stringify({ access_token: 'u2:g:x' }) });
  await p.completeLogin({ code: 'k', state: 's' });
  assert.equal(p.data.auth.tokens.access, 'u1:g:x');
  assert.equal(p.data.account, 'u1');
  // Sin la carpeta de la primera, entra y empieza de cero.
  p.data.sync.files['note:n1'].path = 'MemoryBrain/ya-no-esta.md';
  await p.completeLogin({ code: 'k', state: 's' });
  assert.equal(p.data.account, 'u2');
  assert.deepEqual(p.data.sync, { rev: null, files: {} });
});

test('al cambiar la dirección del servidor, la sesión no se manda a la nueva', () => {
  const p = conectado();
  assert.equal(p.connected(), true);
  p.data.settings.server = 'https://dos.example';
  assert.equal(p.connected(), false);
});
