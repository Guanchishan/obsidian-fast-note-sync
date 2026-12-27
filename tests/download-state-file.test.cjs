// 未完成下载和写盘标记另存到插件目录的文件：localStorage 写满（iPad 上常见）时重启后仍能找回，
// 且启动时以文件为准，不会被 localStorage 里留下的旧值带偏（内存 Vault）。
// Unfinished downloads and write markers are also kept in a plugin-folder file: they survive a restart when
// localStorage is full (common on iPads), and at startup the file wins over stale localStorage values.
const assert = require("node:assert/strict");
const { loadTsModule } = require("./helpers/load_ts.cjs");

const noop = () => {};
let timers = [];
const runTimers = () => { const due = timers; timers = []; due.forEach((fn) => fn()); };
const excluded = [];

const load = () => {
  const ops = loadTsModule("src/lib/sync/operator_file.ts", {
    fallbackEmpty: true,
    globals: { setImmediate, window: { setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: noop } },
    mocks: (id) => {
      if (id === "obsidian") return { TFile: class {}, normalizePath: (p) => p, Platform: { isMobile: true } };
      if (id.endsWith("/utils/helpers")) {
        return { dump: noop, dumpError: noop, getPluginDir: () => ".plugin", configAddPathExcluded: (p) => excluded.push(p) };
      }
      if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
      if (id.includes("file_cloud_preview") || id.includes("http_api_service")) return {};
      if (id.includes("i18n/lang")) return { $: (k) => k };
      return undefined;
    },
  }, { appendSource: "export { getSyncRuntime as testRuntime };" });
  const store = (plugin) => ops.testRuntime(plugin).downloadCommits;
  return {
    ...ops,
    testRemember: (plugin, p, info) => store(plugin).remember(plugin, p, info),
    testMark: (plugin, p, meta) => store(plugin).mark(plugin, p, meta),
    testUnfinished: (plugin) => ({ has: (p) => store(plugin).hasUnfinished(plugin, p) }),
  };
};

// A vault adapter backed by a Map, shared across "restarts"
const disk = new Map();
const adapter = {
  exists: async (p) => disk.has(p),
  read: async (p) => { if (!disk.has(p)) throw new Error("missing"); return disk.get(p); },
  write: async (p, d) => { disk.set(p, d); },
};
const makePlugin = (ls) => ({
  app: { vault: { adapter, getFileByPath: () => null } },
  // localStorage that is full: writes are dropped, the old value stays
  localStorageManager: { savePending: noop, clearPending: noop, loadPending: (k) => new Map(Object.entries(ls[k] || {})) },
});

(async () => {
  const file = ".plugin/downloadState.json";

  // 1. Full localStorage: the unfinished download still survives a restart through the file
  {
    const ops = load();
    const plugin = makePlugin({});
    await ops.loadDownloadState(plugin);
    assert.ok(excluded.includes(file), "state file kept out of config sync");
    ops.testRemember(plugin, "FNS-test3.wav", { size: 209715244, mtime: 1, ctime: 1, contentHash: "1278289612" });
    runTimers(); runTimers();
    await ops.flushDownloadState(plugin);
    const saved = JSON.parse(disk.get(file));
    assert.ok(saved.unfinishedDownloads["FNS-test3.wav"], "written to the file");

    const restarted = load();
    const plugin2 = makePlugin({});
    await restarted.loadDownloadState(plugin2);
    assert.ok(restarted.testUnfinished(plugin2).has("FNS-test3.wav"), "restored after restart");
  }

  // 2. The file wins over stale localStorage values
  {
    disk.set(file, JSON.stringify({ version: 1, pendingDownloadCommits: {}, unfinishedDownloads: {} }));
    const ops = load();
    const stale = { unfinishedDownloads: { "old.wav": "{}" }, pendingDownloadCommits: { "old.wav": "{}" } };
    const plugin = makePlugin(stale);
    await ops.loadDownloadState(plugin);
    assert.equal(ops.testUnfinished(plugin).has("old.wav"), false, "stale unfinished entry dropped");
    assert.equal(ops.hasPendingDownloadCommit(plugin, "old.wav"), false, "stale marker dropped");
  }

  // 3. No file yet (first start after the upgrade): localStorage is used
  {
    disk.clear();
    const ops = load();
    const plugin = makePlugin({ unfinishedDownloads: { "a.wav": "{}" } });
    await ops.loadDownloadState(plugin);
    assert.ok(ops.testUnfinished(plugin).has("a.wav"));
  }

  // 4. A write marker is on disk once flushDownloadState resolves
  {
    disk.clear();
    const ops = load();
    const plugin = makePlugin({});
    await ops.loadDownloadState(plugin);
    ops.testMark(plugin, "big.mp4", { size: 1, mtime: 1, ctime: 1, startedAt: 1 });
    await ops.flushDownloadState(plugin);
    assert.ok(JSON.parse(disk.get(file)).pendingDownloadCommits["big.mp4"]);
    const restarted = load();
    const plugin2 = makePlugin({});
    await restarted.loadDownloadState(plugin2);
    assert.equal(restarted.hasPendingDownloadCommit(plugin2, "big.mp4"), true);
  }

  // 5. An unreadable file falls back to localStorage
  {
    disk.set(file, "{not json");
    const ops = load();
    const plugin = makePlugin({ unfinishedDownloads: { "b.wav": "{}" } });
    await ops.loadDownloadState(plugin);
    assert.ok(ops.testUnfinished(plugin).has("b.wav"));
  }
  // 6. App killed seconds after a download starts, before any timer fires: the entry is already on disk,
  //    whatever the file's size
  {
    disk.clear();
    timers = [];
    const ops = load();
    const plugin = makePlugin({});
    await ops.loadDownloadState(plugin);
    await ops.testRemember(plugin, "FNS-test4.wav", { size: 209715244, mtime: 1, ctime: 1, contentHash: "h" });
    await ops.testRemember(plugin, "small.png", { size: 1000, mtime: 1, ctime: 1, contentHash: "s" });
    // no runTimers(): the app is gone
    const restarted = load();
    const plugin2 = makePlugin({});
    await restarted.loadDownloadState(plugin2);
    assert.ok(restarted.testUnfinished(plugin2).has("FNS-test4.wav"), "large download survives an early kill");
    assert.ok(restarted.testUnfinished(plugin2).has("small.png"), "small download survives an early kill");
    timers = [];
  }

  // 7. Many downloads registered at once share a few writes, and every one of them is on disk
  {
    disk.clear();
    timers = [];
    let writes = 0;
    const write = adapter.write;
    adapter.write = async (p, d) => { writes++; await new Promise((r) => setImmediate(r)); return write(p, d); };
    const ops = load();
    const plugin = makePlugin({});
    await ops.loadDownloadState(plugin);
    await Promise.all(Array.from({ length: 500 }, (_, i) =>
      ops.testRemember(plugin, `f${i}.png`, { size: 1000, mtime: 1, ctime: 1, contentHash: String(i) })));
    adapter.write = write;
    const saved = JSON.parse(disk.get(file)).unfinishedDownloads;
    assert.equal(Object.keys(saved).length, 500, "all entries written");
    assert.ok(writes <= 3, `writes coalesced (${writes})`);
    timers = [];
  }

  console.log("download state file tests passed");
})().catch((e) => { console.error(e); process.exitCode = 1; });
