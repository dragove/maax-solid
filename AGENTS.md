# AGENTS.md — Maax

`dev` 是 NSH TSX + Rust 的主开发分支，`electron` 单独维护旧版。功能先合入 `dev`；推送到 `master` 会创建 Linux 发布，未经要求不要触发。

- 修改应用前读 [NSH skill](.agents/skills/nsh/SKILL.md)；改界面、布局、交互或动效时另读 [NSH Design Guides](.agents/skills/nsh-design-guides/SKILL.md) 和 [本项目设计约定](native/DESIGN.md)。应用入口是 [native/App.tsx](native/App.tsx)，不是浏览器或 Solid。
- 升级 NSH、Rust 依赖或修改响应式状态、Rust 模块、数据结构、宿主/回调、日志、任务调度或打包前，读 [Maax 维护约定](.agents/skills/maax-maintenance/SKILL.md)。[架构](docs/architecture.md)记录进程和数据边界；功能差异与实机验收同步更新 [native/MIGRATION.md](native/MIGRATION.md)。
- 从仓库根目录运行 `pnpm check`、`pnpm test`、`pnpm build`。打包改动另跑 `pnpm dist` 并验证两种 Linux 产物。优先无头测试；需要窗口时使用隔离桌面与临时配置，结束后关闭。视觉和启动流程改动核对深浅色；仅整体改版时更新压缩后的预览图。
- pnpm 的新版本保护期只对确需升级的精确版本设置例外，不关闭全局策略。文档、skill 和测试夹具不写入本机绝对路径、用户名、设备地址或下载位置。
