import {
  buildFolderIndex,
  countDescendants,
  flattenBookmarks,
  orderOperationsForRollback,
  planBookmarkMoves,
  treeToNetscapeHtml
} from "./src/core.js";

const elements = {
  syncStatus: document.querySelector("#sync-status"),
  bookmarkCount: document.querySelector("#bookmark-count"),
  folderCount: document.querySelector("#folder-count"),
  selectedCount: document.querySelector("#selected-count"),
  plannedCount: document.querySelector("#planned-count"),
  batchSummary: document.querySelector("#batch-summary"),
  targetSummary: document.querySelector("#target-summary"),
  moveSelectionSummary: document.querySelector("#move-selection-summary"),
  moveTargetSummary: document.querySelector("#move-target-summary"),
  sourceSearch: document.querySelector("#source-search"),
  sourceTree: document.querySelector("#source-tree"),
  targetSearch: document.querySelector("#target-search"),
  targetTree: document.querySelector("#target-tree"),
  recentTargets: document.querySelector("#recent-targets"),
  selectFilteredButton: document.querySelector("#select-filtered-button"),
  clearSelectionButton: document.querySelector("#clear-selection-button"),
  expandSourceButton: document.querySelector("#expand-source-button"),
  collapseSourceButton: document.querySelector("#collapse-source-button"),
  expandTargetButton: document.querySelector("#expand-target-button"),
  collapseTargetButton: document.querySelector("#collapse-target-button"),
  newFolderToggle: document.querySelector("#new-folder-toggle"),
  newFolderForm: document.querySelector("#new-folder-form"),
  newFolderName: document.querySelector("#new-folder-name"),
  cancelNewFolder: document.querySelector("#cancel-new-folder"),
  previewButton: document.querySelector("#preview-button"),
  executeButton: document.querySelector("#execute-button"),
  validationMessage: document.querySelector("#validation-message"),
  historyView: document.querySelector("#history-view"),
  historySummary: document.querySelector("#history-summary"),
  clearHistoryButton: document.querySelector("#clear-history-button"),
  refreshButton: document.querySelector("#refresh-button"),
  backupButton: document.querySelector("#backup-button"),
  undoButton: document.querySelector("#undo-button"),
  confirmDialog: document.querySelector("#confirm-dialog"),
  confirmSummary: document.querySelector("#confirm-summary"),
  confirmExecuteButton: document.querySelector("#confirm-execute-button"),
  toast: document.querySelector("#toast")
};

const HISTORY_LIMIT = 30;

const state = {
  tree: null,
  index: null,
  bookmarks: [],
  bookmarkById: new Map(),
  folderBookmarkIds: new Map(),
  selectedIds: new Set(),
  selectedTargetId: null,
  recentTargetIds: [],
  expandedSourceIds: new Set(),
  expandedTargetIds: new Set(),
  initializedExpansion: false,
  plan: null,
  history: [],
  transaction: null,
  busy: false,
  toastTimer: null
};

function showToast(message, type = "normal") {
  clearTimeout(state.toastTimer);
  elements.toast.textContent = message;
  elements.toast.className = `toast visible${type === "error" ? " error" : ""}`;
  state.toastTimer = setTimeout(() => {
    elements.toast.className = "toast";
  }, 4200);
}

function folderRecord(folderId) {
  return state.index?.folders.find((folder) => folder.node.id === folderId) ?? null;
}

function selectedTarget() {
  return folderRecord(state.selectedTargetId);
}

