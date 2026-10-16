import {
  buildFolderIndex,
  countDescendants,
  findCoveredFolders,
  findDuplicateBookmarks,
  findFolder,
  findUndoTarget,
  flattenBookmarks,
  orderOperationsForRollback,
  parsePath,
  planBookmarkMoves,
  planGroupedMoves,
  selectScopeRecords,
  treeToNetscapeHtml
} from "./src/core.js";
import {
  DEFAULT_BATCH_SIZE,
  MAX_INSTRUCTIONS_LENGTH,
  batchBookmarks,
  buildClassifyPrompt,
  buildTaxonomyPrompt,
  estimateTokens,
  groupAssignmentsByTarget,
  parseClassifyResponse,
  parseTaxonomyResponse
} from "./src/ai.js";
import {
  PROVIDER_PRESETS,
  buildModelsRequest,
  buildRequest,
  completeBaseUrl,
  extractError,
  extractModels,
  extractText,
  findPreset,
  isRetryableStatus,
  originOf
} from "./src/providers.js";
import { initBridgeClient } from "./src/bridge-client.js";

const elements = {
  bridgeStatus: document.querySelector("#bridge-status"),
  bridgeLabel: document.querySelector("#bridge-status .bridge-label"),
  bridgeToggle: document.querySelector("#bridge-enable-toggle"),
  syncStatus: document.querySelector("#sync-status"),
  rowLines: document.querySelector("#row-lines"),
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
  notices: document.querySelector("#notices"),
  duplicateView: document.querySelector("#duplicate-view"),
  duplicateSummary: document.querySelector("#duplicate-summary"),
  refreshButton: document.querySelector("#refresh-button"),
  backupButton: document.querySelector("#backup-button"),
  undoButton: document.querySelector("#undo-button"),
  confirmDialog: document.querySelector("#confirm-dialog"),
  confirmSummary: document.querySelector("#confirm-summary"),
  confirmExecuteButton: document.querySelector("#confirm-execute-button"),
  toast: document.querySelector("#toast"),
  aiSummary: document.querySelector("#ai-summary"),
  aiSettingsButton: document.querySelector("#ai-settings-button"),
  aiRestartButton: document.querySelector("#ai-restart-button"),
  aiConfig: document.querySelector("#ai-config"),
  aiProvider: document.querySelector("#ai-provider"),
  aiBaseUrl: document.querySelector("#ai-base-url"),
  aiApiKey: document.querySelector("#ai-api-key"),
  aiModel: document.querySelector("#ai-model"),
  aiModelSelect: document.querySelector("#ai-model-select"),
  aiFetchModels: document.querySelector("#ai-fetch-models"),
  aiBaseUrlPresets: document.querySelector("#ai-base-url-presets"),
  aiConfigMessage: document.querySelector("#ai-config-message"),
  aiConfigCancel: document.querySelector("#ai-config-cancel"),
  aiStageScope: document.querySelector("#ai-stage-scope"),
  aiScopeSearch: document.querySelector("#ai-scope-search"),
  aiScopeTree: document.querySelector("#ai-scope-tree"),
  aiScopeEstimate: document.querySelector("#ai-scope-estimate"),
  aiPlanButton: document.querySelector("#ai-plan-button"),
  aiInstructionsScope: document.querySelector("#ai-instructions-scope"),
  aiInstructionsTaxonomy: document.querySelector("#ai-instructions-taxonomy"),
  aiStageTaxonomy: document.querySelector("#ai-stage-taxonomy"),
  aiTaxonomyList: document.querySelector("#ai-taxonomy-list"),
  aiTaxonomyMessage: document.querySelector("#ai-taxonomy-message"),
  aiTaxonomyBack: document.querySelector("#ai-taxonomy-back"),
  aiClassifyButton: document.querySelector("#ai-classify-button"),
  aiStageProgress: document.querySelector("#ai-stage-progress"),
  aiProgressBar: document.querySelector("#ai-progress-bar"),
  aiProgressText: document.querySelector("#ai-progress-text"),
  aiStopButton: document.querySelector("#ai-stop-button"),
  aiRetryFailed: document.querySelector("#ai-retry-failed"),
  aiGotoReview: document.querySelector("#ai-goto-review"),
  aiStageReview: document.querySelector("#ai-stage-review"),
  aiReviewView: document.querySelector("#ai-review-view"),
  aiReviewSummary: document.querySelector("#ai-review-summary"),
  aiBackupFirst: document.querySelector("#ai-backup-first"),
  aiConfigSave: document.querySelector("#ai-config-save"),
  aiExecuteButton: document.querySelector("#ai-execute-button")
};

const HISTORY_LIMIT = 30;
// 可撤销事务最多留 5 条，更早的执行只能靠记录里这份明细回看，所以复制一份。
// 设上限是为了别让一次几千条的整理把 storage 撑爆。
const HISTORY_MOVE_LIMIT = 200;
const TRANSACTION_LIMIT = 5;
// 执行期间每隔这么多条落一次盘。中断后的恢复会用书签的实际位置校正标记，
// 所以这里不需要逐条写，避免大批量移动时被 storage 写入拖慢。
const PERSIST_EVERY = 25;
const SEARCH_DEBOUNCE_MS = 140;
const SELECTION_SAVE_DEBOUNCE_MS = 400;
// 列表每行最多显示几行。纯显示偏好，和书签数据无关，单独存一个 key。
const ROW_LINE_CHOICES = ["1", "2", "3", "full"];
// 自己引发的书签事件会晚于 setBusy(false) 到达，留一个短窗口避免误报「外部改动」。
const SELF_CHANGE_GRACE_MS = 800;
// 分类失败时的重试次数与退避起点。只对 429 和 5xx 生效。
const AI_MAX_ATTEMPTS = 3;
const AI_RETRY_BASE_MS = 1200;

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
  rowLines: "1",
  plan: null,
  history: [],
  expandedHistoryIds: new Set(),
  transactions: [],
  duplicates: [],
  toggledDuplicateKeys: new Set(),
  stale: false,
  ignoreChangesUntil: 0,
  busy: false,
  toastTimer: null,
  selectionSaveTimer: null,
  ai: {
    // {presetId, type, baseUrl, apiKey, model}，未配置时为 null。
    config: null,
    // 用户手写的额外要求，两个阶段共用一份。这是长期偏好而不是本次会话的状态，
    // 所以单独存一个 key，「重新开始」不会把它清掉。
    instructions: "",
    // scope | taxonomy | progress | review
    stage: "scope",
    // 空集合表示整个收藏夹。允许多选：想整理的常常是分散在不同父级下的几个目录，
    // 一个一个跑太碎，全量跑又太大。同时选中父目录和它的子目录也不会出问题，
    // 取书签时按扁平表去重，等价于只选了父目录（见 selectScopeRecords）。
    scopeFolderIds: new Set(),
    taxonomy: [],
    droppedFolders: new Set(),
    // 按批号存每批的结果：{assignments, unclassifiedIds, failed}。
    // 重跑某一批时直接覆盖那一格，不会和上一轮的结果重复累加。
    batchResults: {},
    checkedIds: new Set(),
    toggledGroups: new Set(),
    batchCount: 0,
    doneBatches: 0,
    running: false,
    abort: null
  }
};

function debounce(callback, delay) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => callback(...args), delay);
  };
}

function showToast(message, type = "normal") {
  clearTimeout(state.toastTimer);
  elements.toast.textContent = message;
  elements.toast.className = `toast visible${type === "error" ? " error" : ""}`;
  state.toastTimer = setTimeout(() => {
    elements.toast.className = "toast";
  }, 4200);
}

function folderRecord(folderId) {
  return state.index?.recordById.get(folderId) ?? null;
}

// 行数上限走 CSS 变量，不动任何渲染逻辑——挂在 body 上，四个列表一起跟着变。
function applyRowLines(value) {
  state.rowLines = ROW_LINE_CHOICES.includes(value) ? value : "1";
  document.body.dataset.rowLines = state.rowLines;
  elements.rowLines.value = state.rowLines;
}

function selectedTarget() {
  return folderRecord(state.selectedTargetId);
}

const persistSelection = debounce(() => {
  chrome.storage.local
    .set({ batchSelectedIds: [...state.selectedIds], batchTargetId: state.selectedTargetId })
    .catch(() => {});
}, SELECTION_SAVE_DEBOUNCE_MS);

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
  if (!busy) {
    state.ignoreChangesUntil = Date.now() + SELF_CHANGE_GRACE_MS;
  }
  updateUndoButton();
  updateSummaries();
  renderHistory();
  renderNotices();
  updateAiControls();
  if (!busy && state.tree) {
    renderSourceTree();
    renderTargetTree();
    // AI 范围树的禁用状态是渲染时定下来的。忙碌期间的 refreshBookmarks 会把它
    // 渲染成 disabled，这里必须一并重绘，否则它会永久停在灰色状态。
    renderAiScopeTree();
  }
  if (statusText) {
    elements.syncStatus.textContent = statusText;
  }
}

function undoTarget() {
  return findUndoTarget(state.transactions);
}

function updateUndoButton() {
  const target = undoTarget();
  elements.undoButton.disabled = state.busy || !target;
  elements.undoButton.title = target
    ? `退回 ${new Date(target.startedAt).toLocaleString("zh-CN", { hour12: false })} 移动的 ${target.totals?.bookmarks ?? 0} 条书签`
    : "没有可撤销的批量移动";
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
  elements.targetSummary.textContent = target ? `当前：${target.path}` : "尚未选择目标目录";
  elements.targetSummary.classList.toggle("selected", Boolean(target));
  elements.targetSummary.title = target?.path ?? "";
  elements.moveSelectionSummary.textContent = `已选择 ${state.selectedIds.size} 条`;
  elements.moveTargetSummary.textContent = target ? `移至 ${target.path}` : "尚未选择目标目录";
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
  persistSelection();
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
  undo_failed: "撤销不完整",
  abandoned: "未完成（已忽略）"
};

