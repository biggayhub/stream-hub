# Making apps that Stream Hub can install, update and remove

## Paste this to the AI first

> I use **Stream Hub** to install, update and remove my stream tools. Build this app so it follows the Stream Hub rules below exactly. Give me the finished app as **one .zip file** I can download, containing a single folder with the app and a `streamhub.json` at its top. I must never need a terminal: no commands to run, no `pip install`, no `npm install`, no `sudo`. Everything the app needs has to be inside the zip, and it has to start from Stream Hub's Open button. Save all settings, logins and logs only in the `data` folder inside the app's folder. I'm on Garuda Linux (Arch-based) with KDE Plasma (Wayland). Use a polished, dark, Apple-like design. When you change the app later, raise the `version` in `streamhub.json` and give me a new zip. **If I already had this app installed some other way** (for example in ~/Downloads, ~/.config or ~/.local, with its own menu entry, autostart, KDE shortcut or background service), follow the "Moving an app that's already installed" section: on first run it must copy my old settings and logins into `data/`, keep a backup of the old files, and only then clean up the old install.

Then paste the rest of this document under it.

---

## How Mike uses it (no terminal)

| To… | Mike does this in Stream Hub |
|---|---|
| **Install** | Apps → **Install from a file…** → picks the .zip. The app appears in the list and in the app menu. |
| **Update** | Same button with the newer .zip. Stream Hub swaps in the new files and keeps the `data` folder (settings, logins). If the app is open, Stream Hub closes it (SIGTERM, so save settings on exit) and starts the new version; while OBS is open it waits and shows a Restart button instead. If the app lives on GitHub, an **Update** button appears by itself. |
| **Remove** | Apps → **⋯** next to the app → **Uninstall…**. Its settings are kept unless he ticks "Also delete its settings and login". |
| **Open** | The **Open** button, or the app menu. |
| **Back up** | Automatic: Stream Hub backs up every app's `data` folder (encrypted). |

## Rules for the app

