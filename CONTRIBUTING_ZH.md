# 贡献指南（Contributing Guide）

[English](./CONTRIBUTING.md) | 中文

感谢你参与 `dsh-rust-optimize` 的开发！本仓库面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 提供通用的 Rust N-API（契约 `v5`）加速引擎与 8 件套性能优化插件。

---

## 1. 仓库边界与工程原则

提交 PR 前，请确认改动符合以下核心原则：

1. **只做上游通用的 DSH 性能优化**：保持零下游业务/特定部署耦合，确保任何标准 DSH 实例都能直接挂载使用。
2. **100% 无损纯 Node.js 回退**：所有原生能力在缺少 `.node`、设置 `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1` 或契约签名不匹配时，都必须具备行为一致的纯 Node.js 回退路径。
3. **契约签名防错位**：只要修改了 N-API 导出符号、参数或返回值契约，必须同步升级 [`native/src/lib.rs`](./native/src/lib.rs) 中的 `NATIVE_CONTRACT_SIGNATURE` 与 [`src/native.ts`](./src/native.ts) 中的 `EXPECTED_NATIVE_CONTRACT_SIGNATURE`，防止旧二进制引发未定义行为。
4. **面向家用机的保守线程与内存上限**：默认线程池与缓存预算必须兼顾 4–8 核轻薄本与高核服务器，禁止无界按 `num_cpus` 拉满线程；如需调优应通过配置或环境变量显式覆盖。
5. **纯 Node.js 兼容（无需 `tsx`）**：全部 10 个对外导出的 `lib/*.js`（`index`、`native`、`projcache`、`persistence`、`query`、`history`、`search-tools`、`subprocess`、`file-reference`、`workspace-files`）必须能在纯 Node 22/24 下直接导入。
6. **三平台一致通过**：所有 PR 必须通过 Linux、macOS、Windows 三平台 CI（注意 Windows 文件锁：测试清理临时目录前务必先 `dispose()`/`close()` 所有 SQLite 句柄）。

---

## 2. 目录结构

```text
native/src/
  lib.rs               # N-API 导出、契约 v5 签名、cgroup/rollout 自适应 Tokio/Rayon 池、语料扫描/Zstd/窗口/trim
  cold_cache.rs        # 堆外 Zstd 压缩 LRU 冷会话缓存
  search.rs            # 脱离事件循环的内置 rusqlite FTS5 检索引擎（兼容 DSH Schema v8）
  projcache.rs         # 惰性 Zstd SQLite + 堆外 LRU 投影缓存
  session_index.rs     # session-index.next.sqlite 共享存储（rows/files + frames/frame_meta）
  search_tools.rs      # 进程内 ripgrep crate（ignore + grep-regex + grep-searcher）加速 glob / grep
  output_collector.rs  # 堆外固定环形缓冲 + 后台聚合批量异步写 spill
  file_reference.rs    # 堆外按层并行 Rayon BFS 与 `@file` 1:1 精确打分器
  workspace_search.rs  # 进程内 `ignore` 遍历与浅层优先工作区文件搜索
src/
  native.ts            # 契约验签 N-API 加载器与 TS 类型桥接
  projcache.ts         # 即插即用 Cordis `sessionProjectionCache` 服务
  persistence.ts       # 增量索引 JSONL `sessionPersistence` 包装器
  query.ts             # 过滤 `sessionQuery` 引擎（Rust FTS5 + 堆外冷缓存）
  history.ts           # 窗口化冷历史读取与 `session/list` 裁剪
  search-tools.ts      # 全局 `tools/execute` 本地 `glob` / `grep` 拦截器
  subprocess.ts        # 无侵入 `ctx.subprocess.spawn` 输出收集器包装器
  file-reference.ts    # 无侵入 `ctx.fileReferences.list` 包装器
  workspace-files.ts   # 无侵入 `ctx.workspaceFiles.search` 包装器
  store.ts             # 引用计数共享 `NativeSessionIndexStore` 注册表 + 纯 Node 回退
  frames.ts            # Zstd 帧跨度索引（共享 Rust SQLite + 纯 Node 回退）
scripts/
  build-native.mjs     # 跨平台 Cargo release 构建脚本（支持 `--target` / `--out` 与原子重命名）
  fetch-prebuilt.mjs   # 带 SHA-256 与 dlopen 验签的 postinstall 预编译下载脚本
tests/                 # Native 与纯 Node 双模式及上游等价一致性 Vitest 测试集
```