// 记录里这一条能不能回滚：对应的事务还在、且仍是 complete 才给按钮。
// 能不能点则取决于它是不是撤销栈顶那条——顺序约束在这里保持和撤销按钮一致。
function historyUndoState(entry) {
  if (entry.status !== "complete" || !entry.transactionId) {
    return null;
  }
  const transaction = state.transactions.find((item) => item.id === entry.transactionId);
  if (!transaction || transaction.status !== "complete") {
    return null;
  }
  return { transaction, enabled: undoTarget()?.id === transaction.id };
}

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
    const block = document.createElement("div");
    block.className = "history-entry";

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
    // AI 整理一次可以落到好几个目录，逐个列出来会把这一行撑爆，只报个数，
    // 完整路径放进 tooltip，明细在下面展开看。
    const paths = entry.targetPaths?.length ? entry.targetPaths : [entry.targetPath].filter(Boolean);
    const targetText = paths.length > 1 ? `→ ${paths.length} 个目录` : paths.length ? `→ ${paths[0]}` : "";
    detail.textContent = [
      entry.kind === "ai-organize" ? "AI 整理" : "",
      `${entry.bookmarks} 条书签`,
      targetText,
      entry.detail ? `；${entry.detail}` : ""
    ]
      .filter(Boolean)
      .join(" ");
    detail.title = paths.join("\n");

    const actions = document.createElement("div");
    actions.className = "history-actions";

    const undoable = historyUndoState(entry);
    if (undoable) {
      const rollback = document.createElement("button");
      rollback.type = "button";
      rollback.className = "warning history-rollback";
      rollback.textContent = "回滚";
      rollback.disabled = state.busy || !undoable.enabled;
      // 只能从最新的一次往回退。跳过中间的事务去退更旧的那次，书签的位置会
      // 对不上——中间那次可能已经把同一批书签又挪走了。
      rollback.title = undoable.enabled
        ? `把这次移动的 ${entry.bookmarks} 条书签退回原位置`
        : "请先回滚更新的那次执行";
      rollback.addEventListener("click", () => undoTransaction(undoable.transaction));
      actions.append(rollback);
    }

    const expanded = state.expandedHistoryIds.has(entry.id);
    if (entry.moves?.length) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "secondary history-detail-toggle";
      toggle.textContent = expanded ? "收起明细" : "明细";
      toggle.addEventListener("click", () => {
        if (expanded) {
          state.expandedHistoryIds.delete(entry.id);
        } else {
          state.expandedHistoryIds.add(entry.id);
        }
        renderHistory();
      });
      actions.append(toggle);
    }

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary history-delete";
    remove.textContent = "删除";
    remove.disabled = state.busy;
    remove.setAttribute("aria-label", `删除 ${time.textContent} 的执行记录`);
    remove.addEventListener("click", () => deleteHistoryEntry(entry));
    actions.append(remove);

    row.append(time, status, detail, actions);
    block.append(row);

    if (expanded && entry.moves?.length) {
      const list = document.createElement("div");
      list.className = "history-moves";
      for (const move of entry.moves) {
        const line = document.createElement("div");
        line.className = "history-move";
        const title = document.createElement("span");
        title.className = "tree-title";
        title.textContent = move.title || "(无标题)";
        title.title = move.title || "";
        const from = document.createElement("span");
        from.className = "tree-meta";
        from.textContent = move.from || "(根目录)";
        from.title = move.from || "";
        const arrow = document.createElement("span");
        arrow.className = "history-move-arrow";
        arrow.textContent = "→";
        const to = document.createElement("span");
        to.className = "tree-meta";
        to.textContent = move.to || "";
        to.title = move.to || "";
        line.append(title, from, arrow, to);
        list.append(line);
      }
      if (entry.movesTruncated) {
        const more = document.createElement("div");
        more.className = "history-move-more muted";
        more.textContent = `另有 ${entry.movesTruncated} 条未记录明细（单条记录最多保留 ${HISTORY_MOVE_LIMIT} 条）`;
        list.append(more);
      }
      block.append(list);
    }
    fragment.append(block);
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

// 删掉记录的同时丢掉对应的可撤销事务。事务是「一直存着」的那部分，
// 只删日志行会让它留在后台占着撤销栈，那就不算真的删掉了。
async function dropTransactionsFor(entryIds) {
  const ids = new Set(entryIds.filter(Boolean));
  if (!ids.size) {
    return;
  }
  const next = state.transactions.filter((transaction) => !ids.has(transaction.id));
  if (next.length === state.transactions.length) {
    return;
  }
  state.transactions = next;
  await persistTransactions();
}

async function deleteHistoryEntry(entry) {
  if (state.busy) {
    return;
  }
  const undoable = historyUndoState(entry);
  if (undoable && !window.confirm("这条记录对应的执行还可以回滚。删除后就退不回去了，确定删除？")) {
    return;
  }
  await replaceHistory(
    state.history.filter((item) => item !== entry),
    "已删除 1 条执行记录"
  );
  if (undoable) {
    await dropTransactionsFor([entry.transactionId]);
  }
}

async function clearHistory() {
  if (state.busy || !state.history.length) {
    return;
  }
  // 还能回滚的执行会一起被清掉——记录和撤销能力现在是同一件东西，
  // 说「清空不影响撤销」就不诚实了。
  const undoable = state.history.filter((entry) => historyUndoState(entry)).length;
  const warning = undoable
    ? `其中 ${undoable} 次执行还可以回滚，清空后将无法退回。`
    : "";
  if (!window.confirm(`清空全部 ${state.history.length} 条执行记录？${warning}`)) {
    return;
  }
  const transactionIds = state.history.map((entry) => entry.transactionId);
  await replaceHistory([], "已清空执行记录");
  await dropTransactionsFor(transactionIds);
}

function renderNotices() {
  const notices = [];
  const interrupted = interruptedTransactions();
  if (interrupted.length) {
    const moved = interrupted.reduce(
      (total, transaction) => total + transaction.operations.filter((operation) => operation.moved).length,
      0
    );
    notices.push({
      tone: "warning",
      text: `上次执行没有正常结束，约 ${moved} 条书签可能停在中途位置。回滚会按实际位置把它们退回原处。`,
      actions: [
        { label: "回滚未完成的执行", className: "warning", handler: recoverInterrupted },
        { label: "忽略", className: "secondary", handler: dismissInterrupted }
      ]
    });
  }
  if (state.stale) {
    notices.push({
      tone: "info",
      text: "书签在其他地方发生了变化，当前界面可能不是最新的。",
      actions: [{ label: "刷新", className: "secondary", handler: refreshFromNotice }]
    });
  }

  const fragment = document.createDocumentFragment();
  for (const notice of notices) {
    const bar = document.createElement("div");
    bar.className = `notice notice-${notice.tone}`;
    bar.setAttribute("role", "status");
    const text = document.createElement("span");
    text.className = "notice-text";
    text.textContent = notice.text;
    const actions = document.createElement("div");
    actions.className = "notice-actions";
    for (const action of notice.actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = action.className;
      button.textContent = action.label;
      button.disabled = state.busy;
      button.addEventListener("click", action.handler);
      actions.append(button);
    }
    bar.append(text, actions);
    fragment.append(bar);
  }
  elements.notices.replaceChildren(fragment);
  elements.notices.hidden = notices.length === 0;
}

function interruptedTransactions() {
  return state.transactions.filter((transaction) => transaction.status === "in_progress");
}

function markStale() {
  if (state.busy || Date.now() < state.ignoreChangesUntil || state.stale) {
    return;
  }
  state.stale = true;
  renderNotices();
}

async function refreshFromNotice() {
  if (state.busy) {
    return;
  }
  setBusy(true, "正在刷新书签");
  try {
    await refreshBookmarks();
    showToast("已刷新当前书签");
  } catch (error) {
    showToast(`刷新失败：${error.message}`, "error");
  } finally {
    setBusy(false);
  }
}

// 中断留下的 moved 标记未必落盘完整，回滚前先按书签的实际位置校正一遍。
// attempted 是已经尝试过的条数：页内失败时能精确给出，崩溃恢复时无从得知，就全查一遍。
async function reconcileOperations(transaction, attempted = Number.POSITIVE_INFINITY) {
  for (const [index, operation] of transaction.operations.entries()) {
    if (operation.rolledBack) {
      continue;
    }
    if (index >= attempted) {
      operation.moved = false;
      continue;
    }
    try {
      const [node] = await chrome.bookmarks.get(operation.sourceId);
      operation.moved = node?.parentId === operation.targetParentId;
    } catch {
      operation.moved = false;
    }
  }
}

async function recoverInterrupted() {
  const pending = interruptedTransactions();
  if (!pending.length || state.busy) {
    return;
  }
  if (!window.confirm("把上次未完成的执行回滚到原位置？")) {
    return;
  }
  setBusy(true, "正在回滚未完成的执行");
  try {
    for (const transaction of pending) {
      await reconcileOperations(transaction);
      const errors = await rollbackTransaction(transaction);
      await removeCreatedFolders(transaction);
      transaction.status = errors.length ? "rollback_failed" : "rolled_back";
      transaction.rollbackErrors = errors;
      transaction.finishedAt = Date.now();
      await persistTransactions();
      await appendHistory(transaction, errors.length ? summarizeErrors(errors) : "启动时回滚未完成的执行");
    }
    showToast("未完成的执行已回滚");
  } catch (error) {
    showToast(`回滚失败：${error.message}`, "error");
  } finally {
    try {
      await refreshBookmarks();
    } finally {
      setBusy(false);
    }
  }
}

