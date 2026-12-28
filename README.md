# Memory Brain for Obsidian

What you ask ChatGPT or Claude to save lands in your vault as Markdown notes, and what you edit in those notes goes back.

[Memory Brain](https://memorybrain.ai/en/) is a memory that ChatGPT, Claude and other AI apps share through a remote MCP server. This plugin keeps a copy of it in one folder of your vault, `MemoryBrain/`. It works the opposite way to plugins that give an AI access to your vault: nothing outside that folder is read or sent, except a note you choose to send with a command.

![A note saved from a chat, open in Obsidian with its source, author and quote](docs/note.png)

**To send one of your own notes,** open it and choose **Send this note to Memory Brain** in its three-dot menu or in the command palette. The plugin copies its text (not its properties or attachments) to `MemoryBrain/Fleeting Notes/` and uploads it. Your original stays as it was, and the two are not linked afterwards.

**It does not** import your existing notes in bulk, tag them, or write notes on its own. Only what you save in Memory Brain comes in.

> **Two-way sync.** Edits to your notes and projects go back to Memory Brain a few seconds after you stop typing: editing a note, renaming it (changes its title), writing a new one, deleting it, moving it to a project with `project: "[[Name]]"`, ticking or adding a task in a project. If a note changed in both places, your version wins and the server's copy goes to `MemoryBrain/Pending/`. If more than five notes disappear at once, or all of them, they are not deleted from your memory: they are downloaded again. Dossiers, mentors and each project's decisions, gotchas and learnings are read-only: they change from the chat.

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

The file name is the title, the properties hold the links, and `mb_id` is the id
Memory Brain uses to recognise a note after you rename it. Search terms stay as plain text in `search_terms`.
Folder and property names are in English. Your notes stay in the language you wrote them in, and the headings inside
project files are in Spanish for now (`## Estado`, `## Siguiente paso`, `## Tareas`): keep them as they are, because the
plugin uses them to read your edits.

The plugin only touches the `MemoryBrain/` folder. Nothing else in your vault is read or sent anywhere, except a note you send with **Send this note to Memory Brain**.

## Disclosures

- **Account required.** You need a Memory Brain account.
- **Paid service.** The plugin is free, but Memory Brain is a paid service. Nothing is charged while the beta lasts, and the founders' group gets six months free. See the [current prices](https://memorybrain.ai/en/).
- **Network use.** The plugin connects to `app.memorybrain.ai` (or the server you set) to sign you in, download your memory and send back what you edit in your notes and projects inside `MemoryBrain/`. Nothing outside the `MemoryBrain/` folder is read or sent, except the open note when you choose **Send this note to Memory Brain**.
- **Privacy.** The plugin has no telemetry. The server keeps usage counts, as its [privacy policy](https://app.memorybrain.ai/privacidad) explains.
- **Sign-in tokens.** The tokens are stored in the plugin's `data.json` inside your vault's `.obsidian` folder. Don't share that file, and leave it out if you publish your vault or keep it in a public repository. **Disconnect** in the settings forgets them.

## How it works

1. Go to **Settings → Memory Brain → Connect to Memory Brain**. Your browser opens, you sign in with your Memory Brain account, and the browser sends you back to Obsidian through an `obsidian://memorybrain-auth` link. Sign-in uses OAuth with PKCE, the same sign-in as the Memory Brain connector in ChatGPT and Claude.
2. The plugin downloads your memory when Obsidian opens, every few minutes (10 by default, or 0 for manual only) and whenever you run **Sync now** from the command palette.
3. The plugin knows the fingerprint of every file it downloaded:
   - A file that changed on the server is updated.
   - A renamed note is moved, and Obsidian updates the links to it.
   - A deleted note goes to your trash.
   - A file you edited is never overwritten, moved or deleted. The same goes for a file that was already there before you installed the plugin.

The same vault on two devices (Obsidian Sync, iCloud) does not duplicate notes: a file that another device brought in is recognised by its `mb_id`. One vault holds one account: to connect another one, move the `MemoryBrain/` folder out first.

It uses only Obsidian's APIs (`requestUrl`, `Vault`, `FileManager`), no Node.js or Electron, so it is not limited to desktop.

## Development

```bash
npm run build   # src/core.js + src/plugin.js → main.js (no dependencies, not minified)
npm test        # sync logic against a fake server and vault
APP_DIR=../memorybrain-app npm run e2e   # end to end; needs the server's code, which is not public
```

To install by hand, copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/memorybrain/` and enable the plugin.

## En español

Lo que pides a ChatGPT o Claude que guarde en Memory Brain aparece en tu vault como notas en Markdown, dentro de la carpeta `MemoryBrain/`, y lo que editas ahí vuelve. No lee ni envía nada de fuera de esa carpeta, salvo la nota abierta cuando ejecutas «Enviar esta nota a Memory Brain», y no importa ni etiqueta las notas que ya tenías. Hace falta una cuenta de [Memory Brain](https://memorybrain.ai/), que es de pago. El plugin sale en español si Obsidian está en español.

## Author

Built by **Carlos Moya** ([@csmoya](https://github.com/csmoya)), who also builds Memory Brain. Two-way sync is where
notes get lost, so every rule above leans the same way: when in doubt, nothing is deleted. The sync logic is tested
against a fake server and vault (`npm test`) and end to end against the real server (`npm run e2e`).

## License

[MIT](LICENSE)