function setBusy(busy, statusText) {
  state.busy = busy;
  for (const control of [
    elements.refreshButton,
    elements.backupButton,
    elements.sourceSearch,
    elements.targetSearch,
    elements.selectFilteredButton,
    elements.clearSelectionButton,
    elements.expandSourceButton,
    elements.collapseSourceButton,
    elements.expandTargetButton,
    elements.collapseTargetButton,
    elements.newFolderToggle,
    elements.newFolderName,
    elements.cancelNewFolder,
    elements.previewButton,
    elements.confirmExecuteButton
  ]) {
    control.disabled = busy;
  }
  elements.executeButton.disabled = busy || !state.plan?.valid;
  elements.newFolderToggle.disabled = busy || !state.selectedTargetId;
  for (const input of document.querySelectorAll(".tree-workspace input")) {
    input.disabled = busy;
  }
  updateUndoButton();
  updateSummaries();
  renderHistory();
  if (!busy && state.tree) {
    renderSourceTree();
    renderTargetTree();
  }
  if (statusText) {
    elements.syncStatus.textContent = statusText;
  }
}

function updateUndoButton() {
  elements.undoButton.disabled = state.busy || state.transaction?.status !== "complete";
}

function updateSummaries() {
  if (state.tree) {
    const counts = countDescendants(state.tree[0]);
    elements.bookmarkCount.textContent = counts.bookmarks.toLocaleString("zh-CN");
    elements.folderCount.textContent = counts.folders.toLocaleString("zh-CN");
  }
  const searchCount = getSearchMatchedBookmarks().length;
  const target = selectedTarget();
  elements.selectedCount.textContent = state.selectedIds.size.toLocaleString("zh-CN");
  elements.plannedCount.textContent = state.plan ? state.plan.totals.bookmarks.toLocaleString("zh-CN") : "-";
  elements.batchSummary.textContent = `${state.selectedIds.size} 条已选择 · 当前搜索 ${searchCount} 条`;
  elements.targetSummary.textContent = target?.path ?? "尚未选择目标目录";
  elements.targetSummary.title = target?.path ?? "";
  elements.moveSelectionSummary.textContent = `已选择 ${state.selectedIds.size} 条`;
  elements.moveTargetSummary.textContent = target?.path ?? "尚未选择目标目录";
  elements.moveTargetSummary.title = target?.path ?? "";
  elements.selectFilteredButton.disabled = state.busy || searchCount === 0;
  elements.clearSelectionButton.disabled = state.busy || state.selectedIds.size === 0;
  elements.newFolderToggle.disabled = state.busy || !target;
}

function invalidatePlan() {
  state.plan = null;
  elements.validationMessage.textContent = "尚未预览";
  elements.validationMessage.className = "validation-message";
  elements.executeButton.disabled = true;
  updateSummaries();
}

function buildFolderBookmarkMap() {
  state.folderBookmarkIds = new Map();
  function collect(node) {
    if (node.url) {
      return [node.id];
    }
    const ids = (node.children ?? []).flatMap(collect);
    state.folderBookmarkIds.set(node.id, ids);
    return ids;
  }
  collect(state.tree[0]);
}

function bookmarkMatches(record, query) {
  if (!query) {
    return true;
  }
  return `${record.node.title} ${record.node.url} ${record.folderPath}`
    .toLocaleLowerCase("zh-CN")
    .includes(query);
}

function getSearchMatchedBookmarks() {
  const query = elements.sourceSearch.value.trim().toLocaleLowerCase("zh-CN");
  return state.bookmarks.filter((record) => bookmarkMatches(record, query));
}

function sourceFolderMatches(node, query) {
  if (!query) {
    return true;
  }
  const record = folderRecord(node.id);
  if (record?.path.toLocaleLowerCase("zh-CN").includes(query)) {
    return true;
  }
  return (node.children ?? []).some((child) => {
    if (child.url) {
      const bookmark = state.bookmarkById.get(child.id);
      return bookmark ? bookmarkMatches(bookmark, query) : false;
    }
    return sourceFolderMatches(child, query);
  });
}

function updateFolderSelection(folderId) {
  const bookmarkIds = state.folderBookmarkIds.get(folderId) ?? [];
  const allSelected = bookmarkIds.length > 0 && bookmarkIds.every((bookmarkId) => state.selectedIds.has(bookmarkId));
  for (const bookmarkId of bookmarkIds) {
    if (allSelected) {
      state.selectedIds.delete(bookmarkId);
    } else {
      state.selectedIds.add(bookmarkId);
    }
  }
  invalidatePlan();
  renderSourceTree();
}