async function dismissInterrupted() {
  if (state.busy) {
    return;
  }
  if (!window.confirm("忽略这次未完成的执行？中途移动的书签会保持现状，不再提示。")) {
    return;
  }
  for (const transaction of interruptedTransactions()) {
    transaction.status = "abandoned";
    transaction.finishedAt = Date.now();
  }
  await persistTransactions();
  renderNotices();
}

const DUPLICATE_RULE_LABELS = {
  url: "网址相同",
  title: "标题相同",
  identity: "同一项目或站点"
};

// 书签的 url 是外部数据，可能是 javascript: 之类的东西。只有普通网页才渲染成
// 可点的链接，其余降级成纯文本，免得在扩展页里点一下就执行了。
function isOpenableUrl(url) {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function renderDuplicateRow(record, isEarliest) {
  const url = record.node.url ?? "";
  const openable = isOpenableUrl(url);
  const row = document.createElement(openable ? "a" : "div");
  row.className = `duplicate-row${openable ? "" : " inert"}`;
  if (openable) {
    row.href = url;
    row.target = "_blank";
    row.rel = "noopener noreferrer";
  }

  const tag = document.createElement("span");
  tag.className = `duplicate-tag${isEarliest ? " is-earliest" : ""}`;
  tag.textContent = isEarliest ? "最早" : "";

  const title = document.createElement("span");
  title.className = "tree-title";
  title.textContent = record.node.title || url;
  title.title = record.node.title || url;

  // 判断是不是重复主要靠看网址，所以直接摊开，不藏在 tooltip 里。
  const link = document.createElement("span");
  link.className = "duplicate-url";
  link.textContent = url;
  link.title = url;

  const path = document.createElement("span");
  path.className = "tree-meta";
  path.textContent = record.folderPath;
  path.title = record.folderPath;

  row.append(tag, title, link, path);
  return row;
}

function createDuplicateChevron(expanded) {
  const namespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(namespace, "svg");
  icon.classList.add("duplicate-chevron");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");

  const path = document.createElementNS(namespace, "polyline");
  path.setAttribute("points", expanded ? "18 15 12 9 6 15" : "6 9 12 15 18 9");
  icon.append(path);
  return icon;
}

function renderDuplicates() {
  const groups = state.duplicates;
  const involved = new Set(groups.flatMap((group) => group.records.map((record) => record.node.id))).size;
  elements.duplicateSummary.textContent = groups.length
    ? `${groups.length} 组 · 涉及 ${involved} 条书签`
    : "没有发现可疑分组";

  if (!groups.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "没有发现可疑分组";
    elements.duplicateView.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const group of groups) {
    const groupKey = `${group.rule}:${group.key}`;
    const expandedByDefault = !group.collapsed;
    const expanded = state.toggledDuplicateKeys.has(groupKey) ? !expandedByDefault : expandedByDefault;

    const block = document.createElement("div");
    block.className = `duplicate-group${expanded ? " expanded" : ""}`;

    const head = document.createElement("button");
    head.type = "button";
    head.className = "duplicate-head";
    head.setAttribute("aria-expanded", String(expanded));

    const headLeft = document.createElement("span");
    headLeft.className = "duplicate-head-left";

    const rule = document.createElement("span");
    rule.className = `duplicate-rule rule-${group.rule}`;
    rule.textContent = DUPLICATE_RULE_LABELS[group.rule];

    const key = document.createElement("span");
    key.className = "duplicate-key";
    key.textContent = group.key;
    key.title = group.key;

    const count = document.createElement("span");
    count.className = "tree-meta";
    count.textContent = `${group.records.length} 条`;

    const headRight = document.createElement("span");
    headRight.className = "duplicate-head-right";

    headLeft.append(rule, key);
    headRight.append(count, createDuplicateChevron(expanded));
    head.append(headLeft, headRight);
    head.addEventListener("click", () => {
      if (state.toggledDuplicateKeys.has(groupKey)) {
        state.toggledDuplicateKeys.delete(groupKey);
      } else {
        state.toggledDuplicateKeys.add(groupKey);
      }
      renderDuplicates();
    });

    block.append(head);

    if (expanded) {
      const items = document.createElement("div");
      items.className = "duplicate-items";
      for (const [position, record] of group.records.entries()) {
        items.append(renderDuplicateRow(record, position === 0));
      }
      block.append(items);
    }
    fragment.append(block);
  }
  elements.duplicateView.replaceChildren(fragment);
}

async function refreshBookmarks({ invalidate = true, targetId = state.selectedTargetId } = {}) {
  state.tree = await chrome.bookmarks.getTree();
  state.index = buildFolderIndex(state.tree);
  state.bookmarks = flattenBookmarks(state.tree);
  state.bookmarkById = new Map(state.bookmarks.map((record) => [record.node.id, record]));
  state.duplicates = findDuplicateBookmarks(state.tree);
  state.stale = false;
  buildFolderBookmarkMap();
  const liveBookmarkIds = new Set(state.bookmarkById.keys());
  state.selectedIds = new Set([...state.selectedIds].filter((bookmarkId) => liveBookmarkIds.has(bookmarkId)));
  // 审阅期间书签可能被别处删掉。这里一并剔除，免得陈旧的 id 带到执行前的
  // 计划里，让整次 AI 整理因为一条已经不存在的书签而失败。
  state.ai.checkedIds = new Set([...state.ai.checkedIds].filter((bookmarkId) => liveBookmarkIds.has(bookmarkId)));
  // 目录也可能在别处被删掉。留着一个不存在的 id 只会让范围静悄悄地少一块，
  // 界面上还看不出来，不如直接剔除。
  state.ai.scopeFolderIds = new Set([...state.ai.scopeFolderIds].filter((folderId) => folderRecord(folderId)));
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
  renderDuplicates();
  renderAiScopeTree();
  if (state.ai.stage === "review") {
    renderAiReview();
  }
  renderNotices();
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

async function persistTransactions() {
  await chrome.storage.local.set({ transactions: state.transactions });
  updateUndoButton();
}

// 循环中的定期落盘只是进度检查点：丢一次只会让恢复的粒度变粗，
// 而恢复本来就以书签的实际位置为准，所以不该因为它失败而中断整次移动。
async function checkpointTransactions() {
  try {
    await persistTransactions();
  } catch {
    // 忽略：结束时还会再落一次盘，那一次的失败才需要暴露。
  }
}

function pushTransaction(transaction) {
  state.transactions = [transaction, ...state.transactions.filter((item) => item.id !== transaction.id)]
    .slice(0, TRANSACTION_LIMIT);
}

async function appendHistory(transaction, detail = "") {
  const moved = transaction.operations.filter((operation) => operation.moved);
  const entry = {
    id: `${transaction.id}-${transaction.status}-${Date.now()}`,
    // 记录和事务的连接点：靠它在这一页上找到还能回滚的那次执行。
    transactionId: transaction.id,
    time: Date.now(),
    status: transaction.status,
    kind: transaction.kind,
    bookmarks: transaction.totals?.bookmarks ?? moved.length,
    targetPath: transaction.targetPath ?? "",
    targetPaths: transaction.targetPaths ?? [],
    moves: moved.slice(0, HISTORY_MOVE_LIMIT).map((operation) => ({
      title: operation.oldTitle,
      from: operation.oldParentPath ?? "",
      to: operation.targetPath
    })),
    movesTruncated: Math.max(0, moved.length - HISTORY_MOVE_LIMIT),
    detail
  };
  state.history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
  await saveHistory();
}

// 失败原因可能有几百条（一条操作一条）。记录里只留前几条——够定位是「原目录
// 没了」还是「位置越界」就行，全塞进去只会把那一行撑爆。
function summarizeErrors(errors, limit = 5) {
  if (!errors?.length) {
    return "";
  }
  const head = errors.slice(0, limit).join("；");
  return errors.length > limit ? `${head}（另有 ${errors.length - limit} 条同类失败）` : head;
}

async function rollbackTransaction(transaction) {
  const errors = [];
  const pending = orderOperationsForRollback(transaction.operations);
  for (let index = 0; index < pending.length; index += 1) {
    const operation = pending[index];
    try {
      await chrome.bookmarks.move(operation.sourceId, {
        parentId: operation.oldParentId,
        index: operation.oldIndex
      });
      operation.rolledBack = true;
    } catch (error) {
      errors.push(`${operation.sourcePath}: ${error.message}`);
    }
    if ((index + 1) % PERSIST_EVERY === 0) {
      await checkpointTransactions();
    }
  }
  await persistTransactions();
  return errors;
}

async function rememberTarget(folderId) {
  state.recentTargetIds = [folderId, ...state.recentTargetIds.filter((id) => id !== folderId)].slice(0, 8);
  await chrome.storage.local.set({ batchRecentTargetIds: state.recentTargetIds });
}

// 计划有两种形状：单目标带 target，多目标带 targets。展示和历史只关心路径。
function planTargetPaths(plan) {
  if (Array.isArray(plan.targets)) {
    return plan.targets.map((target) => target.path);
  }
  return plan.target ? [plan.target.path] : [];
}

// 回滚时顺手收拾掉这次新建、且仍然是空的目录。非空一律留着——撤销承诺的是
// 「把移动退回去」，不是「抹掉一切痕迹」，用户可能已经自己往里放了东西。
// 按创建的倒序删，先子后父，否则父目录因为装着子目录而不为空。
async function removeCreatedFolders(transaction) {
  for (const folderId of [...(transaction.createdFolderIds ?? [])].reverse()) {
    try {
      const children = await chrome.bookmarks.getChildren(folderId);
      if (children.length === 0) {
        await chrome.bookmarks.remove(folderId);
      }
    } catch {
      // 目录已经不在了（用户自己删掉，或上一次清理已经删过），不算失败。
    }
  }
}

// 批量移动和 AI 整理共用这一条执行路径：事务、逐条落盘、失败回滚、中断恢复
// 全在这里，两边的差别只有「怎么算出这份计划」。
//
// prepare 在 try 内跑，返回这次新建的目录 id；放在里面是为了让「目录建好了但
// 计划算出来不成立」这种情况也能走到 catch，把空目录收拾干净。
async function executePlan({ kind, prepare, buildPlan, describeSuccess, onCompleted, onSettled }) {
  setBusy(true, "正在执行前校验");
  let transaction;
  let created = [];
  let completed = false;
  let attempted = 0;
  try {
    created = (await prepare?.()) ?? [];
    // 执行前重新读一次书签树：预览或审阅期间书签可能已经被别处改动过。
    const plan = await buildPlan(await chrome.bookmarks.getTree());
    if (!plan.valid) {
      throw new Error(plan.errors.join("；") || "书签结构已变化，请重新预览");
    }
    const targetPaths = planTargetPaths(plan);
    transaction = {
      id: crypto.randomUUID ? crypto.randomUUID() : `transaction-${Date.now()}`,
      kind,
      status: "in_progress",
      startedAt: Date.now(),
      // targetPath 是 0.4.0 就有的字段，留着让旧记录和新记录在界面上是一个样子。
      targetPath: targetPaths[0] ?? "",
      targetPaths,
      createdFolderIds: created,
      totals: plan.totals,
      // 整份计划一次落盘，循环里只翻 moved 标记，中断后靠实际位置校正。
      operations: plan.operations.map((operation) => ({ ...operation }))
    };
    pushTransaction(transaction);
    await persistTransactions();
    for (let index = 0; index < transaction.operations.length; index += 1) {
      const operation = transaction.operations[index];
      elements.syncStatus.textContent = `正在移动 ${index + 1} / ${transaction.operations.length}`;
      attempted = index + 1;
      await chrome.bookmarks.move(operation.sourceId, { parentId: operation.targetParentId });
      operation.moved = true;
      if ((index + 1) % PERSIST_EVERY === 0) {
        await checkpointTransactions();
      }
    }
    transaction.status = "complete";
    transaction.finishedAt = Date.now();
    await persistTransactions();
    await onCompleted?.(transaction);
    await appendHistory(transaction);
    completed = true;
    showToast(describeSuccess(transaction));
  } catch (error) {
    if (transaction) {
      transaction.error = error.message;
      await reconcileOperations(transaction, attempted);
      const rollbackErrors = await rollbackTransaction(transaction);
      await removeCreatedFolders(transaction);
      transaction.status = rollbackErrors.length ? "rollback_failed" : "rolled_back";
      transaction.rollbackErrors = rollbackErrors;
      transaction.finishedAt = Date.now();
      await persistTransactions();
      // 执行为什么失败、回滚又为什么没退干净，是两件事，都要留下来。
      await appendHistory(
        transaction,
        rollbackErrors.length ? `${error.message}；回滚失败：${summarizeErrors(rollbackErrors)}` : error.message
      );
      showToast(rollbackErrors.length ? "执行失败，部分内容未能自动回滚" : "执行失败，已自动回滚", "error");
    } else {
      // 还没来得及建事务，这一轮刚创建的空目录得自己收拾。
      await removeCreatedFolders({ createdFolderIds: created });
      showToast(`执行失败：${error.message}`, "error");
    }
  } finally {
    onSettled?.(completed);
    try {
      await refreshBookmarks();
    } finally {
      setBusy(false);
    }
  }
  return { completed, transaction };
}

function executeMoves() {
  const targetId = state.selectedTargetId;
  return executePlan({
    kind: "batch-move",
    buildPlan: (tree) => {
      const target = buildFolderIndex(tree).recordById.get(targetId);
      return planBookmarkMoves(tree, state.selectedIds, target?.path ?? "");
    },
    onCompleted: () => rememberTarget(targetId),
    describeSuccess: (transaction) => `批量移动完成：${transaction.totals.bookmarks} 条书签`,
    onSettled: (completed) => {
      if (completed) {
        state.selectedIds.clear();
      }
    }
  });
}

async function undoTransaction(transaction, { bypassConfirm = false } = {}) {
  if (!transaction || state.busy) {
    return;
  }
  // 只允许退栈顶那条。界面上更旧的按钮本来就是灰的，这里再挡一次——点击到
  // 真正执行之间状态可能已经变了。
  if (undoTarget()?.id !== transaction.id) {
    showToast("请先回滚更新的那次执行", "error");
    return;
  }
  const when = new Date(transaction.startedAt).toLocaleString("zh-CN", { hour12: false });
  const what = transaction.kind === "ai-organize" ? "AI 整理" : "批量移动";
  if (!bypassConfirm && !window.confirm(`撤销 ${when} 的${what}？${transaction.totals?.bookmarks ?? 0} 条书签将退回原位置。`)) {
    return;
  }
  setBusy(true, `正在撤销${what}`);
  try {
    await reconcileOperations(transaction);
    const errors = await rollbackTransaction(transaction);
    await removeCreatedFolders(transaction);
    transaction.status = errors.length ? "undo_failed" : "undone";
    transaction.rollbackErrors = errors;
    transaction.undoneAt = Date.now();
    await persistTransactions();
    // 提示语让用户「查看执行记录」，那记录里就必须写着为什么没退干净。
    await appendHistory(transaction, summarizeErrors(errors));
    showToast(errors.length ? "撤销不完整，请查看执行记录" : `${what}已撤销`, errors.length ? "error" : "normal");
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

// 页头那个按钮永远指向撤销栈顶，是「退掉我刚做的那次」的快捷方式；
// 执行记录里的逐条回滚给的是可见性和选择权，两边走的是同一个函数。
function undoLastTransaction() {
  return undoTransaction(undoTarget());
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

function activateTab(name) {
  for (const item of document.querySelectorAll(".tab")) {
    const active = item.dataset.tab === name;
    item.classList.toggle("active", active);
    item.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll(".tab-panel")) {
    panel.classList.toggle("active", panel.id === `${name}-panel`);
  }
}

function bindTabs() {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => activateTab(tab.dataset.tab));
  }
}

function watchExternalChanges() {
  for (const event of [
    chrome.bookmarks.onCreated,
    chrome.bookmarks.onRemoved,
    chrome.bookmarks.onChanged,
    chrome.bookmarks.onMoved
  ]) {
    event.addListener(markStale);
  }
}

// ============================================================ AI 整理
//
// 分四个阶段：划范围 → 确认目录方案 → 分批分类 → 按组审阅。前三步产出的都只是
// 数据；最后的执行走 executePlan，和批量移动共用同一套事务、回滚和撤销。
// 这一层不直接调用任何 chrome.bookmarks 的写接口，唯一的例外是执行前按确认过的
// 方案创建目录，那一步在 executePlan 的 prepare 里，失败会被一并收拾掉。

function emptyState(text) {
  const element = document.createElement("div");
  element.className = "empty-state";
  element.textContent = text;
  return element;
}

function aiConfigured() {
  const config = state.ai.config;
  return Boolean(config?.baseUrl && config?.apiKey && config?.model);
}

const persistAiInstructions = debounce(() => {
  chrome.storage.local.set({ aiInstructions: state.ai.instructions }).catch(() => {});
}, SELECTION_SAVE_DEBOUNCE_MS);

// 两个阶段各摆一个输入框，但共用同一份值。回填时跳过正在输入的那个，
// 否则光标每敲一下就被自己写回去的值弹到末尾。
function setAiInstructions(value, source = null) {
  state.ai.instructions = String(value ?? "").slice(0, MAX_INSTRUCTIONS_LENGTH);
  for (const box of [elements.aiInstructionsScope, elements.aiInstructionsTaxonomy]) {
    if (box !== source) {
      box.value = state.ai.instructions;
    }
  }
  persistAiInstructions();
}

function activeTaxonomy() {
  return state.ai.taxonomy.filter((folder) => !state.ai.droppedFolders.has(folder.key));
}

function aiAllAssignments() {
  return Object.values(state.ai.batchResults).flatMap((result) => result.assignments ?? []);
}

function aiAllUnclassifiedIds() {
  return Object.values(state.ai.batchResults).flatMap((result) => result.unclassifiedIds ?? []);
}

function aiFailedBatches() {
  return Object.entries(state.ai.batchResults)
    .filter(([, result]) => result.failed)
    .map(([index]) => Number(index));
}

function setAiMessage(element, text, tone = "") {
  element.textContent = text;
  element.className = `validation-message${tone ? ` ${tone}` : ""}`;
}

function updateAiControls() {
  const blocked = state.busy || state.ai.running;
  const scopeCount = state.tree ? aiScopeRecords().length : 0;
  elements.aiSettingsButton.disabled = blocked;
  elements.aiRestartButton.disabled = blocked;
  elements.aiPlanButton.disabled = blocked || scopeCount === 0;
  elements.aiScopeSearch.disabled = blocked;
  elements.aiInstructionsScope.disabled = blocked;
  elements.aiInstructionsTaxonomy.disabled = blocked;
  elements.aiTaxonomyBack.disabled = blocked;
  elements.aiClassifyButton.disabled = blocked || activeTaxonomy().length === 0;
  elements.aiStopButton.disabled = !state.ai.running;
  elements.aiRetryFailed.disabled = blocked;
  elements.aiExecuteButton.disabled = blocked || state.ai.checkedIds.size === 0;
  elements.aiConfigSave.disabled = state.ai.running;
}

function renderAiPanel() {
  const configOpen = !elements.aiConfig.hidden;
  const ready = aiConfigured();
  const stages = {
    scope: elements.aiStageScope,
    taxonomy: elements.aiStageTaxonomy,
    progress: elements.aiStageProgress,
    review: elements.aiStageReview
  };
  for (const [name, element] of Object.entries(stages)) {
    element.hidden = configOpen || !ready || state.ai.stage !== name;
  }
  elements.aiRestartButton.hidden = configOpen || !ready || state.ai.stage === "scope";

  if (configOpen) {
    elements.aiSummary.textContent = "填写供应商、接口地址、API Key 和模型名称。保存时会测试一次连接。";
  } else if (!ready) {
    elements.aiSummary.textContent = "还没有配置接口。点右上角「接口设置」填入供应商、API Key 和模型名称。";
  } else {
    elements.aiSummary.textContent = "让模型提议「哪些书签该去哪个目录」，逐组确认后走和批量移动同一条执行通道";
  }
  updateAiControls();
}

function setAiStage(stage) {
  state.ai.stage = stage;
  renderAiPanel();
}

// ------------------------------------------------------------ 接口配置

function renderProviderOptions() {
  const fragment = document.createDocumentFragment();
  for (const preset of PROVIDER_PRESETS) {
    const option = document.createElement("option");
    option.value = preset.id;
    option.textContent = preset.label;
    fragment.append(option);
  }
  elements.aiProvider.replaceChildren(fragment);
}

function renderBaseUrlPresets() {
  const fragment = document.createDocumentFragment();
  for (const preset of PROVIDER_PRESETS) {
    if (!preset.baseUrl) {
      continue;
    }
    const option = document.createElement("option");
    option.value = preset.baseUrl;
    fragment.append(option);
  }
  elements.aiBaseUrlPresets.replaceChildren(fragment);
}

// 模型区有两种形态：拉到列表就用下拉，拉不到就退回手填。
// 少数中转和自建网关没有 /models，不能因此把人锁死在配置页出不去。
function setModelChoices(models, { manual = false } = {}) {
  const current = currentModelValue();
  elements.aiModel.hidden = !manual;
  elements.aiModelSelect.hidden = manual;
  if (manual) {
    elements.aiModel.value = current;
    return;
  }
  const fragment = document.createDocumentFragment();
  if (!models.length) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "先获取模型列表";
    fragment.append(placeholder);
  }
  for (const model of models) {
    const option = document.createElement("option");
    option.value = model;
    option.textContent = model;
    fragment.append(option);
  }
  elements.aiModelSelect.replaceChildren(fragment);
  elements.aiModelSelect.disabled = models.length === 0;
  // 之前配好的模型如果还在列表里，保持选中，免得改个地址就得重选。
  if (current && models.includes(current)) {
    elements.aiModelSelect.value = current;
  }
}

function currentModelValue() {
  return elements.aiModel.hidden
    ? elements.aiModelSelect.value.trim()
    : elements.aiModel.value.trim();
}

function openAiConfig() {
  const config = state.ai.config;
  elements.aiProvider.value = config?.presetId ?? PROVIDER_PRESETS[0].id;
  elements.aiBaseUrl.value = config?.baseUrl || findPreset(elements.aiProvider.value)?.baseUrl || "";
  elements.aiApiKey.value = config?.apiKey ?? "";
  // 已经配好的模型先放进下拉里当唯一一项，这样重新打开设置不会显示成空的。
  setModelChoices(config?.model ? [config.model] : []);
  setAiMessage(elements.aiConfigMessage, "");
  elements.aiConfig.hidden = false;
  renderAiPanel();
}

function closeAiConfig() {
  elements.aiConfig.hidden = true;
  renderAiPanel();
}

// 权限按 origin 逐个申请，扩展默认不带任何主机权限。必须由点击触发，
// 所以只在「获取模型列表」和「保存」这两个按钮的处理里调用。
async function ensureHostPermission(baseUrl) {
  const origin = originOf(baseUrl);
  if (!origin) {
    throw new Error("接口地址不是合法的 http(s) 地址");
  }
  if (await chrome.permissions.contains({ origins: [origin] })) {
    return;
  }
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) {
    throw new Error("没有授予访问该地址的权限，接口调用不了");
  }
}

// 拉模型列表顺便就把连接验证了：列表能回来，说明地址、key、网络、权限全通。
async function fetchModelList() {
  const preset = findPreset(elements.aiProvider.value);
  const type = preset?.type ?? PROVIDER_PRESETS[0].type;
  const baseUrl = completeBaseUrl(elements.aiBaseUrl.value);
  const apiKey = elements.aiApiKey.value.trim();
  elements.aiBaseUrl.value = baseUrl;

  if (!baseUrl || !apiKey) {
    setAiMessage(elements.aiConfigMessage, "接口地址和 API Key 都要填", "error");
    return;
  }

  elements.aiFetchModels.disabled = true;
  try {
    setAiMessage(elements.aiConfigMessage, "正在申请权限…");
    await ensureHostPermission(baseUrl);
    setAiMessage(elements.aiConfigMessage, "正在读取模型列表…");

    const request = buildModelsRequest({ type, baseUrl, apiKey });
    const response = await fetch(request.url, { headers: request.headers });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      throw new Error(extractError(response.status, payload));
    }
    const models = extractModels(payload);
    if (!models.length) {
      throw new Error("接口没有返回任何模型");
    }
    setModelChoices(models);
    setAiMessage(elements.aiConfigMessage, `已连通，找到 ${models.length} 个模型`, "ready");
  } catch (error) {
    // 拉不到不是死路：切成手填，把原因说清楚，让用户自己决定填什么。
    setModelChoices([], { manual: true });
    setAiMessage(elements.aiConfigMessage, `${error.message}；已切换为手动填写模型 ID`, "error");
  } finally {
    elements.aiFetchModels.disabled = false;
  }
}

