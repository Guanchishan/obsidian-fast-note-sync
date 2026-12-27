// 询问上传时报给服务端的大小和时间取自磁盘，且与所哈希的内容出自同一时刻（内存 Vault，无网络）
// The size and mtime announced to the server come from the disk and belong to the content that was hashed
// (in-memory vault, no network). Ported from fork 2.4.0.x (86803e2).
import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const noop = () => {};
class TFile { constructor(p, stat) { this.path = p; this.stat = { ctime: 1, ...stat }; } }
const encode = (t) => new TextEncoder().encode(t);
const roll = (bytes) => { let h = 0; for (const b of bytes) { h = (h << 5) - h + b; h &= h; } return String(h); };

let disk = null; // { text, mtime, onHash }
const hashFileAsync = async () => {
  const text = disk.text;
  disk.onHash?.();
  return roll(encode(text));
};
const real = createTsLoader({
  fallbackEmpty: true,
  mocks: (id) => (id.includes("helpers_obsidian_bypass") ? { dump: noop, nativeFetch: noop, logLevel: 0 } : undefined),
}).load("src/lib/utils/hash_utils.ts", { appendSource: "\n" });
const helpers = {
  dump: noop, dumpError: noop, isPathExcluded: () => false, isLargeBinarySyncRisk: () => false, describeBinarySyncLimit: () => "",
  getSafeCtime: (s) => s?.ctime ?? 1, hashContent: (t) => t, checkAndNotifyCaseConflict: () => false, notifySyncFailureOnce: noop,
  logMemorySnapshot: noop, sleep: async () => {}, hashFileAsync,
  // the real retry logic, over the stubbed hash / 真实的重算逻辑，配上替身哈希
  hashFileWithStat: (app, p) => real.hashFileWithStat.call(null, app, p),
};
const loader = createTsLoader({
  fallbackEmpty: true,
  globals: { window: { setTimeout: () => 1, clearTimeout: noop } },
  mocks: (id) => {
    if (id === "obsidian") return { TFile, TFolder: class {}, normalizePath: (p) => p, Platform: { isMobile: false } };
    if (id.includes("utils/helpers")) return helpers;
    if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
    if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
    if (id.includes("file_cloud_preview")) return { FileCloudPreview: { isRestrictedType: () => true } };
    if (id.includes("http_api_service")) return { HttpApiService: class {} };
    if (id.includes("i18n/lang")) return { $: (k) => k };
    return undefined;
  },
});
const ops = loader.load("src/lib/sync/operator_file.ts");
// hash_utils.hashFileWithStat calls the module's own hashFileAsync: give it ours / 让 hashFileWithStat 用替身哈希
real.hashFileAsync = hashFileAsync;

function fixture(text, tfileStat) {
  disk = { text, mtime: 200 };
  const file = new TFile("a.xlsx", tfileStat);
  const checks = [];
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
    app: {
      vault: {
        getFileByPath: () => file, getName: () => "v",
        adapter: { stat: async () => ({ type: "file", size: encode(disk.text).length, mtime: disk.mtime }) },
      },
      loadLocalStorage: () => undefined, saveLocalStorage: noop,
    },
    syncState: { activeSyncContext: null, pendingFilePushPageIndex: new Map(), announcedUploadHashes: new Map() },
    pendingUploadHashes: new Map(), pendingFileDeleteAcks: new Set(), lastSyncMtime: new Map(),
    fileHashManager: { getPathHash: () => null, getValidHash: () => null, setFileHash: noop },
    localStorageManager: { savePending: noop, getMetadata: () => 0, setMetadata: noop, loadPending: () => new Map() },
    lockManager: { withLock: async (_p, fn) => fn() }, addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false,
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: { SendMessage: async (action, data) => { if (action === "FileUploadCheck") checks.push(data); } },
  };
  return { file, plugin, checks };
}

{ // Obsidian 的文件索引落后于磁盘：以磁盘为准 / Obsidian's file index lags behind the disk: the disk counts
  const f = fixture("short", { size: 999, mtime: 100 });
  await ops.fileModify(f.file, f.plugin);
  assert.deepEqual([f.checks[0].size, f.checks[0].mtime, f.checks[0].contentHash], [5, 200, roll(encode("short"))]);
}
{ // 计算哈希期间文件变化：重算 / The file changes while it is hashed: hashed again
  const f = fixture("before", { size: 6, mtime: 200 });
  disk.onHash = () => { disk.text = "after it"; disk.mtime = 300; disk.onHash = null; };
  await ops.fileModify(f.file, f.plugin);
  assert.deepEqual([f.checks[0].size, f.checks[0].mtime, f.checks[0].contentHash], [8, 300, roll(encode("after it"))]);
}
{ // 一直在变：不报给服务端 / It keeps changing: nothing is announced
  const f = fixture("x", { size: 1, mtime: 200 });
  disk.onHash = () => { disk.text += "x"; disk.mtime++; };
  await assert.rejects(ops.fileModify(f.file, f.plugin), /keeps changing/);
  assert.equal(f.checks.length, 0);
}
console.log("upload disk stat tests passed");
