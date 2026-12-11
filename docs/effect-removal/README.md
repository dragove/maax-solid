# Removing Effect from Maax

Decision: drop `effect` entirely — the runtime/service architecture **and** Effect Schema.
ArkType 3 replaces Effect Schema for every contract that crosses a boundary.

This directory is the shared workspace for the migration. Read the file that
covers your phase before touching code:

| File | Read it when |
| --- | --- |
| `inventory.md` | you need the module map, current dependencies and the target shape |
| `recipes.md` | you are converting `Effect.gen`, `Layer`, `Ref`, timeouts or streams |
| `arktype-migration.md` | you are converting a `Schema.*` definition or call site |
| `test-conventions.md` | you are writing or rewriting tests |
| `notes/<area>.md` | you want to know what an earlier agent found in that area |

## Why

Effect is used here as a DI container plus typed-error async/await: 468 `yield*`,
131 `Effect.gen`, 17 `Context.Service`, and exactly one Stream pipeline. None of
the features that would justify the runtime (Schedule/retry, fibers, Queue,
PubSub) are used. The same codebase already carries a mature plain-Promise side
(`adb.ts`, `copilot.ts`, `prts.ts`, `core-host-client.ts`, `zip.ts`) with tests,
so removal converges the style instead of introducing a new one.

## Target shape

- **Main process**: plain `async`/Promise. Services become classes or factory
  functions that take their dependencies as constructor/parameter arguments,
  wired explicitly in one composition root. State lives in closure variables
  (Node is single-threaded; no `Ref` needed). Errors are `MaaxError` instances
  thrown normally; `describeError` at the IPC boundary is unchanged.
- **IPC**: same command/event channel, same envelope, same per-command input
  validation — now ArkType.
- **Renderer**: `window.maax` is reached through one typed `invoke()` helper that
  validates the envelope and the result with ArkType. No runtime, no layers.
- **Contracts**: `src/shared/schemas.ts` keeps its exported names and types,
  written as ArkType Types with `typeof X.infer`.
- **Filesystem**: `node:fs/promises` directly (`json-file.ts` is already the
  pattern). **HTTP**: `node:https` for downloads — see `notes/main-services.md`
  for the Electron/undici constraint that made `download.ts` pick Node's
  `http` backend.

## Phases

1. **Characterization tests** (in progress). Write tests for every module that
   is about to change and has none, *before* the rewrite. Fix genuine bugs found
   while writing them, one commit's worth each, and record them in `notes/`.
2. **Contracts**: `src/shared/schemas.ts` + `ipc.ts` + `errors.ts` → ArkType.
3. **Main services**: stores, catalogs, updaters, installer, downloader.
4. **Application + IPC + lifecycle**: `application.ts`, `ipc.ts`, `runtime.ts`,
   `index.ts`.
5. **Renderer**: `effect/desktop.ts` → `api/desktop.ts`, delete
   `effect/solid-effect.ts`, update call sites.
6. **Toolchain and docs**: `package.json`, `prepare.mjs`, `.oxlintrc.json`,
   `tsconfig*.json`, `electron.vite.config.ts`, `README.md`, `NOTICE`,
   `docs/architecture.md`, `AGENTS.md`, `.agents/skills/`.

Phases 2 → 3 and 5 may overlap once phase 2 lands. Phase 4 needs 3. Phase 6 is
last.

## Ground rules for every agent

- **Own your files.** Never edit a file another area owns; if you need a change
  in someone else's file, write it into your `notes/<area>.md` instead and say
  so.
- **Never add an `effect` import** to new or existing code. If you are in phase
  1 (writing tests before the rewrite) the code under test still uses Effect —
  import it there only, and keep it behind one helper per file.
- **Don't run `pnpm typecheck` or `pnpm build`** while other agents work: they
  write shared `tsconfig.*.tsbuildinfo` state. Use
  `pnpm exec oxlint <your paths>` (type-aware, so it reports type errors) and
  `pnpm exec vitest run <your test paths>`.
- **Don't touch** `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
  `AGENTS.md`, `.agents/`, or docs outside `docs/effect-removal/`. Phase 6 owns
  them.
- **No behavior changes** beyond bugs you can demonstrate. A behavior change
  needs a note explaining the old and new behavior.
- **Keep the suite fast**: no network, no Electron window, temp dirs only
  (`mkdtemp` under `os.tmpdir()`, removed in `afterEach`).

## Verification matrix

Run these centrally at the end of each phase, not per agent:

| Check | Command | Must be |
| --- | --- | --- |
| Lint + format | `pnpm check` | clean |
| Types | `pnpm typecheck` | clean |
| Tests | `pnpm test` | all pass, count never below the phase-1 baseline |
| Build | `pnpm build` | succeeds |
| Effect imports | `grep -rn 'from "effect\|from "@effect' src` | empty after phase 5 |

Phase 1 baseline: 28 files, 266 tests, all green (`vitest run`, 1.4 s).

## Definition of done

- No `effect` or `@effect/*` import anywhere in `src/` or config files.
- `effect`, `@effect/platform-node`, `@effect/tsgo`, `@effect/vitest` removed from
  `package.json`; ArkType pinned; `prepare.mjs` no longer patches tsgo.
- `pnpm check && pnpm typecheck && pnpm test && pnpm build` green, test count at
  or above the baseline.
- Docs updated in the same delivery: `README.md`, `docs/architecture.md`,
  `NOTICE`, `AGENTS.md` and the `.agents/skills/` pages that describe Effect
  (project rules #9, #27).
