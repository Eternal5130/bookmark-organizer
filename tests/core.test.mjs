import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFolderIndex,
  countDescendants,
  findDuplicateBookmarks,
  findFolder,
  findUndoTarget,
  flattenBookmarks,
  normalizeUrl,
  orderOperationsForRollback,
  planBookmarkMoves,
  treeToNetscapeHtml
} from "../src/core.js";

function folder(id, title, children = [], parentId = "0", index = 0) {
  const node = { id, title, parentId, index, children };
  children.forEach((child, childIndex) => {
    child.parentId = id;
    child.index = childIndex;
  });
  return node;
}

function bookmark(id, title, url, dateAdded = 1700000000000) {
  return { id, title, url, dateAdded };
}

function sampleTree() {
  const ai = folder("4", "AI相关", [bookmark("5", "AI A", "https://a.example")]);
  const sd = folder("6", "Stable Diffusion", [bookmark("7", "SD", "https://sd.example")]);
  const misc = folder("3", "杂类", [ai, sd]);
  const entertainment = folder("2", "娱乐", [misc]);
  const target = folder("8", "目标", [bookmark("9", "Existing", "https://existing.example")]);
  const bar = folder("1", "收藏夹栏", [entertainment, target]);
  return [folder("0", "", [bar], undefined)];
}

test("indexes folders and counts descendants", () => {
  const tree = sampleTree();
  const index = buildFolderIndex(tree);
  assert.equal(index.folders.length, 6);
  assert.equal(findFolder(index, ["收藏夹栏", "娱乐", "杂类"]).node.id, "3");
  assert.deepEqual(countDescendants(tree[0]), { bookmarks: 3, folders: 6 });
});

test("resolves folder records by id and matches countDescendants", () => {
  const tree = sampleTree();
  const index = buildFolderIndex(tree);
  assert.equal(index.recordById.get("3").path, "收藏夹栏 > 娱乐 > 杂类");
  assert.equal(index.recordById.has("5"), false, "书签不应进入目录索引");
  for (const record of index.folders) {
    assert.deepEqual(record.counts, countDescendants(record.node), `${record.path} 的计数应与逐棵遍历一致`);
  }
});

test("flattens bookmarks with their folder paths and ancestors", () => {
  const tree = sampleTree();
  const records = flattenBookmarks(tree);
  assert.equal(records.length, 3);
  assert.equal(records[0].folderPath, "收藏夹栏 > 娱乐 > 杂类 > AI相关");
  assert.deepEqual(records[0].folderIds, ["1", "2", "3", "4"]);
});

test("plans selected bookmark moves into an existing folder", () => {
  const plan = planBookmarkMoves(sampleTree(), new Set(["5", "7"]), "收藏夹栏 > 目标");
  assert.equal(plan.valid, true);
  assert.equal(plan.operations.length, 2);
  assert.equal(plan.totals.bookmarks, 2);
  assert.equal(plan.operations[0].targetParentId, "8");
  assert.equal(plan.operations[0].oldParentId, "4");
});

test("skips selected bookmarks already in the target folder", () => {
  const plan = planBookmarkMoves(sampleTree(), ["5", "9"], "收藏夹栏 > 目标");
  assert.equal(plan.valid, true);
  assert.equal(plan.totals.selected, 2);
  assert.equal(plan.totals.bookmarks, 1);
  assert.equal(plan.totals.skippedSameFolder, 1);
});

test("rejects missing targets and stale bookmark selections", () => {
  const plan = planBookmarkMoves(sampleTree(), ["5", "missing"], "收藏夹栏 > 不存在");
  assert.equal(plan.valid, false);
  assert.equal(plan.errors.length, 2);
  assert.match(plan.errors[0], /目标目录/);
  assert.deepEqual(plan.missingIds, ["missing"]);
});

test("orders sibling rollback operations by their original index", () => {
  const operations = [
    { sourceId: "third", oldParentId: "1", oldIndex: 2, moved: true, rolledBack: false },
    { sourceId: "first", oldParentId: "1", oldIndex: 0, moved: true, rolledBack: false },
    { sourceId: "other", oldParentId: "2", oldIndex: 0, moved: true, rolledBack: false },
    { sourceId: "done", oldParentId: "1", oldIndex: 1, moved: true, rolledBack: true }
  ];
  assert.deepEqual(
    orderOperationsForRollback(operations).map((operation) => operation.sourceId),
    ["first", "third", "other"]
  );
});

test("exports importable Netscape HTML with escaped values", () => {
  const tree = [folder("0", "", [folder("1", "收藏夹栏", [bookmark("2", "A & B", "https://example.com/?a=1&b=2")])], undefined)];
  const html = treeToNetscapeHtml(tree);
  assert.match(html, /NETSCAPE-Bookmark-file-1/);
  assert.match(html, /A &amp; B/);
  assert.match(html, /a=1&amp;b=2/);
});

test("normalizes away protocol, www, trailing slash and hash", () => {
  const canonical = "example.com/docs";
  assert.equal(normalizeUrl("https://example.com/docs"), canonical);
  assert.equal(normalizeUrl("http://example.com/docs"), canonical);
  assert.equal(normalizeUrl("https://www.example.com/docs/"), canonical);
  assert.equal(normalizeUrl("https://EXAMPLE.com/docs#section"), canonical);
  assert.equal(normalizeUrl("https://example.com"), "example.com");
});

test("keeps query strings and path case so different pages stay distinct", () => {
  assert.notEqual(normalizeUrl("https://example.com/p?id=1"), normalizeUrl("https://example.com/p?id=2"));
  assert.notEqual(normalizeUrl("https://example.com/Docs"), normalizeUrl("https://example.com/docs"));
  assert.equal(normalizeUrl("not a url"), "not a url");
  assert.equal(normalizeUrl(undefined), "");
});

test("groups duplicates by normalized url and keeps the oldest copy", () => {
  const tree = [folder("0", "", [folder("1", "收藏夹栏", [
    folder("2", "A", [
      bookmark("10", "旧的", "https://example.com/docs", 100),
      bookmark("11", "唯一的", "https://unique.example", 100)
    ]),
    folder("3", "B", [
      bookmark("12", "新的", "http://www.example.com/docs/", 300),
      bookmark("13", "更新的", "https://example.com/docs#top", 200)
    ])
  ])], undefined)];

  const groups = findDuplicateBookmarks(tree);
  assert.equal(groups.length, 1, "只有一组重复");
  assert.equal(groups[0].key, "example.com/docs");
  assert.equal(groups[0].keeper.node.id, "10", "保留 dateAdded 最早的一条");
  assert.deepEqual(groups[0].extras.map((record) => record.node.id), ["13", "12"]);
});

test("reports no duplicates when every url is distinct", () => {
  assert.deepEqual(findDuplicateBookmarks(sampleTree()), []);
});

test("undo only unwinds the newest transaction still in place", () => {
  const complete = { id: "c", status: "complete" };
  assert.equal(findUndoTarget([complete]), complete);
  assert.equal(findUndoTarget([{ id: "b", status: "undone" }, complete]), complete, "跳过已经撤销的事务");
  assert.equal(findUndoTarget([]), null);
  assert.equal(findUndoTarget(undefined), null);
});

test("undo refuses to skip over uncertain transactions", () => {
  const complete = { id: "c", status: "complete" };
  for (const blocking of ["in_progress", "undo_failed", "rollback_failed"]) {
    assert.equal(findUndoTarget([{ id: "x", status: blocking }, complete]), null, `${blocking} 应挡住更旧的事务`);
  }
});