async function saveAiConfig(event) {
  event.preventDefault();
  const preset = findPreset(elements.aiProvider.value);
  const config = {
    presetId: elements.aiProvider.value,
    type: preset?.type ?? PROVIDER_PRESETS[0].type,
    baseUrl: completeBaseUrl(elements.aiBaseUrl.value),
    apiKey: elements.aiApiKey.value.trim(),
    model: currentModelValue()
  };
  if (!config.baseUrl || !config.apiKey) {
    setAiMessage(elements.aiConfigMessage, "接口地址和 API Key 都要填", "error");
    return;
  }
  if (!config.model) {
    setAiMessage(elements.aiConfigMessage, "先获取模型列表并选一个模型", "error");
    return;
  }

  elements.aiConfigSave.disabled = true;
  try {
    // 手填模型的那条路径可能还没申请过权限，这里补一次；已经授权过的直接返回。
    await ensureHostPermission(config.baseUrl);
    await chrome.storage.local.set({ aiConfig: config });
    state.ai.config = config;
    closeAiConfig();
    showToast("配置已保存");
  } catch (error) {
    setAiMessage(elements.aiConfigMessage, error.message, "error");
  } finally {
    elements.aiConfigSave.disabled = false;
  }
}

// ------------------------------------------------------------ 网络

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("已停止"));
      },
      { once: true }
    );
  });
}

