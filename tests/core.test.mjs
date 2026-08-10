import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFolderIndex,
  countDescendants,
  findFolder,
  flattenBookmarks,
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

function bookmark(id, title, url) {
  return { id, title, url, dateAdded: 1700000000000 };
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
