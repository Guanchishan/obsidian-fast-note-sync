import { TAbstractFile, Platform, TFile, TFolder, Menu, MenuItem, normalizePath } from "obsidian";

import { noteModify, noteDelete, noteRename, noteDeleteByPath } from "../sync/operator_note";
import { fileModify, fileDelete, fileRename, fileDeleteByPath } from "../sync/operator_file";
import { folderModify, folderDelete, folderRename } from "../sync/operator_folder";
import { NoteHistoryModal } from "../../views/note-history/history-modal";
import { isExternalDocumentPath, dump, isPathInConfigSyncDirs } from "./helpers";
import { ShareModal } from "../../views/share-modal";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";

const isExternalPath = (path: string) =>
  typeof isExternalDocumentPath === "function" && isExternalDocumentPath(path);


/**
 * Coordinates Obsidian vault, workspace, and window lifecycle events for automatic sync.
 * 协调 Obsidian Vault、工作区与窗口生命周期事件以驱动自动同步。
 */
export class EventManager {
  private plugin: FastSync
  private rawEventTimers: Map<string, number> = new Map()
  // Paths with pending rename events, used to skip concurrently fired modify events.
  // 保存待处理的重命名文件的路径，用于跳过同时触发的 modify 事件。
  private pendingRenamePaths: Set<string> = new Set()
  private blurTimer: number | null = null
  private resumeTimer: number | null = null

  /**
   * Creates an event manager bound to the plugin instance.
   * 创建绑定到插件实例的事件管理器。
   *
   * @param plugin FastSync plugin instance / FastSync 插件实例
   */
  constructor(plugin: FastSync) {
    this.plugin = plugin
  }

  /**
   * Registers vault, workspace, and window event listeners along with unload cleanup.
   * 注册 Vault、工作区与窗口事件监听器以及卸载时的清理逻辑。
   */
  public registerEvents(attempt: number = 0) {
    // Check whether the file hash manager is ready before registering listeners.
    // On a large vault it can take seconds to load; returning here for good would leave the vault without
    // watchers for the whole session and drop every local file event silently. Retry every second for
    // up to 30 minutes instead, and only give up after that.
    // 添加哈希表就绪检查。大库上 fileHashManager 加载较慢，若此刻未就绪就直接返回，整个会话都不会注册监听，
    // 所有本地文件事件都被静默丢弃。改为每秒重试、最多 30 分钟，超过才放弃。
    if (!this.plugin.fileHashManager || !this.plugin.fileHashManager.isReady()) {
      if (attempt < 1800) {
        if (attempt === 0) dump("EventManager: fileHashManager not ready, retrying event registration")
        window.setTimeout(() => this.registerEvents(attempt + 1), 1000)
      } else {
        dump("EventManager: fileHashManager never became ready, vault watchers NOT registered")
      }
      return
    }

    const { app } = this.plugin

    // Vault events
    // Vault 事件
    this.plugin.registerEvent(app.vault.on("create", this.watchModify))
    this.plugin.registerEvent(app.vault.on("modify", this.watchModify))
    this.plugin.registerEvent(app.vault.on("delete", this.watchDelete))
    this.plugin.registerEvent(app.vault.on("rename", this.watchRename))
    //@ts-ignore Internal RAW API
    this.plugin.registerEvent(app.vault.on("raw", this.watchRaw))

    // Workspace events
    // 工作区事件
    this.plugin.registerEvent(app.workspace.on("file-menu", this.watchFileMenu))

    // Window events
    // 窗口事件
    window.addEventListener("focus", this.onWindowFocus)
    window.addEventListener("blur", this.onWindowBlur)
    window.addEventListener("visibilitychange", this.onVisibilityChange)
    window.addEventListener("online", this.onOnline)
    window.addEventListener("offline", this.onOffline)

    // Register cleanup logic executed when the plugin unloads.
    // 注册插件卸载时的清理逻辑。
    this.plugin.register(() => {
      dump("EventManager: cleaning up")
      // Clear all pending task timers.
      // 清除所有待处理任务定时器。
      this.stop()
      window.removeEventListener("focus", this.onWindowFocus)
      window.removeEventListener("blur", this.onWindowBlur)
      window.removeEventListener("visibilitychange", this.onVisibilityChange)
      window.removeEventListener("online", this.onOnline)
      window.removeEventListener("offline", this.onOffline)
    })
  }

  /**
   * Stops all pending timers and clears queued rename state.
   * 停止所有定时器并清除任务状态。
   *
   * @example
   * ```ts
   * eventManager.stop()
   * ```
   */
  public stop() {
    this.rawEventTimers.forEach((timer) => window.clearTimeout(timer))
    this.rawEventTimers.clear()
    this.pendingRenamePaths.clear()
    if (this.blurTimer) {
      window.clearTimeout(this.blurTimer)
      this.blurTimer = null
    }
    if (this.resumeTimer) {
      window.clearTimeout(this.resumeTimer)
      this.resumeTimer = null
    }
  }

