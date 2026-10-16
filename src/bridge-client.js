import {
  buildFolderIndex,
  findFolder,
  findDuplicateBookmarks,
  flattenBookmarks,
  formatPath,
  planGroupedMoves
} from "./core.js";

/**
 * 规范化目录路径分段（兼容 " > " 和 "/"）
 */
export function normalizePathParts(rawPath) {
  if (Array.isArray(rawPath)) {
    return rawPath.map((p) => String(p).trim()).filter(Boolean);
  }
  return String(rawPath ?? "")
    .split(/[>/]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * 确保指定路径的目录存在，如果不存在则按层级逐级创建。
 * @param {object} index - buildFolderIndex(tree) 索引
 * @param {string|Array<string>} targetPath - 目标目录路径，例如 "技术/前端/Vue" 或 "收藏夹栏 > 技术"
 * @param {object} fallbackParent - 如果没有写顶层根名，挂载到的默认父目录记录（通常是收藏夹栏记录）
 * @param {Array<string>} createdFolderIds - 用于收集新创建的目录 ID，便于失败或撤销时回滚
 * @returns {Promise<string>} 目标目录的 ID
 */
export async function ensureFolderPath(index, targetPath, fallbackParent, createdFolderIds = []) {
  let parts = normalizePathParts(targetPath);
  if (parts.length === 0) {
    return fallbackParent.node.id;
  }

  const firstPart = parts[0];
  const topRecords = [...index.recordById.values()].filter((r) => r.parts.length === 1);
  const matchedTop = topRecords.find((r) => r.node.title === firstPart);

  let fullParts;
  let currentParentId;
  let buildingParts;
  let remainingParts;

  if (matchedTop) {
    fullParts = parts;
    currentParentId = matchedTop.node.id;
    buildingParts = [firstPart];
    remainingParts = parts.slice(1);
  } else {
    fullParts = [...fallbackParent.parts, ...parts];
    currentParentId = fallbackParent.node.id;
    buildingParts = [...fallbackParent.parts];
    remainingParts = parts;
  }

  // 先检查完整路径是否已存在
  const existing = findFolder(index, fullParts);
  if (existing) {
    return existing.node.id;
  }

  // 逐级检查与创建缺失层级
  for (const part of remainingParts) {
    buildingParts.push(part);
    const found = findFolder(index, buildingParts);
    if (found) {
      currentParentId = found.node.id;
    } else {
      const createdNode = await chrome.bookmarks.create({
        parentId: currentParentId,
        title: part
      });
      createdFolderIds.push(createdNode.id);
      currentParentId = createdNode.id;

      const newRecord = {
        node: createdNode,
        parts: [...buildingParts],
        path: formatPath(buildingParts),
        counts: { bookmarks: 0, folders: 0 }
      };
      index.recordById.set(createdNode.id, newRecord);
      index.byPath.set(JSON.stringify(buildingParts), newRecord);
      index.folders.push(newRecord);
    }
  }

  return currentParentId;
}

/**
 * 初始化扩展端本地桥梁客户端，自动连接 ws://127.0.0.1:3883
 */
export function initBridgeClient({
  url = "ws://127.0.0.1:3883",
  initialEnabled = true,
  onStatusChange,
  executePlan,
  undoTransaction,
  undoTarget,
  downloadBackup,
  refreshBookmarks,
  showToast
}) {
  let isEnabled = initialEnabled;
  let ws = null;
  let retryTimer = null;
  let isConnected = false;

  function connect() {
    clearTimeout(retryTimer);
    if (!isEnabled) {
      return;
    }
    try {
      ws = new WebSocket(url);
    } catch {
      scheduleRetry();
      return;
    }

    ws.onopen = () => {
      if (!isEnabled) {
        ws.close();
        return;
      }
      isConnected = true;
      onStatusChange?.({ connected: true, enabled: true });
      showToast?.("已连接到本地 AI 助手 🟢", "normal");
    };

    ws.onclose = () => {
      if (isConnected) {
        isConnected = false;
        onStatusChange?.({ connected: false, enabled: isEnabled });
      }
      if (isEnabled) {
        scheduleRetry();
      }
    };

    ws.onerror = () => {
      ws?.close();
    };

    ws.onmessage = async (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }

      const { id, method, params } = message;
      if (!id) return;

      try {
        const result = await handleRpc(method, params || {});
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, result, error: null }));
        }
      } catch (err) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, result: null, error: err.message || String(err) }));
        }
      }
    };
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    if (isEnabled) {
      retryTimer = setTimeout(connect, 3000);
    }
  }

  async function handleRpc(method, params) {
    if (method === "get_tree") {
      const tree = await chrome.bookmarks.getTree();
      const index = buildFolderIndex(tree);
      const records = flattenBookmarks(tree);
      return {
        tree,
        stats: {
          bookmarks: records.length,
          folders: index.folders.length
        },
        folders: index.folders.map((f) => ({
          id: f.node.id,
          title: f.node.title,
          path: f.path,
          bookmarkCount: f.counts?.bookmarks ?? 0
        })),
        bookmarks: records.map((r) => ({
          id: r.node.id,
          title: r.node.title,
          url: r.node.url,
          path: r.folderPath,
          folderPath: r.folderPath,
          parentId: r.node.parentId
        }))
      };
    }

    if (method === "get_duplicates") {
      const tree = await chrome.bookmarks.getTree();
      const duplicates = findDuplicateBookmarks(tree);
      return {
        groups: duplicates.map((g) => ({
          rule: g.rule,
          key: g.key,
          collapsed: g.collapsed,
          items: g.records.map((r) => ({
            id: r.node.id,
            title: r.node.title,
            url: r.node.url,
            path: r.folderPath
          }))
        }))
      };
    }

    if (method === "preview_plan") {
      const tree = await chrome.bookmarks.getTree();
      const index = buildFolderIndex(tree);
      const moves = params.moves || [];
      const assignments = [];

      for (const move of moves) {
        let folderId = move.targetFolderId;
        if (!folderId && move.targetPath) {
          const parts = normalizePathParts(move.targetPath);
          const folder = findFolder(index, parts);
          folderId = folder?.node.id;
        }
        if (folderId) {
          assignments.push({ bookmarkId: move.bookmarkId, targetFolderId: folderId });
        }
      }

      const plan = planGroupedMoves(tree, assignments);
      return {
        valid: plan.valid,
        errors: plan.errors,
        totals: plan.totals,
        operations: plan.operations.map((op) => ({
          sourceId: op.sourceId,
          title: op.title,
          sourcePath: op.sourcePath,
          targetPath: op.targetPath,
          skipped: op.skipped
        }))
      };
    }

    if (method === "execute_plan") {
      const moves = params.moves || [];
      if (!moves.length) {
        throw new Error("移动计划列表为空");
      }

      const backupFirst = params.backupFirst !== false;
      if (backupFirst && downloadBackup) {
        try {
          await downloadBackup(await chrome.bookmarks.getTree());
        } catch (e) {
          console.warn("[Bridge] 自动下载备份警告:", e);
        }
      }

      const keyToFolderId = new Map();
      const outcome = await executePlan({
        kind: params.kind || "ai-organize",
        prepare: async () => {
          const created = [];
          const tree = await chrome.bookmarks.getTree();
          const index = buildFolderIndex(tree);
          const fallbackParent = index.recordById.get(tree[0]?.children?.[0]?.id);

          for (const move of moves) {
            const pathKey = move.targetPath || move.targetFolderId;
            if (!keyToFolderId.has(pathKey)) {
              if (move.targetFolderId) {
                keyToFolderId.set(pathKey, move.targetFolderId);
              } else if (move.targetPath) {
                const folderId = await ensureFolderPath(index, move.targetPath, fallbackParent, created);
                keyToFolderId.set(pathKey, folderId);
              }
            }
          }
          return created;
        },
        buildPlan: (tree) => {
          const assignments = moves.map((move) => {
            const pathKey = move.targetPath || move.targetFolderId;
            return {
              bookmarkId: move.bookmarkId,
              targetFolderId: keyToFolderId.get(pathKey)
            };
          });
          return planGroupedMoves(tree, assignments);
        },
        describeSuccess: (tx) =>
          `AI 整理完成：已移动 ${tx.totals.bookmarks} 条书签至目标目录`
      });

      return {
        ok: outcome.completed,
        transaction: outcome.transaction
          ? {
              id: outcome.transaction.id,
              status: outcome.transaction.status,
              totals: outcome.transaction.totals,
              targetPaths: outcome.transaction.targetPaths
            }
          : null
      };
    }

    if (method === "undo") {
      const target = undoTarget?.();
      if (!target) {
        throw new Error("当前没有可撤销的事务");
      }
      await undoTransaction(target, { bypassConfirm: true });
      return { ok: true, undoneTransactionId: target.id };
    }

    if (method === "backup") {
      if (!downloadBackup) {
        throw new Error("备份功能不可用");
      }
      await downloadBackup(await chrome.bookmarks.getTree());
      return { ok: true };
    }

    throw new Error(`不支持的 RPC 方法: ${method}`);
  }

  if (isEnabled) {
    connect();
  } else {
    onStatusChange?.({ connected: false, enabled: false });
  }

  return {
    setEnabled(enabled) {
      if (isEnabled === enabled) return;
      isEnabled = enabled;
      if (enabled) {
        onStatusChange?.({ connected: false, enabled: true });
        connect();
      } else {
        clearTimeout(retryTimer);
        isConnected = false;
        if (ws) {
          ws.close();
          ws = null;
        }
        onStatusChange?.({ connected: false, enabled: false });
      }
    },
    disconnect() {
      clearTimeout(retryTimer);
      isEnabled = false;
      ws?.close();
    }
  };
}
