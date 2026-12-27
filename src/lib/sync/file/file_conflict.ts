import { TFile } from "obsidian";

import { HttpApiService, FileInfoResponse } from "../../api/http_api_service";
import { dump, getPluginDir, hashFileLegacyVariants, hashFileWithStat } from "../../utils/helpers";
import { conflictTimestamp } from "./file_download_commit";
import type FastSync from "../../../main";


/**
 * Server lookups made before an attachment upload or download give up after this long, and the sync goes on.
 * 附件上传或下载前查询服务端的超时时间，超时后照常同步。
 */
export const FILE_CONFLICT_CHECK_TIMEOUT_MS = 10000;

/**
 * An interrupted write leaves a truncated file whose size is a whole multiple of 512 KiB (Obsidian mobile and
 * chunked downloads both write in such steps).
 * 写入被打断时，Obsidian 移动端和分片下载都会留下 512 KiB 整数倍大小的残缺文件。
 */
export const TRUNCATION_STEP_BYTES = 512 * 1024;

/**
 * Some file systems and older records keep mtimes in whole seconds while others keep milliseconds. Two versions
 * of the same size whose mtimes are less than this apart are taken to be the same version.
 * 有的文件系统和旧记录只存到秒，有的存到毫秒。大小相同、修改时间相差不到这个值的两个版本当作同一版。
 */
export const MTIME_PRECISION_MS = 1000;

/**
 * Same size and mtimes less than a second apart: the same version stored with a different time precision.
 * 大小相同、修改时间相差不到一秒：同一版本，只是时间精度不同。
 */
export const sameVersionStamp = (
  a: { size?: number; mtime?: number },
  b: { size?: number; mtime?: number },
): boolean =>
  typeof a.size === "number" &&
  a.size === b.size &&
  typeof a.mtime === "number" &&
  typeof b.mtime === "number" &&
  a.mtime > 0 &&
  b.mtime > 0 &&
  Math.abs(a.mtime - b.mtime) < MTIME_PRECISION_MS;

/**
 * The server version a conflict copy was already kept for (`<server hash>|<local hash>` per path), so a failed
 * download doesn't make a new copy every round.
 * 已为哪个服务端版本留过冲突副本（每个路径记 `<服务端哈希>|<本机哈希>`），避免下载失败后每轮同步都再复制一份。
 */
export const keptConflictCopies = new Map<string, string>();

/**
 * Path for a conflict copy of an attachment. JSON files are mostly other plugins' data (such as side-note-data),
 * and a plugin may remove JSON it doesn't recognise, so their copy goes into this plugin's folder and stays on
 * this device; other files get `<name>.conflict.<time>.<ext>` next to them.
 * 附件冲突副本的路径。JSON 多是其他插件的数据（如旁注插件的 side-note-data），插件可能会删掉认不得的 JSON，
 * 所以放进本插件目录、只留在本机；其他文件在原处另存为 `<名称>.conflict.<时间>.<扩展名>`。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 * @returns Conflict copy path / 冲突副本路径
 */
export const conflictCopyPath = (plugin: FastSync, path: string): string => {
  const time = conflictTimestamp();
  const dot = path.lastIndexOf(".");
  const hasExt = dot > path.lastIndexOf("/") + 1;
  const base = hasExt ? path.slice(0, dot) : path;
  const ext = hasExt ? path.slice(dot) : "";
  if (ext.toLowerCase() === ".json") return `${getPluginDir(plugin)}/conflict-files/${base.replace(/\//g, "__")}.conflict.${time}${ext}`;
  return `${base}.conflict.${time}${ext}`;
};

/**
 * Keep the local version as a conflict copy and return its path.
 * 把本机版本另存为冲突副本，返回副本路径。
 * @param plugin Plugin instance / 插件实例
 * @param file Local file / 本地文件
 * @returns Conflict copy path / 冲突副本路径
 */
export const keepConflictCopy = async (plugin: FastSync, file: TFile): Promise<string> => {
  const copyPath = conflictCopyPath(plugin, file.path);
  if (copyPath.startsWith(`${getPluginDir(plugin)}/`)) {
    const adapter = plugin.app.vault.adapter;
    const dir = copyPath.slice(0, copyPath.lastIndexOf("/"));
    if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
    await adapter.copy(file.path, copyPath);
  } else {
    await plugin.app.vault.copy(file, copyPath);
  }
  return copyPath;
};