// 4xx 一律不重试——key 错了、模型名不存在，重试多少次都是同一个错误，
// 只会白白多烧几次。429 和 5xx 退避重试。
async function callModel({ system, user, signal }) {
  if (!state.ai.config) {
    throw new Error("还没有配置接口");
  }
  const { type } = state.ai.config;
  const request = buildRequest({ ...state.ai.config, system, user });
  let lastMessage = "请求失败";

  for (let attempt = 1; attempt <= AI_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      await delay(AI_RETRY_BASE_MS * 2 ** (attempt - 2), signal);
    }
    let response;
    try {
      response = await fetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal
      });
    } catch (error) {
      // 用户主动停止时直接抛出去，不要当成网络故障去重试。
      if (signal?.aborted) {
        throw error;
      }
      lastMessage = `连不上接口：${error.message}`;
      continue;
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (response.ok) {
      return extractText(type, payload);
    }
    lastMessage = extractError(response.status, payload);
    if (!isRetryableStatus(response.status)) {
      throw new Error(lastMessage);
    }
  }
  throw new Error(lastMessage);
}

// ------------------------------------------------------------ ① 范围

function aiScopeRecords() {
  return selectScopeRecords(state.bookmarks, state.ai.scopeFolderIds);
}

// covered 的行照样显示为勾中——那些书签确实在范围里，只是不是这一行带进来的。
// 这时候不去偷偷取消它自己的勾选：等上级被取消，它原来的选择还能露出来。
function createAiScopeRow(folderId, title, count, depth, { covered = false, hint = "", path = "" } = {}) {
  const row = document.createElement("label");
  const selected = folderId === null
    ? state.ai.scopeFolderIds.size === 0
    : state.ai.scopeFolderIds.has(folderId) || covered;
  row.className = `target-leaf${selected ? " selected" : ""}${covered ? " covered" : ""}`;
  row.style.paddingLeft = `${7 + depth * 18}px`;
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = selected;
  box.disabled = state.busy || state.ai.running || covered;
  box.addEventListener("change", () => {
    // 每次都从 state 上取：刷新书签时这个集合会被整个换掉。
    const ids = state.ai.scopeFolderIds;
    if (folderId === null) {
      // 「全部书签」不是目录的平级选项，而是「一个都没选」这个状态本身。
      // 取消勾它没有意义，重绘后它会照旧亮着。
      ids.clear();
    } else if (ids.has(folderId)) {
      ids.delete(folderId);
    } else {
      ids.add(folderId);
    }
    renderAiScopeTree();
    saveAiSession();
  });
  const name = document.createElement("span");
  name.className = "tree-title";
  name.textContent = title;
  name.title = path || title;
  const meta = document.createElement("span");
  meta.className = "tree-meta";
  meta.textContent = hint ? `${count} 条 · ${hint}` : `${count} 条`;
  row.append(box, name, meta);
  return row;
}

