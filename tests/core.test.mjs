import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFolderIndex,
  countDescendants,
  findCoveredFolders,
  findDuplicateBookmarks,
  findFolder,
  findUndoTarget,
  flattenBookmarks,
  identityToken,
  normalizeTitle,
  normalizeUrl,
  orderOperationsForRollback,
  planBookmarkMoves,
  planGroupedMoves,
  selectScopeRecords,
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

// 范围选择：sampleTree 的形状是
//   1 收藏夹栏 ├ 2 娱乐 > 3 杂类 ├ 4 AI相关(书签5)
//             │                  └ 6 SD(书签7)
//             └ 8 目标(书签9)
function scopeIds(records) {
  return records.map((record) => record.node.id);
}

test("selects scope records across several folders", () => {
  const records = flattenBookmarks(sampleTree());
  assert.deepEqual(scopeIds(selectScopeRecords(records, [])), ["5", "7", "9"], "不选目录时是全部书签");
  assert.deepEqual(scopeIds(selectScopeRecords(records, ["4"])), ["5"]);
  // 这是多选真正要解决的场景：4 在「娱乐 > 杂类」下，8 在收藏夹栏下，父级不同。
  assert.deepEqual(scopeIds(selectScopeRecords(records, ["4", "8"])), ["5", "9"]);
  assert.deepEqual(scopeIds(selectScopeRecords(records, ["3"])), ["5", "7"], "选中目录含整棵子树");
});

test("scope selection never yields a bookmark twice", () => {
  const records = flattenBookmarks(sampleTree());
  const nested = selectScopeRecords(records, ["3", "4", "6"]);
  assert.deepEqual(scopeIds(nested), ["5", "7"], "父目录和子目录同时选中不应重复计入");
  assert.deepEqual(nested, selectScopeRecords(records, ["3"]), "结果应与只选父目录一致");
});

test("scope selection tolerates unknown folder ids", () => {
  const records = flattenBookmarks(sampleTree());
  assert.deepEqual(scopeIds(selectScopeRecords(records, ["gone"])), []);
  assert.deepEqual(scopeIds(selectScopeRecords(records, ["gone", "8"])), ["9"]);
});

