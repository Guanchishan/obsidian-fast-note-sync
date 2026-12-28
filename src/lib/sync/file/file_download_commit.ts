import { normalizePath } from "obsidian";

import { FileDownloadSession, ReceiveFileSyncUpdateMessage } from "../../utils/types";
import { configAddPathExcluded, dump, dumpError, getPluginDir, hashContent, hashFileAsync } from "../../utils/helpers";
import type { SyncLifecycleParticipant } from "../sync_runtime";
import { SyncLogManager } from "../sync_log_manager";
import { getPluginUnloading } from "./file_runtime";
import type FastSync from "../../../main";


/**
 * Large-file streaming threshold (5 MiB): on mobile, writeBinary truncates >= 5 MiB targets
 * before appending, so downloads at/above this threshold stream chunk by chunk with a persisted marker.
 * 大文件落盘阈值（5 MiB）：移动端 writeBinary 对 ≥5 MiB 数据会先清空再分段追加，
 * 中途被杀会留下残缺文件，因此超过阈值改用分片追加并持久化“提交中”标记。
 */
export const STREAM_COMMIT_MIN_BYTES = 5 * 1024 * 1024;
const MAX_DOWNLOAD_RECOVERY_ATTEMPTS = 3;
/**
 * Cooldown before recovery attempts expire (1 day).
 * 重试计数冷却期（1 天），过期后允许再次尝试恢复下载。
 */
export const DOWNLOAD_RECOVERY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * How long after a write began the leftover of an interrupted write may still have been modified.
 * 写盘被打断后，本地文件的修改时间最多比写入开始晚多久仍算作我们写的残留。
 */
const DOWNLOAD_WRITE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Size and mtime of a file on disk.
 * 磁盘上文件的大小与修改时间。
 */
export interface FileStamp {
  size: number;
  mtime: number;
}

/**
 * Persisted metadata for an interrupted download commit.
 * 未完成下载写盘标记的持久化元数据。
 */
export interface DownloadCommitMeta {
  /**
   * Expected file size in bytes.
   * 期望文件大小（字节）。
   */
  size: number;
  /**
   * Server mtime.
   * 服务端 mtime。
   */
  mtime: number;
  /**
   * Server ctime.
   * 服务端 ctime。
   */
  ctime: number;
  /**
   * Server content hash (optional).
   * 服务端内容哈希（可选）。
   */
  contentHash?: string;
  /**
   * Write start timestamp.
   * 开始落盘时间戳。
   */
  startedAt: number;
  /**
   * Number of recovery attempts made.
   * 已尝试恢复次数。
   */
  attempts?: number;
  /**
   * Timestamp of the last recovery attempt.
   * 最近一次恢复尝试时间戳。
   */
  lastAttemptAt?: number;
  /**
   * The file at the target when the write began.
   * 写入开始前目标路径上的文件。
   */
  before?: FileStamp;
  /**
   * The write never touched that file.
   * 写入没有动到该文件。
   */
  intact?: boolean;
  /**
   * What the interrupted write left behind.
   * 被打断的写入留下的残缺文件。
   */
  leftover?: FileStamp;
  /**
   * The user's later version, to be kept before overwriting.
   * 用户之后改过的版本，覆盖前须先另存。
   */
  edited?: FileStamp;
}

/**
 * An attachment download that was requested and has not finished yet.
 * An incremental sync only lists changes after lastFileSyncTime, which advances at the end of every round, so
 * after a failed download, a lost connection or a killed app the server never offers the same file again.
 * 已请求但尚未完成的附件下载。增量同步只会收到 lastFileSyncTime 之后的变更，而这个时间每轮结束都会推进；
 * 下载失败、断线或 App 被杀之后，服务端不会再次下发同一个文件，因此要在本机记下来，等一轮同步结束后重新请求。
 */
export interface UnfinishedDownload {
  size: number;
  mtime: number;
  ctime: number;
  contentHash: string;
  /**
   * The local file at request time, to detect later user changes.
   * 请求时的本地文件，用来判断用户之后有没有改过。
   */
  localSize?: number;
  localMtime?: number;
  attempts?: number;
  lastAttemptAt?: number;
}

/**
 * Retry bookkeeping handed to a renewed download request.
 * 重新请求下载时携带的重试计数。
 */
export interface DownloadRetry {
  attempts: number;
  lastAttemptAt: number;
}

/**
 * Whose content a marked local file holds now.
 * - "none": no marker, or the write never touched the old file and the user changed it since; an ordinary file.
 * - "held": still the truncated leftover or the untouched old file; never upload it, a download may overwrite it.
 * - "edited": the user changed or replaced the leftover; it must be saved elsewhere before overwriting.
 * 带中断标记的本地文件现在属于谁：
 * - "none"：没有标记，或写入根本没动到原文件而用户之后改了它，按普通文件处理；
 * - "held"：仍是残缺文件或未动过的旧文件，不上传，可以被重新下载覆盖；
 * - "edited"：残缺文件之后被用户改过或替换，不能直接覆盖，须先另存。
 */
export type DownloadCommitState = "none" | "held" | "edited";

