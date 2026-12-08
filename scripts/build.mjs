// Junta src/core.js (módulo ES, para los tests) y src/plugin.js (CommonJS, para Obsidian) en main.js.
// Sin dependencias ni minificar: el código que se publica es legible, como piden las normas de Obsidian.
import { readFileSync, writeFileSync } from 'node:fs';

const core = readFileSync(new URL('../src/core.js', import.meta.url), 'utf8').replace(/^export /gm, '');
const plugin = readFileSync(new URL('../src/plugin.js', import.meta.url), 'utf8');
const out = `'use strict';\n// MemoryBrain para Obsidian. Generado por scripts/build.mjs desde src/: no editar a mano.\n\n${core}\n${plugin}`;
writeFileSync(new URL('../main.js', import.meta.url), out);
console.log(`main.js: ${out.length} caracteres`);
