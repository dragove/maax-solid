---
name: maax-maintenance
description: Use for Maax NSH state, Rust extension or profile changes, MaaCore host and callbacks, logs, scheduled tasks, packaging and release CI.
---

# Maax maintenance

## UI and bridge

- Start at [store.ts](../../../native/src/store.ts) for device, plan and run state. Follow the [NSH skill](../nsh/SKILL.md) for signal ownership and list identity. Check the headless test log for debug-only signal-write warnings even when tests pass. Audit matching effects and verify the affected interactions after a fix.
- Keep [src/shared](../../../src/shared/) pure. Use relative imports from TSX and type-only imports for [types.ts](../../../src/shared/types.ts). These are UI projections, not validators. Update Rust validation, deserialization defaults and the projections together. Test previously saved JSON as well as new data.
- Expose specific operations from [maax-native](../../../native/ext/maax-native/src/lib.rs). Resolve the NSH profile on the engine thread; move file I/O, network, compression and host calls into blocking work. Use system pickers for external paths. Keep diagnostics local.
- Core transfers and device connections have separate busy states. Do not freeze unrelated editing. Active runs prevent changing the core. Tray visibility, close behavior and tray language track settings; a failed tray cannot leave an invisible app running.

## Data and execution

- [Profile](../../../native/crates/profile/src/storage.rs): lock and atomically replace files under the NSH data directory. Legacy native config moves only if the destination is absent. Electron import is explicit, read-only and only into an empty profile. Never test against a user's profile.
- [Cores](../../../native/crates/cores/src/lib.rs): preserve Windows DLL/ZIP and Linux SO/TAR.GZ handling even though CI ships Linux only. Check download completeness and supplied digests before staging. Verify rollback keeps the previous files and registry on failure. Directory imports are in place, not disposable copies.
- Only [maax-host](../../../native/crates/engine/src/main.rs) loads MaaCore. Callbacks enqueue owned messages; never block, call the core or manage lifetimes in the callback. Do not retry a run after a lost transport. Exercise new host operations with the [fake core and ADB](../../../native/crates/engine/tests/host.rs).
- [Sessions](../../../native/ext/maax-native/src/sessions.rs) own run completion. Verify one terminal history entry across failure, completion, stop and shutdown. Claim scheduled occurrences on disk before connecting; preserve the local-time two-hour window and restart deduplication.
- [Log formatting](../../../src/shared/log-format.ts) uses payload semantics, not message IDs alone. Expected branch exits are not actionable errors. Use existing extra-info callbacks for OperBox and Depot. Keep independent Copilot batches separate from daily plans; MaaCore has one difficulty flag, `is_raid`.

## NSH upgrades and Linux packaging

- Match the local CLI, [CI](../../../.github/workflows/release.yml), [development requirements](../../../native/README.md) and exact [nsh-core pin](../../../native/ext/maax-native/Cargo.toml). Check changed desktop defaults in [shared controls](../../../native/src/ui/index.tsx), not just compiler errors.
- Sync both NSH skills and [their lock](../../../skills-lock.json) from upstream main. The guides can be ahead of the release: verify APIs against the installed types and pinned Rust sources.
- NSH resolves the headless and release runners separately from the four checked-in Cargo locks. After an upgrade, compare `cargo tree --locked -p maax-native` in both generated workspaces under `native/.nsh/` with the extension's tree. Raise dependency lower bounds in the owning manifests where needed, respecting NSH's own constraints; never patch generated locks.
- [scripts/native.mjs](../../../scripts/native.mjs) stages the release helper next to the runner. Raw `nsh package` omits it. Use the package version for the runner and both artifact names.
- After `pnpm dist`, launch the extracted tarball and mounted AppImage on an isolated desktop, without development environment overrides. Check that a simulated scheduled run starts a sibling host and records completion. Extraction alone tests contents but not FUSE startup. For runtime or compression changes compare like-for-like [warm starts](../../../docs/startup-benchmark.md).