/**
 * Conflict check before an attachment upload: look up the server's version and decide whether this upload would
 * overwrite another device's change. Returns null when it can't tell (lookup failed, no record), and the upload
 * goes ahead as before. Notes have their own conflict handling; this covers attachments.
 * 附件上传前的冲突检查：查询服务端版本，判断这次上传会不会覆盖别的设备的改动；查不到或出错时返回 null，照旧上传。
 * 笔记有自己的冲突处理，这里只管附件。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 * @param baseHash Hash this device last synced / 本机上次同步的哈希
 * @param contentHash Local hash now / 本机现在的哈希
 * @returns The server's conflicting version, or null / 冲突的服务端版本，或 null
 */
export const findUploadConflict = async (
  plugin: FastSync,
  path: string,
  baseHash: string,
  contentHash: string,
  local?: { size: number; mtime: number },
  prefetched?: FileInfoResponse | null,
): Promise<FileInfoResponse | null> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), FILE_CONFLICT_CHECK_TIMEOUT_MS);
  try {
    const info = prefetched !== undefined ? prefetched : await new HttpApiService(plugin).getFileInfo(path, controller.signal);
    if (!info || !info.contentHash || info.isRecycle === true || info.path !== path) return null;
    if (info.contentHash === baseHash || info.contentHash === contentHash) return null;
    // The server's mtime is still the one this device last synced; only the hash format differs. Not a conflict.
    // 服务端修改时间仍是本机上次同步时的时间，只是哈希算法不同造成字串不同，不算冲突
    const syncedMtime = plugin.lastSyncMtime.get(path);
    if (syncedMtime !== undefined && info.mtime === syncedMtime) return null;
    // The server holds the same version: same size, mtime only differs in precision / 服务端就是这一版：大小相同，时间只差精度
    if (local && sameVersionStamp(local, info)) return null;
    // The server's hash was made with an older algorithm from this very content / 服务端的哈希是旧算法从同一份内容算出的
    if (await matchesLegacyHash(plugin, path, [info.contentHash])) return null;
    return info;
  } catch (e) {
    dump(`File conflict check skipped (server lookup failed): ${path}`, e instanceof Error ? e.message : String(e));
    return null;
  } finally {
    window.clearTimeout(timer);
  }
};

/**
 * Look up the server's record of an attachment. Returns null when there is none or the lookup failed; a file
 * that is new to the server is not an error, so nothing is logged for it.
 * 查询服务端的附件记录。没有记录或查询失败时返回 null；服务端还没有这个文件不算错误，不记日志。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 * @returns Server record or null / 服务端记录或 null
 */
export const fetchServerFile = async (plugin: FastSync, path: string): Promise<FileInfoResponse | null> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), FILE_CONFLICT_CHECK_TIMEOUT_MS);
  try {
    const info = await new HttpApiService(plugin).getFileInfo(path, controller.signal);
    if (!info || info.isRecycle === true || info.path !== path) return null;
    return info;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
};

/**
 * The server already holds exactly this content (same hash and size). The server answers an upload check for such
 * a file with "no update" and no path, so the upload would wait for an acknowledgement that never comes and end
 * as a failure after its retries.
 * 服务端已经有一模一样的内容（哈希和大小都相同）。这种文件的上传检查，服务端只回「无需更新」且不带路径，
 * 上传会一直等不到确认，重试几次后记为失败。
 */
export const serverHoldsSameContent = (
  info: FileInfoResponse | null,
  local: { contentHash: string; size: number },
): boolean => !!info && !!info.contentHash && info.contentHash === local.contentHash && (typeof info.size !== "number" || info.size === local.size);

/**
 * The local file looks like the leftover of an interrupted download: its size is a whole multiple of 512 KiB
 * and the server's version at the same path is larger. If the "write in progress" marker was lost (for example
 * when localStorage was full), such a leftover looks like a local change.
 * Returns the server's version (download it again), null (not a leftover) or "unknown" (the server could not be
 * asked; don't upload this time).
 * 本地文件像是被打断的下载留下的残缺文件：大小是 512 KiB 的整数倍，而服务端同一路径的版本更大。
 * 「写到一半」标记若没存住（例如 localStorage 已满），这种残缺文件看起来就像本机改过的文件。
 * 返回服务端版本（应重新下载）、null（不像残缺文件）或 "unknown"（查不到服务端，这次先不上传）。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 * @param size Local size / 本地文件大小
 * @returns Server version, null or "unknown" / 服务端版本、null 或 "unknown"
 */
export const findTruncatedLeftover = async (
  plugin: FastSync,
  path: string,
  size: number,
): Promise<FileInfoResponse | null | "unknown"> => {
  if (size < TRUNCATION_STEP_BYTES || size % TRUNCATION_STEP_BYTES !== 0) return null;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), FILE_CONFLICT_CHECK_TIMEOUT_MS);
  try {
    const info = await new HttpApiService(plugin).getFileInfo(path, controller.signal);
    if (!info || info.isRecycle === true || info.path !== path) return null;
    return typeof info.size === "number" && info.size > size ? info : null;
  } catch (e) {
    dump(`Truncation check could not reach the server: ${path}`, e instanceof Error ? e.message : String(e));
    return "unknown";
  } finally {
    window.clearTimeout(timer);
  }
};