  /**
   * Foreground resume reconnect: focus and visibilitychange usually both fire, so debounce
   * for 1s and only reconnect when the socket is actually down — one resume, one sync.
   * 回到前台后的重连：focus 与 visibilitychange 通常会连着各触发一次，
   * 这里做 1s 去抖并只在连接确实断开时才重连，避免一次切前台触发两轮同步。
   *
   * @param source Event source triggering the resume check / 触发恢复检查的事件来源
   */
  private scheduleResumeReconnect(source: string) {
    if (this.resumeTimer) window.clearTimeout(this.resumeTimer)
    this.resumeTimer = window.setTimeout(() => {
      this.resumeTimer = null
      if (this.plugin.websocket?.isConnected()) {
        dump(`Resume reconnect skipped (${source}): connection still alive`)
        return
      }
      this.plugin.websocket?.triggerReconnect()
    }, 1000)
  }

  private onOnline = () => {
    dump(`Network restored (Event).`)
    if (this.plugin.websocket) {
      this.plugin.websocket.triggerReconnect()
    }
  }

  private onOffline = () => {
    dump(`Network lost (Event).`)
    if (this.plugin.websocket) {
      this.plugin.websocket.unRegister()
    }
  }

  private onWindowFocus = () => {
    if (Platform.isMobile) {
      dump("Obsidian Mobile Focus")
      if (this.blurTimer) {
        window.clearTimeout(this.blurTimer)
        this.blurTimer = null
        dump("Obsidian Mobile Focus (Timer cancelled)")
      }
      dump("Obsidian Mobile Plugin Focus")
      // Reset backoff counter and reconnect on foreground (debounced with visibilitychange).
      // 回到前台重置退避计数器并重连（与 visibilitychange 合并去抖）。
      this.scheduleResumeReconnect("focus")
    }
  }

  private onWindowBlur = () => {
    dump("Obsidian Mobile Blur")
    if (Platform.isMobile) {
      if (this.plugin.settings.mobileBlurPauseEnabled) {
        dump("Obsidian Mobile Plugin Blur (Waiting 30s)")
        if (this.blurTimer) window.clearTimeout(this.blurTimer)
        this.blurTimer = window.setTimeout(() => {
          dump("Obsidian Mobile Blur (Executing)")
          this.plugin.websocket?.unRegister()
          this.blurTimer = null
        }, 30000)
      }
    }
  }

  private onVisibilityChange = () => {
    if (activeDocument.visibilityState === "hidden") {
      if (this.plugin.settings.autoPauseMinimized) {
        dump("Obsidian minimized, auto-pausing sync")
        this.plugin.websocket?.unRegister()
      }
    } else {
      // Reset backoff counter and reconnect when visible again (debounced with focus).
      // 恢复可见时重置退避计数器并重连（与 focus 合并去抖）。
      this.scheduleResumeReconnect("visibilitychange")
      // Refresh share state on foreground resume (covers share changes by other devices during brief background).
      // 恢复前台时刷新分享状态（覆盖短暂后台期间其他设备变更分享的场景）。
      void this.plugin.shareIndicatorManager?.syncWithServer()
    }
  }

