/** @type {import("tsdown").UserConfig} */
const config = {
  entry: {
    index: "src/index.ts",
    native: "src/native.ts",
    projcache: "src/projcache.ts",
    persistence: "src/persistence.ts",
    query: "src/query.ts",
    history: "src/history.ts",
    "search-tools": "src/search-tools.ts",
    subprocess: "src/subprocess.ts",
    "file-reference": "src/file-reference.ts",
    "workspace-files": "src/workspace-files.ts",
    "workspace-changes": "src/workspace-changes.ts",
    "attachment-image": "src/attachment-image.ts",
    "persistence-sqlite": "src/persistence-sqlite.ts",
    "exec-client": "src/exec-client.ts",
    "exec-fs": "src/exec-fs.ts",
    "exec-subprocess": "src/exec-subprocess.ts",
  },
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: [
      /^node:/,
      "cordis",
      /^@deepseek-ai\/(?!dsh-deque(?:\/|$))(?!.*\/src\/)/,
      /^zod(?:\/|$)/,
    ],
    alwaysBundle: [/^@deepseek-ai\/.*\/src\//, "@deepseek-ai/dsh-deque"],
    onlyBundle: false,
  },
  outputOptions: {
    entryFileNames: "[name].js",
  },
};

export default config;