function createSourceBookmarkRow(node) {
  const record = state.bookmarkById.get(node.id);
  const row = document.createElement("label");
  row.className = "tree-row bookmark-row";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = state.selectedIds.has(node.id);
  checkbox.disabled = state.busy;
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) {
      state.selectedIds.add(node.id);
    } else {
      state.selectedIds.delete(node.id);
    }
    invalidatePlan();
    renderSourceTree();
  });
  const title = document.createElement("span");
  title.className = "tree-title";
  title.textContent = node.title || node.url;
  title.title = `${node.title || node.url}\n${record?.folderPath ?? ""}\n${node.url}`;
  const host = document.createElement("span");
  host.className = "tree-meta";
  try {
    host.textContent = new URL(node.url).host;
  } catch {
    host.textContent = node.url;
  }
  row.append(checkbox, title, host);
  return row;
}

function createSourceFolder(node, query, forceVisible = false) {
  const ownMatch = !query || (folderRecord(node.id)?.path ?? node.title).toLocaleLowerCase("zh-CN").includes(query);
  const showAllChildren = forceVisible || ownMatch;
  const childElements = [];
  for (const child of node.children ?? []) {
    if (child.url) {
      const record = state.bookmarkById.get(child.id);
      if (showAllChildren || (record && bookmarkMatches(record, query))) {
        childElements.push(createSourceBookmarkRow(child));
      }
    } else if (showAllChildren || sourceFolderMatches(child, query)) {
      const element = createSourceFolder(child, query, showAllChildren);
      if (element) {
        childElements.push(element);
      }
    }
  }
  if (query && !ownMatch && childElements.length === 0) {
    return null;
  }

  const details = document.createElement("details");
  details.className = "tree-folder-node";
  details.open = Boolean(query) || state.expandedSourceIds.has(node.id);
  details.addEventListener("toggle", () => {
    if (details.open) {
      state.expandedSourceIds.add(node.id);
    } else {
      state.expandedSourceIds.delete(node.id);
    }
  });
  const summary = document.createElement("summary");
  summary.className = "tree-row folder-row";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.disabled = state.busy || (state.folderBookmarkIds.get(node.id)?.length ?? 0) === 0;
  const bookmarkIds = state.folderBookmarkIds.get(node.id) ?? [];
  const selectedCount = bookmarkIds.filter((bookmarkId) => state.selectedIds.has(bookmarkId)).length;
  checkbox.checked = bookmarkIds.length > 0 && selectedCount === bookmarkIds.length;
  checkbox.indeterminate = selectedCount > 0 && selectedCount < bookmarkIds.length;
  checkbox.addEventListener("click", (event) => event.stopPropagation());
  checkbox.addEventListener("change", () => updateFolderSelection(node.id));
  const title = document.createElement("span");
  title.className = "tree-title";
  title.textContent = node.title;
  title.title = folderRecord(node.id)?.path ?? node.title;
  const count = document.createElement("span");
  count.className = "tree-meta";
  count.textContent = selectedCount ? `${selectedCount}/${bookmarkIds.length}` : `${bookmarkIds.length}`;
  summary.append(checkbox, title, count);
  details.append(summary);
  const branch = document.createElement("div");
  branch.className = "tree-children";
  branch.append(...childElements);
  details.append(branch);
  return details;
}

function renderSourceTree() {
  if (!state.tree) {
    return;
  }
  const query = elements.sourceSearch.value.trim().toLocaleLowerCase("zh-CN");
  const fragment = document.createDocumentFragment();
  for (const node of state.tree[0].children ?? []) {
    if (!node.url && sourceFolderMatches(node, query)) {
      const element = createSourceFolder(node, query);
      if (element) {
        fragment.append(element);
      }
    }
  }
  if (!fragment.childNodes.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "没有匹配的书签";
    fragment.append(empty);
  }
  elements.sourceTree.replaceChildren(fragment);
  updateSummaries();
}

