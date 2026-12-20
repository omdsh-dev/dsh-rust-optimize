# 使用与配置指南（Usage Guide）

[English](./USAGE.md) | 中文使用指南 · [返回 README](../README_ZH.md)

本文档介绍如何安装 `dsh-rust-optimize`、在 DeepSeek Harness (DSH) Profile 中配置 4 个插件、搭配推荐运行时参数，以及调用底层 `dsh-rust-optimize/native` 编程接口。

---

## 1. 安装

### 方式 A：一条命令安装为 DSH Profile 组合包（推荐，无需 Rust 工具链）

直接安装到目标 DSH Profile（如 `web`、`desktop`、`tui`）：

```bash
dsh plugin --profile web add github:omdsh-dev/dsh-rust-optimize
```

这一条命令会自动完成三件事：
1. 校验当前 DSH 版本兼容性（`engines.dsh`：`>=0.3.0-rc.1 <=0.3.0`）。
2. 在 `postinstall` 阶段自动下载并校验对应平台的预编译 `.node` 原生二进制（无需安装 Rust 工具链）。
3. 自动加载随包附带的 [`cordis.patch.yml`](../cordis.patch.yml)，通过 DSH 内置跨平台 `dshHomePath(...)` **开箱自动启用全部 4 个 Rust 加速插件（`projcache`、`persistence`、`query`、`history`）**，无需手动填写任何路径。

> 若作为独立 Node 库或 Monorepo 依赖使用，运行 `pnpm add github:omdsh-dev/dsh-rust-optimize`。