/**
 * Name of the download state file in the plugin folder.
 * localStorage fills up on devices such as iPads, and Obsidian drops a failed write silently, leaving the old
 * value in place. So the write markers and the unfinished downloads are also kept in this file, read back after
 * each write; at startup the file wins.
 * 插件目录中的下载状态文件名。localStorage 在 iPad 等设备上会被写满，而 Obsidian 写入失败时不报错，旧值原样留下；
 * 所以写盘标记和未完成下载另存一份到这个文件，写完读回核对；启动时以文件为准。
 */
export const DOWNLOAD_STATE_FILE = "downloadState.json";
const DOWNLOAD_STATE_WRITE_DELAY_MS = 5000;
const UNFINISHED_WRITE_DELAY_MS = 1000;

const sameStamp = (a: FileStamp | undefined, b: FileStamp | undefined): boolean =>
  a !== undefined && b !== undefined && a.size === b.size && a.mtime === b.mtime;

/**
 * Local timestamp (YYYYMMDDhhmmss) used in conflict copy names.
 * 冲突副本文件名中使用的本地时间（YYYYMMDDhhmmss）。
 * @returns 14-digit local time / 14 位本地时间
 */
export const conflictTimestamp = (): string =>
  new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().replace(/\D/g, "").slice(0, 14);

/**
 * Path `<name>.conflict.<time>.<ext>` next to the file, the server's naming for conflict copies.
 * 与原文件同目录的 `<名称>.conflict.<时间>.<扩展名>` 路径（与服务端冲突副本同一命名）。
 * @param path File path / 文件路径
 * @returns Conflict copy path / 冲突副本路径
 */
export const siblingConflictPath = (path: string): string => {
  const dot = path.lastIndexOf(".");
  const hasExt = dot > path.lastIndexOf("/") + 1;
  return `${hasExt ? path.slice(0, dot) : path}.conflict.${conflictTimestamp()}${hasExt ? path.slice(dot) : ""}`;
};

/**
 * Pending download-commit marker store: persists interrupted write paths and unfinished downloads (in
 * localStorage and in the plugin-folder state file) and schedules recovery downloads.
 * 下载提交标记管理器：持久化被中断的落盘路径与未完成的下载（localStorage 与插件目录状态文件各一份），
 * 并在同步轮次结束后调度恢复下载。
 */
export class FileDownloadCommitStore implements SyncLifecycleParticipant {
  private commits: Map<string, string> | null = null;
  private unfinished: Map<string, string> | null = null;
  private unfinishedTimer: number | undefined;
  private retrying = false;
  // Paths being written right now; their state says nothing about user edits
  // 正在写盘的路径：写入途中的文件状态不代表用户修改
  private readonly activePaths = new Set<string>();
  private stateLoaded = false;
  private stateTimer: number | undefined;
  private stateWrite: Promise<void> = Promise.resolve();
  private stateQueuedWrite: Promise<void> | null = null;

  /**
   * Clear all pending download commit markers and unfinished downloads on vault reset or config re-import.
   * 切换远端库或重新导入配置时清空全部中断下载标记与未完成下载。
   * @param plugin Plugin instance / 插件实例
   */
  onVaultReset(plugin: FastSync): void {
    this.clearAll(plugin);
  }

  /**
   * Get pending download commit markers (lazy-loaded from localStorage on first access).
   * 获取当前实例的未完成下载写盘标记 Map（首次调用时从 localStorage 懒加载并缓存）。
   * @param plugin Plugin instance / 插件实例
   * @returns Map of normalized paths to serialized commit metadata / 规范化路径到序列化提交元数据的映射
   */
  private getCommits(plugin: FastSync): Map<string, string> {
    if (!this.commits) {
      // Marker storage failures must never break normal sync handling
      // 标记存取失败不能影响正常的下载、删除和上传处理
      try {
        this.commits = plugin.localStorageManager.loadPending("pendingDownloadCommits");
      } catch (e) {
        dumpError("Failed to load pending download commits", e);
        this.commits = new Map<string, string>();
      }
    }
    return this.commits;
  }

  /**
   * Get unfinished downloads (lazy-loaded from localStorage on first access).
   * 获取未完成下载记录（首次调用时从 localStorage 懒加载）。
   * @param plugin Plugin instance / 插件实例
   * @returns Map of normalized paths to serialized unfinished downloads / 规范化路径到序列化未完成下载的映射
   */
  private getUnfinished(plugin: FastSync): Map<string, string> {
    if (!this.unfinished) {
      try {
        this.unfinished = plugin.localStorageManager.loadPending("unfinishedDownloads");
      } catch (e) {
        dumpError("Failed to load unfinished downloads", e);
        this.unfinished = new Map<string, string>();
      }
    }
    return this.unfinished;
  }

  /**
   * Persist in-memory markers to localStorage (clearing the entry when empty) and schedule a state file write.
   * 将内存中的标记持久化到 localStorage（为空时清除存储项），并安排写入状态文件。
   * @param plugin Plugin instance / 插件实例
   * @param commits Pending download commit marker map / 未完成下载写盘标记映射
   */
  private persist(plugin: FastSync, commits: Map<string, string>): void {
    try {
      if (commits.size > 0) plugin.localStorageManager.savePending("pendingDownloadCommits", commits);
      else plugin.localStorageManager.clearPending("pendingDownloadCommits");
    } catch (e) {
      dumpError("Failed to persist pending download commits", e);
    }
    this.scheduleStateWrite(plugin);
  }

