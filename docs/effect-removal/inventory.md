# Module inventory

Facts as of the start of the migration (`dev`, 0.2.2). Line counts are the
Effect-carrying files; "tests" means a test file exists *today*.

## Shared contracts

| File | Lines | Today | Tests | Target |
| --- | --- | --- | --- | --- |
| `src/shared/schemas.ts` | 873 | 109 `Schema.Struct`, 66 `Schema.Schema.Type`, 3 `TaggedError` | `schemas.test.ts` | ArkType, same export names |
| `src/shared/resource-version.ts` | 71 | `Schema` + `Effect.tryPromise` | yes | plain functions |
| `src/shared/ipc.ts` | 262 | types only | — | unchanged |

## Main process infrastructure

| File | Lines | Requirements today | Tests | Target |
| --- | --- | --- | --- | --- |
| `main/errors.ts` | 34 | `Schema.TaggedError` | — | `MaaxError` class, thrown |
| `main/events.ts` | 45 | `Context.Service` + `Layer.succeed` | — | plain bus object |
| `main/runtime.ts` | 59 | `ManagedRuntime` + 22 `provideMerge` | — | deleted; replaced by a composition root |
| `services/paths.ts` | 48 | `AppPaths` service (uses `app.getPath`) | — | factory over `app.getPath` |
| `services/json-store.ts` | 37 | `FileSystem` | — | `json-file.ts` style |
| `main/ipc.ts` | 370 | `ipcMain` + `Application` service | — | `ipcMain` + plain app object |
| `main/index.ts` | 330 | lifecycle + `runtime.dispose()` | — | lifecycle + explicit shutdown |

## Main services (state stores)

| File | Lines | Requirements today | Tests | Notes |
| --- | --- | --- | --- | --- |
| `settings.ts` | 52 | AppPaths, FileSystem, EventBus | — | `Ref` + decode-on-update |
| `workspace.ts` | 258 | AppPaths, FileSystem | — | `Ref`, devices/plans CRUD |
| `run-history.ts` | 72 | AppPaths | — | `Ref.modify` atomic append |
| `schedules.ts` | 109 | AppPaths | — | `Ref.modify` marks triggered |
| `copilot-setup.ts` | 103 | AppPaths, FileSystem | — | job list persistence |
| `tool-data.ts` | 209 | AppPaths, CoreRegistry, Settings | — | OperBox/Depot snapshots |

## Main services (files, network, MaaCore)

| File | Lines | Requirements today | Tests | Notes |
| --- | --- | --- | --- | --- |
| `core-registry.ts` | 247 | AppPaths, FileSystem | — | core scan, `Effect.forEach` concurrency 4 |
| `core-installer.ts` | 378 | AppPaths, CoreRegistry, EventBus, Settings, Downloader | — | zip extract, progress events, `electron` |
| `download.ts` | 126 | FileSystem, HttpClient | yes | Stream + idle/total timeout; **must use `node:https`** |
| `resource-updater.ts` | 236 | AppPaths, Downloader | — | `Effect.ensuring` cleanup |
| `prts-library.ts` | 140 | AppPaths | — | in-memory cache |
| `operator-library.ts` | 130 | Settings, CoreRegistry | — | avatar cache |
| `stage-catalog-service.ts` | 80 | Settings | — | catalog cache |
| `log-export.ts` | 166 | FileSystem, `electron` | yes | diagnostics archive |

## Application and renderer

| File | Lines | Today | Tests | Notes |
| --- | --- | --- | --- | --- |
| `main/services/application.ts` | 2081 | 53 `Effect.gen`, 215 `yield*` | **none** | Electron + `CoreHostClient` + every service |
| `renderer/src/effect/desktop.ts` | 184 | `Context.Service`, envelope decode | — | becomes `renderer/src/api/desktop.ts` |
| `renderer/src/effect/solid-effect.ts` | 92 | `ManagedRuntime`, AsyncIterable bridge | — | deleted with the runtime |
| `renderer/src/pages/Tools.tsx` | 480 | the only `runEffect` + `<Loading>`/`<Errored>` | — | async memo instead |
| `renderer/src/App.tsx` | 84 | `createRuntime(DesktopBridgeLive)` | — | bootstrap without runtime |
| `renderer/src/shell/AppShell.tsx` | 1510 | 8 `runtime.runPromise` | — | `await invoke()` |
| `renderer/src/components/{CopilotBrowser,OperPicker,CopilotDetail}.tsx` | 946 / 431 / 159 | 6 `runtime.runPromise` | — | `await invoke()` |

## Already plain (keep as the reference style)

`services/adb.ts`, `services/copilot.ts`, `services/prts.ts`,
`main/core-host-client.ts`, `main/core-host/*`, `main/zip.ts`,
`main/run-projection.ts`, `main/app-behavior.ts`, `shared/tasks.ts`,
`shared/*.ts` (except the two above).