// 平铺加缩进，不做可折叠树：这一步只是圈范围，点开点关反而碍事。
// 带筛选词时改成平铺全路径——只命中深层目录的话，缩进没了上级反而误导。
function renderAiScopeTree() {
  if (!state.tree) {
    return;
  }
  const query = elements.aiScopeSearch.value.trim().toLocaleLowerCase("zh-CN");
  const folders = state.index?.folders ?? [];
  const covered = findCoveredFolders(folders, state.ai.scopeFolderIds);
  const fragment = document.createDocumentFragment();
  // 「全部书签」始终留着：筛选之后它就是那个「我选错了，重来」的出口。
  fragment.append(createAiScopeRow(null, "全部书签", state.bookmarks.length, 0));

  let shown = 0;
  for (const folder of folders) {
    if (query && !folder.path.toLocaleLowerCase("zh-CN").includes(query)) {
      continue;
    }
    shown += 1;
    const isCovered = covered.has(folder.node.id);
    fragment.append(
      createAiScopeRow(
        folder.node.id,
        query ? folder.path : folder.node.title,
        folder.counts.bookmarks,
        query ? 0 : folder.parts.length,
        { covered: isCovered, hint: isCovered ? "已被上级包含" : "", path: folder.path }
      )
    );
  }
  if (query && !shown) {
    fragment.append(emptyState("没有匹配的目录"));
  }
  elements.aiScopeTree.replaceChildren(fragment);

  const records = aiScopeRecords();
  const batches = Math.ceil(records.length / DEFAULT_BATCH_SIZE);
  const tokens = records.reduce(
    (total, record) => total + estimateTokens(record.node.title) + estimateTokens(record.node.url),
    0
  );
  // 选中数报的是用户实际勾的目录，被上级覆盖的那些不重复计入。
  const picked = [...state.ai.scopeFolderIds].filter((folderId) => !covered.has(folderId)).length;
  const scopeLabel = picked ? `已选 ${picked} 个目录` : "整个收藏夹";
  elements.aiScopeEstimate.textContent = records.length
    ? `${scopeLabel} · 本次 ${records.length} 条 · 分 ${batches} 批 · 约 ${Math.max(1, Math.round(tokens / 1000))}k tokens`
    : "这个范围里没有书签";
  updateAiControls();
}

// ------------------------------------------------------------ ② 目录方案

async function aiGenerateTaxonomy() {
  if (state.ai.running || !state.tree) {
    return;
  }
  const records = aiScopeRecords();
  if (!records.length) {
    return;
  }
  state.ai.running = true;
  state.ai.abort = new AbortController();
  setAiStage("taxonomy");
  elements.aiTaxonomyList.replaceChildren(emptyState("正在让模型提议目录方案…"));
  setAiMessage(elements.aiTaxonomyMessage, "正在生成…");
  updateAiControls();

  try {
    const folders = state.index?.folders ?? [];
    const { system, user } = buildTaxonomyPrompt({
      folders,
      records,
      instructions: state.ai.instructions
    });
    const text = await callModel({
      system,
      user,
      signal: state.ai.abort.signal
    });
    const result = parseTaxonomyResponse(text, folders);
    if (result.failed || !result.folders.length) {
      throw new Error("模型没有给出可用的目录方案，可以再试一次");
    }
    state.ai.taxonomy = result.folders;
    state.ai.droppedFolders = new Set();
    state.ai.batchResults = {};
    state.ai.checkedIds = new Set();
    setAiMessage(
      elements.aiTaxonomyMessage,
      result.dropped ? `已丢弃 ${result.dropped} 条不合规的提议` : ""
    );
    renderAiTaxonomy();
    await saveAiSession();
  } catch (error) {
    setAiMessage(elements.aiTaxonomyMessage, error.message, "error");
    elements.aiTaxonomyList.replaceChildren(emptyState("没有拿到目录方案"));
  } finally {
    state.ai.running = false;
    state.ai.abort = null;
    updateAiControls();
  }
}

function renderAiTaxonomy() {
  if (!state.ai.taxonomy.length) {
    elements.aiTaxonomyList.replaceChildren(emptyState("还没有目录方案"));
    updateAiControls();
    return;
  }
  const existingPaths = new Set((state.index?.folders ?? []).map((folder) => folder.path));
  const fragment = document.createDocumentFragment();

  for (const folder of state.ai.taxonomy) {
    const dropped = state.ai.droppedFolders.has(folder.key);
    const row = document.createElement("div");
    row.className = `ai-taxonomy-row${dropped ? " dropped" : ""}`;

    const keep = document.createElement("input");
    keep.type = "checkbox";
    keep.checked = !dropped;
    keep.disabled = state.busy || state.ai.running;
    keep.setAttribute("aria-label", `保留目录 ${folder.name}`);
    keep.addEventListener("change", () => {
      if (keep.checked) {
        state.ai.droppedFolders.delete(folder.key);
      } else {
        state.ai.droppedFolders.add(folder.key);
      }
      renderAiTaxonomy();
      saveAiSession();
    });

    const name = document.createElement("input");
    name.type = "text";
    name.className = "ai-taxonomy-name";
    name.value = folder.name;
    name.maxLength = 80;
    name.disabled = dropped || state.busy || state.ai.running;
    name.addEventListener("change", () => {
      const next = name.value.trim();
      if (!next) {
        name.value = folder.name;
        return;
      }
      folder.name = next;
      folder.path = folder.parentPath ? `${folder.parentPath}${" > "}${next}` : next;
      // 改名可能正好撞上一个已有目录，那就不该再算新建。
      folder.isNew = !existingPaths.has(folder.path);
      renderAiTaxonomy();
      saveAiSession();
    });

    // 这一栏会原样进分类提示词（见 buildClassifyPrompt），所以是最便宜的一根
    // 调节杆：写清楚「收什么、不收什么」就能改变分类行为，不用多花一次调用。
    const description = document.createElement("input");
    description.type = "text";
    description.className = "ai-taxonomy-desc";
    description.value = folder.description || "";
    description.maxLength = 120;
    description.placeholder = "这个目录收什么（会发给模型）";
    description.disabled = dropped || state.busy || state.ai.running;
    description.title = folder.description || "写清楚收什么、不收什么，分类时模型会照着这句判断";
    description.setAttribute("aria-label", `目录 ${folder.name} 的说明`);
    description.addEventListener("change", () => {
      folder.description = description.value.replace(/\s+/g, " ").trim().slice(0, 120);
      description.value = folder.description;
      description.title = folder.description || "写清楚收什么、不收什么，分类时模型会照着这句判断";
      saveAiSession();
    });

    const parent = document.createElement("span");
    parent.className = "ai-taxonomy-parent";
    parent.textContent = folder.parentPath || "收藏夹根";
    parent.title = folder.path;

    const badge = document.createElement("span");
    badge.className = folder.isNew ? "ai-badge-new" : "ai-badge-existing";
    badge.textContent = folder.isNew ? "新建" : "已有";

    row.append(keep, name, description, parent, badge);
    fragment.append(row);
  }
  elements.aiTaxonomyList.replaceChildren(fragment);
  updateAiControls();
}

// ------------------------------------------------------------ ③ 分类

function renderAiProgress() {
  const { doneBatches, batchCount } = state.ai;
  const percent = batchCount ? Math.round((doneBatches / batchCount) * 100) : 0;
  elements.aiProgressBar.style.width = `${percent}%`;
  const failed = aiFailedBatches();
  const classified = aiAllAssignments().length;
  elements.aiProgressText.textContent = state.ai.running
    ? `正在分类 ${doneBatches} / ${batchCount} 批 · 已归类 ${classified} 条`
    : `已完成 ${doneBatches} / ${batchCount} 批 · 已归类 ${classified} 条${failed.length ? ` · ${failed.length} 批失败` : ""}`;
  elements.aiRetryFailed.hidden = state.ai.running || failed.length === 0;
  elements.aiGotoReview.hidden = state.ai.running || classified === 0;
  updateAiControls();
}

// retryOnly 时只重跑失败的批次。每批的结果按批号存，重跑直接覆盖那一格，
// 不会和上一轮的结果重复累加。
async function aiRunClassification({ retryOnly = false } = {}) {
  if (state.ai.running) {
    return;
  }
  const taxonomy = activeTaxonomy();
  if (!taxonomy.length) {
    showToast("至少要保留一个目录", "error");
    return;
  }
  const batches = batchBookmarks(aiScopeRecords(), DEFAULT_BATCH_SIZE);
  const pending = retryOnly ? aiFailedBatches() : batches.map((_, index) => index);
  if (!pending.length) {
    return;
  }
  if (!retryOnly) {
    state.ai.batchResults = {};
    state.ai.checkedIds = new Set();
    state.ai.doneBatches = 0;
  }
  state.ai.batchCount = batches.length;
  state.ai.running = true;
  state.ai.abort = new AbortController();
  const signal = state.ai.abort.signal;
  setAiStage("progress");
  renderAiProgress();

  try {
    for (const batchIndex of pending) {
      if (signal.aborted) {
        break;
      }
      const batch = batches[batchIndex];
      try {
        const { system, user } = buildClassifyPrompt({
          taxonomy,
          batch,
          instructions: state.ai.instructions
        });
        const text = await callModel({ system, user, signal });
        const result = parseClassifyResponse(text, batch, taxonomy);
        state.ai.batchResults[batchIndex] = {
          assignments: result.assignments,
          unclassifiedIds: result.unclassifiedIds,
          failed: result.failed
        };
      } catch (error) {
        if (signal.aborted) {
          break;
        }
        // 单批失败不该中断整趟。整批算未分类，稍后可以单独重试。
        state.ai.batchResults[batchIndex] = {
          assignments: [],
          unclassifiedIds: batch.map((record) => record.node.id),
          failed: true,
          error: error.message
        };
      }
      state.ai.doneBatches = Object.keys(state.ai.batchResults).length;
      renderAiProgress();
      await saveAiSession();
    }
  } finally {
    state.ai.running = false;
    state.ai.abort = null;
    // 高置信度的默认勾上，拿不准的默认不勾——用户的注意力该花在后者上。
    state.ai.checkedIds = new Set(
      aiAllAssignments()
        .filter((assignment) => assignment.confidence === "high")
        .map((assignment) => assignment.bookmarkId)
    );
    renderAiProgress();
    await saveAiSession();
  }

  const failed = aiFailedBatches();
  if (!signal.aborted && aiAllAssignments().length) {
    setAiStage("review");
    renderAiReview();
    if (failed.length) {
      showToast(`分类完成，但有 ${failed.length} 批失败，可以回到上一步重试`, "error");
    }
  }
}