  /**
   * Persist unfinished downloads at most once per second: an initial sync adds and removes thousands of entries.
   * 未完成下载记录每秒最多写一次：首次同步会连续登记和注销成千上万个下载。
   * @param plugin Plugin instance / 插件实例
   */
  private persistUnfinished(plugin: FastSync): void {
    if (this.unfinishedTimer !== undefined) return;
    this.unfinishedTimer = window.setTimeout(() => {
      this.unfinishedTimer = undefined;
      try {
        const downloads = this.getUnfinished(plugin);
        if (downloads.size > 0) plugin.localStorageManager.savePending("unfinishedDownloads", downloads);
        else plugin.localStorageManager.clearPending("unfinishedDownloads");
      } catch (e) {
        dumpError("Failed to persist unfinished downloads", e);
      }
      this.scheduleStateWrite(plugin);
    }, UNFINISHED_WRITE_DELAY_MS);
  }

  private statePath(plugin: FastSync): string {
    return normalizePath(`${getPluginDir(plugin)}/${DOWNLOAD_STATE_FILE}`);
  }

  /**
   * At startup, restore the write markers and unfinished downloads from the plugin-folder file; fall back to
   * localStorage when the file is missing or unreadable.
   * 启动时从插件目录的文件恢复写盘标记和未完成下载；文件不存在或读不了时沿用 localStorage。
   * @param plugin Plugin instance / 插件实例
   */
  async loadState(plugin: FastSync): Promise<void> {
    const path = this.statePath(plugin);
    configAddPathExcluded(path, plugin);
    this.stateLoaded = true;
    try {
      const adapter = plugin.app.vault.adapter;
      if (!(await adapter.exists(path))) return;
      const data = JSON.parse(await adapter.read(path)) as {
        pendingDownloadCommits?: Record<string, string>;
        unfinishedDownloads?: Record<string, string>;
      };
      this.commits = new Map(Object.entries(data.pendingDownloadCommits || {}));
      this.unfinished = new Map(Object.entries(data.unfinishedDownloads || {}));
      if (this.commits.size > 0 || this.unfinished.size > 0) {
        dump(`[Crash Recovery] Restored ${this.commits.size} interrupted download writes and ${this.unfinished.size} unfinished downloads from ${DOWNLOAD_STATE_FILE}`);
      }
    } catch (e) {
      dumpError(`Failed to read ${DOWNLOAD_STATE_FILE}; using localStorage`, e);
    }
  }

  private scheduleStateWrite(plugin: FastSync, delayMs = DOWNLOAD_STATE_WRITE_DELAY_MS): void {
    if (!this.stateLoaded || this.stateTimer !== undefined) return;
    this.stateTimer = window.setTimeout(() => {
      this.stateTimer = undefined;
      void this.flushState(plugin);
    }, delayMs);
  }

  /**
   * Write the download state to its file now and read it back; writes run one at a time. A write that is queued
   * but not started yet reads the state only when it starts, so it already covers a later change: many downloads
   * registered at once cost a few writes, not one each.
   * 立即把下载状态写进文件并读回核对；写入彼此串行。已排队但还没开始的写入开始时才读取状态，
   * 会把之后的变更一起写进去，所以大量下载同时登记时文件只写几次。
   * @param plugin Plugin instance / 插件实例
   * @returns Resolves once the state is on disk / 状态落盘后完成
   */
  flushState(plugin: FastSync): Promise<void> {
    if (!this.stateLoaded) return Promise.resolve();
    if (this.stateTimer !== undefined) {
      window.clearTimeout(this.stateTimer);
      this.stateTimer = undefined;
    }
    if (this.stateQueuedWrite) return this.stateQueuedWrite;
    const next = this.stateWrite.then(async () => {
      this.stateQueuedWrite = null;
      const path = this.statePath(plugin);
      const data = JSON.stringify({
        version: 1,
        pendingDownloadCommits: Object.fromEntries(this.getCommits(plugin)),
        unfinishedDownloads: Object.fromEntries(this.getUnfinished(plugin)),
      });
      try {
        await plugin.app.vault.adapter.write(path, data);
        if ((await plugin.app.vault.adapter.read(path)) !== data) dumpError(`${DOWNLOAD_STATE_FILE} did not read back as written`);
      } catch (e) {
        dumpError(`Failed to write ${DOWNLOAD_STATE_FILE}`, e);
      }
    });
    this.stateWrite = next;
    this.stateQueuedWrite = next;
    return next;
  }

