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
