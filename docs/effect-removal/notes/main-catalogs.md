# main-catalogs — characterization + conversion notes

Area: core registry/installer, resource overlay updater, PRTS library and the two
resource-backed catalogues, plus the downloader and the log/diagnostics export.

**Status: phase 3 done — none of these modules imports `effect` any more.** The
phase-1 half of this file describes the code as it was *before* the rewrite (it
explains why every assertion exists); the "Phase 3" section at the end describes
what the modules export now and what phase 4 must wire.

## Test files added (phase 1)

| File | Tests | Modules covered |
| --- | --- | --- |
| `src/main/services/core-registry.test.ts` | 22 | `core-registry.ts`, `json-store.ts`, `platform.ts` |
| `src/main/services/core-installer.test.ts` | 23 | `core-installer.ts`, `core-release.ts`, `zip.ts` (via fixtures) |
| `src/main/services/resource-updater.test.ts` | 22 | `resource-updater.ts`, `resource-overlay.ts` |
| `src/main/services/prts-library.test.ts` | 17 | `prts-library.ts`, `level-catalog.ts`, `copilot.ts` read paths |
| `src/main/services/operator-library.test.ts` | 15 | `operator-library.ts`, `operator-catalog.ts`, `roguelike-catalog.ts` |
| `src/main/services/stage-catalog-service.test.ts` | 10 | `stage-catalog-service.ts`, `stage-catalog.ts` |

109 tests, all deterministic and offline; the six files run in ~0.4 s together.

## Harness decisions

- **Real layers, temp root per test.** `CoreRegistryLive` / `CoreInstallerLive` /
  `ResourceUpdaterLive` / `PrtsLibraryLive` / `OperatorLibraryLive` /
  `StageCatalogLive` are built with the real `@effect/platform-node` FileSystem
  layer over `mkdtemp(join(tmpdir(), "maax-"))`, removed in `afterEach`.
- **`AppPaths` is injected, not `AppPathsLive`.** `AppPathsLive` resolves
  `app.getPath("userData")` once when `paths.ts` is imported, which would force one
  shared directory per test file. Each test file therefore carries a `pathsFor(dir)`
  helper (the same 15 keys) and provides `Layer.succeed(AppPaths, pathsFor(dir))`.
  When the rewrite turns `AppPaths` into a factory, only that helper plus the
  `Layer.succeed` line change; `run()` stays a one-line change.
- **Boundaries faked:** `electron` (`app.getPath`, `app.isPackaged`,
  `BrowserWindow.getFocusedWindow` → `undefined`, `dialog.showMessageBox`,
  `nativeImage`), the `Downloader` service (a `Layer.succeed` that records the
  request and writes fixture bytes / rejects), and global `fetch` via
  `vi.stubGlobal` for release metadata, the resource version file and the activity
  list. `MAAX_*` env vars are stubbed empty in `beforeEach` so a developer shell
  (`MAAX_DEV_CORE`, `MAAX_AUTO_CONFIRM_DOWNLOAD`, `MAAX_*_URL`, `MAAX_PRTS_API_BASE`)
  cannot change the outcome, and restored with `vi.unstubAllEnvs()` /
  `vi.unstubAllGlobals()`.
- **Archives are built byte by byte** with a STORED-only zip writer (same technique
  as `zip.test.ts`, whose writer is not exported, so the two files that need
  archives each carry a copy). No `tar` is involved: the installer picks the format
  from the asset name, so fixtures use `.zip` on every platform.

## What the tests pin down

### core-registry
- Scan of a core root: the platform library (`MaaCore.dll` on Windows,
  `libMaaCore.so` on Linux) plus `resource/config.json` → `status: "ready"`,
  `libPath`, `resourcePath`, `resourceStamp` from `resource/version.json`; missing
  library → `"missing"`, library without resource config → `"broken"`; a corrupt
  `version.json` only drops the stamp.
- `addLocal` public failures and their exact text: "目录为空" (blank/whitespace),
  "这个目录不是有效的 MaaCore 安装" with a detail naming the library and
  `resource/config.json`. A failed re-add keeps the previous registry entry.
- id derivation (`local:<10 hex of sha1(root)>`) and stability across `refresh` +
  re-adding the same directory; re-adding never duplicates.
