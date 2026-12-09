# MemoryBrain for Obsidian

Brings the memory your AI keeps in [MemoryBrain](https://memorybrain.ai/) into your vault as plain Markdown files, so you can read and check it where you already work. ChatGPT, Claude and your phone keep using the same memory through MemoryBrain's remote MCP server.

> **Two-way sync (0.2).** Edits in `MemoryBrain/Literature Notes/` and `MemoryBrain/Projects/` go back to MemoryBrain a few seconds after you stop typing: editing a note, renaming it (changes its title), writing a new one, deleting it, ticking or adding a task in a project. If a note changed in both places, your version wins and the server's copy goes to `MemoryBrain/Pending/`. If many notes disappear at once, they are not deleted from your memory: they are downloaded again. `MemoryBrain/Dossiers/`, `MemoryBrain/Search Terms/` and `MemoryBrain/Mentors/` are read-only. Each note links to its dossier, its mentor, the notes extracted with it and the search terms it shares with other notes; each project lists its related notes, so the graph view shows how your memory connects.

## What you get

```
MemoryBrain/
  Literature Notes/  one note per file (type: literature): source, mentor and search terms as links, quote, body, your additions
  Dossiers/          one file per source (type: dossier), with links to its notes
  Search Terms/      one page per term shared by two or more notes (type: search-term)
  Mentors/           one page per author you have read (type: mentor)
  Projects/          one file per project (type: project-status): status, next step, tasks as checkboxes, decisions, gotchas, related notes
  Pending/           the server's copy when a note changed in both places

The layout and the frontmatter follow the conventions of an Open Brain vault: the file name is the title, the
properties hold the links, and `mb_id` is the id MemoryBrain uses to recognise a note after you rename it.
```

The plugin only touches the `MemoryBrain/` folder. Nothing else in your vault is read or sent anywhere.

## Disclosures

- **Account required.** You need a MemoryBrain account.
- **Paid service.** MemoryBrain has no free plan, so you need a paid plan to use the plugin.
- **Network use.** The plugin connects to `app.memorybrain.ai` (or the server you set) to sign you in, download your memory and send back what you edit in `MemoryBrain/Literature Notes/` and `MemoryBrain/Projects/`. Nothing outside the `MemoryBrain/` folder is read or sent.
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