function targetFolderMatches(node, query) {
  if (!query) {
    return true;
  }
  const record = folderRecord(node.id);
  return Boolean(record?.path.toLocaleLowerCase("zh-CN").includes(query)) ||
    (node.children ?? []).some((child) => !child.url && targetFolderMatches(child, query));
}

function createTargetRow(node) {
  const record = folderRecord(node.id);
  const row = document.createElement("span");
  row.className = `tree-row target-row${node.id === state.selectedTargetId ? " selected" : ""}`;
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "target-folder";
  radio.checked = node.id === state.selectedTargetId;
  radio.disabled = state.busy;
  radio.addEventListener("click", (event) => event.stopPropagation());
  radio.addEventListener("change", () => selectTarget(node.id));
  const title = document.createElement("span");
  title.className = "tree-title";
  title.textContent = node.title;
  title.title = record?.path ?? node.title;
  const count = document.createElement("span");
  count.className = "tree-meta";
  count.textContent = `${record?.counts.bookmarks ?? 0}`;
  row.append(radio, title, count);
  return row;
}

function createTargetFolder(node, query, forceVisible = false) {
  const record = folderRecord(node.id);
  const ownMatch = !query || record?.path.toLocaleLowerCase("zh-CN").includes(query);
  const showAllChildren = forceVisible || ownMatch;
  const childFolders = (node.children ?? []).filter((child) => !child.url);
  const childElements = [];
  for (const child of childFolders) {
    if (showAllChildren || targetFolderMatches(child, query)) {
      const element = createTargetFolder(child, query, showAllChildren);
      if (element) {
        childElements.push(element);
      }
    }
  }
  if (query && !ownMatch && childElements.length === 0) {
    return null;
  }
  if (childFolders.length === 0) {
    const leaf = document.createElement("label");
    leaf.className = `target-leaf${node.id === state.selectedTargetId ? " selected" : ""}`;
    const row = createTargetRow(node);
    leaf.append(...row.childNodes);
    return leaf;
  }

  const details = document.createElement("details");
  details.className = "tree-folder-node";
  details.open = Boolean(query) || state.expandedTargetIds.has(node.id);
  details.addEventListener("toggle", () => {
    if (details.open) {
      state.expandedTargetIds.add(node.id);
    } else {
      state.expandedTargetIds.delete(node.id);
    }
  });
  const summary = document.createElement("summary");
  summary.className = "folder-row";
  summary.append(createTargetRow(node));
  details.append(summary);
  const branch = document.createElement("div");
  branch.className = "tree-children";
  branch.append(...childElements);
  details.append(branch);
  return details;
}

function renderTargetTree() {
  if (!state.tree) {
    return;
  }
  const query = elements.targetSearch.value.trim().toLocaleLowerCase("zh-CN");
  const fragment = document.createDocumentFragment();
  for (const node of state.tree[0].children ?? []) {
    if (!node.url && targetFolderMatches(node, query)) {
      const element = createTargetFolder(node, query);
      if (element) {
        fragment.append(element);
      }
    }
  }
  if (!fragment.childNodes.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "没有匹配的目录";
    fragment.append(empty);
  }
  elements.targetTree.replaceChildren(fragment);
  renderRecentTargets();
  updateSummaries();
}

function renderRecentTargets() {
  const records = state.recentTargetIds.map(folderRecord).filter(Boolean);
  elements.recentTargets.hidden = records.length === 0;
  const fragment = document.createDocumentFragment();
  for (const record of records) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `recent-target secondary${record.node.id === state.selectedTargetId ? " selected" : ""}`;
    button.textContent = record.node.title;
    button.title = record.path;
    button.disabled = state.busy;
    button.addEventListener("click", () => selectTarget(record.node.id));
    fragment.append(button);
  }
  elements.recentTargets.replaceChildren(fragment);
}