// ------------------------------------------------------------ ④ 审阅

function createAiReviewRow(bookmarkId, { reason = "", targetPath = "", checkable = true } = {}) {
  const record = state.bookmarkById.get(bookmarkId);
  const row = document.createElement("div");
  row.className = "ai-row";

  const check = document.createElement("input");
  check.type = "checkbox";
  check.checked = state.ai.checkedIds.has(bookmarkId);
  check.disabled = !checkable || state.busy || state.ai.running;
  check.setAttribute("aria-label", `确认 ${record?.node.title ?? bookmarkId}`);
  check.addEventListener("change", () => {
    if (check.checked) {
      state.ai.checkedIds.add(bookmarkId);
    } else {
      state.ai.checkedIds.delete(bookmarkId);
    }
    updateAiReviewSummary();
    saveAiSession();
  });
  if (!checkable) {
    check.style.visibility = "hidden";
  }

  const url = record?.node.url ?? "";
  const title = document.createElement(isOpenableUrl(url) ? "a" : "span");
  title.className = "ai-row-link";
  title.textContent = record?.node.title || url || bookmarkId;
  title.title = `${record?.node.title ?? ""}\n${url}`;
  if (isOpenableUrl(url)) {
    title.href = url;
    title.target = "_blank";
    title.rel = "noopener noreferrer";
  }

  const from = document.createElement("span");
  from.className = "tree-meta";
  from.textContent = record?.folderPath ?? "";
  from.title = record?.folderPath ?? "";

  const to = document.createElement("span");
  to.className = "tree-meta";
  to.textContent = targetPath ? `→ ${targetPath}` : "";
  to.title = targetPath;

  const why = document.createElement("span");
  why.className = "ai-reason";
  why.textContent = reason;
  why.title = reason;

  row.append(check, title, from, to, why);
  return row;
}

function createAiGroup({ id, title, tone, count, defaultExpanded = false, bodyBuilder, groupIds }) {
  // 记的是「用户有没有把这一组从默认状态翻过来」，不是「是不是展开」。
  // 不确定的那组默认展开、目标目录组默认折叠，两种默认方向共用同一套开关。
  const expanded = defaultExpanded !== state.ai.toggledGroups.has(id);
  const block = document.createElement("div");
  block.className = `ai-group${tone ? ` ${tone}` : ""}`;

  const head = document.createElement("div");
  head.className = "ai-group-head";

  if (groupIds) {
    const checked = groupIds.filter((bookmarkId) => state.ai.checkedIds.has(bookmarkId)).length;
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = checked === groupIds.length && groupIds.length > 0;
    toggle.indeterminate = checked > 0 && checked < groupIds.length;
    toggle.disabled = state.busy || state.ai.running;
    toggle.setAttribute("aria-label", `整组确认 ${title}`);
    toggle.addEventListener("change", () => {
      for (const bookmarkId of groupIds) {
        if (toggle.checked) {
          state.ai.checkedIds.add(bookmarkId);
        } else {
          state.ai.checkedIds.delete(bookmarkId);
        }
      }
      renderAiReview();
      saveAiSession();
    });
    head.append(toggle);
  }

  const label = document.createElement("span");
  label.className = "ai-group-title";
  label.textContent = title;
  label.title = title;

  const meta = document.createElement("span");
  meta.className = "tree-meta";
  meta.textContent = `${count} 条`;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary";
  button.textContent = expanded ? "收起" : "展开";
  button.addEventListener("click", () => {
    if (state.ai.toggledGroups.has(id)) {
      state.ai.toggledGroups.delete(id);
    } else {
      state.ai.toggledGroups.add(id);
    }
    renderAiReview();
  });

  head.append(label, meta, button);
  block.append(head);

  if (expanded) {
    const body = document.createElement("div");
    body.className = "ai-group-body";
    body.append(...bodyBuilder());
    block.append(body);
  }
  return block;
}

function renderAiReview() {
  const taxonomy = activeTaxonomy();
  const byKey = new Map(taxonomy.map((folder) => [folder.key, folder]));
  const grouped = groupAssignmentsByTarget(aiAllAssignments(), taxonomy);
  const fragment = document.createDocumentFragment();

  // 拿不准的排最前、默认展开、默认不勾——这一组才是真正需要人看的。
  if (grouped.lowConfidence.length) {
    const ids = grouped.lowConfidence.map((assignment) => assignment.bookmarkId);
    fragment.append(
      createAiGroup({
        id: "uncertain",
        title: "不太确定的",
        tone: "ai-group-uncertain",
        count: ids.length,
        groupIds: ids,
        defaultExpanded: true,
        bodyBuilder: () =>
          grouped.lowConfidence.map((assignment) =>
            createAiReviewRow(assignment.bookmarkId, {
              reason: assignment.reason,
              targetPath: byKey.get(assignment.key)?.path ?? ""
            })
          )
      })
    );
  }

  for (const target of grouped.byTarget) {
    const ids = target.items.map((assignment) => assignment.bookmarkId);
    fragment.append(
      createAiGroup({
        id: `target:${target.key}`,
        title: target.path,
        count: ids.length,
        groupIds: ids,
        bodyBuilder: () =>
          target.items.map((assignment) =>
            createAiReviewRow(assignment.bookmarkId, { reason: assignment.reason })
          )
      })
    );
  }

  const unclassified = aiAllUnclassifiedIds();
  if (unclassified.length) {
    fragment.append(
      createAiGroup({
        id: "unclassified",
        title: "未分类（模型没有给出判断，不会移动）",
        tone: "ai-group-unclassified",
        count: unclassified.length,
        bodyBuilder: () =>
          unclassified.map((bookmarkId) => createAiReviewRow(bookmarkId, { checkable: false }))
      })
    );
  }

  elements.aiReviewView.replaceChildren(
    fragment.childNodes.length ? fragment : emptyState("没有可供审阅的结果")
  );
  updateAiReviewSummary();
}

function updateAiReviewSummary() {
  const total = aiAllAssignments().length;
  elements.aiReviewSummary.textContent = `已确认 ${state.ai.checkedIds.size} 条 / 共 ${total} 条建议`;
  updateAiControls();
}

// ------------------------------------------------------------ 执行

async function aiExecute() {
  if (state.busy || state.ai.running) {
    return;
  }
  const taxonomy = activeTaxonomy();
  const byKey = new Map(taxonomy.map((folder) => [folder.key, folder]));
  const chosen = aiAllAssignments().filter(
    (assignment) => state.ai.checkedIds.has(assignment.bookmarkId) && byKey.has(assignment.key)
  );
  if (!chosen.length) {
    showToast("还没有确认任何书签", "error");
    return;
  }

  const usedKeys = new Set(chosen.map((assignment) => assignment.key));
  const newFolders = [...usedKeys].filter((key) => byKey.get(key)?.isNew).length;
  const confirmText = [
    `即将移动 ${chosen.length} 条书签到 ${usedKeys.size} 个目录。`,
    newFolders ? `其中 ${newFolders} 个目录会新建。` : "",
    "完成后可以一键撤销整次整理。"
  ]
    .filter(Boolean)
    .join("\n");
  if (!window.confirm(confirmText)) {
    return;
  }

  if (elements.aiBackupFirst.checked) {
    setBusy(true, "正在生成 HTML 备份");
    try {
      await downloadBackup(await chrome.bookmarks.getTree());
    } catch (error) {
      setBusy(false);
      showToast(`备份失败，已取消执行：${error.message}`, "error");
      return;
    }
    setBusy(false);
  }

  const keyToFolderId = new Map();
  await executePlan({
    kind: "ai-organize",
    prepare: async () => {
      const created = [];
      const tree = await chrome.bookmarks.getTree();
      const index = buildFolderIndex(tree);
      // parentPath 在校验阶段就被限定为「已经存在的目录」，所以新建目录之间
      // 不会互相嵌套，这里用同一份 index 依次创建是安全的。
      const fallbackParent = index.recordById.get(tree[0].children?.[0]?.id);
      for (const key of usedKeys) {
        const folder = byKey.get(key);
        // parentPath 为空表示「放在收藏夹根下」，而根本身不能直接挂目录，
        // 实际落点是收藏夹栏。查重要按真实落点来，否则每跑一次就多建一个同名目录。
        const parent = folder.parentPath ? findFolder(index, parsePath(folder.parentPath)) : fallbackParent;
        if (!parent) {
          throw new Error(`找不到「${folder.path}」的父目录`);
        }
        const existing = findFolder(index, [...parent.parts, folder.name]);
        if (existing) {
          keyToFolderId.set(key, existing.node.id);
          continue;
        }
        const node = await chrome.bookmarks.create({ parentId: parent.node.id, title: folder.name });
        keyToFolderId.set(key, node.id);
        created.push(node.id);
      }
      return created;
    },
    buildPlan: (tree) =>
      planGroupedMoves(
        tree,
        chosen.map((assignment) => ({
          bookmarkId: assignment.bookmarkId,
          targetFolderId: keyToFolderId.get(assignment.key)
        }))
      ),
    describeSuccess: (transaction) =>
      `AI 整理完成：${transaction.totals.bookmarks} 条书签 → ${transaction.totals.folders ?? usedKeys.size} 个目录`,
    onSettled: (completed) => {
      if (completed) {
        resetAiSession();
      }
    }
  });
}