执行 `postinstall` 时，[`scripts/fetch-prebuilt.mjs`](../scripts/fetch-prebuilt.mjs) 会自动从 [GitHub Releases](https://github.com/omdsh-dev/dsh-rust-optimize/releases) 下载对应平台的预编译 `.node`：
- `linux-x64`（glibc）、`linux-arm64`（glibc）
- `darwin-arm64`、`darwin-x64`
- `win32-x64`

脚本会先校验 `SHA256SUMS.txt` 哈希并在临时文件上完成 `dlopen()` 契约验签，通过后再原子落盘至 `native/`。若离线、处于 Linux musl 或暂不支持的架构，则以退出码 0 安全跳过并保持纯 Node.js 回退。

后续也可随时手动重新拉取：

```bash
pnpm run fetch:native
```

### 一行命令验证原生加速是否生效

```bash
node -e 'import("dsh-rust-optimize/native").then(m => console.log({ loaded: m.isNativeLoaded(), sig: m.getNativeContractSignature() }))'
```

正常加载时应输出：

```js
{
  loaded: true,
  sig: 'dsh-rust-optimize-native:v3:corpus|frames|window|cold-cache|search|projcache|session-index|frame-store|trim'
}
```

### 方式 B：从源码本地编译

仅在本地编译时需要 **Node.js `>= 22`**、**pnpm `>= 10`** 与 **Rust stable**（`cargo`、`rustfmt`、`clippy`）：

```bash
DSH_RUST_OPTIMIZE_SKIP_DOWNLOAD=1 pnpm install
pnpm run build:native   # 编译 native/dsh_rust_optimize_native.node
pnpm run build          # 生成 .d.ts (tsc) + 纯 Node ESM 打包产物 (tsdown) -> lib/
pnpm run typecheck
pnpm test
```

---

## 2. 在 DSH Profile 中配置（`cordis.patch.yml`）

### 默认行为：4 件套全自动激活（无需手动配置）

通过 `dsh plugin --profile <name> add github:omdsh-dev/dsh-rust-optimize` 安装后，随包自带的 [`cordis.patch.yml`](../cordis.patch.yml) **已经自动挂载全部 4 个插件**，开箱即可获得完整的内存与速度收益，**不需要**手动去改 Profile 里的 `cordis.patch.yml`：

| 组合包行 ID | 挂载插件 | 作用与替换关系 |
| --- | --- | --- |
| `session-projection-cache-rust` | `dsh-rust-optimize/projcache` | 替换 `session-projection-cache`（惰性 `O(1)` Zstd SQLite + 32 MiB 堆外 LRU） |
| `session-persistence-rust` | `dsh-rust-optimize/persistence` | 替换 `session-persistence-jsonl`（Rayon 增量索引，落盘 `session-index.next.sqlite`） |
| `session-query-rust` | `dsh-rust-optimize/query` | 替换 `session-query-sqlite`（`openAt: first-search` 惰性 Rust FTS5 + 64 MiB 堆外冷缓存） |
| `session-history-rust` | `dsh-rust-optimize/history` | 新增反向窗口冷历史读取、共享 `zstd_frames` 存储与冷会话元数据快速 RPC |

其中 `session-persistence-rust` 与 `session-history-rust` 均指向 `dshHomePath('session-index.next.sqlite')`，自动通过引用计数复用**唯一一条 Rust SQLite 连接**（`NativeSessionIndexStore`）。在没有 `sessionController` 的 headless Profile 中，`session-history-rust` 会静默保持休眠，零副作用。

### 按需覆盖参数或关闭单个插件

如需微调某项参数（例如关闭上游散 JSON 镜像 `mirrorJsonFiles: false` 以省 ~98% 磁盘，或按需停用其中某一个插件），只需在你自己 Profile 的 `cordis.patch.yml`（优先级高于组合包层）里按行 ID 覆盖。注意 Cordis 覆盖 `config` 时是整块替换而非深合并，需保留所需字段：

```yaml
# 示例 A：开启纯 SQLite 紧凑投影缓存（省 ~98% 投影缓存磁盘空间）
- id: session-projection-cache-rust
  config:
    writeEveryEvents: 200
    writeIntervalMs: 5000
    hotCacheSize: 64
    offHeapMaxBytes: 33554432
    mirrorJsonFiles: false

# 示例 B：关闭全文检索 SQLite，仅保留 64 MiB 堆外 Zstd 冷会话缓存
# - id: session-query-rust
#   config:
#     path: ':memory:'
#     openAt: never
#     coldCacheMaxBytes: 67108864
```

### 手动编排（不走 DSH Bundle 自动加载时）

如果在自定义 Cordis 编排中手动引用 `dsh-rust-optimize`，直接复用 [`cordis.patch.yml`](../cordis.patch.yml) 的 4 件套配置即可：

```yaml
# 1. 惰性 Rust/SQLite+Zstd 投影缓存
- id: session-projection-cache
  disabled: true
- insert:
    - id: session-projection-cache-rust
      name: "dsh-rust-optimize/projcache"
      config:
        writeEveryEvents: 200
        writeIntervalMs: 5000
        hotCacheSize: 64
        offHeapMaxBytes: 33554432

# 2. 增量 Rust 索引会话列表（消除万级会话扫描阻塞与 V8 Map）
- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-rust
      name: "dsh-rust-optimize/persistence"
      config:
        root: !!js dshHomePath('sessions')
        corpusRoot: !!js dshHomePath('sessions')
        indexPath: !!js dshHomePath('session-index.next.sqlite')

# 3. 脱离事件循环的 Rust FTS5 全文检索 + 堆外 Zstd 冷会话缓存
- id: session-query-sqlite
  disabled: true
- insert:
    - id: session-query-rust
      name: "dsh-rust-optimize/query"
      config:
        path: !!js dshHomePath('session-search.sqlite')
        openAt: first-search
        coldCacheMaxBytes: 67108864

# 4. 反向窗口冷历史读取 + 共享 zstd_frames 索引 + 冷 RPC 快速路径
- insert:
    - id: session-history-rust
      name: "dsh-rust-optimize/history"
      config:
        cacheRoot: !!js dshHomePath('storages', 'session_projcache', 'sessions')
        indexPath: !!js dshHomePath('session-index.next.sqlite')
        openingMaxMessages: 200
        maxOpeningBytes: 524288
```

---

## 3. 推荐运行时参数（Linux 与多核宿主机）

在 Linux 服务器/容器上搭配以下纯 Node 24 启动参数，即可复现首页 **稳态内存 -68.5%** 的完整实测效果：

```bash
export MALLOC_ARENA_MAX=2                         # 防止 glibc 在多核机器上缓存数十个 64 MiB 线程 Arena
export NODE_OPTIONS="--max-old-space-size=2048"   # 收紧容器超大默认堆上限，促使 V8 GC 及时回收
node apps/cli/lib/bin.js web                      # 纯 Node 24 预编译 ESM 启动，省去 tsx/esm 运行时开销
```

`dsh-rust-optimize` 全部 6 个入口均已预编译为纯 Node.js 22/24 ESM，运行时完全不依赖 `tsx`。

---

## 4. 插件配置项大全

### `dsh-rust-optimize/projcache`

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `writeEveryEvents` | `200` | 触发写回的脏事件计数阈值 |
| `writeIntervalMs` | `5000` | 脏状态最长延迟写回间隔（毫秒） |
| `storageRoot` | `$DSH_HOME/storages` 或 `~/.dsh/storages` | 存放 `session_projcache/sessions/` 的存储根目录 |
| `cacheDbPath` | `<storageRoot>/session_projcache.rust.sqlite` | SQLite 缓存库路径（支持 `:memory:`） |
| `hotCacheSize` | `64` | V8 热 LRU 最多保留的反序列化记录条数 |
| `offHeapMaxBytes` | `33554432`（32 MiB） | Rust 堆外 Zstd LRU 字节预算上限 |
| `mirrorJsonFiles` | `true` | 是否同步原子写入上游兼容的 `<id>.json` 文件 |

### `dsh-rust-optimize/persistence`

| 配置项 | 必填 | 说明 |
| --- | :---: | --- |
| `root` | 是 | 透传给上游 JSONL 后端的会话根目录 |
| `corpusRoot` | 是 | 增量索引扫描的会话语料目录（通常与 `root` 相同） |
| `indexPath` | 是 | `session-index.next.sqlite` 数据库路径（与 `history` 共享） |
| `compression` | 否 | 可选上游 JSONL 压缩模式 |
| `listConcurrency` | 否 | 可选全量重建时的上游并发度覆盖 |

### `dsh-rust-optimize/query`

继承上游 `@deepseek-ai/dsh-session-query-sqlite` 全部配置，并新增：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `includeSubagents` | `false` | `listSessions()` 是否包含 subagent 会话 |
| `hideArchived` | `true` | 是否自动过滤 `workspaceRegistry` 中的已归档会话 |
| `coldCacheMaxBytes` | `67108864`（64 MiB） | 堆外 Rust Zstd 冷会话缓存字节上限（设 `0` 关闭） |

### `dsh-rust-optimize/history`

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `cacheRoot` | — | `<storageRoot>/session_projcache/sessions` 路径 |
| `indexPath` | — | 与 `persistence` 共享的 `session-index.next.sqlite` 路径 |
| `openingMaxMessages` | `500`（组合包设为 `200`） | 首屏窗口最多读取的消息条数 |
| `maxOpeningBytes` | `0`（组合包设为 `524288`） | 首屏窗口读取字节上限（`0` 表示不限） |
| `maxWindowEvents` | `40000` | 单次窗口读取最多解码的事件数 |
| `maxWindowBytes` | `268435456`（256 MiB） | 单次窗口读取最多解压字节数 |
| `buildFramesOnOpen` | `false` | 首次打开冷会话时是否立即构建 `zstd_frames` 跨度表 |
| `activation` | `"on-prompt"` | 冷历史 Agent 激活策略（`"on-prompt"` 或 `"eager"`） |

---

## 5. 环境变量与 `.node` 查找优先级

| 环境变量 | 说明 |
| --- | --- |
| `DSH_RUST_OPTIMIZE_NATIVE_PATH` | 显式指定 `.node` 文件路径（最高优先级） |
| `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1` | 强制启用纯 Node.js 回退模式（同时兼容 `DSH_SESSION_OPTIMIZE_DISABLE_NATIVE=1`） |
| `DSH_RUST_OPTIMIZE_THREADS` | 手动覆盖 Rayon 计算线程数（自动限制在 `1..=16`） |
| `DSH_RUST_OPTIMIZE_SKIP_DOWNLOAD=1` | `postinstall` 阶段跳过预编译 `.node` 下载 |
| `DSH_RUST_OPTIMIZE_RELEASE_BASE_URL` | 自定义预编译二进制与 `SHA256SUMS.txt` 的镜像基地址 |
| `DSH_RUST_OPTIMIZE_RELEASE_REPO` | 覆盖下载仓库 `<owner>/<repo>`（默认 `omdsh-dev/dsh-rust-optimize`） |
| `DSH_RUST_OPTIMIZE_RELEASE_TAG` | 覆盖下载版本标签（默认 `v<package.json version>`） |
| `DSH_RUST_OPTIMIZE_QUIET=1` | 静默 `postinstall` 提示日志 |

**原生模块查找顺序：**
1. `DSH_RUST_OPTIMIZE_NATIVE_PATH`（显式指定优先）
2. `<packageRoot>/native/dsh_rust_optimize_native.node`（本地 `cargo` 编译产物）
3. `<packageRoot>/native/dsh_rust_optimize.<platform>-<arch>.node`（预编译下载产物）

---

## 6. 底层编程接口（`dsh-rust-optimize/native`）

| 导出接口 | 功能说明 |
| --- | --- |
| `isNativeLoaded()` / `getNativeContractSignature()` | 查询原生模块加载状态与已验证的契约签名 |
| `createNativeProjCacheStore(sessionsDir, cacheDbPath, offHeapMaxBytes)` | Zstd 压缩 SQLite + 堆外有界 LRU 投影缓存存储 |
| `createNativeSessionIndexStore(indexPath)` | 共享 SQLite 存储（`rows`、`files`、`frames`、`frame_meta`）与并行语料差异比对 |
| `nativeScanCorpus(root)` | Rayon 并行目录扫描 |
| `nativeScanZstdFrameSpans` / `nativeDecodeZstdFrames` / `nativeReadZstdJsonlArray` | Zstd 多帧跨度索引与并行批量解压 |
| `nativeReadWindowFrames(bytes, ranges, options)` | 反向流式 Zstd 帧窗口分页解码器 |
| `createNativeColdCache(maxBytes)` | 按字节预算限制的堆外 Zstd LRU 冷会话缓存 |
| `createNativeSessionSearchEngine()` | 脱离事件循环的内置 `rusqlite` FTS5（`unicode61`）检索引擎（Schema v8） |
| `nativeTrimAllocator()` | Linux glibc `malloc_trim(0)` 封装（非 glibc 或禁用原生时返回 `false`） |

```ts
import {
  isNativeLoaded,
  nativeScanCorpus,
  nativeTrimAllocator,
  createNativeProjCacheStore,
  createNativeSessionIndexStore,
  createNativeSessionSearchEngine,
} from "dsh-rust-optimize/native";
```

---

## 7. 常见问题排查（Troubleshooting）

- **`isNativeLoaded()` 返回 `false`**：
  - 确认环境变量中未设置 `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1`。
  - 若运行在 Linux musl（如 Alpine），预编译包针对 glibc 构建，可运行 `pnpm run build:native` 本地编译，或直接使用纯 Node.js 回退。
  - 手动执行 `pnpm run fetch:native`（不设 `DSH_RUST_OPTIMIZE_QUIET`）查看下载与校验日志。
- **已有部署从 `mirrorJsonFiles: true` 切换为 `false`**：
  - `session_projcache.rust.sqlite` 中已缓存的行默认记录了旧 JSON 文件的 `(file_size, file_mtime_ms)`。若希望在清理旧 `session_projcache/sessions/*.json` 前保留全部已预热缓存，停服后执行一次：
    ```sql
    UPDATE projcache SET file_size = -1, file_mtime_ms = -1.0;
    ```
  - 其余尚未缓存的冷会话在首次打开时仍会自动从权威 JSONL 日志重放并写入 SQLite，零数据丢失。
