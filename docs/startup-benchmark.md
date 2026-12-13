# Linux 原生版启动对照

同一份 NSH 发布目录、同一静态 [Type 2 运行时](https://github.com/AppImage/type2-runtime/tree/20251108)，只改变 SquashFS 压缩算法。解压版直接启动，不包含一次性解压时间。

| 启动方式 | 首屏中位数 | 相对解压版 |
| --- | ---: | ---: |
| 解压目录 | 231 ms | — |
| AppImage · zstd | 279 ms | +48 ms |
| AppImage · gzip | 393 ms | +162 ms |

因此 [Linux 打包脚本](../scripts/package-linux.sh) 使用 zstd（等级 5、128 KiB 块）。静态运行时通过 FUSE 按需挂载，`AppRun` 直接链接到 `Maax`，不在启动时展开整包。对照 256、512 和 1024 KiB 块时首屏中位数为 279–280 ms，没有明显的速度收益。

## 测量方法与边界

- 在隔离的 Wayland 桌面上，使用默认渲染器、同一份模拟核心与 ADB 配置、500 条历史记录。关闭定时计划，按总览内容首次可见计时；包含进程创建、挂载、渲染和合成时间，不含连接设备。
- 三种产物放在同一 tmpfs，先预热，再轮换顺序各启动 9 次。每次退出应用后重新启动，保留系统文件缓存。结果为本机热启动对比，不代表冷盘读取、实际 GPU 或真实核心的推理耗时。
- 复测时先运行 `pnpm dist`，保留 zstd 包。对同一个 AppDir 用 `mksquashfs -comp gzip` 代替 `-comp zstd -Xcompression-level 5`，其余参数和运行时不变。直接运行两个 AppImage，不要设置 `APPIMAGE_EXTRACT_AND_RUN`。
