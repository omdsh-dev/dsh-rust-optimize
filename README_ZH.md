<div align="center">
  <h1>dsh-rust-optimize</h1>
  <p><b>让 DeepSeek Harness (DSH) 稳态内存最高直降 68%、彻底消除万级会话启动卡顿与侧边栏假死的 Rust N-API v3 加速套件 —— 5 平台预编译开箱即用，无需安装 Rust 环境。</b></p>

  <p>
    <a href="https://github.com/omdsh-dev/dsh-rust-optimize/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/omdsh-dev/dsh-rust-optimize/actions/workflows/ci.yml/badge.svg" /></a>
    <a href="https://www.npmjs.com/package/dsh-rust-optimize"><img alt="npm" src="https://img.shields.io/npm/v/dsh-rust-optimize" /></a>
    <a href="https://github.com/omdsh-dev/dsh-rust-optimize/releases"><img alt="Release" src="https://img.shields.io/github/v/release/omdsh-dev/dsh-rust-optimize" /></a>
    <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" /></a>
    <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D22-339933.svg" />
    <img alt="Rust N-API" src="https://img.shields.io/badge/Rust-N--API%20v3-dea584.svg" />
    <img alt="Platforms" src="https://img.shields.io/badge/prebuilt-linux%20%7C%20macOS%20%7C%20win-blue.svg" />
  </p>

  <p>
    <a href="./README.md">English</a> · 中文文档 · <a href="./docs/USAGE_ZH.md"><b>使用与配置指南</b></a> · <a href="./CHANGELOG_ZH.md">更新日志</a> · <a href="./CONTRIBUTING_ZH.md">贡献指南</a> · <a href="./SECURITY.md">安全政策</a>
  </p>
</div>

---

## 性能与内存实测基准

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/benchmarks-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/benchmarks-light.svg" />
    <img alt="dsh-rust-optimize performance and memory benchmarks" src="./docs/assets/benchmarks-light.svg" width="100%" />
  </picture>
</p>

### 1. 真实大规模部署实测（11,600+ 持久化会话）

测试环境：生产级 DeepSeek Harness Web 实例（**11,600+ 持久化会话** + 完整插件栈，Linux x64，Node.js 24 LTS）：

| 实测指标 | 原版纯 JS / `tsx` 基线 | 启用 `dsh-rust-optimize` + 纯 Node 24 | 优化幅度 |
| --- | ---: | ---: | ---: |
| **稳态常驻内存（`VmRSS`）** | 2,083 MB | **657–668 MB** | **直降 68.5%（省 ~1.4 GB）** |
| **启动内存峰值（`VmHWM`）** | 5,268 MB | **1,600 MB** | **直降 69.6%（少飙 3.6 GB）** |
| **投影缓存磁盘体积** | 698 MB（1.18 万散 JSON） | **15 MB**（Zstd SQLite） | **缩小 ~46×** |
| **会话索引连接与堆缓存** | 2 套 SQLite 连接 + 1.1 万行 V8 `Map` | **唯一 1 条 Rust 共享连接（0 V8 `Map`）** | **消除重复连接与常驻大 Map** |
| **后台原生线程占用** | 无界线程 / 大量 glibc Arena | **自适应 2–4 计算线程** | **家用轻薄本友好** |

### 2. 独立微基准（`session_projcache`：2,000 个 v7 文件，~95 MiB）

Linux x86_64，Node.js 24，release 构建（单文件 ~48.5 KiB）：

| 测试操作 | 惰性 `NativeProjCacheStore` | 全量 `loadAll()` 基线 | 提升幅度 |
| --- | ---: | ---: | ---: |
| **启动 / 打开耗时** | **2.52 ms** | 176.84 ms | **提速 70×（`O(1)` vs `O(N)`）** |
| **启动期 V8 堆增量** | **~0 MiB** | +98.9 MiB（RSS +189.4 MiB） | **消除启动内存尖峰** |
| **冷点查（读盘 → Zstd → SQLite）** | **0.179 ms / 次** | — | `< 0.2 ms` 按需加载 |
| **堆外 Rust LRU 命中** | **0.015 ms / 次** | — | 15 µs，零磁盘 I/O |
| **重启后 SQLite Zstd 命中** | **0.017 ms / 次** | — | 17 µs，零 JSON 读盘 |
| **50 条记录堆外占用（原始 ~2.4 MB）** | **16 KB**（Zstd） | ~2.4 MB 原始 JSON | **压缩率约 150×** |

### 3. 沙箱 Benchmark / RL Rollout 与工作区检索基准

在严格保持 1:1 上游行为一致前提下实测（Node.js 24，release LTO `.node`，Apple Silicon）：

