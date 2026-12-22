// Junta src/core.js (módulo ES, para los tests) y src/plugin.js (CommonJS, para Obsidian) en main.js.
// Sin dependencias ni minificar: el código que se publica es legible, como piden las normas de Obsidian.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const core = readFileSync(new URL('../src/core.js', import.meta.url), 'utf8').replace(/^export /gm, '');
const plugin = readFileSync(new URL('../src/plugin.js', import.meta.url), 'utf8');
const out = `'use strict';\n// Memory Brain para Obsidian. Generado por scripts/build.mjs desde src/: no editar a mano.\n\n${core}\n${plugin}`;
writeFileSync(new URL('../main.js', import.meta.url), out);
// Un main.js que no compila Obsidian lo deja apagado sin decir por qué (pasó con la 0.4.0): aquí falla el build.
execFileSync(process.execPath, ['--check', new URL('../main.js', import.meta.url).pathname], { stdio: 'inherit' });
console.log(`main.js: ${out.length} caracteres`);
