# MemoryBrain for Obsidian

Brings the memory your AI keeps in [MemoryBrain](https://memorybrain.ai/) into your vault as plain Markdown files, so you can read and check it where you already work. ChatGPT, Claude and your phone keep using the same memory through MemoryBrain's remote MCP server.

> **Two-way sync.** Edits to your notes and projects go back to MemoryBrain a few seconds after you stop typing: editing a note, renaming it (changes its title), writing a new one, deleting it, moving it to a project with `project: "[[Name]]"`, ticking or adding a task in a project. If a note changed in both places, your version wins and the server's copy goes to `MemoryBrain/Pending/`. If many notes disappear at once, they are not deleted from your memory: they are downloaded again. Dossiers, mentors and each project's decisions, gotchas and learnings are read-only: they change from the chat.

## What you get

```
MemoryBrain/
  Literature Notes/  ideas from authors (type: literature): dossier, mentor, quote, body, your additions
  Fleeting Notes/    your own notes that belong to no project (type: fleeting)
  Permanent Notes/   your confirmed criteria (type: permanent)
  Research/          syntheses (type: synthesis)
  Dossiers/          one file per external source (type: dossier), with links to its notes
  Mentors/           one page per author you have read (type: mentor)
  Projects/<name>/
    <name>.md        status, next step, tasks as checkboxes, related notes (type: project-status)
    Context/
      Tech/          your notes for this project (type: reference), editable
      Tech/gotchas/  Got-… (type: gotcha), read-only
      decision-logs/ DL-… (type: decision-log), read-only
      observations/  OB-… learnings (type: observation), read-only
  Pending/           the server's copy when a note changed in both places
```

The layout and the frontmatter follow the conventions of an Open Brain vault, and each project is laid out like a
company brain's `Context/`. The file name is the title, the properties hold the links, and `mb_id` is the id
MemoryBrain uses to recognise a note after you rename it. Search terms stay as plain text in `search_terms`.

The plugin only touches the `MemoryBrain/` folder. Nothing else in your vault is read or sent anywhere.

## Disclosures

- **Account required.** You need a MemoryBrain account.
- **Paid service.** MemoryBrain has no free plan, so you need a paid plan to use the plugin.
- **Network use.** The plugin connects to `app.memorybrain.ai` (or the server you set) to sign you in, download your memory and send back what you edit in your notes and projects inside `MemoryBrain/`. Nothing outside the `MemoryBrain/` folder is read or sent.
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
