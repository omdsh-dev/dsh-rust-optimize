# Security Policy / 安全政策

## Supported Versions / 支持版本

| Version | Supported |
| --- | --- |
| `0.3.x` | ✅ Supported |
| `< 0.3.0` | ❌ Please upgrade to the latest release |

## Security Boundaries / 安全边界说明

`dsh-rust-optimize` runs in-process inside the DeepSeek Harness host via Rust N-API v3 and touches local session logs, SQLite indexes, and optional prebuilt binary downloads:

- **Prebuilt Binary Integrity**: `scripts/fetch-prebuilt.mjs` verifies the SHA-256 checksum of every downloaded `.node` binary against the release's `SHA256SUMS.txt` and validates the N-API contract signature before moving it into place. Set `DSH_RUST_OPTIMIZE_SKIP_DOWNLOAD=1` to disable downloads and compile locally with `pnpm run build:native`.
- **Contract Signature Safety**: `src/native.ts` checks `nativeContractSignature()` and all expected symbol exports before dispatching any native call, preventing ABI mismatches from stale binaries.
- **Path Safety**: Per-record projection cache keys enforce strict `^[a-zA-Z0-9_-]+$` validation matching upstream `@deepseek-ai/dsh-storage-json`, and SQLite / JSON cache files are created with private (`0600` / `0700`) permissions on Unix.

## Reporting a Vulnerability / 漏洞报告方式

**Please do not report security vulnerabilities through public GitHub issues.**

**请勿通过公开 Issue 披露安全漏洞。**

Instead, please report privately via [GitHub Security Advisories](https://github.com/omdsh-dev/dsh-rust-optimize/security/advisories/new) with:

1. Affected version(s), OS/architecture, and Node.js version.
2. Clear reproduction steps or proof-of-concept (e.g., crafted JSONL/Zstd frame, SQLite query, or path-handling bug).
3. Impact assessment (memory corruption, path traversal, denial of service, etc.).

We aim to acknowledge reports within **72 hours** and coordinate a fix and advisory before public disclosure.
