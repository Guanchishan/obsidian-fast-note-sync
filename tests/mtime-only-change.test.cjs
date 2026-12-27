// 只有修改时间变了、内容没变：不询问服务端，不占并发槽位；手机端收到改时间通知时不重写文件（内存 Vault，无网络）
// Only the mtime changed, not the content: no server check, no slot taken; on mobile a mtime notice
// does not rewrite the file (in-memory vault, no network)
const assert = require("node:assert/strict");
const { loadTsModule } = require("./helpers/load_ts.cjs");

const noop = () => {};
class TFile { constructor(p, stat) { this.path = p; this.stat = { ctime: 1, ...stat }; } }
const platform = { isMobile: false };
// The real hash functions / 真实的哈希函数
const helpers = loadTsModule("src/lib/utils/hash_utils.ts", {
  fallbackEmpty: true,
  mocks: (id) => (id.includes("helpers_obsidian_bypass") ? { dump: noop, dumpError: noop, nativeFetch: noop, logLevel: 0 } : undefined),
});
const ops = loadTsModule("src/lib/sync/operator_file.ts", {
  fallbackEmpty: true,
  globals: { window: { setTimeout: (fn) => setImmediate(fn), clearTimeout: noop } },
  mocks: (id) => {
    if (id === "obsidian") return { TFile, normalizePath: (p) => p, Platform: platform };
    if (id.endsWith("/utils/helpers")) {
      return {
        ...helpers, dump: noop, dumpError: noop, sleep: async () => {}, isLargeBinarySyncRisk: () => false, isPathExcluded: () => false,
        logMemorySnapshot: noop, hashContent: (p) => "ph:" + p, getSafeCtime: () => 1, checkAndNotifyCaseConflict: () => false,
        notifySyncFailureOnce: noop, describeBinarySyncLimit: () => "", getPluginDir: () => ".plugin", configAddPathExcluded: noop,
      };
    }
    if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
    if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
    if (id.includes("file_cloud_preview")) return {};
    if (id.includes("http_api_service")) return { HttpApiService: class { async getFileInfo() { return null; } } };
    if (id.includes("i18n/lang")) return { $: (k) => k };
    return undefined;
  },
});

const bytes = (text) => new TextEncoder().encode(text);
const hashOf = (text) => helpers.hashArrayBuffer(bytes(text).slice().buffer);

function fixture(text) {
  const disk = { data: bytes(text), mtime: 100 };
  const file = new TFile("foto/a.jpg", { size: disk.data.length, mtime: 100 });
  const cache = new Map();
  const base = new Map();
  const f = { disk, file, cache, base, checks: [], slots: [], released: [], rewrites: 0 };
  const read = async () => disk.data.slice().buffer;
  f.plugin = {
    settings: { syncEnabled: true, vault: "v" },
    app: {
      vault: {
        getFileByPath: () => file, getName: () => "v", readBinary: read,
        modifyBinary: async (_f, data, opts) => { f.rewrites++; disk.data = new Uint8Array(data); disk.mtime = Math.floor((opts?.mtime ?? 0) / 1000) * 1000; },
        append: async (_f, _d, opts) => { f.rewrites++; disk.mtime = opts?.mtime ?? disk.mtime; },
        adapter: { stat: async () => ({ type: "file", size: disk.data.length, mtime: disk.mtime, ctime: 1 }), readBinary: read },
      },
      loadLocalStorage: () => null, saveLocalStorage: noop,
    },
    syncState: { pendingFilePushPageIndex: new Map(), announcedUploads: new Map(), announcedUploadHashes: new Map(), activeSyncContext: "ctx" },
    pendingUploadHashes: new Map(), pendingFileDeleteAcks: new Set(), lastSyncMtime: new Map(),
    fileSyncTasks: { failed: 0 },
    addIgnoredFile: noop, removeIgnoredFile: noop, recordSyncCompleted: noop, isIgnoredFile: () => false,
    lockManager: { withLock: async (_p, fn) => fn() },
    localStorageManager: { savePending: noop, loadPending: () => new Map(), getMetadata: () => 0, setMetadata: noop },
    fileHashManager: {
      getPathHash: (p) => base.get(p) ?? null,
      getValidHash: (p, mtime, size) => { const c = cache.get(p); return c && c.mtime === mtime && c.size === size ? c.hash : null; },
      setFileHash: (p, hash, mtime, size) => { cache.set(p, { hash, mtime, size }); base.set(p, hash); },
    },
    concurrencyLimiter: { waitForSlot: async (p) => { f.slots.push(p); return true; }, releaseSlot: (p) => f.released.push(p) },
    websocket: { SendMessage: (action, data) => { if (action === "FileUploadCheck") f.checks.push({ ...data }); }, isOpen: true },
  };
  return f;
}

(async () => {
  { // 改时间后哈希缓存失效，重算出的哈希与上次同步相同：不询问、不占槽位 / Cache missed after a mtime change, same hash: no check, no slot
    const f = fixture("jpeg");
    f.base.set("foto/a.jpg", await hashOf("jpeg"));
    f.plugin.lastSyncMtime.set("foto/a.jpg", 1795021048060);
    f.disk.mtime = 1795021048000;
    await ops.fileModify(f.file, f.plugin);
    assert.equal(f.checks.length, 0, "no FileUploadCheck for unchanged content");
    assert.equal(f.slots.length, 0, "no concurrency slot is taken");
    assert.deepEqual({ ...f.cache.get("foto/a.jpg") }, { hash: await hashOf("jpeg"), mtime: 1795021048000, size: 4 });
    await ops.fileModify(f.file, f.plugin); // 第二次走缓存 / second time from the cache
    assert.equal(f.checks.length, 0);
  }
  { // 内容真的变了：照常询问 / Content really changed: checked as before
    const f = fixture("new");
    f.base.set("foto/a.jpg", await hashOf("old"));
    await ops.fileModify(f.file, f.plugin);
    assert.equal(f.checks.length, 1);
    assert.equal(f.checks[0].contentHash, await hashOf("new"));
  }
  { // 强制重查（上传恢复）仍然询问 / A forced recheck (upload recovery) still asks
    const f = fixture("jpeg");
    f.base.set("foto/a.jpg", await hashOf("jpeg"));
    await ops.fileModify(f.file, f.plugin, false, true);
    assert.equal(f.checks.length, 1);
  }
  { // 新文件（没有同步记录）照常询问 / A new file (no sync record) is checked as before
    const f = fixture("jpeg");
    await ops.fileModify(f.file, f.plugin);
    assert.equal(f.checks.length, 1);
  }
  { // 手机端收到改时间：小文件也不重写，只记录，并放出槽位 / Mobile mtime notice: even a small file is not rewritten; recorded, slot freed
    platform.isMobile = true;
    const f = fixture("jpeg");
    await ops.receiveFileSyncMtime({ path: "foto/a.jpg", mtime: 1795021048060, ctime: 1, lastTime: 5 }, f.plugin);
    assert.equal(f.rewrites, 0, "file is not rewritten on mobile");
    assert.equal(f.plugin.lastSyncMtime.get("foto/a.jpg"), 1795021048060);
    assert.ok(f.released.includes("foto/a.jpg"));
    platform.isMobile = false;
  }
  { // 桌面端照旧改时间 / Desktop still sets the time
    const f = fixture("jpeg");
    await ops.receiveFileSyncMtime({ path: "foto/a.jpg", mtime: 1795021048060, ctime: 1, lastTime: 5 }, f.plugin);
    assert.equal(f.rewrites, 1);
  }
  console.log("mtime-only change tests passed");
})().catch((e) => { console.error(e); process.exitCode = 1; });
