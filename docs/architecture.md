# Maax desktop architecture

**The UI and MaaCore never share a process.** The [Native Shell app](../native/README.md) has two executables:

```text
Maax: NSH TSX → maax-native Rust extension
                    │ private framed pipes per device
                    └─ maax-host → libMaaCore.so / MaaCore.dll
```

`native/App.tsx` and `native/src/` use NSH signals and components. [src/shared](../src/shared/) contains pure task builders, history, log formatting, translations and the TypeScript projections used by the UI. Rust validates persistent data and handles blocking work.

- `native/ext/maax-native` exposes explicit operations for the desktop, plans
  and diagnostics, Copilot and tools. Blocking work runs off the UI thread.
- `native/crates/profile` owns `config/` directly under NSH's app data directory,
  locked atomic writes, read-only Electron import and local scheduling rules.
  Before opening the core registry it moves a legacy `native/config/` only if
  the destination is absent. Existing asset paths remain valid. At startup Rust
  validates history but sends only the latest run per device to the UI; the
  history page requests the full list. Ordinary commands skip the history file.
- `native/crates/cores` uses ureq, zip, tar and flate2 for staged installations
  and resources. Updates back up changed files and verify hashes before undo.
- `native/crates/engine` starts **one child per connected device**. Only the
  `maax-host` binary loads MaaCore via libloading. Private framed pipes carry
  commands, screenshots and queued callbacks. A failed transport is retired,
  never replayed. The extension persists terminal runs by ID. The UI drains
  callbacks every 500 ms during a run and checks idle hosts every five seconds.
  No polling timer runs for disconnected devices.

[scripts/native.mjs](../scripts/native.mjs) adds the matching host to the NSH directory. [scripts/package-linux.sh](../scripts/package-linux.sh) keeps this directory layout in both the portable archive and the mounted AppImage. The AppImage's `AppRun` links directly to the runner; no shell, extraction or development paths are needed on startup.

See [migration status](../native/MIGRATION.md) for profile compatibility and open validation work.