- Sorting: newest version first (`v5.10.0` > `v5.2.0` > `v5.1.0`, semver-aware).
- `refresh` re-reads the tree, clears a stamp whose file is gone, flips to
  `missing`/`broken`, and persists the result.
- Persistence: `config/cores.json` is written after every mutation (`addLocal`,
  `remove`, `markVersion`, `refresh`, `relocate`) and reopened by a fresh service
  instance; a non-JSON or schema-invalid file falls back to an empty catalogue
  instead of throwing.
- `relocate`: keeps the id, revalidates the new root, keeps the recorded version
  (it is not re-derived), errors with "核心不存在" / "移动后的目录不是有效的 MaaCore
  安装" and leaves the entry untouched on failure.

### core-installer
- `downloadStable` happy path: confirmation → metadata → download (asset URL,
  `total`, label) → extract → install into `<userData>/cores/<safeVersion>` →
  `addLocal(target, "download", true)`; the returned `CoreInfo` is `managed: true`,
  `source: "download"`, `channel: "local"`, and is persisted.
- Event order, exactly:
  `metadata, downloading(0), downloading(tick), extracting, installing, done`.
  `done` carries `received === total === asset.size` and `source: "core"`.
- Cancelling the dialog (`response !== 0`) returns `null`, emits only `metadata`,
  downloads nothing and does not create `cores/`.
- The dialog text: title "下载 MaaCore", message "下载 MaaCore <version>？",
  buttons `["下载并安装", "取消"]`, `cancelId: 1`, detail naming the asset and URL.
- Skip-when-installed: an existing complete target short-circuits to
  `metadata, done` and registers the existing directory without downloading.
- Pre-clean: stale `.install-*` workspaces and a partial target directory are
  removed before staging.
