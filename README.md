<!-- markdownlint-disable -->

<div align="center">

<img alt="Maax logo" src="./docs/logo.webp" width="256" height="256" />

# Maax

<div>
    <img alt="license" src="https://img.shields.io/github/license/dragove/maax-solid">
    <img alt="platform" src="https://img.shields.io/badge/platform-Linux%20x86__64-blueviolet">
</div>
<div>
    <img alt="commit activity" src="https://img.shields.io/github/commit-activity/m/dragove/maax-solid?color=%23ff69b4">
    <img alt="stars" src="https://img.shields.io/github/stars/dragove/maax-solid?style=social">
    <img alt="GitHub all releases" src="https://img.shields.io/github/downloads/dragove/maax-solid/total?style=social">
</div>

</div>

<!-- markdownlint-restore -->

Maax 是面向 **MaaAssistantArknights / MaaCore** 的桌面客户端。界面使用 Native Shell（NSH）TSX，Rust 负责设备、核心、配置和任务执行。每台已连接的设备使用独立的 `maax-host` 进程，桌面程序不加载 MaaCore。

`dev` 只维护原生版。旧版应用、构建脚本和文档保留在 `electron` 分支。两个版本的配置分开存放，原生版不会自动读取或覆盖旧版数据。功能差异与待验证项见[迁移清单](native/MIGRATION.md)。

![Maax 原生版总览（模拟设备）](docs/preview-dark.jpg)

<details>
<summary>浅色主题</summary>

![Maax 浅色主题](docs/preview-light.jpg)

</details>

## Linux 运行

当前发布目标为 **Linux x86_64**，需要 GTK 4.14 或更高版本（如 Ubuntu 24.04）。运行时不需要 Node.js、Rust 或 NSH CLI。Windows 暂不构建发布包。

从 [Releases](https://github.com/dragove/maax-solid/releases) 选择原生版产物，以下两种方式任选其一：

- **AppImage**：赋予执行权限后直接运行。使用静态 Type 2 运行时和 zstd，需系统允许 FUSE 挂载。
- **tar.zst**：不依赖 FUSE，解压一次后可直接启动。请保留同目录的 `maax-host` 和 `nsh/`。启动速度对比见[首屏测试](docs/startup-benchmark.md)。

```sh
chmod +x Maax-*-linux-x86_64.AppImage
./Maax-*-linux-x86_64.AppImage

# 或者
tar --zstd -xf Maax-*-linux-x86_64.tar.zst
./Maax/Maax
```

## 首次使用

1. **从旧版迁移（可选）**：在修改设置前，打开「设置 → 独立配置目录 → 导入 Electron 配置」，选择旧版用户数据目录或其中的 `config/`。仅向空配置复制设置、设备与计划、历史和定时计划。需重新指定核心、ADB 和本地文件路径。
2. **准备核心**：在设置页下载官方稳定版，或导入可信的本地目录、ZIP、TAR.GZ。目录导入是就地登记；如果仍使用旧版，请避免共用会被更新的核心目录。
3. **添加设备**：扫描或手动填写 ADB 地址，连接后选择设备的任务计划。可编辑任务参数与顺序，查看截图、活动日志和运行记录。
4. **定时运行**：计划只在应用运行时生效，包括关闭到托盘。按本地时间计算，允许两小时内补跑。不要让两个版本同时调度同一台设备。

此外支持多版本核心管理、资源更新与还原、独立作业批次、公开招募计算、干员与仓库识别、中英文和深浅主题。

## 开发与发布

开发环境和打包说明见 [native/README.md](native/README.md)，进程和数据边界见[架构说明](docs/architecture.md)。

```sh
pnpm install --frozen-lockfile
pnpm dev       # 准备宿主并启动 NSH
pnpm check     # NSH、类型、格式、Oxlint、Clippy
pnpm test      # 纯 TS、Rust、模拟核心和无头桌面测试
pnpm build     # 发布版宿主和 NSH bundle
pnpm package   # 本机便携包
pnpm dist      # Linux x86_64 发布包 → dist/
```

直接推送到 `dev` 不触发 [Linux CI](.github/workflows/release.yml)。向 `dev` 提交 PR、推送到 `master` 或手动运行时，CI 会检查、测试并上传两种 Linux 产物。只有推送到 `master` 或在该分支手动勾选发布才创建 GitHub Release。版本沿用最新 `v*` 标签递增 patch；要指定更高版本，修改 `package.json` 的 `version`。CI 不把版本号写回仓库。

## 致谢

感谢这些项目与社区的工作：

- [MaaX](https://github.com/MaaAssistantArknights/MaaX)：原版 Electron + Vue3 桌面客户端，
  本项目的功能与交互参考。
- [MAA-Meow](https://github.com/Aliothmoon/MAA-Meow)：MAA 的 Android 客户端。
- [MaaAssistantArknights](https://github.com/MaaAssistantArknights/MaaAssistantArknights)：
  libMaaCore 与游戏资源，本项目自动化的核心。

## 许可

Maax 以 **AGPL-3.0-or-later** 发布。MaaCore / MaaAssistantArknights 是独立的
AGPL-3.0 项目，不随安装包分发；用户在自己选择的目录中安装或导入。第三方组件
与许可说明见 [NOTICE](NOTICE)。
