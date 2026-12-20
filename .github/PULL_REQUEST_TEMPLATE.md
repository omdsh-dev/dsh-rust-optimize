## 变更摘要 / Summary

<!-- 请简明说明本 PR 解决了什么问题、核心思路是什么 / Describe what this PR changes and why. -->

- Related Issue: #

## 影响范围 / Scope

- [ ] Rust N-API 原生内核 (`native/src/`)
- [ ] TypeScript 插件与回退层 (`src/`)
- [ ] 预编译构建与发布脚本 (`scripts/`, `.github/workflows/`)
- [ ] 测试 (`tests/`, `native/src/*`)
- [ ] 文档 (`README*.md`, `CONTRIBUTING*.md`, `CHANGELOG*.md`)

## 契约与兼容性检查 / Contract & Compatibility

- [ ] 若修改了 N-API 导出符号或参数/返回值契约，已同步升级 `NATIVE_CONTRACT_SIGNATURE` 与 `EXPECTED_NATIVE_CONTRACT_SIGNATURE`
- [ ] 无 `.node` 二进制或设置 `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1` 时，纯 Node.js 路径仍保持 100% 行为一致
- [ ] 未引入私有仓库耦合（零 `dsh-kagari` 或特定部署路径依赖）
- [ ] 线程池或缓存默认值保持面向普通消费级设备的保守上限

## 本地验证 / Verification

<!-- 请勾选并附上实际运行过的命令结果 / Check all commands you ran locally. -->

- [ ] `cd native && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test`
- [ ] `pnpm run build:native && pnpm run build && pnpm run typecheck`
- [ ] `pnpm test`（原生 Rust 模式 / native mode）
- [ ] `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1 pnpm test`（禁用原生回退模式 / disabled fallback）
- [ ] `DSH_RUST_OPTIMIZE_NATIVE_PATH=/nonexistent/missing.node pnpm test`（缺失二进制回退模式 / missing `.node` fallback）
- [ ] 纯 Node 24（无 `tsx`）导入 `lib/*.js` 冒烟通过
- [ ] 已更新 `CHANGELOG.md` / `CHANGELOG_ZH.md`（用户可见变更）
