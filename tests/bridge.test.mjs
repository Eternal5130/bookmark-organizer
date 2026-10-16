import test from "node:test";
import assert from "node:assert/strict";
import { ensureFolderPath, normalizePathParts } from "../src/bridge-client.js";
import { buildFolderIndex } from "../src/core.js";

function mockBookmarksTree() {
  return [
    {
      id: "0",
      title: "",
      children: [
        {
          id: "1",
          title: "收藏夹栏",
          parentId: "0",
          children: [
            {
              id: "10",
              title: "技术",
              parentId: "1",
              children: []
            }
          ]
        }
      ]
    }
  ];
}

test("normalizePathParts splits both slash and arrow paths", () => {
  assert.deepEqual(normalizePathParts("技术/前端/Vue"), ["技术", "前端", "Vue"]);
  assert.deepEqual(normalizePathParts("收藏夹栏 > 技术 > 前端"), ["收藏夹栏", "技术", "前端"]);
});

test("ensureFolderPath returns existing folder id if path already exists", async () => {
  const tree = mockBookmarksTree();
  const index = buildFolderIndex(tree);
  const fallbackParent = index.recordById.get("1");
  const created = [];

  const folderId = await ensureFolderPath(index, "技术", fallbackParent, created);
  assert.equal(folderId, "10");
  assert.equal(created.length, 0);
});

test("ensureFolderPath creates new folders recursively for nested missing paths", async () => {
  const tree = mockBookmarksTree();
  const index = buildFolderIndex(tree);
  const fallbackParent = index.recordById.get("1");
  const created = [];

  let nextId = 100;
  globalThis.chrome = {
    bookmarks: {
      create: async ({ parentId, title }) => {
        const id = String(nextId++);
        return { id, parentId, title, children: [] };
      }
    }
  };

  try {
    // 目标路径: "技术/前端/React" -> "前端" 与 "React" 需要新建
    const folderId = await ensureFolderPath(index, "技术/前端/React", fallbackParent, created);
    assert.equal(created.length, 2);
    assert.equal(created[0], "100"); // 前端
    assert.equal(created[1], "101"); // React
    assert.equal(folderId, "101");

    // 再次调用相同路径，应直接返回已存在的 folderId，不重复创建
    const secondCallId = await ensureFolderPath(index, "技术/前端/React", fallbackParent, created);
    assert.equal(secondCallId, "101");
    assert.equal(created.length, 2);
  } finally {
    delete globalThis.chrome;
  }
});
