<div align="center">
  <h1>dsh-rust-optimize</h1>
  <p><b>让 DeepSeek Harness (DSH) 稳态内存最高直降 68%、彻底消除万级会话启动卡顿与侧边栏假死的 Rust N-API v3 加速套件 —— 5 平台预编译开箱即用，无需安装 Rust 环境。</b></p>

  <p>
    <a href="https://github.com/omdsh-dev/dsh-rust-optimize/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/omdsh-dev/dsh-rust-optimize/actions/workflows/ci.yml/badge.svg" /></a>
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

---

## 核心加速能力一览

4 个即插即用 Cordis 插件分别击穿大规模 DSH 部署的 4 大热点瓶颈：

| 原版 DSH 痛点 | 插件导出 | Rust 加速方式 |
| --- | --- | --- |
| **启动慢、刚开机就吃 1 GB+ 内存**（`loadAll()` 扫完所有投影缓存） | `dsh-rust-optimize/projcache` | `O(1)` 按需点查 + Zstd SQLite + 32 MiB 堆外 Rust LRU + 64 条 V8 热缓存 |
| **万级会话侧边栏刷新卡顿、常驻万行 V8 `Map`** | `dsh-rust-optimize/persistence` | Rayon 并行目录比对 + Rust `NativeSessionIndexStore` + Linux 定时 `malloc_trim(0)` |
| **全局搜索卡死主线程、切冷会话反复解压大日志** | `dsh-rust-optimize/query` | 脱离事件循环的内置 `rusqlite` FTS5（`unicode61`，Schema v8）+ 堆外 Zstd `NativeColdCache` |
| **点开几百轮超长旧会话假死**（整本从 0 解压） | `dsh-rust-optimize/history` | 反向窗口 Zstd 帧分页 + 共享 Rust `zstd_frames` 存储 + 冷会话元数据 RPC 快速路径 |

---

## 系统架构

```text
                         ┌──────────────────────────────────────────────┐
                         │  DSH 宿主进程（Node.js 22/24 / V8）           │
                         │                                              │
  dsh-rust-optimize ────▶│  • /projcache    （惰性投影缓存）             │
                         │  • /persistence  （增量列表索引）             │
                         │  • /query        （FTS5 检索 + 冷缓存）       │
                         │  • /history      （窗口化冷历史 + 快速 RPC）  │
                         │  • /native       （契约验签桥接层）           │
                         └──────────────────────┬───────────────────────┘
                                                │ N-API v3（契约验签；缺失/禁用 → 纯 Node 回退）
                         ┌──────────────────────▼───────────────────────┐
                         │  dsh-rust-optimize-native (.node)            │
                         │  • 有界 Tokio (1..2w) + Rayon (1..4)         │
                         │  • 堆外 Zstd LRU 缓存（对 V8 GC 透明）       │
                         │  • 内置 SQLite（WAL + FTS5 + frame-store）   │
                         │  • Linux glibc malloc_trim(0)                │
                         └──────────────────────┬───────────────────────┘
                                                │ 100% 兼容上游存储格式
                         ┌──────────────────────▼───────────────────────┐
                         │  JSONL/Zstd 日志、session-index.next.sqlite、 │
                         │  session_projcache/sessions/<id>.json (v3-7) │
                         └──────────────────────────────────────────────┘
```

### 面向家用机的自适应线程池

不像粗暴按 `num_cpus` 拉满线程的原生插件，默认上限兼顾 4 核轻薄本交互流畅度与 64–192 核服务器的内存克制：

| 线程池 | 默认自适应策略 | 4 核笔记本 | 64–192 核服务器 | 手动覆盖 |
| --- | --- | ---: | ---: | --- |
| **Tokio 异步工作线程** | `(cpus / 2).clamp(1, 2)` | 2 | 2 | — |
| **Tokio 阻塞 I/O 池** | `cpus.clamp(2, 4)` | 4 | 4 | — |
| **Rayon 并行计算池** | `(cpus / 2).clamp(1, 4)` | 2 | 4 | `DSH_RUST_OPTIMIZE_THREADS`（`1..=16`） |

---

## 安全性、可靠性与零风险接入

- **ABI 契约签名防错位**：任何原生调用前都会校验 `nativeContractSignature()`（`v3`）与全部必需符号，彻底杜绝旧版本/错位 `.node` 引发段错误或未定义行为。
- **预编译供应链完整性校验**：每个正式 Release 在 GitHub Actions 自动构建 **Linux x64/arm64 (glibc)**、**macOS arm64/x64**、**Windows x64** 预编译 `.node` 与 `SHA256SUMS.txt`；`postinstall` 下载后必须同时通过 SHA-256 校验与临时文件 `dlopen()` 验签，才原子替换生效。
- **100% 无损纯 Node.js 回退**：离线、Linux musl 或设置 `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1` 时，全部 4 个插件无缝降级为纯 Node.js 实现（绝不触发 `loadAll()`，绝不阻塞启动）。三平台 CI 每次均完整验证「原生 / 禁用 / 缺失 `.node`」三种运行模式。
- **零数据锁定与路径安全**：绝不改动权威 JSONL/Zstd 会话日志，卸载即可无损退回原版；投影缓存默认同步写入上游兼容 v7 JSON，并强制执行 `^[a-zA-Z0-9_-]+$` 路径安全校验与 Unix `0600`/`0700` 私有权限。
- **严格 Rust 内存安全门禁**：全 crate 禁用 `unwrap()`、`expect()`、未注释 `unsafe`、`todo!()`、`dbg!()`，CI 强制 `cargo clippy --all-targets -- -D warnings` 零警告通过。

---

## 快速开始

一条命令安装到 DSH Profile —— 随包附带的 `cordis.patch.yml` **开箱自动启用全部 4 个 Rust 加速插件**（`projcache`、`persistence`、`query`、`history`），无需手动填写路径；安装时自动拉取并校验对应平台预编译二进制，无需 Rust 工具链：

```bash
dsh plugin --profile web add github:omdsh-dev/dsh-rust-optimize
```

> 如果是 Desktop 或其他 Profile，将 `web` 替换为对应名称（Desktop 需先完全退出再执行）。若作为独立库或 Monorepo 依赖安装，可直接运行 `pnpm add github:omdsh-dev/dsh-rust-optimize`。

- 👉 **[完整使用与配置指南（`docs/USAGE_ZH.md`）](./docs/USAGE_ZH.md)** — 4 件套自动激活说明、按需覆盖/禁用单项插件、Linux 黄金启动参数、全量配置项、环境变量、编程 API 与排查指南。
- 👉 **[贡献指南（`CONTRIBUTING_ZH.md`）](./CONTRIBUTING_ZH.md)** — 本地源码编译、PR 必跑门禁与发版流程。
- 👉 **[安全政策（`SECURITY.md`）](./SECURITY.md)** — 安全边界说明与私密漏洞披露渠道。

## 许可证

[Apache-2.0](./LICENSE)