test("marks folders already covered by a selected ancestor", () => {
  const folders = buildFolderIndex(sampleTree()).folders;
  assert.deepEqual(findCoveredFolders(folders, []), new Set(), "没选目录时无人被覆盖");
  assert.deepEqual(findCoveredFolders(folders, ["3"]), new Set(["4", "6"]));
  assert.deepEqual(findCoveredFolders(folders, ["1"]), new Set(["2", "3", "4", "6", "8"]));
  // 8 和 2 同深度，走出 2 那棵子树之后覆盖必须失效。
  assert.deepEqual(findCoveredFolders(folders, ["2"]), new Set(["3", "4", "6"]));
  assert.deepEqual(findCoveredFolders(folders, ["4", "8"]), new Set(), "互不包含的目录谁也不覆盖谁");
  assert.deepEqual(findCoveredFolders(folders, ["3", "4"]), new Set(["4", "6"]), "自己被覆盖时不再另起一段覆盖");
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

test("plans grouped moves into several targets at once", () => {
  const plan = planGroupedMoves(sampleTree(), [
    { bookmarkId: "5", targetFolderId: "8" },
    { bookmarkId: "7", targetFolderId: "4" }
  ]);
  assert.equal(plan.valid, true);
  assert.equal(plan.operations.length, 2);
  assert.equal(plan.totals.folders, 2);
  const byId = new Map(plan.operations.map((operation) => [operation.sourceId, operation]));
  assert.equal(byId.get("5").targetParentId, "8");
  assert.equal(byId.get("7").targetParentId, "4");
  assert.equal(byId.get("7").oldParentId, "6");
});

// 整套多目标设计的前提：operation 形状和单目标完全一致，执行、回滚、按实际位置
// 校正才能原样复用。这条挂了说明两边跑偏了，不是测试本身的问题。
test("grouped and single-target plans emit the same operation shape", () => {
  const single = planBookmarkMoves(sampleTree(), ["5"], "收藏夹栏 > 目标");
  const grouped = planGroupedMoves(sampleTree(), [{ bookmarkId: "5", targetFolderId: "8" }]);
  assert.deepEqual(Object.keys(grouped.operations[0]).sort(), Object.keys(single.operations[0]).sort());
  assert.deepEqual(grouped.operations[0], single.operations[0]);
});

test("grouped plan keeps only the first assignment for a bookmark", () => {
  const plan = planGroupedMoves(sampleTree(), [
    { bookmarkId: "5", targetFolderId: "8" },
    { bookmarkId: "5", targetFolderId: "6" }
  ]);
  assert.equal(plan.operations.length, 1);
  assert.equal(plan.operations[0].targetParentId, "8");
  assert.equal(plan.totals.selected, 1);
});

test("grouped plan skips bookmarks already sitting in their target", () => {
  const plan = planGroupedMoves(sampleTree(), [
    { bookmarkId: "9", targetFolderId: "8" },
    { bookmarkId: "5", targetFolderId: "8" }
  ]);
  assert.equal(plan.valid, true);
  assert.equal(plan.totals.selected, 2);
  assert.equal(plan.totals.bookmarks, 1);
  assert.equal(plan.totals.skippedSameFolder, 1);
});

test("grouped plan rejects vanished bookmarks and vanished targets", () => {
  const plan = planGroupedMoves(sampleTree(), [
    { bookmarkId: "missing", targetFolderId: "8" },
    { bookmarkId: "5", targetFolderId: "gone" }
  ]);
  assert.equal(plan.valid, false);
  assert.deepEqual(plan.missingIds, ["missing"]);
  assert.deepEqual(plan.missingFolderIds, ["gone"]);
  assert.equal(plan.errors.length, 2);
});

test("grouped plan sorts targets by how much lands in each", () => {
  const plan = planGroupedMoves(sampleTree(), [
    { bookmarkId: "5", targetFolderId: "6" },
    { bookmarkId: "9", targetFolderId: "6" },
    { bookmarkId: "7", targetFolderId: "8" }
  ]);
  assert.deepEqual(
    plan.targets.map((target) => [target.folderId, target.count]),
    [["6", 2], ["8", 1]]
  );
  assert.equal(plan.targets[0].path, "收藏夹栏 > 娱乐 > 杂类 > Stable Diffusion");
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

test("strips tracking parameters and normalizes parameter order", () => {
  assert.equal(normalizeUrl("https://juejin.cn/post/123?share_token=abc"), "juejin.cn/post/123");
  assert.equal(normalizeUrl("https://x.com/p?utm_source=a&utm_medium=b&id=7"), "x.com/p?id=7");
  assert.equal(normalizeUrl("https://x.com/p?b=2&a=1"), normalizeUrl("https://x.com/p?a=1&b=2"));
  // 查询串会经过 searchParams 重建，顺带把百分号编码解开——编码差异不再造成误判。
  assert.equal(normalizeUrl("https://x.com/s?q=%E4%B8%AD"), "x.com/s?q=中");
});

test("derives an identity token from repo name or registrable domain", () => {
  assert.equal(identityToken("https://github.com/localsend/localsend"), "localsend");
  assert.equal(identityToken("https://localsend.org/zh-CN"), "localsend");
  assert.equal(identityToken("https://github.com/ZGGSONG/STranslate"), "stranslate");
  assert.equal(identityToken("https://github.com/STranslate/STranslate"), "stranslate");
  assert.equal(identityToken("https://gitee.com/dotnetchina/SmartSQL.git"), "smartsql");
  assert.equal(identityToken("https://civitai.com/"), "civitai");
  assert.equal(identityToken("https://civitai.red/"), "civitai");
});

test("identity token skips compound suffixes and low-signal hosts", () => {
  assert.equal(identityToken("https://www.kaspersky.com.cn/free-antivirus"), "kaspersky");
  // 用户名在子域上的托管平台，否则所有 *.github.io 会挤成一个 github 组。
  assert.equal(identityToken("https://xiangjianan.github.io/lks/"), "xiangjianan");
  assert.equal(identityToken("https://ip-geoaddress-generator.pages.dev/"), "ip-geoaddress-generator");
  // 主体太短的一律丢弃，顺带解决 docs.qq.com / mp.weixin.qq.com 这一票。
  assert.equal(identityToken("https://docs.qq.com/doc/DV1d1T1VSYkFVbEpp"), null);
  assert.equal(identityToken("https://mp.weixin.qq.com/s/abc"), null);
  assert.equal(identityToken("javascript:void(0)"), null);
  assert.equal(identityToken("not a url"), null);
});

test("normalizes titles by stripping site suffixes, case and punctuation", () => {
  assert.equal(
    normalizeTitle("GitHub - Comfy-Org/ComfyUI: 最强大的图形界面 · GitHub"),
    normalizeTitle("GitHub - Comfy-Org/ComfyUI: 最强大的图形界面")
  );
  // 同一个站换了域名，标题只差一个空格。
  assert.equal(
    normalizeTitle("PikPak介绍 | PikPak - 极速秒存的私密云盘"),
    normalizeTitle("PikPak 介绍 | PikPak - 极速秒存的私密云盘")
  );
  assert.equal(normalizeTitle("熊猫磁力最新地址发布页"), normalizeTitle("熊猫磁力最新地址发布页"));
  assert.equal(normalizeTitle("短"), "", "太短的标题不参与分组");
  assert.equal(normalizeTitle(undefined), "");
});

test("groups bookmarks that share an identity token across domains", () => {
  const tree = [folder("0", "", [folder("1", "收藏夹栏", [
    bookmark("10", "Civitai | Stable Diffusion models", "https://civitai.com/", 100),
    bookmark("11", "Civitai | Discover and Create AI Art", "https://civitai.red/", 200),
    bookmark("12", "别的站", "https://unrelated-site.example/", 300)
  ])], undefined)];

  const groups = findDuplicateBookmarks(tree);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].rule, "identity");
  assert.equal(groups[0].key, "civitai");
  assert.deepEqual(groups[0].records.map((record) => record.node.id), ["10", "11"]);
  assert.equal(groups[0].collapsed, false);
});

test("groups titles where one is a prefix of the other", () => {
  const tree = [folder("0", "", [folder("1", "收藏夹栏", [
    bookmark("10", "Chub", "https://chub.ai/search", 100),
    bookmark("11", "Chub - * with tags", "https://characterhub.org/?search=", 200)
  ])], undefined)];

  const groups = findDuplicateBookmarks(tree);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].rule, "title");
  assert.deepEqual(groups[0].records.map((record) => record.node.id), ["10", "11"]);
});

