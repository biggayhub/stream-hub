# stream-hub development handoff

## Baseline
- Source repository: stream-hub
- Default branch inspected: main
- Baseline commit: `629525d8b3331ab7d2e1fb4e307910af9b4e2224`
- No reliable version value recorded from the inspected root metadata; verify the applicable live build/release manifest before runtime work.
- Architecture: Electron Stream Hub manager, package/update workflow, encrypted backups and restore; docs/MAKING-APPS.md is the packaging contract.

## Development and release
Read README.md and docs/MAKING-APPS.md. Preserve install/update/restore behavior, stable package identities, existing data directories, migration backups, encrypted backup and sign-in boundaries. Never access or send real recovery passwords, backups or app login data to reviewers.

## Verification
npm test for encryption, install/update and restore; local packaging only as needed. Do not run release or backup actions against real accounts for tests.

## Current handoff
This initial handoff records the inspected source baseline, not a claim that the application is built, tested, deployed or up to date in production. The proposed governance change adds documentation only; no source behavior, version, authentication, settings, workflow, deployment or release files are changed. Existing runtime issues and device results were not assessed. Before future application work, retrieve current source and verify the latest version, read all existing rules and run the required checks. Record actual test evidence and outstanding work here; obtain explicit owner approval before any merge or deployment.
