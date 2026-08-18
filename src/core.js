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

// ---------------------------------------------------------------- 范围选择

// 取若干个目录（含各自的整棵子树）里的书签。空集合表示不限范围，返回全部。
//
// 之所以在扁平记录表上做 some 过滤，而不是把每个目录的子树各取一份再拼起来：
// 一条书签只可能通过一次筛选，去重是免费的。于是「同时选中父目录和它的子目录」
// 不会把那批书签发两遍，结果与只选父目录完全一致，界面上就不必禁止这种勾选。
export function selectScopeRecords(records, folderIds) {
  const ids = folderIds instanceof Set ? folderIds : new Set(folderIds ?? []);
  if (!ids.size) {
    return [...records];
  }
  return records.filter((record) => record.folderIds.some((id) => ids.has(id)));
}

// 哪些目录已经被某个选中的上级目录覆盖——勾了也不会多带进来任何书签，
// 界面据此把它们标灰。folders 是 buildFolderIndex 的前序遍历结果，因此只需记住
// 「当前所处的被覆盖子树起于哪一层」，单趟扫描即可，不用挨个向上查父目录。
export function findCoveredFolders(folders, folderIds) {
  const ids = folderIds instanceof Set ? folderIds : new Set(folderIds ?? []);
  const covered = new Set();
  if (!ids.size) {
    return covered;
  }

  let coveredDepth = Infinity;
  for (const folder of folders) {
    const depth = folder.parts.length;
    // 深度回到覆盖点或更浅，说明已经走出那棵子树了。
    if (depth <= coveredDepth) {
      coveredDepth = Infinity;
    }
    if (depth > coveredDepth) {
      covered.add(folder.node.id);
    } else if (ids.has(folder.node.id)) {
      coveredDepth = depth;
    }
  }
  return covered;
}

// 只出现在跟踪场景、不影响页面内容的参数。这里保持克制：像 id / p / t / from 这种
// 在不同站点含义不同，一律不动，免得把两个真正不同的页面并成一条。
const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "spm",
  "share_token",
  "fbclid",
  "gclid",
  "msclkid",
  "hmsr",
  "ocid",
  "aldtype",
  "via",
  "ref_src",
  "ref_url",
  "scene",
  "srcid",
  "_ga"
]);

// 忽略几乎不可能改变页面内容的差异：协议、开头的 www.、末尾斜杠、# 锚点、
// 跟踪参数以及查询参数的书写顺序。其余查询参数和路径大小写一律保留。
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

  const params = [...parsed.searchParams].filter(([key]) => !TRACKING_PARAMS.has(key.toLowerCase()));
  params.sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue));
  const search = params.length ? `?${params.map(([key, val]) => `${key}=${val}`).join("&")}` : "";

  return `${host}${path}${search}`;
}

// 这些站点的路径第二段就是项目名，比域名更能代表「这是哪个东西」。
const REPO_HOSTS = new Set(["github.com", "gitee.com", "gitlab.com", "bitbucket.org"]);

// 取注册域主体时需要跳过的复合后缀。前半是国家代码域，后半是把用户名放在
// 子域上的托管平台——不列出来的话 16 个 *.github.io 会全部归成 github 一组。
// 没有引入完整 PSL：那是几百 KB 的数据，而这里只需覆盖个人书签里的常见情况。
const COMPOUND_SUFFIXES = new Set([
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "co.uk",
  "org.uk",
  "com.tw",
  "co.jp",
  "com.hk",
  "github.io",
  "gitee.io",
  "gitlab.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "hf.space",
  "koyeb.app",
  "glitch.me",
  "onrender.com",
  "eu.org"
]);

// 太短的词区分度不够，撞在一起全是噪音。这条同时顺手解决了 docs.qq.com /
// mp.weixin.qq.com 这类：主体是 qq，两个字符，直接出局。
const MIN_TOKEN_LENGTH = 4;

