# MemoryBrain for Obsidian

Brings the memory your AI keeps in [MemoryBrain](https://memorybrain.ai/) into your vault as plain Markdown files, so you can read and check it where you already work. ChatGPT, Claude and your phone keep using the same memory through MemoryBrain's remote MCP server.

> **Two-way sync (0.2).** Edits in `MemoryBrain/Notas/` and `MemoryBrain/Proyectos/` go back to MemoryBrain a few seconds after you stop typing: editing a note, renaming it (changes its title), writing a new one, deleting it, ticking or adding a task in a project. If a note changed in both places, your version wins and the server's copy goes to `MemoryBrain/Pendientes/`. If many notes disappear at once, they are not deleted from your memory: they are downloaded again. `MemoryBrain/Fuentes/` and `MemoryBrain/Términos/` are read-only. Each note links to its source, to the notes extracted with it and to the pages of the terms it shares with other notes; each project lists its related notes, so the graph view shows how your memory connects.

## What you get

```
MemoryBrain/
  Notas/       one note per file, in the Provenance notes format (origin in the frontmatter, quote, body, your additions)
  Fuentes/     one file per source, with links to its notes
  Proyectos/   one file per project: status, next step, tasks as checkboxes, decisions, gotchas and progress
```

The plugin only touches the `MemoryBrain/` folder. Nothing else in your vault is read or sent anywhere.

## Disclosures

- **Account required.** You need a MemoryBrain account.
- **Paid service.** MemoryBrain has no free plan, so you need a paid plan to use the plugin.
- **Network use.** The plugin connects to `app.memorybrain.ai` (or the server you set) to sign you in and download your memory. It sends no data from your vault in this version.
- **Privacy.** The plugin has no telemetry. The server keeps usage counts, as its [privacy policy](https://app.memorybrain.ai/privacidad) explains.
- **Sign-in tokens.** The tokens are stored in the plugin's `data.json` inside your vault's `.obsidian` folder. Don't share that file. **Disconnect** in the settings forgets them.

## How it works

1. Go to **Settings → MemoryBrain → Connect to MemoryBrain**. Your browser opens, you sign in with your MemoryBrain account, and the browser sends you back to Obsidian through an `obsidian://memorybrain-auth` link. Sign-in uses OAuth with PKCE, the same sign-in as the MemoryBrain connector in ChatGPT and Claude.
2. The plugin downloads your memory when Obsidian opens, every few minutes (10 by default, or 0 for manual only) and whenever you run **Sync now** from the command palette.
3. The plugin knows the fingerprint of every file it downloaded:
   - A file that changed on the server is updated.
   - A renamed note is moved, and Obsidian updates the links to it.
   - A deleted note goes to your trash.
   - A file you edited is never overwritten, moved or deleted. The same goes for a file that was already there before you installed the plugin.

Works on desktop and mobile: it uses only Obsidian's APIs (`requestUrl`, `Vault`, `FileManager`), no Node.js.

## Development

```bash
npm run build   # src/core.js + src/plugin.js → main.js (no dependencies, not minified)
npm test        # sync logic against a fake server and vault
APP_DIR=../memorybrain-app npm run e2e   # end to end against the real MemoryBrain server, in memory
```

To install by hand, copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/memorybrain/` and enable the plugin.

## License

[MIT](LICENSE)
