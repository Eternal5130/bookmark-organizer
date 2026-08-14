import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_INSTRUCTIONS_LENGTH,
  batchBookmarks,
  buildClassifyPrompt,
  buildTaxonomyPrompt,
  estimateTokens,
  extractJson,
  groupAssignmentsByTarget,
  parseClassifyResponse,
  parseTaxonomyResponse,
  sampleEvenly,
  topHosts
} from "../src/ai.js";

function record(id, title, url, folderPath = "收藏夹栏") {
  return { node: { id, title, url }, folderPath };
}

const TAXONOMY = [
  { key: "t1", name: "前端工具", parentPath: "收藏夹栏", path: "收藏夹栏 > 前端工具", isNew: false },
  { key: "t2", name: "影视资源", parentPath: "", path: "影视资源", isNew: true }
];

test("extracts json from bare text, fenced blocks and surrounding prose", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('```\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('好的，这是结果：\n{"a":1}\n希望有帮助'), { a: 1 });
  assert.deepEqual(extractJson("[1,2]"), [1, 2]);
});

test("returns null instead of throwing when nothing parses", () => {
  assert.equal(extractJson("完全不是 JSON"), null);
  assert.equal(extractJson(""), null);
  assert.equal(extractJson(undefined), null);
  assert.equal(extractJson('{"broken":'), null);
  // 标量不算结果——调用方期待对象或数组。
  assert.equal(extractJson("42"), null);
});

test("splits bookmarks into batches of the requested size", () => {
  const records = Array.from({ length: 7 }, (_, index) => record(String(index), `第${index}条`, "https://example.com"));
  assert.deepEqual(batchBookmarks(records, 3).map((batch) => batch.length), [3, 3, 1]);
  assert.deepEqual(batchBookmarks(records, 100).map((batch) => batch.length), [7]);
  assert.deepEqual(batchBookmarks([], 3), []);
});

test("samples evenly across the whole list rather than taking a prefix", () => {
  const records = Array.from({ length: 100 }, (_, index) => record(String(index), `第${index}条`, "https://example.com"));
  assert.equal(sampleEvenly(records, 100).length, 100);
  const sampled = sampleEvenly(records, 10);
  assert.equal(sampled.length, 10);
  assert.equal(sampled[0].node.id, "0");
  // 取前 10 条的话最后一个会是 "9"；均匀抽样必须够到列表尾部。
  assert.equal(sampled.at(-1).node.id, "90");
});

test("counts the most common hosts ignoring www", () => {
  const records = [
    record("1", "A", "https://www.bilibili.com/a"),
    record("2", "B", "https://bilibili.com/b"),
    record("3", "C", "https://github.com/c"),
    record("4", "D", "not a url")
  ];
  assert.deepEqual(topHosts(records), [
    { host: "bilibili.com", count: 2 },
    { host: "github.com", count: 1 }
  ]);
});

test("estimates tokens higher for CJK than for ascii of the same length", () => {
  assert.ok(estimateTokens("中文标题") > estimateTokens("abcd"));
  assert.equal(estimateTokens(""), 0);
});

test("accepts a taxonomy and hands each folder a stable key", () => {
  const existing = [{ path: "收藏夹栏" }, { path: "收藏夹栏 > 前端工具" }];
  const result = parseTaxonomyResponse(
    '{"folders":[{"name":"前端工具","parentPath":"收藏夹栏","description":"构建与调试"},{"name":"影视资源","parentPath":"","description":"看片"}]}',
    existing
  );
  assert.equal(result.failed, false);
  assert.deepEqual(result.folders.map((folder) => folder.key), ["t1", "t2"]);
  assert.equal(result.folders[0].path, "收藏夹栏 > 前端工具");
  assert.equal(result.folders[0].isNew, false, "已经存在的目录不该标成新建");
  assert.equal(result.folders[1].isNew, true);
});

test("drops taxonomy entries with empty names, unknown parents or duplicate paths", () => {
  const existing = [{ path: "收藏夹栏" }];
  const result = parseTaxonomyResponse(
    `{"folders":[
      {"name":"","parentPath":"收藏夹栏"},
      {"name":"悬空","parentPath":"根本不存在的目录"},
      {"name":"工具","parentPath":"收藏夹栏"},
      {"name":"工具","parentPath":"收藏夹栏"}
    ]}`,
    existing
  );
  assert.equal(result.folders.length, 1);
  assert.equal(result.folders[0].path, "收藏夹栏 > 工具");
  assert.equal(result.dropped, 3);
});

test("flags an unparseable taxonomy response instead of throwing", () => {
  const result = parseTaxonomyResponse("模型今天不想输出 JSON", []);
  assert.equal(result.failed, true);
  assert.deepEqual(result.folders, []);
});

test("maps classified positions back to real bookmark ids", () => {
  const batch = [record("aa", "A", "https://a.example"), record("bb", "B", "https://b.example")];
  const result = parseClassifyResponse(
    '{"items":[{"n":1,"key":"t1","confidence":"high","reason":"打包工具"},{"n":2,"key":"t2","confidence":"low"}]}',
    batch,
    TAXONOMY
  );
  assert.equal(result.failed, false);
  assert.deepEqual(result.assignments.map((item) => [item.bookmarkId, item.key, item.confidence]), [
    ["aa", "t1", "high"],
    ["bb", "t2", "low"]
  ]);
  assert.equal(result.assignments[0].reason, "打包工具");
  assert.deepEqual(result.unclassifiedIds, []);
});