// ------------------------------------------------------------ 会话存取

function resetAiSession() {
  state.ai.stage = "scope";
  state.ai.taxonomy = [];
  state.ai.droppedFolders = new Set();
  state.ai.batchResults = {};
  state.ai.batchCount = 0;
  state.ai.doneBatches = 0;
  state.ai.checkedIds = new Set();
  state.ai.toggledGroups = new Set();
  chrome.storage.local.remove("aiSession").catch(() => {});
  renderAiPanel();
  renderAiScopeTree();
}

async function saveAiSession() {
  try {
    await chrome.storage.local.set({
      aiSession: {
        stage: state.ai.stage,
        scopeFolderIds: [...state.ai.scopeFolderIds],
        taxonomy: state.ai.taxonomy,
        droppedFolders: [...state.ai.droppedFolders],
        batchResults: state.ai.batchResults,
        batchCount: state.ai.batchCount,
        doneBatches: state.ai.doneBatches,
        checkedIds: [...state.ai.checkedIds]
      }
    });
  } catch {
    // 存不下只影响「关掉页面还能接着看」，不该打断正在跑的分类。
  }
}

function readAiSession(stored) {
  const session = stored?.aiSession;
  if (!session || typeof session !== "object") {
    return;
  }
  state.ai.stage = ["scope", "taxonomy", "progress", "review"].includes(session.stage)
    ? session.stage
    : "scope";
  // 旧版本存的是单个 scopeFolderId，读回来当成只勾了那一个目录。
  state.ai.scopeFolderIds = new Set(
    Array.isArray(session.scopeFolderIds)
      ? session.scopeFolderIds
      : [session.scopeFolderId].filter(Boolean)
  );
  state.ai.taxonomy = Array.isArray(session.taxonomy) ? session.taxonomy : [];
  state.ai.droppedFolders = new Set(Array.isArray(session.droppedFolders) ? session.droppedFolders : []);
  state.ai.batchResults = session.batchResults && typeof session.batchResults === "object" ? session.batchResults : {};
  state.ai.batchCount = Number(session.batchCount) || 0;
  state.ai.doneBatches = Number(session.doneBatches) || 0;
  state.ai.checkedIds = new Set(Array.isArray(session.checkedIds) ? session.checkedIds : []);
  // 分类跑到一半被关掉的话，回来停在进度页，让用户自己决定重试还是直接看结果。
  if (state.ai.stage === "progress" && !aiAllAssignments().length && !state.ai.taxonomy.length) {
    state.ai.stage = "scope";
  }
}

function bindAiEvents() {
  renderProviderOptions();
  renderBaseUrlPresets();
  elements.aiProvider.addEventListener("change", () => {
    const preset = findPreset(elements.aiProvider.value);
    if (preset?.baseUrl) {
      elements.aiBaseUrl.value = preset.baseUrl;
    }
    // 换了供应商，上一家的模型列表就作废了。
    setModelChoices([]);
  });
  // 只填了域名的话在离开输入框时补全，省得反复提示「要填到 /v1」。
  elements.aiBaseUrl.addEventListener("blur", () => {
    elements.aiBaseUrl.value = completeBaseUrl(elements.aiBaseUrl.value);
  });
  elements.aiFetchModels.addEventListener("click", fetchModelList);
  elements.aiSettingsButton.addEventListener("click", openAiConfig);
  elements.aiConfigCancel.addEventListener("click", closeAiConfig);
  elements.aiConfig.addEventListener("submit", saveAiConfig);
  elements.aiPlanButton.addEventListener("click", aiGenerateTaxonomy);
  elements.aiScopeSearch.addEventListener("input", debounce(renderAiScopeTree, SEARCH_DEBOUNCE_MS));
  for (const box of [elements.aiInstructionsScope, elements.aiInstructionsTaxonomy]) {
    box.addEventListener("input", () => setAiInstructions(box.value, box));
  }
  elements.aiTaxonomyBack.addEventListener("click", () => setAiStage("scope"));
  elements.aiClassifyButton.addEventListener("click", () => aiRunClassification());
  elements.aiStopButton.addEventListener("click", () => state.ai.abort?.abort());
  elements.aiRetryFailed.addEventListener("click", () => aiRunClassification({ retryOnly: true }));
  elements.aiGotoReview.addEventListener("click", () => {
    setAiStage("review");
    renderAiReview();
  });
  elements.aiExecuteButton.addEventListener("click", aiExecute);
  elements.aiRestartButton.addEventListener("click", () => {
    if (window.confirm("重新开始会丢掉当前的目录方案和分类结果，确定吗？")) {
      resetAiSession();
    }
  });
}

function bindEvents() {
  bindTabs();
  bindAiEvents();
  elements.rowLines.addEventListener("change", () => {
    applyRowLines(elements.rowLines.value);
    chrome.storage.local.set({ rowLines: state.rowLines }).catch(() => {});
  });
  elements.sourceSearch.addEventListener("input", debounce(renderSourceTree, SEARCH_DEBOUNCE_MS));
  elements.targetSearch.addEventListener("input", debounce(renderTargetTree, SEARCH_DEBOUNCE_MS));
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
  elements.refreshButton.addEventListener("click", refreshFromNotice);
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

// 0.4.0 只存单条 lastTransaction，这里升级成最多 5 条的撤销栈。
function readTransactions(stored) {
  const raw = Array.isArray(stored.transactions)
    ? stored.transactions
    : [stored.lastTransaction].filter(Boolean);
  // 事务的每一步都要遍历 operations，缺了它的条目一律丢弃，免得初始化整个崩掉。
  return raw.filter((transaction) => transaction && Array.isArray(transaction.operations)).slice(0, TRANSACTION_LIMIT);
}

async function init() {
  bindEvents();
  watchExternalChanges();
  try {
    const stored = await chrome.storage.local.get([
      "history",
      "transactions",
      "lastTransaction",
      "batchRecentTargetIds",
      "batchSelectedIds",
      "batchTargetId",
      "rowLines",
      "aiConfig",
      "aiInstructions",
      "aiSession",
      "bridgeEnabled"
    ]);
    state.history = Array.isArray(stored.history) ? stored.history : [];
    state.transactions = readTransactions(stored);
    state.recentTargetIds = Array.isArray(stored.batchRecentTargetIds) ? stored.batchRecentTargetIds : [];
    state.selectedIds = new Set(Array.isArray(stored.batchSelectedIds) ? stored.batchSelectedIds : []);
    state.selectedTargetId = stored.batchTargetId ?? null;
    applyRowLines(stored.rowLines);
    state.ai.config = stored.aiConfig ?? null;
    setAiInstructions(stored.aiInstructions ?? "");
    readAiSession(stored);
    if (!Array.isArray(stored.transactions)) {
      await persistTransactions();
      await chrome.storage.local.remove("lastTransaction");
    }
    renderHistory();
    updateUndoButton();
    // refreshBookmarks 会剔除已经不存在的书签和目录，恢复的选择也走同一条路径。
    await refreshBookmarks();
    // 书签读完才能渲染范围树和审阅行（它们要按 id 查记录）。
    renderAiTaxonomy();
    renderAiReview();
    renderAiProgress();
    renderAiPanel();
    if (state.selectedIds.size) {
      showToast(`已恢复上次的 ${state.selectedIds.size} 条选择`);
    }

    const bridgeEnabled = stored.bridgeEnabled !== false;
    if (elements.bridgeToggle) {
      elements.bridgeToggle.checked = bridgeEnabled;
    }
    const bridgeHandle = initBridgeClient({
      initialEnabled: bridgeEnabled,
      onStatusChange: ({ connected, enabled }) => {
        if (elements.bridgeStatus) {
          if (!enabled) {
            elements.bridgeStatus.className = "bridge-status disabled";
            if (elements.bridgeLabel) elements.bridgeLabel.textContent = "AI 助手已关闭";
          } else if (connected) {
            elements.bridgeStatus.className = "bridge-status connected";
            if (elements.bridgeLabel) elements.bridgeLabel.textContent = "AI 助手已连接";
          } else {
            elements.bridgeStatus.className = "bridge-status disconnected";
            if (elements.bridgeLabel) elements.bridgeLabel.textContent = "AI 助手未连接";
          }
        }
        if (elements.bridgeToggle) {
          elements.bridgeToggle.checked = enabled;
        }
      },
      executePlan,
      undoTransaction,
      undoTarget,
      downloadBackup,
      refreshBookmarks,
      showToast
    });

    elements.bridgeToggle?.addEventListener("change", (event) => {
      const enabled = event.target.checked;
      chrome.storage.local.set({ bridgeEnabled: enabled }).catch(() => {});
      bridgeHandle.setEnabled(enabled);
      if (!enabled) {
        showToast("已关闭本地 AI 助手连接", "normal");
      } else {
        showToast("正在连接本地 AI 助手...", "normal");
      }
    });
  } catch (error) {
    elements.syncStatus.textContent = "无法读取 Edge 收藏夹";
    showToast(`初始化失败：${error.message}`, "error");
  }
}

init();