| 压测场景 | 上游原版 (`rg` / JS) | 启用 `dsh-rust-optimize` | 实测提升 / 节省 |
| :--- | ---: | ---: | ---: |
| **8 并发 Rollout Fleet 总峰值 RSS**（5k 文件，每 Worker 5×`glob`+5×`grep`） | 749 MiB | **472 MiB**（`rollout 1t`） | **直降 37.0%（省 277 MiB）** |
| **8 并发 Rollout 单 Worker V8 堆峰值** | 24.4 MiB | **8.8 MiB** | **直降 63.9%** |
| **单次 `glob`（`--sort=modified`，5,000 文件）** | 11.9 ms | **8.3 ms** | **提速 1.43×** |
| **单次 `grep`（5,000 命中，上游 1.98 MiB NDJSON）** | 55.2 ms（全核） | **33.4 ms**（仅 4 核） | **提速 1.65×** |
| **32 MiB 子进程 stdout 刷屏事件循环最大抖动** | 3.76 ms | **1.25 ms** | **抖动直降 66.8%（3.0×）** |
| **`@file` 初始 BFS 索引构建（20,401 条）** | 23.6 ms（+1.2 MiB V8） | **16.0 ms（+0.03 MiB V8）** | **提速 1.47×，V8 常驻直降 97.5%** |
| **`@file` 每次敲键模糊排序（20,401 条）** | 3.54 ms | **0.51 ms** | **提速 6.94×（亚毫秒响应）** |
| **`workspaceFiles.search`（20k 文件，超上限两阶段）** | 40.7 ms | **18.7 ms** | **提速 2.18×** |

---

## 核心加速能力一览

8 个即插即用 Cordis 插件分别击穿大规模会话管理、高并发沙箱 Rollout 与工作区交互的 8 大热点瓶颈：

| 原版 DSH 痛点 | 插件导出 | Rust 加速方式 |
| --- | --- | --- |
| **启动慢、刚开机就吃 1 GB+ 内存**（`loadAll()` 扫完所有投影缓存） | `dsh-rust-optimize/projcache` | `O(1)` 按需点查 + Zstd SQLite + 32 MiB 堆外 Rust LRU + 64 条 V8 热缓存 |
| **万级会话侧边栏刷新卡顿、常驻万行 V8 `Map`** | `dsh-rust-optimize/persistence` | Rayon 并行目录比对 + Rust `NativeSessionIndexStore` + Linux 定时 `malloc_trim(0)` |
| **全局搜索卡死主线程、切冷会话反复解压大日志** | `dsh-rust-optimize/query` | 脱离事件循环的内置 `rusqlite` FTS5（`unicode61`，Schema v8）+ 堆外 Zstd `NativeColdCache` |
| **点开几百轮超长旧会话假死**（整本从 0 解压） | `dsh-rust-optimize/history` | 反向窗口 Zstd 帧分页 + 共享 Rust `zstd_frames` 存储 + 冷会话元数据 RPC 快速路径 |
| **`glob` / `grep` 反复起子进程、20 MB 管道与 NDJSON `JSON.parse`** | `dsh-rust-optimize/search-tools` | 进程内 ripgrep 官方 crate（`ignore` + `grep-regex` + `grep-searcher`），全局 `tools/execute` 拦截通吃 Host/Preset/Direct/PTC（远程 `execHost` 透传） |
| **`bash` 等子进程大输出刷屏同步 `fs.writeSync` 阻塞事件循环** | `dsh-rust-optimize/subprocess` | 无侵入包装 `ctx.subprocess.spawn`（保留 systemd-run/Job/PTY），堆外固定环形缓冲 + 后台聚合批量异步写 spill |
| **敲 `@file` 单线程 JS 扫 5 万文件并全量排序** | `dsh-rust-optimize/file-reference` | 按层并行 Rayon BFS + 堆外预小写索引 + 1:1 复现上游精确打分与 UTF-16 tie-break |
| **`workspaceFiles.search` 超上限二次重启单线程 `rg` 与重复扫祖先目录** | `dsh-rust-optimize/workspace-files` | 进程内 `ignore` 遍历 + `HashSet` 祖先目录去重 + 确定性浅层优先 Top-K 排序 |

---

## 系统架构

```text
                         ┌────────────────────────────────────────────────┐
                         │  DSH 宿主进程（Node.js 22/24 / V8）             │
                         │                                                │
                         │  会话优化套件：                                  │
                         │  • /projcache       （惰性投影缓存）             │
                         │  • /persistence     （增量列表索引）             │
                         │  • /query           （FTS5 检索 + 冷缓存）       │
                         │  • /history         （窗口化冷历史 + 快速 RPC）   │
  dsh-rust-optimize ────▶│  工具与工作区套件：                              │
                         │  • /search-tools    （进程内 glob / grep）       │
                         │  • /subprocess      （堆外环形缓冲 + 异步 spill） │
                         │  • /file-reference  （堆外 @file 并行索引/打分）  │
                         │  • /workspace-files （进程内工作区文件搜索）      │
                         │  • /native          （契约验签桥接层）           │
                         └───────────────────────┬────────────────────────┘
                                                 │ N-API（契约 v5；缺失/禁用 → 纯 Node 回退）
                         ┌───────────────────────▼────────────────────────┐
                         │  dsh-rust-optimize-native (.node)              │
                         │  • cgroup 感知 Tokio (1..2w) + Rayon (1..4)    │
                         │  • Rollout 低占用预设 + 自动 malloc_trim(0)     │
                         │  • 内嵌 ripgrep crate (ignore/grep-regex/search)│
                         │  • 堆外 Zstd LRU 与子进程环形缓冲                │
                         │  • 内置 SQLite（WAL + FTS5 + frame-store）      │
                         └───────────────────────┬────────────────────────┘
                                                 │ 100% 兼容上游存储与工具契约
                         ┌───────────────────────▼────────────────────────┐
                         │  JSONL/Zstd 日志、session-index.next.sqlite、   │
                         │  session_projcache、工作区文件树、spill 文件     │
                         └────────────────────────────────────────────────┘
```

