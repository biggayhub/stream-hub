# Making an app that works with Stream Hub

Paste this whole document into ChatGPT (or any AI helper) when you ask it to build a stream tool, and say "make it work with Stream Hub". Following it means Stream Hub can install the tool, update it, add it to the app menu, and back up its settings and login.

## The short version

1. The app lives in **its own folder**, and everything it saves (settings, logins, tokens, logs, history) goes in a **`data` folder inside that folder**. Never save to `~/.config`, the home folder or anywhere else.
2. The folder has a **`streamhub.json`** file at the top (see below).
3. The code is in a **GitHub repo** on Mike's account, with the same `streamhub.json` at the root of the repo.
4. Each version is published as a **GitHub release** with the Linux build attached as a `.tar.gz` (or `.zip` or `.AppImage`).

That's it. Stream Hub finds every repo on the account that has a `streamhub.json`.

## Where things go on Mike's PC

```
~/Desktop/projects/Stream/
  Tools/
    StreamHub/            Stream Hub itself
    OneScreen/            one app = one folder
      streamhub.json
      onescreen           the program
      data/               settings, login, logs: kept on updates and backed up
    <YourApp>/
      streamhub.json
      ...
      data/
    downloads/            temporary downloads (Mike clears it out)
  Stingers/  model/       stream assets (backed up by Stream Hub)
```

Mike runs **Garuda Linux (Arch-based), KDE Plasma on Wayland**, his shell is **fish**, and he is not comfortable in a terminal. Apps must start by double-clicking or from the app menu, with no terminal steps. Use a polished dark, Apple-like look.

## streamhub.json

Put this file at the root of the repo **and** at the top of the build (inside the `.tar.gz`). Only `name` and `run` (or `open`) are really needed.

```json
{
  "id": "chat-wheel",
  "name": "Chat Wheel",
  "description": "Spin a wheel of chatters on stream.",
  "folder": "ChatWheel",
  "run": "./chat-wheel",
  "icon": "assets/icon.png",
  "data": ["data"]
}
```

| Field | What it means |
|---|---|
| `id` | Short lowercase name, letters, numbers and dashes. Must be unique. |
| `name` | Name shown in Stream Hub and the app menu. |
| `description` | One sentence shown under the name. |
| `folder` | Folder name under `Stream/Tools/`. Defaults to the name. |
| `run` | Command that starts the app, run from inside the app's folder, e.g. `./my-app`, `python3 main.py`, `./MyApp.AppImage`. |
| `open` | Instead of `run`: a file or web address to open in the browser, e.g. `index.html` for an HTML tool or OBS browser-source page. |
| `icon` | Path to a square PNG (512×512 is best) **in the repo**. Shown in Stream Hub and the app menu. |
| `data` | Folders to keep when updating and to include in backups. Default `["data"]`. Paths starting with `~/` are outside the app folder (avoid these if you can). |
| `setup` | Optional command run once after each install or update. It must finish by itself (don't start the app's window from it). |
| `asset` | Optional pattern to pick which release file is the Linux build, if there are several. |
| `desktopId` | Optional. If the app makes its own app-menu entry, its file name without `.desktop`, so it isn't listed twice. |
| `menu` | Set to `false` to not add an app-menu entry. |

## Saving settings: the `data` folder

Work out the data folder from where the program itself is, not from the current directory or the home folder:

- **Node / Electron:** `path.join(path.dirname(process.execPath), 'data')` when packaged. For Electron, call `app.setPath('userData', thatFolder)` before the app is ready, and send caches elsewhere: `app.setPath('sessionData', path.join(app.getPath('cache'), '<AppName>'))`.
- **Python:** `Path(sys.argv[0]).resolve().parent / "data"` (or `Path(__file__).resolve().parent / "data"`).
- **HTML / browser source:** use `localStorage`, or have the user export settings to a file in `data/`.

Create the folder if it's missing. Stream Hub also creates it on install.

Logins (Twitch tokens etc.) go in `data/` too. Stream Hub encrypts backups before uploading, so that's safe. Never write tokens into the code, the repo or logs.

## Updates

Stream Hub compares the installed version with the newest GitHub release and offers **Update**. On update it unpacks the new build into a fresh folder, moves the `data` folders across, and swaps the folders. So:

- Release tags are versions: `v1.2.0` (the `v` is optional). Bump the version for every release.
- The build is a `.tar.gz` (best), `.zip` or `.AppImage`, built for **Linux x64**. It may contain one top folder (e.g. `chat-wheel-1.2.0/`); Stream Hub unwraps it.
- Don't rely on files the user changed inside the app folder outside `data/`: they are replaced on update.

### Publishing releases automatically

Add this GitHub Actions workflow as `.github/workflows/release.yml`. Whenever the version changes, it builds and publishes a release. Change the build step for your kind of app.

```yaml
name: Release
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: write
jobs:
  linux:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - id: v
        env: { GH_TOKEN: "${{ github.token }}" }
        run: |
          VERSION=$(jq -r .version streamhub.json)   # or read package.json / pyproject.toml
          echo "tag=v$VERSION" >> "$GITHUB_OUTPUT"
          gh release view "v$VERSION" >/dev/null 2>&1 && echo "skip=true" >> "$GITHUB_OUTPUT" || true
      # --- build: replace with your app's build. It must produce a .tar.gz in dist/ ---
      - if: steps.v.outputs.skip != 'true'
        run: |
          mkdir -p dist/app
          cp -r streamhub.json src assets dist/app/     # files the app needs
          tar -czf "dist/${{ github.event.repository.name }}-linux-x64.tar.gz" -C dist app
      - if: steps.v.outputs.skip != 'true'
        env: { GH_TOKEN: "${{ github.token }}" }
        run: gh release create "${{ steps.v.outputs.tag }}" --target "$GITHUB_SHA" --notes "$(git log -1 --format=%B)" dist/*.tar.gz
```

For apps with no build step (Python, HTML, scripts), keep a `"version"` in `streamhub.json` and the workflow above works as is. For Electron, use electron-builder's `tar.gz` Linux target and add `"extraFiles": [{"from": "streamhub.json", "to": "streamhub.json"}]` so the file sits next to the program.

## Checklist for the AI

- [ ] `streamhub.json` at the repo root and in the build, with `name`, `run` (or `open`), `icon`, `data`
- [ ] Every setting, login and log is saved under the app's own `data/` folder
- [ ] Starts without a terminal; no `sudo`; works on Arch/Garuda KDE Wayland
- [ ] Release tag = version, Linux x64 `.tar.gz` attached (workflow above)
- [ ] No secrets in the repo; Twitch Client IDs and tokens are entered in the app and saved in `data/`