function selectTarget(folderId) {
  if (!folderRecord(folderId)) {
    return;
  }
  state.selectedTargetId = folderId;
  invalidatePlan();
  renderTargetTree();
}

const historyLabels = {
  complete: "移动完成",
  rolled_back: "失败后已回滚",
  rollback_failed: "回滚不完整",
  undone: "已撤销",
  undo_failed: "撤销不完整"
};

function renderHistory() {
  elements.historySummary.textContent = state.history.length
    ? `共 ${state.history.length} 条记录 · 最多保留 ${HISTORY_LIMIT} 条`
    : "批量移动、回滚和撤销完成后会在此留下记录";
  elements.clearHistoryButton.disabled = state.busy || state.history.length === 0;
  if (!state.history.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "暂无执行记录";
    elements.historyView.replaceChildren(empty);
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const entry of state.history) {
    const row = document.createElement("div");
    row.className = "history-row";
    const time = document.createElement("div");
    time.className = "history-time";
    time.textContent = new Date(entry.time).toLocaleString("zh-CN", { hour12: false });
    const status = document.createElement("div");
    status.className = "history-status";
    status.textContent = historyLabels[entry.status] ?? entry.status;
    const detail = document.createElement("div");
    detail.className = "history-detail";
    detail.textContent = `${entry.bookmarks} 条书签${entry.detail ? `；${entry.detail}` : ""}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary history-delete";
    remove.textContent = "删除";
    remove.disabled = state.busy;
    remove.setAttribute("aria-label", `删除 ${time.textContent} 的执行记录`);
    remove.addEventListener("click", () => deleteHistoryEntry(entry));
    row.append(time, status, detail, remove);
    fragment.append(row);
  }
  elements.historyView.replaceChildren(fragment);
}

async function saveHistory() {
  await chrome.storage.local.set({ history: state.history });
  renderHistory();
}

async function replaceHistory(nextHistory, successMessage) {
  const previous = state.history;
  state.history = nextHistory;
  try {
    await saveHistory();
    showToast(successMessage);
  } catch (error) {
    state.history = previous;
    renderHistory();
    showToast(`清理失败：${error.message}`, "error");
  }
}

async function deleteHistoryEntry(entry) {
  if (state.busy) {
    return;
  }
  await replaceHistory(
    state.history.filter((item) => item !== entry),
    "已删除 1 条执行记录"
  );
}

async function clearHistory() {
  if (state.busy || !state.history.length) {
    return;
  }
  if (!window.confirm(`清空全部 ${state.history.length} 条执行记录？记录仅供追溯，清空不影响“撤销上次操作”。`)) {
    return;
  }
  await replaceHistory([], "已清空执行记录");
}

async function refreshBookmarks({ invalidate = true, targetId = state.selectedTargetId } = {}) {
  state.tree = await chrome.bookmarks.getTree();
  state.index = buildFolderIndex(state.tree);
  state.bookmarks = flattenBookmarks(state.tree);
  state.bookmarkById = new Map(state.bookmarks.map((record) => [record.node.id, record]));
  buildFolderBookmarkMap();
  const liveBookmarkIds = new Set(state.bookmarkById.keys());
  state.selectedIds = new Set([...state.selectedIds].filter((bookmarkId) => liveBookmarkIds.has(bookmarkId)));
  state.selectedTargetId = folderRecord(targetId) ? targetId : null;
  state.recentTargetIds = state.recentTargetIds.filter((folderId) => folderRecord(folderId)).slice(0, 8);
  if (!state.initializedExpansion) {
    for (const node of state.tree[0].children ?? []) {
      if (!node.url) {
        state.expandedSourceIds.add(node.id);
        state.expandedTargetIds.add(node.id);
      }
    }
    state.initializedExpansion = true;
  }
  if (invalidate) {
    invalidatePlan();
  }
  renderSourceTree();
  renderTargetTree();
  updateSummaries();
  const now = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  elements.syncStatus.textContent = `已读取 Edge 当前收藏夹 · ${now}`;
}

async function previewMoves() {
  try {
    setBusy(true, "正在重新读取并校验书签");
    await refreshBookmarks({ invalidate: false });
    const target = selectedTarget();
    state.plan = planBookmarkMoves(state.tree, state.selectedIds, target?.path ?? "");
    if (state.plan.valid) {
      const skipped = state.plan.totals.skippedSameFolder;
      elements.validationMessage.textContent = `将移动 ${state.plan.totals.bookmarks} 条${skipped ? `，跳过同目录 ${skipped} 条` : ""}`;
      elements.validationMessage.className = "validation-message ready";
    } else if (state.plan.errors.length) {
      elements.validationMessage.textContent = state.plan.errors.join("；");
      elements.validationMessage.className = "validation-message error";
    } else if (!state.selectedIds.size) {
      elements.validationMessage.textContent = "请先选择书签";
      elements.validationMessage.className = "validation-message error";
    } else {
      elements.validationMessage.textContent = "所选书签已经全部位于目标目录";
      elements.validationMessage.className = "validation-message error";
    }
    updateSummaries();
  } catch (error) {
    showToast(`预览失败：${error.message}`, "error");
  } finally {
    setBusy(false);
  }
}

function backupFilename() {
  const value = new Date().toISOString().replaceAll(":", "-").replace("T", "_").slice(0, 19);
  return `edge-bookmarks-backup_${value}.html`;
}

async function downloadBackup(tree) {
  const html = treeToNetscapeHtml(tree);
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    return await chrome.downloads.download({
      url,
      filename: backupFilename(),
      conflictAction: "uniquify",
      saveAs: false
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

async function persistTransaction(transaction) {
  state.transaction = transaction;
  await chrome.storage.local.set({ lastTransaction: transaction });
  updateUndoButton();
}

async function appendHistory(transaction, detail = "") {
  const entry = {
    id: `${transaction.id}-${transaction.status}-${Date.now()}`,
    time: Date.now(),
    status: transaction.status,
    bookmarks: transaction.totals?.bookmarks ?? transaction.operations.filter((operation) => operation.moved).length,
    detail
  };
  state.history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
  await saveHistory();
}

async function rollbackTransaction(transaction) {
  const errors = [];
  for (const operation of orderOperationsForRollback(transaction.operations)) {
    try {
      await chrome.bookmarks.move(operation.sourceId, {
        parentId: operation.oldParentId,
        index: operation.oldIndex
      });
      operation.rolledBack = true;
      await persistTransaction(transaction);
    } catch (error) {
      errors.push(`${operation.sourcePath}: ${error.message}`);
    }
  }
  return errors;
}

async function rememberTarget(folderId) {
  state.recentTargetIds = [folderId, ...state.recentTargetIds.filter((id) => id !== folderId)].slice(0, 8);
  await chrome.storage.local.set({ batchRecentTargetIds: state.recentTargetIds });
}

async function executeMoves() {
  setBusy(true, "正在执行前校验");
  let transaction;
  let completed = false;
  try {
    const currentTree = await chrome.bookmarks.getTree();
    const currentIndex = buildFolderIndex(currentTree);
    const target = currentIndex.folders.find((folder) => folder.node.id === state.selectedTargetId);
    const currentPlan = planBookmarkMoves(currentTree, state.selectedIds, target?.path ?? "");
    if (!currentPlan.valid) {
      throw new Error(currentPlan.errors.join("；") || "书签结构已变化，请重新预览");
    }
    transaction = {
      id: crypto.randomUUID ? crypto.randomUUID() : `transaction-${Date.now()}`,
      kind: "batch-move",
      status: "in_progress",
      startedAt: Date.now(),
      totals: currentPlan.totals,
      operations: []
    };
    await persistTransaction(transaction);
    for (let index = 0; index < currentPlan.operations.length; index += 1) {
      const operation = { ...currentPlan.operations[index] };
      elements.syncStatus.textContent = `正在移动 ${index + 1} / ${currentPlan.operations.length}`;
      transaction.operations.push(operation);
      await persistTransaction(transaction);
      await chrome.bookmarks.move(operation.sourceId, { parentId: operation.targetParentId });
      operation.moved = true;
      await persistTransaction(transaction);
    }
    transaction.status = "complete";
    transaction.finishedAt = Date.now();
    await persistTransaction(transaction);
    await rememberTarget(state.selectedTargetId);
    await appendHistory(transaction);
    completed = true;
    showToast(`批量移动完成：${transaction.totals.bookmarks} 条书签`);
  } catch (error) {
    if (transaction) {
      transaction.error = error.message;
      const rollbackErrors = await rollbackTransaction(transaction);
      transaction.status = rollbackErrors.length ? "rollback_failed" : "rolled_back";
      transaction.rollbackErrors = rollbackErrors;
      transaction.finishedAt = Date.now();
      await persistTransaction(transaction);
      await appendHistory(transaction, error.message);
      showToast(rollbackErrors.length ? "执行失败，部分内容未能自动回滚" : "执行失败，已自动回滚", "error");
    } else {
      showToast(`执行失败：${error.message}`, "error");
    }
  } finally {
    if (completed) {
      state.selectedIds.clear();
    }
    try {
      await refreshBookmarks();
    } finally {
      setBusy(false);
    }
  }
}

async function undoLastTransaction() {
  if (state.transaction?.status !== "complete") {
    return;
  }
  if (!window.confirm("撤销上次批量移动？")) {
    return;
  }
  setBusy(true, "正在撤销上次批量移动");
  try {
    const transaction = state.transaction;
    const errors = await rollbackTransaction(transaction);
    transaction.status = errors.length ? "undo_failed" : "undone";
    transaction.rollbackErrors = errors;
    transaction.undoneAt = Date.now();
    await persistTransaction(transaction);
    await appendHistory(transaction);
    showToast(errors.length ? "撤销不完整，请查看执行记录" : "上次批量移动已撤销", errors.length ? "error" : "normal");
  } catch (error) {
    showToast(`撤销失败：${error.message}`, "error");
  } finally {
    try {
      await refreshBookmarks();
    } finally {
      setBusy(false);
    }
  }
}

async function createSubfolder(event) {
  event.preventDefault();
  const name = elements.newFolderName.value.trim();
  const parent = selectedTarget();
  if (!name || !parent || state.busy) {
    return;
  }
  setBusy(true, "正在创建目标目录");
  try {
    const children = await chrome.bookmarks.getChildren(parent.node.id);
    let target = children.find((child) => !child.url && child.title === name);
    if (!target) {
      target = await chrome.bookmarks.create({ parentId: parent.node.id, title: name });
      showToast(`已创建目录：${name}`);
    } else {
      showToast(`目录已存在：${name}`);
    }
    elements.newFolderForm.hidden = true;
    elements.newFolderName.value = "";
    await refreshBookmarks({ targetId: target.id });
  } catch (error) {
    showToast(`创建失败：${error.message}`, "error");
  } finally {
    setBusy(false);
  }
}

function openConfirmDialog() {
  if (!state.plan?.valid) {
    return;
  }
  const line = document.createElement("p");
  const strong = document.createElement("strong");
  strong.textContent = `${state.plan.totals.bookmarks} 条书签`;
  line.append("即将移动 ", strong, ` 到“${state.plan.target.path}”。`);
  const rollback = document.createElement("p");
  rollback.textContent = "任何一步失败都会尝试回滚；完成后可撤销整次操作。";
  elements.confirmSummary.replaceChildren(line, rollback);
  elements.confirmDialog.showModal();
}

function allFolderIds() {
  return state.index?.folders.map((folder) => folder.node.id) ?? [];
}

function bindTabs() {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => {
      for (const item of document.querySelectorAll(".tab")) {
        const active = item === tab;
        item.classList.toggle("active", active);
        item.setAttribute("aria-selected", String(active));
      }
      for (const panel of document.querySelectorAll(".tab-panel")) {
        panel.classList.toggle("active", panel.id === `${tab.dataset.tab}-panel`);
      }
    });
  }
}

function bindEvents() {
  bindTabs();
  elements.sourceSearch.addEventListener("input", renderSourceTree);
  elements.targetSearch.addEventListener("input", renderTargetTree);
  elements.selectFilteredButton.addEventListener("click", () => {
    for (const record of getSearchMatchedBookmarks()) {
      state.selectedIds.add(record.node.id);
    }
    invalidatePlan();
    renderSourceTree();
  });
  elements.clearSelectionButton.addEventListener("click", () => {
    state.selectedIds.clear();
    invalidatePlan();
    renderSourceTree();
  });
  elements.expandSourceButton.addEventListener("click", () => {
    state.expandedSourceIds = new Set(allFolderIds());
    renderSourceTree();
  });
  elements.collapseSourceButton.addEventListener("click", () => {
    state.expandedSourceIds.clear();
    renderSourceTree();
  });
  elements.expandTargetButton.addEventListener("click", () => {
    state.expandedTargetIds = new Set(allFolderIds());
    renderTargetTree();
  });
  elements.collapseTargetButton.addEventListener("click", () => {
    state.expandedTargetIds.clear();
    renderTargetTree();
  });
  elements.newFolderToggle.addEventListener("click", () => {
    elements.newFolderForm.hidden = false;
    elements.newFolderName.focus();
  });
  elements.cancelNewFolder.addEventListener("click", () => {
    elements.newFolderForm.hidden = true;
    elements.newFolderName.value = "";
  });
  elements.newFolderForm.addEventListener("submit", createSubfolder);
  elements.previewButton.addEventListener("click", previewMoves);
  elements.executeButton.addEventListener("click", openConfirmDialog);
  elements.confirmDialog.addEventListener("close", () => {
    if (elements.confirmDialog.returnValue === "confirm") {
      executeMoves();
    }
  });
  elements.refreshButton.addEventListener("click", async () => {
    setBusy(true, "正在刷新书签");
    try {
      await refreshBookmarks();
      showToast("已刷新当前书签");
    } catch (error) {
      showToast(`刷新失败：${error.message}`, "error");
    } finally {
      setBusy(false);
    }
  });
  elements.backupButton.addEventListener("click", async () => {
    setBusy(true, "正在生成 HTML 备份");
    try {
      await downloadBackup(await chrome.bookmarks.getTree());
      showToast("HTML 备份已开始下载");
    } catch (error) {
      showToast(`备份失败：${error.message}`, "error");
    } finally {
      setBusy(false);
    }
  });
  elements.undoButton.addEventListener("click", undoLastTransaction);
  elements.clearHistoryButton.addEventListener("click", clearHistory);
}

async function init() {
  bindEvents();
  try {
    const stored = await chrome.storage.local.get(["history", "lastTransaction", "batchRecentTargetIds"]);
    state.history = Array.isArray(stored.history) ? stored.history : [];
    state.transaction = stored.lastTransaction ?? null;
    state.recentTargetIds = Array.isArray(stored.batchRecentTargetIds) ? stored.batchRecentTargetIds : [];
    renderHistory();
    updateUndoButton();
    await refreshBookmarks();
  } catch (error) {
    elements.syncStatus.textContent = "无法读取 Edge 收藏夹";
    showToast(`初始化失败：${error.message}`, "error");
  }
}

init();