### cgroup 感知与高并发 Rollout 友好的自适应线程池

不像粗暴按 `num_cpus` 拉满线程的原生插件，`dsh-rust-optimize` 自动感知 **Linux cgroup v1/v2 CPU 配额**（`/sys/fs/cgroup/cpu.max`、`cpu.cfs_quota_us`），兼顾 4 核轻薄本流畅度、多核服务器克制，以及高密度 Docker/K8s RL Rollout 容器：

| 线程池 | 默认自适应策略 | `DSH_RUST_OPTIMIZE_PROFILE=rollout` | 4 核笔记本 | 64–192 核服务器 | 手动覆盖 |
| --- | --- | --- | ---: | ---: | --- |
| **Tokio 异步工作线程** | `(cpus / 2).clamp(1, 2)` | `1` | 2 | 2（rollout 为 1） | — |
| **Tokio 阻塞 I/O 池** | `cpus.clamp(2, 4)` | `2` | 4 | 4（rollout 为 2） | — |
| **Rayon / 搜索计算池** | `(cpus / 2).clamp(1, 4)` | `(cpus / 2).clamp(1, 2)` | 2 | 4（rollout 为 2） | `DSH_RUST_OPTIMIZE_THREADS`（`1..=16`） |

---

## 安全性、可靠性与零风险接入

- **ABI 契约签名防错位**：任何原生调用前都会校验 `nativeContractSignature()`（`v5`）与全部必需符号，彻底杜绝旧版本/错位 `.node` 引发段错误或未定义行为。
- **预编译供应链完整性校验**：每个正式 Release 在 GitHub Actions 自动构建 **Linux x64/arm64（基于 `manylinux_2_28`，兼容 glibc >= 2.28）**、**macOS arm64/x64（>= 11.0）**、**Windows x64** 预编译 `.node` 与 `SHA256SUMS.txt`；`postinstall` 下载后必须同时通过 SHA-256 校验与临时文件 `dlopen()` 验签，才原子替换生效。
- **100% 无损纯 Node.js 回退**：离线、Linux musl 或设置 `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1` 时，全部 8 个插件无缝降级为纯 Node.js / 上游原实现（绝不触发 `loadAll()`，绝不阻塞启动）。三平台 CI 每次均完整验证「原生 / 禁用 / 缺失 `.node`」三种运行模式。
- **零数据锁定与 1:1 行为一致**：绝不改动权威 JSONL/Zstd 会话日志，工具输入输出、错误码、排序与 spill 恢复文件均与上游 1:1 对齐；投影缓存默认同步写入上游兼容 v7 JSON，并强制执行 `^[a-zA-Z0-9_-]+$` 路径安全校验与 Unix `0600`/`0700` 私有权限。
- **严格 Rust 内存安全门禁**：全 crate 禁用 `unwrap()`、`expect()`、未注释 `unsafe`、`todo!()`、`dbg!()`，CI 强制 `cargo clippy --all-targets -- -D warnings` 零警告通过。

---

## 快速开始

一条命令安装到 DSH Profile —— 随包附带的 `cordis.patch.yml` **开箱自动启用全部 8 个 Rust 加速插件**（`projcache`、`persistence`、`query`、`history`、`search-tools`、`subprocess`、`file-reference`、`workspace-files`），无需手动填写路径（缺失可选宿主服务时自动静默跳过）；安装时自动拉取并校验对应平台预编译二进制，无需 Rust 工具链：

```bash
dsh plugin --profile web add dsh-rust-optimize
```

> 如果是 Desktop 或其他 Profile，将 `web` 替换为对应名称（Desktop 需先完全退出再执行）。若作为独立库或 Monorepo 依赖安装，可直接运行 `pnpm add dsh-rust-optimize`（也支持从 GitHub 直接安装 `github:omdsh-dev/dsh-rust-optimize`）。

- 👉 **[完整使用与配置指南（`docs/USAGE_ZH.md`）](./docs/USAGE_ZH.md)** — 8 件套自动激活说明、按需覆盖/禁用单项插件、Linux 黄金启动参数、全量配置项、环境变量、编程 API 与排查指南。
- 👉 **[贡献指南（`CONTRIBUTING_ZH.md`）](./CONTRIBUTING_ZH.md)** — 本地源码编译、PR 必跑门禁与发版流程。
- 👉 **[安全政策（`SECURITY.md`）](./SECURITY.md)** — 安全边界说明与私密漏洞披露渠道。

## 许可证

[Apache-2.0](./LICENSE)