/**
 * Recompute a large file's legacy hashes and see whether one equals a given value.
 * 用旧版算法重算大文件的哈希，看是否等于给定的任一值。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 * @param candidates Hashes to compare with / 要比较的哈希
 * @returns True on a match / 相同时返回 true
 */
export const matchesLegacyHash = async (
  plugin: FastSync,
  path: string,
  candidates: Array<string | null | undefined>,
): Promise<boolean> => {
  const wanted = candidates.filter((c): c is string => !!c);
  if (wanted.length === 0) return false;
  try {
    const variants = await hashFileLegacyVariants(plugin.app, path);
    return variants.some((v) => wanted.includes(v));
  } catch (e) {
    dump(`Legacy hash check skipped: ${path}`, e instanceof Error ? e.message : String(e));
    return false;
  }
};

/**
 * If the local file a download would overwrite changed since the last sync and isn't the incoming version,
 * return its current hash; otherwise null.
 * 下载要覆盖的本地文件若在上次同步后改过、又不是这次要下载的版本，返回它现在的哈希；否则返回 null。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 * @param incoming Incoming version / 要下载的版本
 * @returns Local hash or null / 本机哈希或 null
 */
export const unsyncedLocalHash = async (
  plugin: FastSync,
  path: string,
  incoming: { hash: string; size: number; mtime: number },
): Promise<string | null> => {
  const base = plugin.fileHashManager.getPathHash(path);
  if (base === null) return null;
  const stat = await plugin.app.vault.adapter.stat(path);
  if (!stat) return null;
  // Same size and mtime as the incoming version: already that version / 大小和修改时间都和要下载的版本一样：本机已经是这个版本
  if (incoming.mtime > 0 && stat.size === incoming.size && stat.mtime === incoming.mtime) return null;
  // Same size, mtime only differs in precision (seconds against milliseconds) / 大小相同，时间只差精度（秒与毫秒）
  if (sameVersionStamp(stat, incoming)) return null;
  // A truncated leftover is not the user's change; no copy / 被打断的下载留下的残缺文件，不是用户的修改，不必另存
  if (stat.size >= TRUNCATION_STEP_BYTES && stat.size % TRUNCATION_STEP_BYTES === 0 && stat.size < incoming.size) return null;
  const syncedMtime = plugin.lastSyncMtime.get(path);
  if (syncedMtime !== undefined && syncedMtime === stat.mtime) return null;
  let hash = plugin.fileHashManager.getValidHash(path, stat.mtime, stat.size);
  if (hash === null) hash = (await hashFileWithStat(plugin.app, path)).hash;
  if (hash === base || (incoming.hash && hash === incoming.hash)) return null;
  // A cached hash can be stale or from another algorithm: decide on the content itself before keeping a copy
  // 缓存的哈希可能过时或是别的算法算的：另存副本前按内容本身再判断一次
  const fresh = (await hashFileWithStat(plugin.app, path)).hash;
  if (fresh !== hash) {
    hash = fresh;
    if (hash === base || (incoming.hash && hash === incoming.hash)) return null;
  }
  // The record may come from an older hash algorithm: if the old algorithm gives the same value, nothing changed
  // 旧记录可能是旧算法算的：用旧算法再算一次，相同就说明内容没变，不是冲突
  if (await matchesLegacyHash(plugin, path, [base, incoming.hash])) return null;
  return hash;
};

/**
 * The local file already holds the version about to be downloaded (same size and, by content, the same hash),
 * so keeping a copy of it would only make a duplicate.
 * 本地文件已经是要下载的这一版（大小相同、按内容算的哈希也相同），另存副本只会多出一份重复的文件。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 * @param incoming Incoming version / 要下载的版本
 * @returns True when the local file is the incoming version / 本地已是要下载的版本时返回 true
 */
export const holdsIncomingVersion = async (
  plugin: FastSync,
  path: string,
  incoming: { contentHash?: string; size: number },
): Promise<boolean> => {
  if (!incoming.contentHash) return false;
  try {
    const stat = await plugin.app.vault.adapter.stat(path);
    if (!stat || stat.size !== incoming.size) return false;
    if ((await hashFileWithStat(plugin.app, path)).hash === incoming.contentHash) return true;
    return await matchesLegacyHash(plugin, path, [incoming.contentHash]);
  } catch (e) {
    dump(`Local version check skipped: ${path}`, e instanceof Error ? e.message : String(e));
    return false;
  }
};
