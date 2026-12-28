# Maax · Native Shell

[应用入口](App.tsx)和 [src/](src/) 是 NSH TSX，[Rust 扩展](ext/maax-native/src/lib.rs)提供桌面能力。[仓库首页](../README.md)介绍运行、配置导入和发布流程；[MIGRATION.md](MIGRATION.md)跟踪旧版差异。

## 环境

- Node.js 26、pnpm 12，使用仓库锁定的版本。Node.js 只用于开发、测试和打包。
- Rust stable（含 rustfmt、Clippy）；[NSH CLI](https://nsh.dev/docs/installation) 0.11.1，须与 [nsh-core](ext/maax-native/Cargo.toml) 同版本。
- Linux：GTK 4.14+ 开发库、Clang、libclang、pkg-config。制作发行包还需要 bash、curl、GNU tar、zstd 和带 zstd 的 squashfs-tools。

## 从仓库根目录运行

`pnpm install --frozen-lockfile` 后，使用 `pnpm dev` 启动桌面程序，使用 `pnpm check`、`pnpm test` 和 `pnpm build` 验证。原 `pnpm native:*` 命令保留为别名。

`pnpm test` 在临时目录创建模拟核心、ADB、配置和独立宿主，不访问真实设备。只有调试构建接受 `MAAX_TEST_PROFILE` 和 `MAAX_HOST`。发布版从主程序所在目录定位宿主。

## 打包

- `pnpm package`：本机构建，Linux 解压 `native/.nsh/out/Maax.tar.gz` 后启动 `Maax/Maax`。
- `pnpm dist`：Linux x86_64 发行包，输出 `dist/Maax-<version>-linux-x86_64.{AppImage,tar.zst}`。两者来自同一个 NSH 目录，包含宿主、界面资源和许可。打包后自动解出并对照原目录。离线可用 `APPIMAGE_RUNTIME` 指定已下载的静态运行时，仍会校验 SHA-256。
- 直接执行 `nsh package` 会漏掉独立宿主。重复构建请保留 `native/target/` 和各 crate 的 `target/`。打包只对 NSH 的 runner 关闭全程序 LTO，允许并行生成机器码。

Linux 渲染器由 NSH 和 GTK 选择。要临时使用软件渲染，可运行 `GSK_RENDERER=cairo ./Maax/Maax`。
