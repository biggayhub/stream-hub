# Stream Hub

Installs, updates and backs up Mike's stream tools, like a small Creative Cloud for the stream setup.

- **Apps:** every repo on the account with a `streamhub.json` shows up. One click installs it into `Stream/Tools/<App>/`, and updates keep the app's `data/` folder (settings, logins, logs).
- **Backups:** each app (except Hub itself, whose data holds the GitHub sign-in)'s `data/`, OBS settings (`~/.config/obs-studio`) and chosen asset folders (`Stream/Stingers`, `Stream/model`, …) are packed, encrypted on the PC with a recovery password (AES-256-GCM, key from scrypt N=2^17, r=8, p=1), and uploaded to the private `stream-backups` repo as release files. Unchanged items aren't uploaded again. Daily while Hub runs in the tray.
- **Restore:** on a fresh PC, install Hub, sign in, pick a backup, type the recovery password. Missing apps are reinstalled and everything is put back; anything replaced is kept as `…before-restore-<date>`.

## Install (no terminal)

Download `stream-hub-linux-x64.tar.gz` and `Install-Stream-Hub.desktop` from the latest release into Downloads, then double-click the .desktop file. Or unpack the tar.gz in Dolphin, double-click `streamhub` and press **Install**.

## Install from a terminal

```
curl -fsSL https://raw.githubusercontent.com/biggayhub/stream-hub/main/install.sh | sh
```

## Making apps that work with Hub

See [docs/MAKING-APPS.md](docs/MAKING-APPS.md). It's written so it can be pasted into ChatGPT.

## Developing

```
npm install
npm start          # run from source
npm test           # encryption, install/update, backup → wipe → restore
npm run dist:linux # tar.gz + pacman in dist/
```

Releases: bump `version` in package.json and push to main. The Release workflow builds and publishes `v<version>`.

Sign-in uses a GitHub OAuth app with Device Flow; its Client ID goes in `src/main/config.js` (or Settings).