  /**
   * While the WebSocket is not authenticated, keep the vault event in memory and retry it once a second for up
   * to 10 minutes instead of dropping it. A dropped local change is neither reported nor recorded as deleted,
   * and the next full sync would then bring the old remote version back.
   * WebSocket 未认证时 vault 事件不应静默丢弃：否则断线期间的本地修改既不上报也无删除记录，下一轮全量对账会把远端旧文件回灌。
   * 这里在内存中每秒重试一次、最多 10 分钟，超时才记录并放弃。
   */
  private retryWhenAuthed(eventName: string, file: TAbstractFile, handler: (f: TAbstractFile) => void, attempt: number) {
    if (attempt >= 600) {
      dump(`EventManager: ${eventName} dropped after ${attempt} retries (websocket not authed): ${file.path}`)
      return
    }
    window.setTimeout(() => {
      if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
        this.retryWhenAuthed(eventName, file, handler, attempt + 1)
      } else {
        handler(file)
      }
    }, 1000)
  }

  private watchModify = (file: TAbstractFile, ctx?: unknown) => {
    if (isExternalPath(file.path)) return
    // Verify WebSocket authentication status.
    // 检查 WebSocket 认证状态。
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      this.retryWhenAuthed("modify", file, this.watchModify, 0)
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    // Renames fire both rename and modify events; only the rename message is needed, so skip modify.
    // 重命名会同时触发 rename 和 modify 事件，但只需要发送 rename 消息即可完成处理，因此跳过 modify 事件。
    if (this.pendingRenamePaths.has(file.path)) {
      dump(`Modify skipped due to pending rename: ${file.path}`)
      return
    }

    this.runWithDelay(file.path, () => {
      if (file instanceof TFile) {
        if (file.path.endsWith(".md")) {
          void noteModify(file, this.plugin, true)
        } else {
          void fileModify(file, this.plugin, true)
        }
      } else if (file instanceof TFolder) {
        void folderModify(file, this.plugin, true)
      }
    })
  }

  private watchDelete = (file: TAbstractFile, ctx?: unknown) => {
    if (isExternalPath(file.path)) return
    // Verify WebSocket authentication status.
    // 检查 WebSocket 认证状态。
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      this.retryWhenAuthed("delete", file, this.watchDelete, 0)
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    this.runWithDelay(file.path, () => {
      if (file instanceof TFile) {
        if (file.path.endsWith(".md")) {
          void noteDelete(file, this.plugin, true)
        } else {
          void fileDelete(file, this.plugin, true)
        }
      } else if (file instanceof TFolder) {
        void folderDelete(file, this.plugin, true)
      }
    })
  }

  private watchRename = (file: TAbstractFile, oldFile: string, ctx?: unknown) => {
    if (isExternalPath(file.path)) return
    if (isExternalPath(oldFile)) return this.watchModify(file, ctx)
    // Verify WebSocket authentication status.
    // 检查 WebSocket 认证状态。
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      this.retryWhenAuthed("rename", file, (f) => this.watchRename(f, oldFile), 0)
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    // Clear any pending modify/delete timer on the old path since it has already been renamed.
    // 清除旧路径上可能存在的 modify/delete 定时器，因为旧路径已经被重命名，这些操作已无意义。
    this.clearTimer(oldFile)

    // Track the new path as pending rename to suppress concurrently fired modify events.
    // 将新路径加入待处理的重命名任务，用于跳过同时触发的 modify 事件。
    this.pendingRenamePaths.add(file.path)

    // Delay directly without runWithDelay's lock wrapper because noteRename/fileRename manage locks internally.
    // 直接使用延迟执行，不走 runWithDelay 的加锁逻辑，因为 noteRename/fileRename 内部已经有锁机制，避免嵌套锁导致死锁。
    let delay = this.plugin.settings.syncUpdateDelay || 0

    const executeRename = async () => {
      try {
        if (file instanceof TFile) {
          // Compare old and new extensions; treat a change as delete + create.
          // 对比新文件名和旧文件名后缀是否一致，如果不一致，则认为是文件类型变更，需要发送文件删除和文件创建消息。
          const oldExt = oldFile.match(/\.([^.]+)$/)?.[1] ?? ""
          let isDiffFileType = file.extension !== oldExt
          if (isDiffFileType) {
            // Fix: the old path's TFile no longer exists after rename completes; use the path string to avoid null dereferences.
            // 修复：rename 完成后旧路径的 TFile 已不存在，直接使用路径字符串避免空指针崩溃。
            this.runWithDelay(
              oldFile,
              () => {
                if (oldFile.endsWith(".md")) void noteDeleteByPath(oldFile, this.plugin)
                else void fileDeleteByPath(oldFile, this.plugin)
              },
              0,
            )

            this.runWithDelay(
              file.path,
              () => {
                // Send note create for Markdown files, or binary file create otherwise.
                // 如果新文件是 markdown 文件，则发送笔记创建消息，否则发送文件创建消息。
                if (file.path.endsWith(".md")) void noteModify(file, this.plugin, true)
                else void fileModify(file, this.plugin, true)
              },
              0,
            )
          } else {
            if (file.path.endsWith(".md")) {
              await noteRename(file, oldFile, this.plugin, true)
            } else {
              await fileRename(file, oldFile, this.plugin, true)
            }
          }
        } else if (file instanceof TFolder) {
          await folderRename(file, oldFile, this.plugin, true)
        }
      } finally {
        // Remove the pending rename flag once processing finishes.
        // 重命名任务完成后，移除待处理标志。
        this.pendingRenamePaths.delete(file.path)
      }
    }

    if (delay <= 0) {
      void executeRename()
    } else {
      const timer = window.setTimeout(() => {
        this.rawEventTimers.delete(file.path)
        void executeRename()
      }, delay)
      this.rawEventTimers.set(file.path, timer)
    }
  }

  private watchRaw = (path: string, ctx?: unknown) => {
    if (isExternalPath(path)) return
    if (!path) return

    // Verify WebSocket authentication status.
    // 检查 WebSocket 认证状态。
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return
    // Validate that the path belongs to a configured sync directory.
    // 路径安全性校验。
    if (!isPathInConfigSyncDirs(path, this.plugin)) return

    this.runWithDelay(
      path,
      () => {
        if (this.plugin.configManager) {
          void this.plugin.configManager.handleRawEvent(normalizePath(path), true)
        }
      },
      300,
    )
  }

  /**
   * Clears the pending timer associated with the given key.
   * 清除指定 key 的定时器。
   *
   * @param key Timer key (file path) / 定时器的 key（文件路径）
   */
  private clearTimer(key: string) {
    if (this.rawEventTimers.has(key)) {
      window.clearTimeout(this.rawEventTimers.get(key))
      this.rawEventTimers.delete(key)
    }
  }

  /**
   * Schedules a delayed sync task protected by `lockManager` with retries.
   * 延迟执行同步任务，并通过锁管理器加锁与重试保证并发安全。
   *
   * @param key Unique task identifier (typically a file path) / 任务唯一标识（通常是文件路径）
   * @param task Task callback to execute (sync or async) / 待执行的任务（支持 async）
   * @param delayset Extra delay in milliseconds / 额外延迟时间（毫秒）
   */
  private runWithDelay(key: string, task: () => void | Promise<void>, delayset: number = 0, lockRequeue: number = 0) {
    // Cancel any existing timer for the same key before scheduling a new one. Requeued tasks are kept there too,
    // so one path keeps only its latest task.
    // 如果已有相同 key 的定时器，先清除（重新入队的任务也在其中，所以同一路径只保留最新的一个）。
    const hadPending = this.rawEventTimers.has(key)
    if (hadPending) {
      window.clearTimeout(this.rawEventTimers.get(key))
      this.rawEventTimers.delete(key)
    }

    let delay = this.plugin.settings.syncUpdateDelay || 0
    delay = delay + delayset

    // withLock returns null when the lock could not be taken and the task was dropped. Requeue it a second later,
    // up to 60 times (about a minute), so vault events are not swallowed during a sync storm.
    // Each appended chunk of a download write fires a modify event. A busy path is therefore not tried at all:
    // it keeps a single requeue timer that newer events replace, instead of hundreds of lock failures in the log.
    // withLock 返回 null 表示抢锁失败、任务被丢弃：此时 1 秒后重新入队，最多 60 次（约 1 分钟），避免同步风暴期间的事件被吞掉。
    // 下载写盘时每追加一片都会触发 modify 事件，所以路径被占用时不去抢锁，只为该路径保留一个重排定时器，新事件会替换它。
    const requeue = () => {
      // A newer event for this path arrived while waiting for the lock and is already queued.
      // 等锁期间来了更新的事件：它已经排好，这个就不必再排。
      if (this.rawEventTimers.has(key)) return
      if (lockRequeue < 60) {
        if (!hadPending && lockRequeue === 0) dump(`EventManager: ${key} is busy, the event will run once it is free`)
        const requeueTimer = window.setTimeout(() => {
          this.rawEventTimers.delete(key)
          this.runWithDelay(key, task, delayset, lockRequeue + 1)
        }, 1000)
        this.rawEventTimers.set(key, requeueTimer)
      } else {
        dump(`EventManager: task dropped after ${lockRequeue} lock requeues: ${key}`)
      }
    }

    const runLocked = (maxRetries: number, retryInterval: number) => {
      if (this.plugin.lockManager.isLocked(key)) {
        requeue()
        return
      }
      void this.plugin.lockManager.withLock(
        key,
        async () => {
          await task()
        },
        { maxRetries, retryInterval },
      ).then((result) => {
        if (result === null) requeue()
      })
    }

    if (delay <= 0) {
      // Acquire the lock even for immediate execution to avoid races; retry 3 times at 50ms intervals.
      // 立即执行也需要加锁，以防与其他异步任务冲突；如果获取锁失败，尝试重试 3 次，每次 50ms。
      runLocked(3, 50)
      return
    }

    const timer = window.setTimeout(() => {
      this.rawEventTimers.delete(key)

      // Acquire the lock with retries to handle concurrent remote sync writes to the same file.
      // 执行任务时加锁并带重试逻辑，以应对可能正好有远程同步在写该文件的情况。
      runLocked(5, 100)
    }, delay)

    this.rawEventTimers.set(key, timer)
  }

  private watchFileMenu = (menu: Menu, file: TAbstractFile) => {
    if (isExternalPath(file.path)) return
    if (!(file instanceof TFile) || !file.path.endsWith(".md")) return

    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.history.title"))
        .setIcon("history")
        .onClick(() => {
          new NoteHistoryModal(this.plugin.app, this.plugin, file.path).open()
        })
    })

    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.share.title"))
        .setIcon("share-2")
        .onClick(() => {
          new ShareModal(this.plugin.app, this.plugin, file.path).open()
        })
    })

  }
}