- Failure paths (download rejection → "下载 MaaCore 失败" with the cause as detail;
  corrupt archive → "解压 MaaCore 失败"; archive without a core → "找不到解压后的
  MaaCore" with a detail naming the library): no target directory, no leftover
  `.install-*`, empty registry.
- Release metadata failures: HTTP 500 → "无法获取 MaaCore 版本信息" (detail keeps
  "HTTP 500"); wrong shape → "MaaCore 版本信息格式无效"; no asset for the platform →
  "这个版本没有 <suffix> 的压缩包".
- `checkUpdate` output shape: `current` omitted (not `undefined`) when no ready core
  exists, `latest`, `publishedAt` (epoch ms), `sizeBytes`, `available` compared with
  semver.
- `repair`: rejects imported cores ("只能修复由 MaaX 下载安装的核心"), cores outside
  `cores/` ("核心目录不在 MaaX 的管理范围内"), a core that is not the published
  version ("这个核心版本不是当前稳定版，无法自动修复"). A successful repair replaces
  the tree in place (a file the new archive lacks is gone), removes
  `<root>.repair-<pid>` and the cache workspace, refreshes the registry and emits the
  same phase order. A failed extraction or a core-less archive leaves the old
  library and resource config byte-identical.

### resource-updater
- `status`: the stamp comes from `<root>/resource/version.json`, **not** from
  `core.resourceStamp` (pinned with a stale registry value); missing/corrupt file →
  no `stamp` key. Backups are read from
  `<userData>/resource-backups/<coreId>/<id>/manifest.json`, newest first, mapped to
  `{id, stamp, createdAt, files, bytes}`; directories without a valid manifest are
  ignored.
- `check`: remote newer → `available: true`; equal → `false`; no local file →
  `available: true` and `local` omitted; unreachable server → "无法获取远程资源版本"
  (plus an "HTTP 500" detail); a version file without `last_updated` → same message
  with detail "资源版本文件格式无效".
- `apply`: overlay semantics (identical files and files absent from the archive are
  untouched, existing files are backed up first), the returned
  `{stamp, files, bytes, backupId}`, the manifest fields (`stamp` = the state it
  restores to, `appliedStamp` = what it wrote, entries with
  `action: "added" | "replaced"` and byte counts), the backup file contents, and
  that the staging workspace `<userData>/cache/resource-update/<backupId>` is gone.
- Progress: `metadata → downloading → extracting → installing`, never `done`, last
  event `installing`. Download request: archive URL, label "MaaResource",
  `timeoutMs` 600000.
- No-op path when the local stamp already equals the remote one: `{files: 0,
  bytes: 0}`, no download, no backup directory.
- Failure paths and their text: "解压资源归档失败" (bytes are not a zip),
  "资源归档缺少 resource/version.json，可能不是有效的资源包",
  "归档内的资源版本比检查结果旧，请稍后重试" (detail `"<archived> < <remote>"`), "下载资源归档失败" (cause as
  detail). None of them leaves a workspace or a backup behind, and the target tree is
  unchanged.
- Prune: four successive applies leave exactly three backups, the newest present.
- `rollback`: restores replaced files, deletes added ones, removes the backup
  directory and returns `{stamp: <previous>, files: restored, bytes: 0}`; progress is
  `installing, done(restored)`. Rejects "资源备份标识无效" (path separators),
  "资源备份路径无效" (`..` passes the id pattern but escapes the backup root) and
  "回滚资源失败" + "资源备份清单缺失或已损坏" for a missing manifest.

### prts-library
- The level catalogue is read from `<userData>/cache/prts-levels.json` and cached in
  memory: a changed file on disk is **not** re-read by the same instance, and no
  request is made (pinned with `calls === []`).
- Corrupt or empty cache → fetch `/arknights/level` and rewrite the cache with the
  parsed entries; a stale `fetchedAt` still returns the cached copy immediately and
  revalidates in the background (the rewritten `fetchedAt` is awaited, so no work
  escapes the test).
- Unreachable level service → "无法获取 PRTS 关卡数据" (cause as detail).
- `detail`: a saved file → `{details, minimumRequired, operators, groups}` with
  `requirements.elite/level/module/potentiality` mapped to
  `elite/level/module/potential`; a missing file, a non-JSON file and a path outside
  `<userData>/copilot` all yield `null` (the folder check is a security invariant).
- `resolve`: downloads `/copilot/get/<id>`, writes `copilot/prts-<id>.json`, maps the
  internal stage id to the display code from the catalogue and sets
  `kind: "normal"`; `difficulty: 1` becomes `modes: {normal: true, raid: false}`.
  A bad input gives the exact prompt text "请输入作业编号、PRTS 链接，或
  prts://s/<作业集编号>"; a server error message is surfaced verbatim.
- `search`: a typed `1-7` becomes `level_keyword=main_01-07`, and the row mapping
  keeps `stage`/`stageCode`/operators/uploader/views; a failure → "作业搜索失败".
- `like`: a local assignment (id 0, negative, non-integer) performs no request; a
  PRTS id posts `{id, rating: "Like"}` to `/copilot/rating`.

### operator-library
- Search matches Chinese and English names, ignores traps, returns `[]` for a blank
  query, ranks a prefix match first and breaks ties by rarity; an entry carries
  `{id, name, nameEn, rarity, profession}`.
- Active core selection: `settings.activeCoreId` wins, otherwise the first *ready*
  core (newest version); unsetting it returns to the fallback. A corrupted core
  (library removed, then `refresh`) stops counting as ready.
- Errors: "没有可用的核心，无法读取干员数据" for a search without a ready core;
  "无法读取干员数据" for a corrupt `battle_data.json`.
- Suggestion lists degrade instead of failing: corrupt battle data → `roguelike`
  `[]`, `avatars` `[]`, `knownNames` `undefined`.
- `roguelike(theme)`: recommended operators first in MAA's order, the rest by rarity
  then game sort index; an unknown theme keeps every entry but recommends nothing;
  no core → `[]`.
- `avatars`: only existing files, ids deduplicated and filtered by
  `/^[A-Za-z0-9_]{1,80}$/u`, 40 px data URL returned; the decoded URL is cached per
  `root|id` (a second call does not touch `nativeImage` again); no core → `[]`.
- `knownNames`: a set with Chinese and English names, traps excluded; `undefined`
  without a core.

### stage-catalog-service
- Entry order is exactly `[permanent[0], ...open activity entries, ...permanent[1..]]`
  (the permanent "current/last stage" entry stays first); activity groups are
  labelled "活动 · <stage name>" and carry "掉落: <drop>" tips.
- Cache: a second call with the same `client:locale` returns the same object and
  makes no request; a locale change refetches; Bilibili and Official share one cache
  entry (Bilibili is mapped to Official).
- Activity windows outside *now* are filtered; missing dates count as unbounded.
- Failure/decode fallback keeps the 21 permanent entries and adds
  "已显示常驻推荐关卡。" (zh) / "Showing permanent stage recommendations only." (en).
  An *empty but valid* response is not a failure: there is no `warning` key at all.

## Bug found and fixed

**core-installer: the staging workspace was never removed when an install failed.**

- Symptom: after a failed download, a corrupt archive or a failed repair, the
  installer's `<userData>/cores/.install-<version>-<pid>` and
  `<userData>/cache/core-repair-<pid>-<time>` directories were still on disk. In
  production those hold the full multi-hundred-MB archive plus the extracted tree, so
  they accumulate until the next install's `clearWorkspaces` sweep happens to run.
- Cause: Effect 4 delivers a typed failure yielded inside `Effect.gen` as a value,
  not by throwing into the generator. `try { … } finally { yield* rm(workspace) }`
  therefore only runs the finalizer on the success path. Verified in isolation:
  `Effect.gen(function* () { try { yield* Effect.fail("x") } finally { log } })` never
  logs, while `effect.pipe(Effect.ensuring(…))` always does.
- Fix (minimal, same file): both `try/finally` blocks in `core-installer.ts`
  (`downloadStable`, `repair`) now run their body in a nested `Effect.gen` and attach
  `Effect.ensuring(Effect.promise(() => rm(workspace, …)))` — the shape
  `resource-updater.ts` already used. No message, ordering or return-value change;
  repair still restores the previous tree from its `rename`-aside backup.
- Repo-wide check for the same pattern (`finally` inside an Effect generator): only
  these two occurrences existed. Every other `finally` block is plain async code
  (`src/main/index.ts` shutdown, renderer components, tests) and is unaffected.
- Documentation follow-up for phase 6 (this area must not edit those files): the
  "Effect boundary" section of `AGENTS.md` and the maintenance skill should state
  that resource cleanup inside `Effect.gen` uses `Effect.ensuring`, never
  `try/finally`, because a failed `yield*` skips `finally` in Effect 4.

## Behavior pinned as-is, worth a deliberate decision later

`versionFromRoot` keeps the platform token in the version: a directory named
`MAA-v5.2.0-linux-x86_64` reports `version: "v5.2.0-linux"` (the optional prerelease
group of the regex swallows `linux`). It is only displayed (`Settings.tsx`, add-core
toasts) and every comparison goes through `semver.coerce`, so nothing breaks; the
tests assert the current value. If the rewrite wants `v5.2.0`, change both the parser
and the two assertions in `core-registry.test.ts`.

## Invariants the rewrite must preserve

- **Error wording** (user-visible, asserted verbatim): "目录为空", "这个目录不是有效的
  MaaCore 安装", "核心不存在", "移动后的目录不是有效的 MaaCore 安装", "核心目录不在
  MaaX 的管理范围内", "只能修复由 MaaX 下载安装的核心", "这个核心版本不是当前稳定版，
  无法自动修复", "下载 MaaCore 失败", "解压 MaaCore 失败", "找不到解压后的 MaaCore",
  "无法获取 MaaCore 版本信息", "MaaCore 版本信息格式无效", "无法获取远程资源版本",
  "解压资源归档失败", "资源归档缺少 resource/version.json，可能不是有效的资源包",
  "归档内的资源版本比检查结果旧，请稍后重试", "下载资源归档失败", "资源备份标识无效",
  "资源备份路径无效", "回滚资源失败", "无法获取 PRTS 关卡数据", "作业搜索失败",
  "无法读取干员数据", "没有可用的核心，无法读取干员数据", "活动关卡获取失败", plus the
  two permanent-only warnings.
- **Ordering**: download phases (metadata → downloading → extracting → installing →
  done) are emitted synchronously in that order; the resource updater never emits
  `done` (only `rollback` does); catalogue entries are
  `[current/last, activity…, permanent…]`; newly added cores are sorted newest-first
  in `cores.json`.
- **Atomicity / cleanup**: visible state only changes after a successful
  `addLocal`/`refresh`; a failed install leaves no target directory and no staging
  directory; a failed repair leaves the previous tree byte-identical; the resource
  overlay writes its backup under a `.partial` name and renames it into place; the
  temp-file + rename pattern must stay for `cores.json`, the level cache and repaired
  assignment files.
- **Disk over registry**: the resource stamp is read from `resource/version.json`
  every time, so a stale `CoreInfo.resourceStamp` cannot make an update look
  unnecessary.
- **Caches**: level catalogue (memory, no re-read, stale-while-revalidate, TTL 12 h),
  stage activity (per `client:locale`, TTL 10 min, Bilibili ≡ Official), operator
  catalogue (per `resourceRoot + mtimeMs`), avatars (per `root|id`).
- **Security guards**: `readCopilotDetail` refuses paths outside `<userData>/copilot`;
  backup ids are restricted to `[0-9A-Za-z._-]` *and* checked for containment;
  archive extraction keeps its traversal/symlink budgets (owned by `zip.test.ts`).

## Still untested, and why

- `core-installer`: the `cp` branch (`root === extracted`, an archive with the library
  at top level) for both download and repair — releases always ship a wrapper
  directory, and the branch only differs in how the tree is moved.
- `core-installer`: the unsupported-platform messages ("当前平台暂不支持一键下载
  MaaCore" / "…自动修复 MaaCore") — they need `process.platform`/`process.arch`
  stubbing; the whole suite is `describe.skipIf` when `platformSuffixFor` returns
  nothing.
- `core-installer`: repair's inner restore path (the `catch` after
  `rename(core.root, backup)`) — it needs a failing `rename`/`cp` that a normal
  filesystem cannot produce; the observable guarantee (previous tree intact) is
  covered through the extraction-failure and core-less-archive cases.
- `resource-updater`: the `MAAX_RESOURCE_*_URL` development overrides and the
  archive-without-wrapper (`root === extracted`) path; production URLs are
  deliberately the pinned expectation.
- `resource-updater`: which of two backups created in the same millisecond is pruned —
  only "three remain, newest present" is asserted.
- `stage-catalog-service`: TTL expiry (10 min) needs fake timers, which would also
  fake the timers the Effect runtime uses; the cache-key invalidation path is covered
  instead.
- `prts-library`: `setSearch`/`setItems` are thin wrappers over `copilot.ts` mappers
  that already have dedicated tests; the `like` failure ("点赞失败") only wraps a
  message.
- `operator-library`: the `AVATAR_LIMIT` (200) truncation and a corrupt
  `roguelike/<theme>/recruitment.json` (the "recommend nothing" fallback).
- Every `PrtsClient`-backed test issues at most one request: the client enforces a
  750 ms gap between requests and really sleeps, so multi-request tests would be slow
  and timing-dependent.

---

# Phase 3 — Effect removed

Every module under `src/main/services` listed below is now plain TypeScript:
no `effect`/`@effect/*` import, no `Ref`, no `Layer`, no `Context.Service`.
Failures are thrown `MaaxError`s; user-facing Chinese text and `bus.emit` order
are unchanged.

## Exports

| Module | Factory | Construction | API |
| --- | --- | --- | --- |
| `core-registry.ts` | `createCoreRegistry({ paths })` | **async** (mkdir `config/`, reads `cores.json`, optional `MAAX_DEV_CORE`) | `list()` **sync** → `CoreInfo[]`, `get(id)` **sync**, `refresh()`, `addLocal(root, source?, managed?)`, `relocate(id, root)`, `remove(id)`, `markVersion(id, version)` → all `Promise` |
| `download.ts` | `createDownloader()` | sync | `download(url, destination, options?)` → `Promise<DownloadResult>` |
| `core-installer.ts` | `createCoreInstaller({ paths, registry, settings, bus, downloader, host })` | **async** | `downloadStable()` → `Promise<CoreInfo or null>`, `checkUpdate()`, `repair(core)` |
| `resource-updater.ts` | `createResourceUpdater({ paths, downloader })` | **async** | `status(core)`, `check(core)`, `apply(core, onProgress)`, `rollback(core, backupId, onProgress)` |
| `prts-library.ts` | `createPrtsLibrary({ paths })` | sync | `search`, `setSearch`, `setItems`, `levels`, `resolve`, `like` → `Promise`; `detail(filename)` → `Promise<CopilotDetail or null>` |
| `operator-library.ts` | `createOperatorLibrary({ settings, registry, images })` | sync | `search(query)`, `roguelike(theme)`, `knownNames()` → `Promise`; `avatars(ids)` **sync** → `ReadonlyArray<OperatorAvatar>` |
| `stage-catalog.ts` | — | — | `decodeStageActivity(raw): StageActivityData` **throws** `MaaxError` (was an `Effect`) |
| `stage-catalog-service.ts` | `createStageCatalogService({ settings })` | sync | `catalog()` → `Promise<StageCatalog>` |
| `log-export.ts` | — (plain functions) | — | `exportLogs(entries, appVersion, dialogs)`, `exportDiagnostics(snapshot, dialogs)` → `Promise<string or null>`; the pure helpers are unchanged |

`core-release.ts` (only consumer: the installer) was converted too:
`CoreReleaseSchema` is an ArkType `type(...)` and `CoreRelease` is
`typeof CoreReleaseSchema.infer`. It was the last effect-carrying file in this
dependency set and no other area owned it.
## Deviations from the phase-3 signature list, and why

1. **`createPrtsLibrary`, `createOperatorLibrary` and `createStageCatalogService`
   are synchronous.** They build a client/handle and nothing else, so returning a
   promise would be a fake wait. `await` on the result still yields the API and
   `Promise.all([...])` accepts it, so phase 4 may keep writing `await` if it
   prefers a uniform composition root.
2. **Electron capabilities are injected, not imported.** No service in this area
   imports `electron`; the application layer passes them in:
   - `core-installer` takes `host: { isPackaged: boolean; showMessageBox(options): Promise<{ response: number }> }`.
     `showMessageBox` receives the exact options object the old code passed to
     `dialog.showMessageBox` (`type: "question"`, `buttons: ["下载并安装", "取消"]`,
     `defaultId: 0`, `cancelId: 1`, title/message/detail), so the dialog copy and
     its tests stay inside the installer.
   - `operator-library` takes `images: { avatar(path: string): string | undefined }`,
     which replaces `nativeImage.createFromPath(path).resize({ width: 40, height: 40 }).toDataURL()`
     and returns `undefined` where the old code checked `image.isEmpty()`.
   - `log-export` takes `dialogs: { saveFile(request), pickDirectory(request) }`.
3. **`settings` is `SettingsApi` from `settings.ts`** in the installer, the
   operator library and the stage catalogue. Only its **synchronous** `get()` is
   called, so the object that `createSettings(...)` returns (main-stores) is
   passed straight through; nothing here writes settings.

### The adapters phase 4 needs (application layer)

```ts
const logExportDialogs: LogExportDialogs = {
  saveFile: async (options) => {
    const window = BrowserWindow.getFocusedWindow();
    const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    return picked.canceled || picked.filePath === undefined ? null : picked.filePath;
  },
  pickDirectory: async (options) => {
    const window = BrowserWindow.getFocusedWindow();
    const properties = ["openDirectory", "createDirectory"] as const;
    const picked = window
      ? await dialog.showOpenDialog(window, { ...options, properties: [...properties] })
      : await dialog.showOpenDialog({ ...options, properties: [...properties] });
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  },
};

const coreInstallerHost: CoreInstallerHost = {
  isPackaged: app.isPackaged,
  showMessageBox: async (options) => {
    const window = BrowserWindow.getFocusedWindow();
    return window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  },
};

const operatorImages: OperatorImageSource = {
  avatar: (path) => {
    const image = nativeImage.createFromPath(path);
    return image.isEmpty() ? undefined : image.resize({ width: 40, height: 40 }).toDataURL();
  },
};
```

Call sites in `application.ts` that need the extra argument:
`writeLogs(entries, app.getVersion())` becomes
`writeLogs(entries, app.getVersion(), logExportDialogs)`, and
`writeDiagnostics(snapshot)` becomes `writeDiagnostics(snapshot, logExportDialogs)`.
## The download rewrite (the only Stream in the repo)

`node:https` for `https:`, `node:http` for `http:` (the loopback tests and the
`MAAX_*_URL` development overrides need the latter), `createWriteStream` plus
`pipeline` from `node:stream/promises`, an idle timer re-armed on every `data`
chunk, one total timer, and `request.destroy()` on failure. **Still no global
`fetch`** on this path (Electron's undici asserts when a paused body finishes);
the comments that explain it are kept in the module.

Deliberate differences, both in paths that had no test before:

- The idle clock starts when the request is created, not when the body starts
  streaming, so a server that accepts the connection and never sends headers now
  fails with 下载超时 (2 min default) instead of waiting for the total timeout
  (1 h).
- A body cut short by the server now reports 下载不完整 (`收到 X / Y 字节`);
  before, the premature close surfaced as the stream error 写入下载文件失败.
- New **detail** strings only (never the user-visible message): a redirect loop
  adds `重定向次数过多`, a redirect without `Location` adds `缺少 Location 响应头`,
  an unsupported protocol adds `不支持的下载协议：<protocol>` — all under the
  existing 无法连接下载服务器.

Covered by the loopback tests: redirect + progress, 404, 503, truncated body,
malformed `Location`, idle timeout (6 cases).

## Invariants preserved

Everything under "Invariants the rewrite must preserve" above, plus:

- **No user-visible message changed**: 目录为空, 这个目录不是有效的 MaaCore 安装,
  核心不存在, 移动后的目录不是有效的 MaaCore 安装, 核心目录不在 MaaX 的管理范围内,
  只能修复由 MaaX 下载安装的核心, 这个核心版本不是当前稳定版，无法自动修复,
  下载 MaaCore 失败, 解压 MaaCore 失败, 找不到解压后的 MaaCore,
  无法获取 MaaCore 版本信息, MaaCore 版本信息格式无效, 这个版本没有 … 的压缩包,
  下载资源归档失败, 解压资源归档失败, 资源归档缺少 resource/version.json，可能不是有效的资源包,
  归档内的资源版本比检查结果旧，请稍后重试, 资源备份标识无效, 资源备份路径无效,
  回滚资源失败, 无法获取远程资源版本, 无法获取 PRTS 关卡数据, 作业搜索失败,
  无法读取干员数据, 没有可用的核心，无法读取干员数据, 活动关卡获取失败, the two
  permanent-only warnings, and 打开保存对话框失败 / 打开目录对话框失败 /
  写入日志文件失败 / 写入诊断包失败.
- **Event order** is still emitted synchronously in the same sequence
  (metadata → downloading → extracting → installing → done; the resource updater
  never emits `done`).
- **Cleanup on failure now uses real `try/finally`**: a thrown `MaaxError` unwinds
  the function, unlike a typed Effect failure, so the phase-1 staging-workspace
  bug (`.install-*` / `core-repair-*` left on disk) cannot come back.
- **Registry reads stay synchronous** and `list()` returns the live catalogue, so
  callers must not sort or splice it (every internal update already copies).
- `resource-updater` still reads the stamp from `resource/version.json` (never
  from `CoreInfo.resourceStamp`), still writes the overlay through
  `resource-overlay.ts` (`.partial` + rename) and still keeps three backups.
- The two overlay helpers are typed through `Awaited<ReturnType<typeof …>>`
  instead of importing their result types, so no cast and no `any` was added.

## Test harness after the conversion

- No `run()`/layer plumbing: each file builds the real objects in `beforeEach`
  (`createCoreRegistry`, `createCoreInstaller`, ...) over
  `mkdtemp(join(tmpdir(), "maax-"))`, removed in `afterEach`.
- `vi.mock("electron")` is gone from every file in this area; the installer,
  operator-library and log-export tests inject the fakes described above.
  `electron.dialogs` in `core-installer.test.ts` now feeds `host.showMessageBox`,
  and `electron.imageRequests` became a plain `imageRequests` array in
  `operator-library.test.ts` — the assertions themselves (3 decode attempts, 1
  after the cache hit) are unchanged.
- `core-installer.test.ts` builds the **real** `createSettings({ paths, bus })`.
  `operator-library.test.ts` and `stage-catalog-service.test.ts` move the
  selection/locale/client, so they use a four-line fake with `get()`/`update()`
  mirroring `settings.ts` (including "`activeCoreId: null` deletes the key").
- Every "typed error" test goes through one `failure(promise)` helper that throws
  if the call did not fail with a `MaaxError` (no casts).
- Counts: core-registry 22, core-installer 23, download 6 (+2: 404 and truncated
  body), resource-updater 22, prts-library 17, operator-library 15,
  stage-catalog-service 10, log-export 11 (+5: export/diagnostics writes,
  cancellations, a failing save dialog, no-overwrite). **126 tests** in this area,
  all green.

## Still untested (unchanged from phase 1, plus)

- `core-installer`: the `cp` branch (`root === extracted`), the
  unsupported-platform messages, and repair's inner restore path — same reasons
  as phase 1.
- `download`: a write-stream failure (`ENOSPC`) and the total (1 h) timeout; both
  need fault injection the loopback server cannot produce.
- `log-export`: only the save-dialog failure is covered; a failing directory
  dialog and an unwritable target directory are not.