// 防幻觉的核心：越界的序号和编造的目录 key 都必须被丢掉，而且不能因此中断整批。
test("drops hallucinated positions and folder keys without failing the batch", () => {
  const batch = [record("aa", "A", "https://a.example"), record("bb", "B", "https://b.example")];
  const result = parseClassifyResponse(
    `{"items":[
      {"n":99,"key":"t1"},
      {"n":0,"key":"t1"},
      {"n":"甲","key":"t1"},
      {"n":1,"key":"t99"},
      {"n":2,"key":"t1","confidence":"high"}
    ]}`,
    batch,
    TAXONOMY
  );
  assert.equal(result.failed, false);
  assert.equal(result.dropped, 4);
  assert.deepEqual(result.assignments.map((item) => item.bookmarkId), ["bb"]);
  // 被丢掉的那条没有归宿，应当落进未分类而不是凭空消失。
  assert.deepEqual(result.unclassifiedIds, ["aa"]);
});

test("keeps only the first assignment when a position repeats", () => {
  const batch = [record("aa", "A", "https://a.example")];
  const result = parseClassifyResponse(
    '{"items":[{"n":1,"key":"t1"},{"n":1,"key":"t2"}]}',
    batch,
    TAXONOMY
  );
  assert.equal(result.assignments.length, 1);
  assert.equal(result.assignments[0].key, "t1");
  assert.equal(result.dropped, 1);
});

test("treats unmentioned bookmarks as unclassified rather than guessing", () => {
  const batch = [record("aa", "A", "https://a.example"), record("bb", "B", "https://b.example")];
  const result = parseClassifyResponse('{"items":[{"n":1,"key":"t1"}]}', batch, TAXONOMY);
  assert.deepEqual(result.unclassifiedIds, ["bb"]);
});

test("sends the whole batch to unclassified when the response is unusable", () => {
  const batch = [record("aa", "A", "https://a.example"), record("bb", "B", "https://b.example")];
  const result = parseClassifyResponse("接口今天抽风了", batch, TAXONOMY);
  assert.equal(result.failed, true);
  assert.deepEqual(result.unclassifiedIds, ["aa", "bb"]);
});

test("separates low-confidence items and orders targets by size", () => {
  const assignments = [
    { bookmarkId: "1", key: "t1", confidence: "high" },
    { bookmarkId: "2", key: "t1", confidence: "high" },
    { bookmarkId: "3", key: "t2", confidence: "high" },
    { bookmarkId: "4", key: "t2", confidence: "low" },
    { bookmarkId: "5", key: "t99", confidence: "high" }
  ];
  const grouped = groupAssignmentsByTarget(assignments, TAXONOMY);
  assert.deepEqual(grouped.lowConfidence.map((item) => item.bookmarkId), ["4"]);
  assert.deepEqual(grouped.byTarget.map((target) => [target.key, target.items.length]), [["t1", 2], ["t2", 1]]);
  // 目录 key 对不上的条目在这里也不该冒出来。
  assert.equal(grouped.byTarget.some((target) => target.key === "t99"), false);
});

test("prompts carry the folder keys and numbered bookmarks the model must echo", () => {
  const batch = [record("aa", "标题甲", "https://a.example")];
  const { system, user } = buildClassifyPrompt({ taxonomy: TAXONOMY, batch });
  assert.match(system, /只能使用给定的目录 key/);
  assert.match(user, /t1：收藏夹栏 > 前端工具/);
  assert.match(user, /1\. 标题甲 \| https:\/\/a\.example/);

  const taxonomyPrompt = buildTaxonomyPrompt({
    folders: [{ path: "收藏夹栏", counts: { bookmarks: 3 } }],
    records: batch
  });
  assert.match(taxonomyPrompt.user, /收藏夹栏（3 条）/);
  assert.match(taxonomyPrompt.user, /a\.example：1 条/);
});

test("carries the user's extra instructions into both prompts", () => {
  const batch = [record("aa", "标题甲", "https://a.example")];
  const instructions = "按用途分，不要按技术栈分\n目录不超过 12 个";

  const taxonomyPrompt = buildTaxonomyPrompt({ folders: [], records: batch, instructions });
  assert.match(taxonomyPrompt.user, /用户的额外要求/);
  // 分行写的并列条目要保持分行，压成一行会糊在一起。
  assert.match(taxonomyPrompt.user, /按用途分，不要按技术栈分\n目录不超过 12 个/);
  // 要求排在最后一段，紧挨着「请提出目录方案」之前。
  assert.ok(taxonomyPrompt.user.indexOf("用户的额外要求") > taxonomyPrompt.user.indexOf("书签抽样"));

  const classifyPrompt = buildClassifyPrompt({ taxonomy: TAXONOMY, batch, instructions });
  assert.match(classifyPrompt.user, /用户的额外要求/);
  // 一批一百多行，要求必须收在清单之后才不会被淹掉。
  assert.ok(classifyPrompt.user.indexOf("用户的额外要求") > classifyPrompt.user.indexOf("1. 标题甲"));
});

test("omits the instruction block entirely when there is nothing to say", () => {
  const batch = [record("aa", "标题甲", "https://a.example")];
  for (const instructions of ["", "   \n  ", undefined]) {
    assert.doesNotMatch(buildTaxonomyPrompt({ records: batch, instructions }).user, /额外要求/);
    assert.doesNotMatch(buildClassifyPrompt({ taxonomy: TAXONOMY, batch, instructions }).user, /额外要求/);
  }
});

test("truncates overlong instructions instead of letting them bloat every batch", () => {
  const instructions = "很长的要求".repeat(400);
  const { user } = buildClassifyPrompt({ taxonomy: TAXONOMY, batch: [], instructions });
  const block = user.slice(user.indexOf("用户的额外要求"));
  assert.ok(block.length < MAX_INSTRUCTIONS_LENGTH + 100, "截断后应当只剩上限出头的一小段");
  assert.match(block, /…$/);
});