  /**
   * Read pending commit metadata for a path, returning null if absent or malformed.
   * 读取指定路径的未完成下载写盘元数据，不存在或解析失败时返回 null。
   * @param plugin Plugin instance / 插件实例
   * @param path File path to query / 要查询的文件路径
   * @returns Parsed commit metadata, or null if missing or malformed / 解析后的提交元数据，不存在或损坏时返回 null
   */
  read(plugin: FastSync, path: string): DownloadCommitMeta | null {
    const raw = this.getCommits(plugin).get(normalizePath(path));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as DownloadCommitMeta;
    } catch {
      return null;
    }
  }

  /**
   * Set or update the pending commit marker for a path and persist it.
   * 写入或更新指定路径的未完成下载写盘标记并持久化。
   * @param plugin Plugin instance / 插件实例
   * @param path Target file path / 目标文件路径
   * @param meta Commit metadata to persist / 要持久化的提交元数据
   */
  mark(plugin: FastSync, path: string, meta: DownloadCommitMeta): void {
    const commits = this.getCommits(plugin);
    commits.set(normalizePath(path), JSON.stringify(meta));
    this.persist(plugin, commits);
  }

  /**
   * Remove only the pending commit marker for a path, keeping its unfinished download.
   * 仅清除指定路径的写盘标记，保留未完成下载记录。
   * @param plugin Plugin instance / 插件实例
   * @param path Target file path / 目标文件路径
   */
  drop(plugin: FastSync, path: string): void {
    const commits = this.getCommits(plugin);
    if (commits.delete(normalizePath(path))) this.persist(plugin, commits);
  }

  /**
   * The path needs no download any more (finished, deleted or superseded): drop its marker and its unfinished download.
   * 该路径不再需要下载（已完成、已删除或已被取代）：清除写盘标记和未完成下载记录。
   * @param plugin Plugin instance / 插件实例
   * @param path Target file path / 目标文件路径
   */
  clear(plugin: FastSync, path: string): void {
    this.drop(plugin, path);
    this.forget(plugin, path);
  }

  /**
   * Move a pending commit marker from oldPath to newPath with an optional metadata patch.
   * Returns false if oldPath has no pending marker.
   * 将未完成下载写盘标记从旧路径迁移到新路径，可选合并更新元数据；旧路径无标记返回 false。
   * @param plugin Plugin instance / 插件实例
   * @param oldPath Source file path / 原文件路径
   * @param newPath Destination file path / 新文件路径
   * @param patch Optional metadata fields to merge / 可选的待合并元数据字段
   * @returns True if a marker existed and was moved / 若原路径存在标记并已迁移则返回 true
   */
  move(
    plugin: FastSync,
    oldPath: string,
    newPath: string,
    patch?: Partial<DownloadCommitMeta>,
  ): boolean {
    const normalizedOld = normalizePath(oldPath);
    const normalizedNew = normalizePath(newPath);
    const meta = this.read(plugin, normalizedOld);
    if (!meta) return false;
    const commits = this.getCommits(plugin);
    commits.delete(normalizedOld);
    commits.set(normalizedNew, JSON.stringify({ ...meta, ...patch }));
    this.persist(plugin, commits);
    return true;
  }

  /**
   * Remember a requested download until it finishes. The app can be killed at any moment during a download,
   * whatever the file's size, so the entry reaches the state file before the download starts instead of
   * waiting for the batched write timers; downloads registered together share one write.
   * 登记一个已请求的下载，直到它完成。下载期间 App 随时可能被杀（不论文件大小），所以登记先写进状态文件再开始下载，
   * 不等合并写入的计时器；同时登记的多个下载合并成一次写入。
   * @param plugin Plugin instance / 插件实例
   * @param path File path / 文件路径
   * @param info Server version and retry count / 服务端版本与重试计数
   * @returns Resolves once the entry is on disk / 登记落盘后完成
   */
  remember(plugin: FastSync, path: string, info: UnfinishedDownload): Promise<void> {
    const normalizedPath = normalizePath(path);
    const stat = plugin.app.vault.getFileByPath(normalizedPath)?.stat;
    this.getUnfinished(plugin).set(normalizedPath, JSON.stringify({ ...info, localSize: stat?.size, localMtime: stat?.mtime }));
    this.persistUnfinished(plugin);
    return this.flushState(plugin);
  }

  /**
   * Forget the unfinished download of a path.
   * 注销指定路径的未完成下载。
   * @param plugin Plugin instance / 插件实例
   * @param path File path / 文件路径
   */
  forget(plugin: FastSync, path: string): void {
    if (this.getUnfinished(plugin).delete(normalizePath(path))) this.persistUnfinished(plugin);
  }

  /**
   * Whether a path has an unfinished download.
   * 指定路径是否有未完成的下载。
   * @param plugin Plugin instance / 插件实例
   * @param path File path / 文件路径
   * @returns True if one is remembered / 已登记时返回 true
   */
  hasUnfinished(plugin: FastSync, path: string): boolean {
    return this.getUnfinished(plugin).has(normalizePath(path));
  }

  /**
   * After a rename, keep the unfinished download under the new path.
   * 路径改名后，把未完成的下载改记到新路径。
   * @param plugin Plugin instance / 插件实例
   * @param oldPath Source file path / 原文件路径
   * @param newPath Destination file path / 新文件路径
   */
  moveUnfinished(plugin: FastSync, oldPath: string, newPath: string): void {
    const raw = this.getUnfinished(plugin).get(normalizePath(oldPath));
    if (!raw) return;
    this.forget(plugin, oldPath);
    try {
      void this.remember(plugin, newPath, JSON.parse(raw) as UnfinishedDownload);
    } catch {
      // Malformed entry: drop it / 损坏的记录直接丢弃
    }
  }

  /**
   * Mark a path as being written right now (or no longer).
   * 标记某路径正在写盘（或写盘结束）。
   * @param path Normalized file path / 规范化文件路径
   * @param active Whether the write is running / 是否正在写盘
   */
  setActive(path: string, active: boolean): void {
    if (active) this.activePaths.add(path);
    else this.activePaths.delete(path);
  }

  /**
   * Whether a write to this path is still running (including one that stalled and has not returned yet).
   * 该路径是否还有写盘在进行（包括卡住、尚未返回的那一次）。
   * @param path Normalized file path / 规范化文件路径
   */
  isActive(path: string): boolean {
    return this.activePaths.has(normalizePath(path));
  }

  /**
   * Reset attempt counts and cooldown timestamps while keeping all markers intact.
   * 重置所有标记的重试计数与冷却时间，但保留标记本身以继续防止残缺文件上传。
   * @param plugin Plugin instance / 插件实例
   */
  resetAttempts(plugin: FastSync): void {
    const commits = this.getCommits(plugin);
    if (commits.size === 0) return;
    let changed = false;
    for (const [path, raw] of Array.from(commits.entries())) {
      try {
        const meta = JSON.parse(raw) as DownloadCommitMeta;
        if (meta.attempts !== undefined || meta.lastAttemptAt !== undefined) {
          delete meta.attempts;
          delete meta.lastAttemptAt;
          commits.set(path, JSON.stringify(meta));
          changed = true;
        }
      } catch {
        // Skip malformed entry; recovery will clear it
        // 跳过损坏的记录，交给 recoverInterrupted 清理
      }
    }
    if (changed) this.persist(plugin, commits);
  }

  /**
   * Clear all pending download commit markers and unfinished downloads from memory, localStorage and the state file.
   * 清空全部未完成下载写盘标记与未完成下载（内存、localStorage 与状态文件）。
   * @param plugin Plugin instance / 插件实例
   */
  clearAll(plugin: FastSync): void {
    const downloads = this.getUnfinished(plugin);
    if (downloads.size > 0) {
      downloads.clear();
      this.persistUnfinished(plugin);
    }
    const commits = this.getCommits(plugin);
    if (commits.size === 0) return;
    commits.clear();
    this.persist(plugin, commits);
  }

  /**
   * Check whether the last download write to this path was interrupted.
   * 判断该路径上次下载写盘是否被打断（本地文件可能残缺）。
   * @param plugin Plugin instance / 插件实例
   * @param path File path to check / 要检查的文件路径
   * @returns True if a pending commit marker exists / 若存在未完成下载写盘标记则返回 true
   */
  hasPending(plugin: FastSync, path: string): boolean {
    return this.getCommits(plugin).has(normalizePath(path));
  }

  private async readStamp(plugin: FastSync, path: string): Promise<FileStamp | undefined> {
    const stat = await plugin.app.vault.adapter.stat(path);
    return stat?.type === "file" ? { size: stat.size, mtime: stat.mtime } : undefined;
  }

  /**
   * Size and mtime of the file at a path, or undefined.
   * 指定路径上文件的大小与修改时间；不存在时为 undefined。
   * @param plugin Plugin instance / 插件实例
   * @param path File path / 文件路径
   * @returns File stamp or undefined / 文件状态或 undefined
   */
  stamp(plugin: FastSync, path: string): Promise<FileStamp | undefined> {
    return this.readStamp(plugin, path).catch(() => undefined);
  }

  /**
   * Decide whose content a marked local file holds now (see DownloadCommitState).
   * 判断带中断标记的本地文件现在属于谁（见 DownloadCommitState）。
   * @param plugin Plugin instance / 插件实例
   * @param rawPath File path / 文件路径
   * @returns "none", "held" or "edited"
   */
  async inspect(plugin: FastSync, rawPath: string): Promise<DownloadCommitState> {
    const path = normalizePath(rawPath);
    if (!this.hasPending(plugin, path)) return "none";
    if (this.activePaths.has(path)) return "held";
    let stamp: FileStamp | undefined;
    try {
      stamp = await this.readStamp(plugin, path);
    } catch (e) {
      dumpError(`Failed to stat interrupted download: ${path}`, e);
    }
    // The marker may have changed while waiting for the stat / 等待 stat 期间标记可能已变化
    const meta = this.read(plugin, path);
    if (!meta) return this.hasPending(plugin, path) ? "held" : "none";
    if (!stamp || this.activePaths.has(path)) return "held";

    if (sameStamp(stamp, meta.before)) {
      if (!meta.intact) this.mark(plugin, path, { ...meta, intact: true });
      return "held";
    }
    if (meta.intact) {
      this.clear(plugin, path);
      return "none";
    }
    if (sameStamp(stamp, meta.leftover)) return "held";
    if (!meta.leftover) {
      // The app was killed mid-write, so the leftover was never recorded: judge by size and time
      // 写入时 App 被杀，没来得及记录残留：按大小和时间判断是不是我们写的
      const complete = stamp.size === meta.size && Math.abs(stamp.mtime - meta.mtime) < 2000;
      const partial =
        stamp.size <= meta.size &&
        stamp.mtime >= meta.startedAt - 2000 &&
        stamp.mtime <= meta.startedAt + DOWNLOAD_WRITE_WINDOW_MS;
      if (complete || partial) {
        this.mark(plugin, path, { ...meta, leftover: stamp });
        return "held";
      }
    }
    if (!sameStamp(stamp, meta.edited)) {
      // The user touched the file, so exhausted retries no longer apply / 用户动过文件，之前用完的重试次数不再适用
      const next: DownloadCommitMeta = { ...meta, edited: stamp };
      delete next.attempts;
      delete next.lastAttemptAt;
      this.mark(plugin, path, next);
    }
    return "edited";
  }

  /**
   * Copy the user's version to `<name>.conflict.<time>.<ext>`. Throws on failure; the caller must then not
   * overwrite the file.
   * 把用户改过的版本复制为 `<名称>.conflict.<时间>.<扩展名>`；失败时抛错，调用方不得覆盖原文件。
   * @param plugin Plugin instance / 插件实例
   * @param path File path / 文件路径
   */
  async keepEdited(plugin: FastSync, path: string): Promise<void> {
    const file = plugin.app.vault.getFileByPath(path);
    const stamp = await this.readStamp(plugin, path);
    if (!file || !stamp) throw new Error(`Local version not found, cannot keep it: ${path}`);
    const copyPath = siblingConflictPath(path);
    await plugin.app.vault.copy(file, copyPath);
    const meta = this.read(plugin, path);
    if (meta) {
      const next: DownloadCommitMeta = { ...meta, leftover: stamp };
      delete next.edited;
      this.mark(plugin, path, next);
    }
    SyncLogManager.getInstance().addLog(
      "receive",
      "FileDownloadRecover",
      `The local file was changed after an interrupted download; that version was kept as ${copyPath}`,
      "success",
      path,
    );
  }

  /**
   * Settle the marker after a failed write. Nothing written yet: restore the earlier marker. No file at the
   * target: nothing truncated to protect, drop it. Otherwise record what is on disk now and keep the marker,
   * so the path is downloaded again after the sync round and later user changes can be told apart.
   * 写盘失败后整理标记：还没动笔就恢复原来的标记；目标路径上没有文件就撤掉标记；
   * 否则记下现在的文件状态并保留标记，交给同步结束后的重新下载。
   * @param plugin Plugin instance / 插件实例
   * @param path Normalized file path / 规范化文件路径
   * @param wrote Whether the write started / 是否已开始写入
   * @param previous The marker before this write / 本次写入前的标记
   */
  async settleFailed(plugin: FastSync, path: string, wrote: boolean, previous: DownloadCommitMeta | null): Promise<void> {
    if (!wrote) {
      if (previous) this.mark(plugin, path, previous);
      else this.drop(plugin, path);
      return;
    }
    if (!plugin.app.vault.getFileByPath(path)) {
      this.drop(plugin, path);
      return;
    }
    const stamp = await this.readStamp(plugin, path).catch(() => undefined);
    const meta = this.read(plugin, path);
    if (!stamp || !meta) return;
    this.mark(plugin, path, sameStamp(stamp, meta.before) ? { ...meta, intact: true } : { ...meta, leftover: stamp });
  }

  /**
   * Re-download attachments whose last write was interrupted (invoked after a sync round).
   * If local size and hash already match the record, only refresh the cache; otherwise trigger a download.
   * 重新下载上次写盘被打断的附件（同步一轮结束后调用）。
   * 本地大小与哈希一致则仅补记缓存；否则通过回调请求服务端当前版本覆盖。
   * @param plugin Plugin instance / 插件实例
   * @param triggerDownload Callback used to request a fresh download / 用于触发重新下载的回调
   * @param uploadLocalChange Callback for a user change to an untouched old file / 用户改了未被写入动过的旧文件时的回调
   * @returns Number of recovery downloads requested / 本次发起的恢复下载数量
   */
  async recoverInterrupted(
    plugin: FastSync,
    triggerDownload: (msg: ReceiveFileSyncUpdateMessage, plugin: FastSync) => Promise<void>,
    uploadLocalChange?: (path: string) => Promise<void>,
  ): Promise<number> {
    if (plugin.settings.syncEnabled == false) return 0;
    const commits = this.getCommits(plugin);
    if (commits.size === 0) return 0;
    let requested = 0;
    for (const path of Array.from(commits.keys())) {
      if (getPluginUnloading() || !plugin.settings.syncEnabled || plugin.isSyncing || plugin.syncState?.activeSyncContext) break;
      if (Array.from(plugin.fileDownloadSessions.values()).some((s) => normalizePath(s.path) === path)) continue;
      let meta = this.read(plugin, path);
      if (!meta) {
        this.clear(plugin, path);
        continue;
      }
      try {
        const stat = await plugin.app.vault.adapter.stat(path);
        if (stat?.type === "file" && stat.size === meta.size && meta.contentHash) {
          const localHash = await hashFileAsync(plugin.app, path);
          if (localHash === meta.contentHash) {
            plugin.fileHashManager.setFileHash(path, localHash, stat.mtime, stat.size);
            plugin.lastSyncMtime.set(path, stat.mtime);
            this.clear(plugin, path);
            dump(`Interrupted download was complete after all: ${path}`);
            continue;
          }
        }
      } catch (e) {
        dumpError(`Failed to check interrupted download: ${path}`, e);
      }

      // A write that stalled may still be running: wait until it returns before downloading again
      // 卡住的写盘可能还在进行：等它返回后再重新下载
      if (this.activePaths.has(path)) continue;
      const state = await this.inspect(plugin, path);
      if (state === "none") {
        // The user changed the untouched old file: the marker is gone, upload it as an ordinary change
        // 用户改了写入未动过的旧文件：标记已清除，按普通修改上传
        if (uploadLocalChange) await uploadLocalChange(path);
        continue;
      }
      meta = this.read(plugin, path) ?? meta;

      const now = Date.now();
      const prevAttempts = meta.attempts || 0;
      // Reset attempt count after the 1-day cooldown so interrupted downloads retry automatically while staying protected
      // 超过 1 天冷却期后重置尝试计数，让中断下载可以自动重试，同时全程保留保护标记
      const attemptsExpired =
        prevAttempts >= MAX_DOWNLOAD_RECOVERY_ATTEMPTS &&
        meta.lastAttemptAt !== undefined &&
        now - meta.lastAttemptAt >= DOWNLOAD_RECOVERY_COOLDOWN_MS;
      const attempts = (attemptsExpired ? 0 : prevAttempts) + 1;
      if (attempts > MAX_DOWNLOAD_RECOVERY_ATTEMPTS) {
        // Still not recovered after several tries: keep the marker, log once, and retry after cooldown.
        // 多次重下仍未成功：保留标记（不上传可能残缺的本地文件），只记日志，1 天后再允许重新尝试
        if (attempts === MAX_DOWNLOAD_RECOVERY_ATTEMPTS + 1) {
          // Do not leave the user's version stranded on this device when the download never succeeds:
          // save it under a conflict name, which syncs as a new file
          // 下载一直不成功时，用户改过的版本也不能一直滞留在本机：另存后按新文件同步
          if (state === "edited") {
            await this.keepEdited(plugin, path).catch((e) => dumpError(`Failed to keep the local version: ${path}`, e));
            meta = this.read(plugin, path) ?? meta;
          }
          this.mark(plugin, path, { ...meta, attempts, lastAttemptAt: meta.lastAttemptAt ?? now });
          SyncLogManager.getInstance().addLog(
            "receive",
            "FileDownloadRecover",
            `Interrupted download could not be recovered after ${MAX_DOWNLOAD_RECOVERY_ATTEMPTS} tries; the local file is kept and not uploaded`,
            "error",
            path,
          );
        } else if (meta.lastAttemptAt === undefined) {
          // Backfill cooldown timestamp for legacy exhausted markers so they can retry after 1 day
          // 兼容旧版本遗留的超限记录，补记冷却起点以便 1 天后自动恢复重试
          this.mark(plugin, path, { ...meta, lastAttemptAt: now });
        }
        continue;
      }
      // Re-check before sending a contextless recovery download so a new sync round cannot drop it
      // 发起无 context 恢复下载前再次确认没有新一轮同步占用，避免回包被 context 过滤丢弃
      if (plugin.isSyncing || plugin.syncState?.activeSyncContext) break;
      this.mark(plugin, path, { ...meta, attempts, lastAttemptAt: now });
      SyncLogManager.getInstance().addLog(
        "receive",
        "FileDownloadRecover",
        "Previous download was interrupted while writing; downloading the file again",
        "success",
        path,
      );
      requested++;
      await triggerDownload(
        {
          vault: plugin.settings.vault,
          path,
          pathHash: hashContent(path),
          contentHash: meta.contentHash || "",
          size: meta.size,
          mtime: meta.mtime,
          ctime: meta.ctime,
          lastTime: 0,
        },
        plugin,
      );
    }
    return requested;
  }

  /**
   * Request again the attachments whose download failed or never finished. Called after a sync round, when the
   * server's deletions and renames have been applied. At most three tries a day per file.
   * 重新请求之前失败或没下完的附件（同步一轮结束后调用，此时服务端的删除与改名都已处理）；每个文件每天最多三次。
   * @param plugin Plugin instance / 插件实例
   * @param triggerDownload Callback used to request a download / 用于请求下载的回调
   * @returns Number of downloads requested / 本次请求的下载数量
   */
  async retryUnfinished(
    plugin: FastSync,
    triggerDownload: (msg: ReceiveFileSyncUpdateMessage, plugin: FastSync, retry: DownloadRetry) => Promise<void>,
  ): Promise<number> {
    if (plugin.settings.syncEnabled == false || this.retrying) return 0;
    this.retrying = true;
    let requested = 0;
    try {
      const downloads = this.getUnfinished(plugin);
      for (const [path, raw] of Array.from(downloads.entries())) {
        if (getPluginUnloading() || !plugin.settings.syncEnabled || plugin.isSyncing || plugin.syncState?.activeSyncContext) break;
        if (this.getUnfinished(plugin).get(path) !== raw) continue;
        if (Array.from(plugin.fileDownloadSessions.values()).some((s) => normalizePath(s.path) === path)) continue;
        // Interrupted writes belong to recoverInterrupted / 写盘被打断的文件由 recoverInterrupted 处理
        if (this.hasPending(plugin, path)) continue;
        let info: UnfinishedDownload;
        try {
          info = JSON.parse(raw) as UnfinishedDownload;
        } catch {
          this.forget(plugin, path);
          continue;
        }
        // The user changed or removed the local file since: their version wins and the upload path handles it
        // 用户之后改过或删掉了本地文件：以用户的版本为准，由上传流程处理
        const stat = plugin.app.vault.getFileByPath(path)?.stat;
        if (stat?.size !== info.localSize || stat?.mtime !== info.localMtime || plugin.pendingUploadHashes.has(path)) {
          this.forget(plugin, path);
          continue;
        }
        const now = Date.now();
        let attempts = info.attempts || 0;
        if (attempts >= MAX_DOWNLOAD_RECOVERY_ATTEMPTS) {
          if (now - (info.lastAttemptAt || 0) < DOWNLOAD_RECOVERY_COOLDOWN_MS) continue;
          attempts = 0;
        }
        requested++;
        SyncLogManager.getInstance().addLog(
          "receive",
          "FileDownloadRetry",
          "An earlier download of this file did not finish; downloading it again",
          "success",
          path,
        );
        // Drop it first: it is only kept if the current settings still want the file
        // 先注销：若现在的设置已不需要下载该文件，就不再保留
        this.forget(plugin, path);
        await triggerDownload(
          {
            vault: plugin.settings.vault,
            path,
            pathHash: hashContent(path),
            contentHash: info.contentHash,
            size: info.size,
            mtime: info.mtime,
            ctime: info.ctime,
            lastTime: 0,
          },
          plugin,
          { attempts: attempts + 1, lastAttemptAt: now },
        );
      }
    } finally {
      this.retrying = false;
    }
    return requested;
  }
}

