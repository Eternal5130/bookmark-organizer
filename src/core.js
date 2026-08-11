export const PATH_SEPARATOR = " > ";

export function parsePath(value) {
  return String(value ?? "")
    .split(">")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function formatPath(parts) {
  return parts.join(PATH_SEPARATOR);
}

function pathKey(parts) {
  return JSON.stringify(parts);
}

export function countDescendants(node) {
  const result = { bookmarks: 0, folders: 0 };
  for (const child of node.children ?? []) {
    if (child.url) {
      result.bookmarks += 1;
    } else {
      result.folders += 1;
      const nested = countDescendants(child);
      result.bookmarks += nested.bookmarks;
      result.folders += nested.folders;
    }
  }
  return result;
}

export function buildFolderIndex(tree) {
  const root = tree[0];
  const folders = [];
  const byPath = new Map();
  const recordById = new Map();

  // 自底向上累加计数，避免为每个目录重新遍历一遍子树。
  function visit(node, parentParts) {
    if (node.url) {
      return { bookmarks: 1, folders: 0 };
    }

    const parts = node === root ? [] : [...parentParts, node.title];
    const counts = { bookmarks: 0, folders: 0 };
    if (node !== root) {
      const record = { node, parts, path: formatPath(parts), counts };
      folders.push(record);
      byPath.set(pathKey(parts), record);
      recordById.set(node.id, record);
    }

    for (const child of node.children ?? []) {
      const nested = visit(child, parts);
      counts.bookmarks += nested.bookmarks;
      counts.folders += nested.folders;
    }
    return { bookmarks: counts.bookmarks, folders: counts.folders + 1 };
  }

  visit(root, []);
  return { root, folders, byPath, recordById };
}

export function findFolder(index, parts) {
  return index.byPath.get(pathKey(parts));
}

export function flattenBookmarks(tree) {
  const root = tree[0];
  const bookmarks = [];

  function visit(node, folderParts, folderIds) {
    if (node.url) {
      bookmarks.push({
        node,
        folderParts,
        folderIds,
        folderPath: formatPath(folderParts)
      });
      return;
    }

    const nextParts = node === root ? folderParts : [...folderParts, node.title];
    const nextIds = node === root ? folderIds : [...folderIds, node.id];
    for (const child of node.children ?? []) {
      visit(child, nextParts, nextIds);
    }
  }

  visit(root, [], []);
  return bookmarks;
}

// 只忽略几乎不可能改变页面内容的差异：协议、开头的 www.、末尾斜杠和 # 锚点。
// 查询参数一律保留，避免把不同页面误判成同一条。
export function normalizeUrl(value) {
  const raw = String(value ?? "").trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return raw;
  }
  const host = parsed.host.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${host}${path}${parsed.search}`;
}

export function findDuplicateBookmarks(tree) {
  const groups = new Map();
  for (const record of flattenBookmarks(tree)) {
    const key = normalizeUrl(record.node.url);
    if (!key) {
      continue;
    }
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(record);
    } else {
      groups.set(key, [record]);
    }
  }

  const duplicates = [];
  for (const [key, records] of groups) {
    if (records.length < 2) {
      continue;
    }
    // 保留最早添加的那条，其余算多余副本。
    const sorted = [...records].sort((left, right) => (left.node.dateAdded ?? 0) - (right.node.dateAdded ?? 0));
    duplicates.push({ key, keeper: sorted[0], extras: sorted.slice(1) });
  }
  return duplicates.sort((left, right) => right.extras.length - left.extras.length || left.key.localeCompare(right.key));
}

// 事务按从新到旧排列。撤销只允许从栈顶开始：更新的事务必须先撤销干净，
// 中间出现 in_progress / undo_failed / rollback_failed 这类不确定状态时一律停手。
const REVERSED_STATUSES = new Set(["undone", "rolled_back"]);

export function findUndoTarget(transactions) {
  for (const transaction of transactions ?? []) {
    if (transaction.status === "complete") {
      return transaction;
    }
    if (!REVERSED_STATUSES.has(transaction.status)) {
      return null;
    }
  }
  return null;
}

export function orderOperationsForRollback(operations) {
  return operations
    .filter((operation) => operation.moved && !operation.rolledBack)
    .sort((left, right) => {
      const parentOrder = String(left.oldParentId).localeCompare(String(right.oldParentId));
      return parentOrder || (left.oldIndex ?? Number.MAX_SAFE_INTEGER) - (right.oldIndex ?? Number.MAX_SAFE_INTEGER);
    });
}

export function planBookmarkMoves(tree, bookmarkIds, targetPath) {
  const index = buildFolderIndex(tree);
  const requestedIds = new Set(bookmarkIds);
  const records = flattenBookmarks(tree);
  const recordById = new Map(records.map((record) => [record.node.id, record]));
  const targetParts = parsePath(targetPath);
  const target = findFolder(index, targetParts);
  const errors = [];

  if (!target) {
    errors.push("找不到目标目录");
  }
  const missingIds = [...requestedIds].filter((bookmarkId) => !recordById.has(bookmarkId));
  if (missingIds.length) {
    errors.push(`${missingIds.length} 条已选书签不再存在`);
  }

  const operations = [];
  let skippedSameFolder = 0;
  if (target) {
    for (const record of records) {
      if (!requestedIds.has(record.node.id)) {
        continue;
      }
      if (record.node.parentId === target.node.id) {
        skippedSameFolder += 1;
        continue;
      }
      operations.push({
        sourceId: record.node.id,
        sourcePath: `${record.folderPath}${PATH_SEPARATOR}${record.node.title}`,
        targetPath: target.path,
        targetParentId: target.node.id,
        oldTitle: record.node.title,
        oldParentId: record.node.parentId,
        oldIndex: record.node.index,
        moved: false,
        renamed: false,
        rolledBack: false
      });
    }
  }

  return {
    valid: requestedIds.size > 0 && errors.length === 0 && operations.length > 0,
    index,
    errors,
    operations,
    target,
    missingIds,
    totals: {
      selected: requestedIds.size,
      bookmarks: operations.length,
      skippedSameFolder
    }
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function timestampSeconds(value) {
  return value ? Math.floor(value / 1000) : Math.floor(Date.now() / 1000);
}

export function treeToNetscapeHtml(tree) {
  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- Generated by Local Edge Bookmark Organizer -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>"
  ];

  function appendNode(node, indent) {
    const pad = "    ".repeat(indent);
    if (node.url) {
      lines.push(
        `${pad}<DT><A HREF="${escapeHtml(node.url)}" ADD_DATE="${timestampSeconds(node.dateAdded)}">${escapeHtml(node.title)}</A>`
      );
      return;
    }

    lines.push(
      `${pad}<DT><H3 ADD_DATE="${timestampSeconds(node.dateAdded)}" LAST_MODIFIED="${timestampSeconds(node.dateGroupModified)}">${escapeHtml(node.title)}</H3>`
    );
    lines.push(`${pad}<DL><p>`);
    for (const child of node.children ?? []) {
      appendNode(child, indent + 1);
    }
    lines.push(`${pad}</DL><p>`);
  }

  for (const child of tree[0]?.children ?? []) {
    appendNode(child, 1);
  }
  lines.push("</DL><p>");
  return lines.join("\n");
}
