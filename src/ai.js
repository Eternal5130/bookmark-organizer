// AI 分类的纯逻辑：构造提示词、校验模型返回、分批、按目标分组。
// 这里不发网络请求，也不碰 chrome.*，因此可以直接用 node --test 覆盖。
//
// 两个贯穿全文的约定：
//
// 1. 给模型的书签用「批内序号」而不是真实的书签 id。Chrome 的 id 又长又没有语义，
//    白占 token，而且模型抄错一位很难发现。序号只可能是 1..N，超出范围就是幻觉。
// 2. 给模型的目录用我们自己发的短 key（t1、t2……）而不是目录名。名字里的空格、
//    全角标点、大小写差异都会让精确匹配失败，而 key 对不上就一定是编的。
//
// 这两条让「防幻觉」退化成两次范围检查，不需要模糊匹配去猜模型的意图。

const MAX_TITLE_LENGTH = 120;
const MAX_URL_LENGTH = 180;
export const DEFAULT_BATCH_SIZE = 120;
// 用户自定义要求的长度上限。给得太松会把每一批的提示词都撑大一截——
// 分类阶段是按批重复发送的，这里多 1000 字符，几十批下来就是实打实的成本。
export const MAX_INSTRUCTIONS_LENGTH = 500;
const TAXONOMY_SAMPLE_LIMIT = 300;
const TAXONOMY_HOST_LIMIT = 40;
const MAX_TAXONOMY_FOLDERS = 40;