test("keeps only the hardest rule when two rules produce the same member set", () => {
  const tree = [folder("0", "", [folder("1", "收藏夹栏", [
    bookmark("10", "同一页", "https://example.com/docs", 100),
    bookmark("11", "同一页的另一份", "https://www.example.com/docs/", 200)
  ])], undefined)];

  // url 和 identity 会得到同一对书签，只应保留 url 这条更硬的规则。
  const groups = findDuplicateBookmarks(tree);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].rule, "url");
});

test("collapses any oversized group regardless of which rule found it", () => {
  const many = Array.from({ length: 7 }, (_, position) =>
    bookmark(String(20 + position), `页${position}`, `https://platform.example/p${position}`, 100 + position)
  );
  const few = Array.from({ length: 3 }, (_, position) =>
    bookmark(String(40 + position), `条${position}`, `https://meowvps.example/t${position}`, 100 + position)
  );
  // 标题前缀合并很容易滚很大。真实书签里有一条标题就叫「GitHub」，其余几百条以
  // 「GitHub - 」开头，全被那条裸标题当种子并进了同一组。这里照着复现：只有存在
  // 一条恰好等于公共前缀的标题，合并才会发生——彼此并列的兄弟标题是不会互相并的。
  const sharedPrefix = [
    bookmark("60", "公共前缀标题", "https://site0.example/", 100),
    ...Array.from({ length: 5 }, (_, position) =>
      bookmark(String(61 + position), `公共前缀标题 第${position}篇`, `https://site${position + 1}.example/`, 101 + position)
    )
  ];
  const tree = [folder("0", "", [folder("1", "收藏夹栏", [...many, ...few, ...sharedPrefix])], undefined)];

  const groups = findDuplicateBookmarks(tree);
  const platform = groups.find((group) => group.rule === "identity" && group.key === "platform");
  const small = groups.find((group) => group.rule === "identity" && group.key === "meowvps");
  const byTitle = groups.find((group) => group.rule === "title");

  assert.equal(platform.records.length, 7);
  assert.equal(platform.collapsed, true);
  assert.equal(small.records.length, 3);
  assert.equal(small.collapsed, false);
  assert.equal(byTitle.records.length, 6);
  assert.equal(byTitle.collapsed, true, "标题组超过 5 条同样折叠");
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
  assert.equal(groups[0].rule, "url");
  assert.equal(groups[0].key, "example.com/docs");
  assert.equal(groups[0].records[0].node.id, "10", "最早添加的排在最前");
  assert.deepEqual(groups[0].records.map((record) => record.node.id), ["10", "13", "12"]);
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
