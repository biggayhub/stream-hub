# Making apps that Stream Hub can install, update and remove

## Paste this to the AI first

> I use **Stream Hub** to install, update and remove my stream tools. Build this app so it follows the Stream Hub rules below exactly. Give me the finished app as **one .zip file** I can download, containing a single folder with the app and a `streamhub.json` at its top. I must never need a terminal: no commands to run, no `pip install`, no `npm install`, no `sudo`. Everything the app needs has to be inside the zip, and it has to start from Stream Hub's Open button. Save all settings, logins and logs only in the `data` folder inside the app's folder. I'm on Garuda Linux (Arch-based) with KDE Plasma (Wayland). Use a polished, dark, Apple-like design. When you change the app later, raise the `version` in `streamhub.json` and give me a new zip.

Then paste the rest of this document under it.

---

## How Mike uses it (no terminal)

| To… | Mike does this in Stream Hub |
|---|---|
| **Install** | Apps → **Install from a file…** → picks the .zip. The app appears in the list and in the app menu. |
| **Update** | Same button with the newer .zip. Stream Hub swaps in the new files and keeps the `data` folder (settings, logins). If the app lives on GitHub, an **Update** button appears by itself. |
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
4. **No secrets in the code.** Twitch Client IDs, tokens and passwords are typed into the app by Mike and saved in `data/`. Never put them in the zip, the code or a log.
5. **Starts from the folder.** The `run` command in `streamhub.json` is run from inside the app's folder. If it's a script, make sure it is a plain command like `python3 main.py` (Stream Hub also marks `./something` as executable for you).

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
  "data": ["data"]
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
- [ ] No secrets in the files
- [ ] `id` and `folder` unchanged from the previous version, `version` raised