function hostOf(url) {
  try {
    return new URL(String(url ?? "")).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function clamp(value, limit) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// 和 clamp 的区别只在于保留换行：用户的额外要求经常是分行写的几条，
// 压成一行会让「不要新建目录」「视频站进影视」这类并列条目糊在一起。
function clampMultiline(value, limit) {
  const text = String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// 用户的额外要求。放在提示词最后一段并明说优先级更高——通用规则是我们写死的，
// 用户的要求是针对他自己这堆书签的，冲突时该听后者。为空时整段不出现，不占 token。
function instructionBlock(instructions) {
  const text = clampMultiline(instructions, MAX_INSTRUCTIONS_LENGTH);
  return text ? `用户的额外要求（与上面的通用规则冲突时，以这里为准）：\n${text}` : "";
}

// ---------------------------------------------------------------- JSON 提取

// 模型经常在 JSON 外面裹一层 ```json 围栏，或者前后加一句「好的，这是结果」。
// 这些都不该让整批分类失败，所以逐级放宽地试：原样 → 去围栏 → 掐头去尾取最外层
// 的括号。三次都失败才认输，返回 null 交给调用方计入「未分类」。
export function extractJson(text) {
  const raw = String(text ?? "").trim();
  if (!raw) {
    return null;
  }

  const candidates = [raw];

  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    candidates.push(fenced[1].trim());
  }

  for (const [open, close] of [["{", "}"], ["[", "]"]]) {
    const start = raw.indexOf(open);
    const end = raw.lastIndexOf(close);
    if (start !== -1 && end > start) {
      candidates.push(raw.slice(start, end + 1));
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // 换下一种写法再试。
    }
  }
  return null;
}

// ---------------------------------------------------------------- 分批与取样

export function batchBookmarks(records, size = DEFAULT_BATCH_SIZE) {
  const step = Math.max(1, Math.floor(size));
  const batches = [];
  for (let index = 0; index < records.length; index += step) {
    batches.push(records.slice(index, index + step));
  }
  return batches;
}

// 目录方案阶段没必要把几千条全发过去。均匀抽样比取前 N 条好：书签树是按目录排的，
// 取前 N 条会只看到最前面那一两个目录，抽出来的方案自然是偏的。
export function sampleEvenly(records, limit = TAXONOMY_SAMPLE_LIMIT) {
  if (records.length <= limit) {
    return [...records];
  }
  const stride = records.length / limit;
  const picked = [];
  for (let index = 0; index < limit; index += 1) {
    picked.push(records[Math.floor(index * stride)]);
  }
  return picked;
}

// 域名的频次分布能补上抽样漏掉的信息：抽样可能只带到 3 条 bilibili，
// 但「这里有 180 条 bilibili」会显著影响目录方案该不该给它单开一个。
export function topHosts(records, limit = TAXONOMY_HOST_LIMIT) {
  const counts = new Map();
  for (const record of records) {
    const host = hostOf(record.node?.url);
    if (host) {
      counts.set(host, (counts.get(host) ?? 0) + 1);
    }
  }
  return [...counts]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([host, count]) => ({ host, count }));
}

// 粗估 token，只用来在开跑前给个量级。中日韩字符大致一字一 token，
// 其余按四字符一 token 算。不追求准确，够用来判断「这一趟是几万还是几十万」。
export function estimateTokens(text) {
  const value = String(text ?? "");
  let cjk = 0;
  for (const char of value) {
    if (/[　-鿿豈-﫿＀-￯]/.test(char)) {
      cjk += 1;
    }
  }
  return Math.ceil(cjk + (value.length - cjk) / 4);
}

// ---------------------------------------------------------------- 目录方案

function bookmarkLines(records) {
  return records
    .map((record, position) => {
      const title = clamp(record.node?.title, MAX_TITLE_LENGTH) || "(无标题)";
      const url = clamp(record.node?.url, MAX_URL_LENGTH);
      return `${position + 1}. ${title} | ${url}`;
    })
    .join("\n");
}

const TAXONOMY_SYSTEM = `你在帮用户整理浏览器书签。你的任务是提出一套目录方案，之后书签会被分类到这套目录里。

要求：
- 优先复用用户现有的目录，只在确有必要时提议新建。
- 目录数量控制在 8 到 25 个之间，太细碎反而更难用。
- 目录名用中文，简短具体，避免「其他」「杂项」这类兜底名称。
- parentPath 用现有目录的完整路径（用 " > " 分隔），或空字符串表示放在收藏夹根下。
- 只输出 JSON，不要任何解释文字。

输出格式：
{"folders":[{"name":"目录名","parentPath":"收藏夹栏","description":"这个目录收什么，一句话"}]}`;

export function buildTaxonomyPrompt({ folders = [], records = [], instructions = "" } = {}) {
  const samples = sampleEvenly(records);
  const hosts = topHosts(records);

  const existing = folders.length
    ? folders.map((folder) => `- ${folder.path}（${folder.counts?.bookmarks ?? 0} 条）`).join("\n")
    : "（用户目前没有任何目录）";

  const hostLines = hosts.length
    ? hosts.map((entry) => `- ${entry.host}：${entry.count} 条`).join("\n")
    : "（无）";

  const user = [
    `用户现有的目录：\n${existing}`,
    `这批书签共 ${records.length} 条。出现最多的域名：\n${hostLines}`,
    `书签抽样（共 ${samples.length} 条）：\n${bookmarkLines(samples)}`,
    instructionBlock(instructions),
    "请提出目录方案。"
  ]
    .filter(Boolean)
    .join("\n\n");

  return { system: TAXONOMY_SYSTEM, user };
}

// 校验目录方案：名字不能空，parentPath 必须是现有目录或根，重复的合并掉。
// 这一步之后每个目录拿到一个 key，分类阶段只认这些 key。
export function parseTaxonomyResponse(text, existingFolders = []) {
  const parsed = extractJson(text);
  const list = Array.isArray(parsed) ? parsed : parsed?.folders;
  if (!Array.isArray(list)) {
    return { folders: [], dropped: 0, failed: true };
  }

  const existingPaths = new Set(existingFolders.map((folder) => folder.path));
  const folders = [];
  const seen = new Set();
  let dropped = 0;

  for (const entry of list) {
    const name = clamp(entry?.name, 80);
    const parentPath = clamp(entry?.parentPath, 400);
    // 名字空的、父目录不存在的一律丢弃。模型偶尔会把还没创建的新目录当父目录用，
    // 那样建出来的层级不是用户确认过的东西，不能放过。
    if (!name || (parentPath && !existingPaths.has(parentPath))) {
      dropped += 1;
      continue;
    }
    const path = parentPath ? `${parentPath} > ${name}` : name;
    if (seen.has(path)) {
      dropped += 1;
      continue;
    }
    seen.add(path);
    folders.push({
      key: `t${folders.length + 1}`,
      name,
      parentPath,
      path,
      description: clamp(entry?.description, 120),
      // 已经存在的目录不需要新建，直接往里放。
      isNew: !existingPaths.has(path)
    });
    if (folders.length >= MAX_TAXONOMY_FOLDERS) {
      break;
    }
  }

  return { folders, dropped, failed: false };
}

// ---------------------------------------------------------------- 分类

const CLASSIFY_SYSTEM = `你在帮用户把书签分类到给定的目录里。

要求：
- 只能使用给定的目录 key，不要发明新目录。
- 判断不了的书签直接不要出现在输出里，不要硬塞。宁可留给用户手动处理。
- confidence 只有两个取值："high" 表示很确定，"low" 表示拿不准。标题信息量不足（比如只是「首页」或一串域名）的一律用 "low"。
- reason 一句话，不超过 20 字。
- 只输出 JSON，不要任何解释文字。

输出格式：
{"items":[{"n":1,"key":"t3","confidence":"high","reason":"归类理由"}]}`;

export function buildClassifyPrompt({ taxonomy = [], batch = [], instructions = "" } = {}) {
  const folders = taxonomy
    .map((folder) => `- ${folder.key}：${folder.path}${folder.description ? `（${folder.description}）` : ""}`)
    .join("\n");

  // 额外要求放在书签清单之后。一批一百多行，夹在清单前面容易被淹掉，
  // 收在最后一段模型更认账。
  const user = [
    `可用的目录：\n${folders}`,
    `请给下面 ${batch.length} 条书签分类，n 是书签前面的序号：\n${bookmarkLines(batch)}`,
    instructionBlock(instructions)
  ]
    .filter(Boolean)
    .join("\n\n");

  return { system: CLASSIFY_SYSTEM, user };
}

// 防幻觉的关口。两次范围检查：序号必须落在本批内，目录 key 必须在方案里。
// 任何对不上的条目都丢弃并计数，绝不报错中断——一批里有几条不合规是常态，
// 让整趟分类因此失败才是真的糟糕。没被提到的书签算「未分类」，不动。
export function parseClassifyResponse(text, batch = [], taxonomy = []) {
  const parsed = extractJson(text);
  const list = Array.isArray(parsed) ? parsed : parsed?.items;
  if (!Array.isArray(list)) {
    return {
      assignments: [],
      unclassifiedIds: batch.map((record) => record.node.id),
      dropped: 0,
      failed: true
    };
  }

  const validKeys = new Set(taxonomy.map((folder) => folder.key));
  const assignments = [];
  const claimed = new Set();
  let dropped = 0;

  for (const item of list) {
    const position = Number(item?.n);
    const key = String(item?.key ?? "");
    if (!Number.isInteger(position) || position < 1 || position > batch.length || !validKeys.has(key)) {
      dropped += 1;
      continue;
    }
    const record = batch[position - 1];
    // 同一条书签被指派两次时只认第一次，和 planGroupedMoves 的处理保持一致。
    if (claimed.has(record.node.id)) {
      dropped += 1;
      continue;
    }
    claimed.add(record.node.id);
    assignments.push({
      bookmarkId: record.node.id,
      key,
      confidence: item?.confidence === "high" ? "high" : "low",
      reason: clamp(item?.reason, 60)
    });
  }

  return {
    assignments,
    unclassifiedIds: batch.filter((record) => !claimed.has(record.node.id)).map((record) => record.node.id),
    dropped,
    failed: false
  };
}

// ---------------------------------------------------------------- 审阅分组

// 界面要的形状：拿不准的单独成一组排最前（默认不勾），其余按目标目录成组、
// 条数多的在前（默认勾上并折叠）。用户的注意力应该花在第一组上。
export function groupAssignmentsByTarget(assignments = [], taxonomy = []) {
  const byKey = new Map(taxonomy.map((folder) => [folder.key, folder]));
  const lowConfidence = [];
  const buckets = new Map();

  for (const assignment of assignments) {
    const folder = byKey.get(assignment.key);
    if (!folder) {
      continue;
    }
    if (assignment.confidence !== "high") {
      lowConfidence.push(assignment);
      continue;
    }
    const bucket = buckets.get(assignment.key);
    if (bucket) {
      bucket.push(assignment);
    } else {
      buckets.set(assignment.key, [assignment]);
    }
  }

  const byTarget = [...buckets]
    .map(([key, items]) => ({ ...byKey.get(key), items }))
    .sort((left, right) => right.items.length - left.items.length || left.path.localeCompare(right.path));

  return { lowConfidence, byTarget };
}