---

## 3. 本地开发环境

### 环境要求

- **Node.js** `>= 22`（推荐 Node 24 LTS）
- **pnpm** `>= 10`（CI 使用 pnpm 11）
- **Rust 工具链**（stable `rustc` / `cargo`、`rustfmt`、`clippy`）

### 安装与构建

```bash
DSH_RUST_OPTIMIZE_SKIP_DOWNLOAD=1 pnpm install
pnpm run build:native   # 编译 native/dsh_rust_optimize_native.node
pnpm run build          # 生成 .d.ts 并通过 tsdown 打包 lib/*.js
pnpm run typecheck      # 严格 TypeScript 类型检查（含 tests/）
```

---

## 4. 提交 PR 前必跑检查

```bash
# 1. Rust 格式、零警告 Clippy 与单元测试
(cd native && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)

# 2. 原生模块 + TS 构建与类型检查
pnpm run build:native
pnpm run build
pnpm run typecheck

# 3. 纯 Node 24（无 tsx）导入冒烟
node -e 'for (const e of ["index","native","projcache","persistence","query","history","search-tools","subprocess","file-reference","workspace-files"]) { await import(`./lib/${e}.js`); console.log("OK:", e); }'

# 4. 三模式 Vitest 全量一致性测试
pnpm test
DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1 pnpm test
DSH_RUST_OPTIMIZE_NATIVE_PATH=/nonexistent/missing.node pnpm test

# 5. 打包清单与空白检查
pnpm pack --dry-run
git diff --check
```

---

## 5. PR 规范

- 单个 PR 聚焦一件事（单一优化、缺陷修复或契约扩展），避免无关改动混入。
- 提交信息采用 Conventional Commits（`feat:`、`fix:`、`perf:`、`refactor:`、`test:`、`docs:`、`chore:`）。
- 性能或内存优化类 PR 请在描述中附上实测前后对比数据与硬件/语料规模说明。
- 用户可见变更需同步更新 [`CHANGELOG.md`](./CHANGELOG.md) 与 [`CHANGELOG_ZH.md`](./CHANGELOG_ZH.md)。
- 禁止提交编译产物（`.node`、`native/target/`、`lib/`）或个人隐私/环境配置。

---

## 6. 发版流程（维护者）

1. 在 `main` 更新 `package.json`、`native/Cargo.toml`（并执行 `cargo check` 同步 `native/Cargo.lock`）版本号以及双语 `CHANGELOG`。
2. 确认 Ubuntu / macOS / Windows 三平台 CI（`.github/workflows/ci.yml`）全部变绿。
3. 推送带注释的 SemVer 标签 `vX.Y.Z`（或预发布标签 `vX.Y.Z-rc.1`）：
   ```bash
   git tag -a vX.Y.Z -m "dsh-rust-optimize vX.Y.Z"
   git push origin vX.Y.Z
   ```
4. [`.github/workflows/release-native.yml`](./.github/workflows/release-native.yml) 会自动完成全链路发版：
   - 校验标签与 `package.json` 版本号严格一致；
   - 编译并验证 5 个平台（`linux-x64`、`linux-arm64`、`darwin-arm64`、`darwin-x64`、`win32-x64`）的预编译 `.node`；
   - 生成 `SHA256SUMS.txt` 并先发布到 GitHub Releases（确保用户安装时 `postinstall` 立刻能拉取到预编译二进制）；
   - 通过 **npm OIDC Trusted Publishing**（兼容可选 `NPM_TOKEN`）自动执行 `npm publish --provenance --access public`（预发布版自动打 `--tag next`，正式版打 `latest`，若版本已在 npm 存在则幂等跳过）。

> **首次 npm OIDC Trusted Publisher 配置（仅需一次）**：进入 `npmjs.com` → `dsh-rust-optimize` → **Settings / Access** → **Trusted Publisher (GitHub Actions)**，填写组织 `omdsh-dev`、仓库 `dsh-rust-optimize`、工作流文件名 `release-native.yml`。完整说明见 [`AGENTS.md`](./AGENTS.md)。
