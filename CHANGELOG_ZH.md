# 更新日志（Changelog）

[English](./CHANGELOG.md) | 中文

本文件记录 `dsh-rust-optimize` 的所有重要版本变更。

## [0.3.1] - 2026-12-20

### 变更
- 正式迁移至组织主仓 [`omdsh-dev/dsh-rust-optimize`](https://github.com/omdsh-dev/dsh-rust-optimize)，同步更新预编译下载源与包元数据。
- 补齐开源社区周边设施：中英双语贡献指南（`CONTRIBUTING.md` / `CONTRIBUTING_ZH.md`）、安全披露政策（`SECURITY.md`）、行为准则（`CODE_OF_CONDUCT.md`）、双语更新日志（`CHANGELOG.md` / `CHANGELOG_ZH.md`）、双语 Issue 表单与 PR 模板。

## [0.3.0] - 2026-12-19

### 新增
- **完整 DSH 会话性能优化套件一站导出**：在 `.`、`./native`、`./projcache` 基础上新增 `./persistence`、`./query`、`./history` 三个 Cordis 插件入口，由 `tsdown`（`tsdown.config.mjs`）统一预编译，全部 6 个入口均支持纯 Node.js 22/24 直接导入（无需 `tsx`）。
- **Rust `zstd_frames` 共享存储（契约升级至 `v3`）**：将 `frames` 与 `frame_meta` 表并入 `NativeSessionIndexStore`（`getFrameMetaSync` / `getFrameSpansSync` / `appendFrameSpansSync` / `replaceFrameSpansSync`），通过引用计数在 `persistence.ts` 与 `frames.ts` 之间复用唯一一条 SQLite 连接，消除 `session-index.next.sqlite` 的重复连接。

### 修复
- 修复 Windows 下 `tests/window.spec.ts` 清理临时目录前未先释放 `FrameIndex` / `HistoryWindow` SQLite 句柄导致的 `EBUSY` 报错。
- 将 `tsdown.config.ts` 改为 `tsdown.config.mjs`，解决 pnpm store 位于 `node_modules` 路径下执行 git 依赖 `prepare` 时 Node 24 拒绝解析 `.ts` 配置文件的问题。

## [0.2.0] - 2026-12-19

### 新增
- **5 平台预编译 `.node` 自动发布与 `postinstall` 下载校验**：新增 `.github/workflows/release-native.yml`（覆盖 `linux-x64`、`linux-arm64`、`darwin-arm64`、`darwin-x64`、`win32-x64` 并生成 `SHA256SUMS.txt`）与 `scripts/fetch-prebuilt.mjs`（SHA-256 校验、自动跳过 Linux musl、`dlopen()` 契约验签，离线/不支持平台安全回退纯 JS）。
- **Rust `NativeSessionIndexStore`（契约 `v2`）**：脱离事件循环管理 `session-index.next.sqlite`（`diffCorpusAsync` / `catalogRowsJsonAsync` / 增量与全量原子写），彻底消除万级会话常驻 V8 `Map` 堆占用。
- **Linux glibc `nativeTrimAllocator()`**：安全封装 `malloc_trim(0)`，在启动、全量重建及空闲周期将闲置堆顶内存归还操作系统。
- **消费级设备友好的自适应线程池**：Tokio 收紧至 `(cpus / 2).clamp(1, 2)` workers 与 `cpus.clamp(2, 4)` blocking；Rayon 默认 `(cpus / 2).clamp(1, 4)`（支持 `DSH_RUST_OPTIMIZE_THREADS` 在 `1..=16` 内覆盖）。

## [0.1.0] - 2026-12-19

### 新增
- 首次独立开源发布（Apache-2.0）：提供 Rust N-API v3 核心加速原语（语料扫描、Zstd 多帧索引与反向历史窗口解码、堆外冷会话 LRU、SQLite FTS5 检索引擎）以及即插即用的惰性投影缓存 `dsh-rust-optimize/projcache`。
- 搭建 Ubuntu / macOS / Windows 三平台 GitHub Actions CI，完整覆盖 Rust `clippy`/单测与 Native / 禁用 / 缺失 `.node` 三模式 Vitest 一致性验证。