1. **One folder, one zip.** The zip holds one folder (any name). Inside it, at the top: `streamhub.json`, the app's files, and nothing that has to be installed separately.
2. **No terminal, no installs.** Don't ask Mike to run commands. Don't depend on packages that aren't on a normal Garuda KDE system.
   - Good choices: a **single HTML page** (opened in the browser or used as an OBS browser source), a **Python 3 script using only the standard library** (`tkinter`, `http.server`, `json`, `urllib`…), a **prebuilt AppImage**, or a **packaged Electron app** (built by the GitHub workflow below, not on Mike's PC).
   - If Python needs extra packages, bundle them in the zip (e.g. a `vendor/` folder added to `sys.path`), never `pip install`.
3. **Save everything in `data/`.** Settings, logins, tokens, history and logs go in the `data` folder inside the app's own folder, found from where the app is, not the current folder or `~`:
   - Python: `DATA = Path(__file__).resolve().parent / "data"; DATA.mkdir(exist_ok=True)`
   - Node / Electron (packaged): `path.join(path.dirname(process.execPath), 'data')`, and in Electron call `app.setPath('userData', thatFolder)` before the app is ready.
   - HTML page: `localStorage`, plus an "Export settings" button that saves a file into `data/`.
   Never write to `~/.config`, the home folder, or anywhere else. Anything outside `data/` is replaced on update and isn't backed up.
4. **Keep backups small.** Backups upload over Mike's slow connection, so `data/` should hold only what can't be recreated: settings, logins, history. If the app embeds a browser engine (Electron/Chromium profiles), downloads models, or keeps caches, put those in their own subfolder of `data/` (e.g. `data/engine/`) and list it in `backupExclude`. Stream Hub already skips common caches (`Cache`, `GPUCache`, `Code Cache`, `Service Worker`, crash reports, `*.log`), but anything else large must be listed.
5. **No secrets in the code.** Twitch Client IDs, tokens and passwords are typed into the app by Mike and saved in `data/`. Never put them in the zip, the code or a log.
6. **Starts from the folder.** The `run` command in `streamhub.json` is run from inside the app's folder. If it's a script, make sure it is a plain command like `python3 main.py` (Stream Hub also marks `./something` as executable for you).

## Moving an app that's already installed

Some of Mike's apps were installed before Stream Hub, in places like `~/Downloads/<App>`, `~/.config/<App>`, `~/.local/share/<App>` or `~/.local/bin`, often with their own app-menu entry, autostart entry, KDE shortcut or systemd user service. When you make such an app work with Stream Hub, add a **one-time migration** that runs the first time the new version starts from Stream Hub. Mike must not have to do anything by hand.

**1. Find the old install.** First ask Mike (or check the old code) where the old version kept its things, and list every location in the code:
- Settings, logins, tokens, history: e.g. `~/.config/<App>/`, `~/.local/share/<App>/`, a file next to the old program.
- Old program files: e.g. `~/Downloads/<App>/`, `~/.local/bin/<app>`, `~/Applications/<App>.AppImage`.
- App-menu entries: `~/.local/share/applications/*.desktop` whose `Exec=` points at the old program.
- Autostart: `~/.config/autostart/*.desktop` for the app.
- KDE shortcuts: `.desktop` files made for hotkeys (also in `~/.local/share/applications/`), and entries for them in `~/.config/kglobalshortcutsrc`.
- Background services: `~/.config/systemd/user/<app>.service`.

**2. Copy settings in.** Copy (don't move) the old settings and logins into the new `data/` folder, converting the format if it changed. Only copy if `data/` doesn't already have them, so it never overwrites newer settings. Check the copy worked (files exist, JSON parses, sizes match) before going on.

**3. Keep a backup.** Before deleting anything, put the old files in a zip or folder at `data/migrated-backup-<date>/` (settings, the old `.desktop` files, the old service file). Never delete anything that wasn't copied and backed up.

**4. Clean up the old install, only after steps 2 and 3 worked:**
- Delete the old menu, autostart and hotkey `.desktop` files that point at the old program, so there are no duplicate menu entries or a second copy starting at login. Stream Hub makes the new menu entry itself.
- For a systemd user service: stop and disable it (`systemctl --user disable --now <app>.service`), then remove the file. Only if the app really needs a background service, install a new one pointing at the new folder.
- KDE hotkeys: if the old shortcuts launched the old program, recreate the same hotkey `.desktop` files pointing at the new folder before removing the old ones, so Mike's key bindings keep working. Don't edit `kglobalshortcutsrc` by hand unless you're sure; matching file names keep the bindings.
- Delete the old program files and old settings folder last. (The backup from step 3 is kept.)
- The app does all of this itself in code. Never ask Mike to run commands.

**5. Run once, and say what happened.** Write `data/migrated.json` with the date and what was moved and removed, and skip the migration if it exists. Show Mike a short message in the app the first time, such as "Moved your settings from the old install and removed the old copy." If anything failed, leave the old install alone and say so.

## streamhub.json

```json
{
  "id": "chat-wheel",
  "name": "Chat Wheel",
  "version": "1.0.0",
  "description": "Spin a wheel of chatters on stream.",
  "folder": "ChatWheel",
  "run": "python3 main.py",
  "icon": "icon.png",
  "data": ["data"],
  "backupExclude": ["engine", "browser"]
}
```

| Field | Needed? | What it means |
|---|---|---|
| `name` | yes | Name in Stream Hub and the app menu. |
| `run` **or** `open` | yes | `run`: command that starts the app, run inside its folder (`python3 main.py`, `./chat-wheel`, `./ChatWheel.AppImage`). `open`: a file or web address to open in the browser instead (`index.html`). |
| `version` | yes | Like `1.0.0`. Raise it for every new zip so Stream Hub knows it's newer. |
| `id` | recommended | Short lowercase name with dashes. **Keep it the same forever**: it's how Stream Hub knows a new zip updates the old app. |
| `description` | recommended | One sentence. |
| `folder` | optional | Folder name under `Stream/Tools/`. Defaults to the name. Keep it the same forever too. |
| `icon` | optional | Square PNG (512×512) inside the app folder. |
| `data` | optional | Folders to keep on update and back up. Default `["data"]`. |
| `backupExclude` | recommended | Things inside `data` that should **not** be backed up because the app can recreate them: browser-engine profiles, caches, downloaded models, temp files. Names without `/` match anywhere (`"Cache"`, `"*.tmp"`); names with `/` are paths inside the data folder (`"engine"`, `"browser/Default"`). |
| `setup` | optional | A command run once after each install/update. It must finish by itself. |
| `menu` | optional | `false` to skip the app-menu entry. |

## Where things end up

```
~/Desktop/projects/Stream/Tools/
  StreamHub/          Stream Hub
  OneScreen/          each app in its own folder
  ChatWheel/
    streamhub.json
    main.py
    icon.png
    data/             settings, logins, logs: kept on update, backed up, kept on uninstall
```

## Optional: automatic updates through GitHub

For apps Mike wants to update with one click, the app can live in a GitHub repo on Mike's account (he can create it and upload files on github.com with **Add file → Upload files**, no terminal):

- Put `streamhub.json` at the top of the repo. Stream Hub finds every repo of Mike's that has one.
- Add this workflow as `.github/workflows/release.yml`. Whenever `version` in `streamhub.json` goes up, GitHub builds a release and Stream Hub shows **Update**.

```yaml
name: Release
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: write
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - id: v
        env: { GH_TOKEN: "${{ github.token }}" }
        run: |
          VERSION=$(jq -r .version streamhub.json)
          echo "tag=v$VERSION" >> "$GITHUB_OUTPUT"
          gh release view "v$VERSION" >/dev/null 2>&1 && echo "skip=true" >> "$GITHUB_OUTPUT" || true
      # Packs the repo (minus .git and .github) into a .tar.gz. Replace with a real build if the app needs one.
      - if: steps.v.outputs.skip != 'true'
        run: |
          mkdir -p dist/app
          rsync -a --exclude .git --exclude .github --exclude dist ./ dist/app/
          tar -czf "dist/${{ github.event.repository.name }}-linux-x64.tar.gz" -C dist app
      - if: steps.v.outputs.skip != 'true'
        env: { GH_TOKEN: "${{ github.token }}" }
        run: gh release create "${{ steps.v.outputs.tag }}" --target "$GITHUB_SHA" --notes "$(git log -1 --format=%B)" dist/*.tar.gz
```

For Electron apps, build with electron-builder's Linux `tar.gz` target in the workflow and add `"extraFiles": [{"from": "streamhub.json", "to": "streamhub.json"}]` so the file sits next to the program.

## Checklist for the AI before handing over the zip

- [ ] One .zip, one folder inside, `streamhub.json` at the top of that folder with `name`, `version`, `id`, and `run` or `open`
- [ ] Runs with nothing to install and no terminal on Garuda KDE
- [ ] Every setting, login and log is saved in the app's own `data/` folder
- [ ] Anything big the app can recreate (browser profile, caches, models) is listed in `backupExclude`
- [ ] No secrets in the files
- [ ] `id` and `folder` unchanged from the previous version, `version` raised
- [ ] If it replaces an older install: one-time migration copies settings into `data/`, keeps a backup, then removes the old program, menu, autostart, shortcut and service files