// 一个书签的「身份词」：能代表它指向哪个项目或哪个站的短标识。
// 仓库站取仓库名，其余取注册域主体。于是 github.com/localsend/localsend 和
// localsend.org 都得到 localsend，civitai.com 和 civitai.red 都得到 civitai，
// 而几百条 GitHub 链接因为按仓库名取词，不会挤成同一组。
export function identityToken(value) {
  let parsed;
  try {
    parsed = new URL(String(value ?? "").trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  let token = null;

  if (REPO_HOSTS.has(host)) {
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length >= 2) {
      token = segments[1].toLowerCase().replace(/\.git$/, "");
    }
  }

  if (!token) {
    const parts = host.split(".");
    if (parts.length >= 3 && COMPOUND_SUFFIXES.has(parts.slice(-2).join("."))) {
      token = parts[parts.length - 3];
    } else if (parts.length >= 2) {
      token = parts[parts.length - 2];
    }
  }

  return token && token.length >= MIN_TOKEN_LENGTH ? token : null;
}

// 网页标题里带的站点后缀，比对之前先剥掉：同一个项目在 GitHub 上抓到的标题
// 可能带 “· GitHub”，从别处抓到的则没有。
const TITLE_SUFFIXES = [
  /[\s·|\-–—]+github\s*$/i,
  /[_\s-]*哔哩哔哩[_\s-]*bilibili\s*$/i,
  /[\s|\-–—]+哔哩哔哩\s*$/,
  /[\s|\-–—]+掘金\s*$/,
  /[\s|\-–—]*csdn博客\s*$/i,
  /[\s|\-–—]+博客园\s*$/,
  /[\s|\-–—]+知乎\s*$/
];

const MIN_TITLE_LENGTH = 4;

// 归一化标题，用来发现「换了域名但还是同一个站」。去掉站点后缀、大小写、
// 空白和标点之后，“PikPak介绍 | …” 和 “PikPak 介绍 | …” 就相等了。
export function normalizeTitle(value) {
  let text = String(value ?? "").normalize("NFKC").trim();
  for (const suffix of TITLE_SUFFIXES) {
    text = text.replace(suffix, "");
  }
  text = text
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[|｜·・,，.。:：;；!！?？'"“”‘’()（）\[\]【】<>《》\-–—_~、/\\]/g, "");
  return text.length >= MIN_TITLE_LENGTH ? text : "";
}

const RULE_ORDER = ["url", "title", "identity"];
// 超过这个条数的组一律默认折叠。identity 会把 bilibili、juejin 这类平台聚出几十条；
// title 的前缀合并遇到「GitHub - xxx」这种共同开头时能滚到两百多条。都是展开了没法看
// 的量，先收起来，需要的时候再点开。
const COLLAPSE_THRESHOLD = 5;

function groupByKey(records, keyOf) {
  const buckets = new Map();
  for (const record of records) {
    const key = keyOf(record);
    if (!key) {
      continue;
    }
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(record);
    } else {
      buckets.set(key, [record]);
    }
  }
  return buckets;
}

// 标题分组：先按归一化标题精确分桶，再把「一个是另一个前缀」的桶并起来。
// 排序后前缀一定和它的扩展相邻，所以扫一遍相邻游程就够，不需要两两比较。
// 桶的 key 都来自 normalizeTitle，长度下限由它保证，这里不用再挡一次。
function groupByTitle(records) {
  const buckets = groupByKey(records, (record) => normalizeTitle(record.node.title));
  const keys = [...buckets.keys()].sort();
  const mergedInto = new Map();

  const resolve = (key) => {
    let current = key;
    while (mergedInto.has(current)) {
      current = mergedInto.get(current);
    }
    return current;
  };

  for (let i = 0; i < keys.length; i += 1) {
    const base = keys[i];
    // 共同开头很短的时候这里会滚很大（「GitHub - xxx」就是这么并成两百多条的）。
    // 组太大交给折叠去处理，不在这里加门槛——门槛定多少都会误伤真正的前缀重复。
    for (let j = i + 1; j < keys.length && keys[j].startsWith(base); j += 1) {
      const target = resolve(base);
      const source = resolve(keys[j]);
      if (target !== source) {
        mergedInto.set(source, target);
      }
    }
  }

  const merged = new Map();
  for (const [key, bucket] of buckets) {
    const root = resolve(key);
    const existing = merged.get(root);
    if (existing) {
      existing.push(...bucket);
    } else {
      merged.set(root, [...bucket]);
    }
  }
  return merged;
}

// 三条规则并行出组，都只是「值得看一眼」的线索，不是判定。
// url 最硬，identity 最松，按这个顺序接受；成员完全相同的组只保留最硬的那条规则，
// 免得同一批书签在页面上出现两三次。成员不完全相同的组都留着——多出来的那几条
// 本身就是信息。
export function findDuplicateBookmarks(tree) {
  const records = flattenBookmarks(tree);
  const byRule = {
    url: groupByKey(records, (record) => normalizeUrl(record.node.url)),
    title: groupByTitle(records),
    identity: groupByKey(records, (record) => identityToken(record.node.url))
  };

  const accepted = [];
  const seenSignatures = new Set();

  for (const rule of RULE_ORDER) {
    const groups = [];
    for (const [key, bucket] of byRule[rule]) {
      if (bucket.length < 2) {
        continue;
      }
      const ids = bucket.map((record) => record.node.id).sort();
      const signature = ids.join("");
      if (seenSignatures.has(signature)) {
        continue;
      }
      seenSignatures.add(signature);

      const sorted = [...bucket].sort((left, right) => (left.node.dateAdded ?? 0) - (right.node.dateAdded ?? 0));
      groups.push({
        rule,
        key,
        records: sorted,
        collapsed: sorted.length > COLLAPSE_THRESHOLD
      });
    }
    groups.sort((left, right) => right.records.length - left.records.length || left.key.localeCompare(right.key));
    accepted.push(...groups);
  }

  return accepted;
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

// 两个 plan 函数共用同一份 operation 形状。执行、回滚、按实际位置校正全都只认这些
// 字段，形状一致就意味着多目标计划能原样继承单目标那条已经验证过的执行路径。
function createMoveOperation(record, target) {
  return {
    sourceId: record.node.id,
    sourcePath: `${record.folderPath}${PATH_SEPARATOR}${record.node.title}`,
    // 执行记录要显示「从哪里搬到哪里」，单独存一份原目录，免得从 sourcePath
    // 里靠减掉标题反推——标题里带 " > " 的时候那样会切错。
    oldParentPath: record.folderPath,
    targetPath: target.path,
    targetParentId: target.node.id,
    oldTitle: record.node.title,
    oldParentId: record.node.parentId,
    oldIndex: record.node.index,
    moved: false,
    renamed: false,
    rolledBack: false
  };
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
      operations.push(createMoveOperation(record, target));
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

// AI 分类的结果是「每条书签各自去哪」，目标目录不止一个。operation 里本来就带着
// 各自的 targetParentId，所以这里只需要按条解析，执行和回滚照旧。
// 同一条书签被指派多次时只认第一条，避免模型重复输出把一条书签排进两个目录。
export function planGroupedMoves(tree, assignments) {
  const index = buildFolderIndex(tree);
  const records = flattenBookmarks(tree);
  const recordById = new Map(records.map((record) => [record.node.id, record]));

  const wanted = new Map();
  for (const assignment of assignments ?? []) {
    const bookmarkId = assignment?.bookmarkId;
    if (bookmarkId != null && !wanted.has(bookmarkId)) {
      wanted.set(bookmarkId, assignment.targetFolderId);
    }
  }

  const errors = [];
  const missingIds = [...wanted.keys()].filter((bookmarkId) => !recordById.has(bookmarkId));
  const missingFolderIds = [
    ...new Set([...wanted.values()].filter((folderId) => !index.recordById.has(folderId)))
  ];
  if (missingIds.length) {
    errors.push(`${missingIds.length} 条待整理的书签不再存在`);
  }
  if (missingFolderIds.length) {
    errors.push(`${missingFolderIds.length} 个目标目录不再存在`);
  }

  // 按书签树的顺序出操作，和 planBookmarkMoves 保持一致：同目录的兄弟按原顺序
  // 排列，回滚时依次插回 oldIndex 才能还原成原来的样子。
  const operations = [];
  const perTarget = new Map();
  let skippedSameFolder = 0;
  for (const record of records) {
    if (!wanted.has(record.node.id)) {
      continue;
    }
    const target = index.recordById.get(wanted.get(record.node.id));
    if (!target) {
      continue;
    }
    if (record.node.parentId === target.node.id) {
      skippedSameFolder += 1;
      continue;
    }
    operations.push(createMoveOperation(record, target));
    perTarget.set(target.node.id, (perTarget.get(target.node.id) ?? 0) + 1);
  }

  const targets = [...perTarget].map(([folderId, count]) => ({
    folderId,
    path: index.recordById.get(folderId).path,
    count
  }));
  targets.sort((left, right) => right.count - left.count || left.path.localeCompare(right.path));

  return {
    valid: wanted.size > 0 && errors.length === 0 && operations.length > 0,
    index,
    errors,
    operations,
    targets,
    missingIds,
    missingFolderIds,
    totals: {
      selected: wanted.size,
      bookmarks: operations.length,
      folders: targets.length,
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