/**
 * Read a single downloaded chunk from temp disk storage or memory buffer.
 * 读取指定分片数据（磁盘临时文件或内存分片）。
 * @param plugin Plugin instance / 插件实例
 * @param session Active download session / 当前下载会话
 * @param index Zero-based chunk index / 从 0 开始的分片索引
 * @returns Chunk binary buffer if present, otherwise undefined / 若存在则返回分片二进制数据，否则返回 undefined
 */
export async function readDownloadChunk(
  plugin: FastSync,
  session: FileDownloadSession,
  index: number,
): Promise<ArrayBuffer | undefined> {
  if (session.tempDir) {
    const chunkPath = normalizePath(`${session.tempDir}/${index}.bin`);
    if (await plugin.app.vault.adapter.exists(chunkPath)) {
      return await plugin.app.vault.adapter.readBinary(chunkPath);
    }
    return undefined;
  }
  return session.chunks?.get(index);
}

/**
 * Confirm every chunk is present and total size matches before touching the target file.
 * 在写目标文件前确认所有分片均存在且总大小正确，避免用残缺下载覆盖本地文件。
 * @param plugin Plugin instance / 插件实例
 * @param session Download session to verify / 待校验的下载会话
 * @returns Error message if validation fails, otherwise null / 校验失败返回错误信息，否则返回 null
 */
