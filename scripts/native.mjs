import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };

process.chdir(fileURLToPath(new URL("../native/", import.meta.url)));
const mode = process.argv[2];
const windows = process.platform === "win32";
const target = windows ? "windows" : "linux";
if (!windows && process.platform !== "linux") throw new Error("Maax supports Linux and Windows");
const host = windows ? "maax-host.exe" : "maax-host";
const crates = ["crates/cores", "crates/engine", "crates/profile"];
const run = (command, ...args) => execFileSync(command, args, { stdio: "inherit" });
const cargo = (dir, op, ...args) => run("cargo", op, "--manifest-path", dir + "/Cargo.toml", ...args);
function buildHost(release) {
  const dir = resolve("crates/engine/target");
  cargo(
    "crates/engine",
    "build",
    "--locked",
    "--target-dir",
    dir,
    "--bin",
    "maax-host",
    ...(release ? ["--release"] : []),
  );
  return join(dir, release ? "release" : "debug", host);
}

function seedTestProfile(root) {
  // The fixture checks that AsstLoadResource is passed the parent of AsstSetUserDir.
  const core = join(root, "maa");
  const adbPath = join(root, windows ? "adb.exe" : "adb");
  const libPath = join(core, windows ? "MaaCore.dll" : "libMaaCore.so");
  const resourcePath = join(core, "resource");
  mkdirSync(resourcePath, { recursive: true });
  mkdirSync(join(root, "config"));
  writeFileSync(join(resourcePath, "config.json"), "{}");
  const operator = { id: "char_test", name: "测试干员", tags: ["输出"], rarity: 4 };
  writeFileSync(join(resourcePath, "recruitment.json"), JSON.stringify({ operators: [operator] }));
  writeFileSync(
    join(resourcePath, "battle_data.json"),
    JSON.stringify({ chars: { char_test: { ...operator, profession: "CASTER", name_en: "Test operator" } } }),
  );
  const avatars = join(resourcePath, "template/avatar");
  mkdirSync(avatars, { recursive: true });
  copyFileSync("assets/logo.png", join(avatars, "char_test.png"));
  run(
    "rustc",
    "--edition=2024",
    "--crate-type",
    "cdylib",
    "--cfg",
    "desktop_test",
    "crates/engine/tests/fixtures/core.rs",
    "-o",
    libPath,
  );
  run("rustc", "--edition=2024", "crates/engine/tests/fixtures/adb.rs", "-o", adbPath);
  writeFileSync(
    join(root, "config/settings.json"),
    JSON.stringify({ activeCoreId: "fixture", adbPath, closeToTray: false, notifyOnComplete: false }),
  );
  writeFileSync(
    join(root, "config/cores.json"),
    JSON.stringify([
      {
        id: "fixture",
        label: "fixture",
        version: "v0.0.0-test",
        channel: "local",
        source: "import",
        root: core,
        libPath,
        resourcePath,
        managed: false,
        status: "ready",
      },
    ]),
  );
}

switch (mode) {
  case "dev":
    process.env.MAAX_HOST = buildHost(false);
    run("nsh", "dev");
    break;
  case "check":
    run("nsh", "check");
    for (const dir of [...crates, "ext/maax-native"]) {
      cargo(dir, "fmt", "--check");
      cargo(dir, "clippy", "--locked", "--all-targets", "--", "-D", "warnings");
    }
    break;
  case "test": {
    for (const dir of crates) cargo(dir, "test", "--locked");
    cargo("crates/cores", "test", "--locked", "--example", "package");
    process.env.MAAX_HOST = buildHost(false);
    const root = mkdtempSync(join(tmpdir(), "maax-nsh-test-"));
    try {
      process.env.MAAX_TEST_PROFILE = root;
      seedTestProfile(root);
      run("nsh", "test");
      // The app closed during Copilot. Check what actually reached disk after shutdown.
      const history = JSON.parse(readFileSync(join(root, "config/history.json"), "utf8"));
      assert.deepEqual(
        history.map((run) => run.status),
        ["stopped", "completed", "failed"],
      );
      assert.equal(history[0].planId, undefined);
      assert.equal(history[0].tasks[0].type, "Copilot");
      assert.equal(history[1].planName, "Morning");
      assert.equal(history[1].tasks.length, 7);
      const { plans } = JSON.parse(readFileSync(join(root, "config/workspace.json"), "utf8"));
      assert.equal(plans[0].tasks.at(-1).params.stage, "R8-11");
      const settings = JSON.parse(readFileSync(join(root, "config/settings.json"), "utf8"));
      assert.equal(settings.clientType, "Bilibili");
      const { items } = JSON.parse(readFileSync(join(root, "copilot/setup.json"), "utf8"));
      assert.deepEqual(items[0].modes, { normal: false, raid: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    break;
  }
  case "build":
    buildHost(true);
    run("nsh", "build", "--release");
    break;
  case "package":
  case "dist": {
    if (mode === "dist" && (windows || process.arch !== "x64")) {
      throw new Error("Release artifacts are currently built on Linux x86_64 only");
    }
    const binary = buildHost(true);
    const out = ".nsh/out";
    // NSH regenerates the runner entry even for TSX-only edits. Avoid a full
    // single-unit LTO link on every package; keep release mode and stripping.
    process.env.CARGO_PROFILE_RUNNER_LTO ??= "off";
    process.env.CARGO_PROFILE_RUNNER_CODEGEN_UNITS ??= "16";
    process.env.CARGO_PROFILE_RUNNER_OPT_LEVEL ??= "2";
    run("nsh", "package", "--target", target, "--app-version", manifest.version);
    // NSH's optional Inno Setup installer is built before the helper is present.
    // Do not ship it or a hostless archive if repacking fails.
    if (windows) rmSync(join(out, "Maax-setup.exe"), { force: true });
    rmSync(join(out, windows ? "Maax.zip" : "Maax.tar.gz"), { force: true });
    copyFileSync(binary, join(out, "Maax", host));
    for (const name of ["LICENSE", "NOTICE"]) copyFileSync(join("..", name), join(out, "Maax", name));
    if (mode === "dist") run("bash", "../scripts/package-linux.sh", manifest.version);
    else cargo("crates/cores", "run", "--locked", "--example", "package");
    break;
  }
  default:
    throw new Error("Unknown native command: " + mode);
}