export async function checkDownloadChunks(plugin: FastSync, session: FileDownloadSession): Promise<string | null> {
  let total = 0;
  for (let i = 0; i < session.totalChunks; i++) {
    let size: number | undefined;
    if (session.tempDir) {
      const stat = await plugin.app.vault.adapter.stat(normalizePath(`${session.tempDir}/${i}.bin`));
      size = stat?.type === "file" ? stat.size : undefined;
    } else {
      size = session.chunks?.get(i)?.byteLength;
    }
    if (size === undefined) return `Missing downloaded chunk ${i}`;
    total += size;
  }
  if (total !== session.size) return `Downloaded file size mismatch: got ${total}, expected ${session.size}`;
  return null;
}

/**
 * Ensure the parent folder exists for a target path, ignoring concurrent-creation races.
 * 确保目标路径的父目录存在（并发创建时忽略“已存在”竞争异常）。
 * @param plugin Plugin instance / 插件实例
 * @param normalizedPath Normalized target file path / 规范化后的目标文件路径
 */
export async function ensureParentFolder(plugin: FastSync, normalizedPath: string): Promise<void> {
  const folder = normalizedPath.split("/").slice(0, -1).join("/");
  if (folder == "") return;
  if (plugin.app.vault.getFolderByPath(folder) != null) return;
  try {
    await plugin.app.vault.createFolder(folder);
  } catch (e) {
    // In concurrent race only one call succeeds; ignore "already exists" error
    // 并发竞争时只有一个调用成功，另一方忽略"已存在"错误
    if (!plugin.app.vault.getFolderByPath(folder)) throw e;
  }
}
