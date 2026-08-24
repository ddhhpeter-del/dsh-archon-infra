/**
 * @dsh-local/dsh-archon-infra — Archon 约束强制工具链（v0.4.0）
 *
 * 把 Archon 的「产物自动分类 / 归档 / 记忆 / 清理 / 写入归位」约束从"文档约定"升级为
 * "受控执行"：约束（主题命名、禁重名、目录骨架、append-only、先沉淀后清理、白名单写入）
 * 内嵌在工具校验与工具层闸门里，**不满足即拒绝执行**。
 *
 * 工具集：
 *   classify_project  主题 → 归属判定（纯函数，v0.1.0 保留）
 *   create_project    校验命名/重名后建 Space\<主题>\ 骨架（README/MEMORY/outputs/memory）
 *   archive_project   校验项目完整性后复制归档到 _Archive\<项目>\ 并更新两处索引
 *   append_memory     只追加写项目 memory\YYYY-MM-DD.md（append-only 强制）；同步MEMORY 缺省开启，
 *                     同时 append-only 同步项目 MEMORY.md「进展」节（项目级记忆不再靠自觉）
 *   cleanup_space     _Archive 副本完整且归档满 7 天才允许清理 Space 原件（INFRA §7-1）
 *   write/edit 写闸   tools.guard 拦截 write/edit：路径在工作区根内但不在知识层白名单
 *                     （Space\ _Archive\ 00_中转站\ .archon\ tools\ + 根级文档）→ 拒绝
 *
 * 生效范围：web profile 全部会话（宿主组合），路径白名单限定在 cfg.root（默认 D:\harness）。
 * 校验规则事实源：.archon\RULES.md 与 INFRA.md（本插件只做编码实现，不另造规则）。
 *
 * Phase 2 落点说明：未抢占 fs/write-intent 槽位 —— 该槽位由 dsh-fs-observation-policy 独占
 * （"已观测"版本陈旧保护），平台文档明确「分层权限/审计/沙箱拦截属于 tools/execute」，
 * 因此写闸实现为 tools.guard（拒绝返回可读原因，不破坏观察策略）。
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import fs from "node:fs/promises";
import path from "node:path";

const name = "dsh-archon-infra";
const inject = ["tools"];

const Config = z.object({
  root: z.string().default("D:\\harness"),
  /** Phase 2 写闸总开关（false 即关闭，不影响 Phase 1 工具） */
  enforceWrites: z.boolean().default(true),
  /** 允许写入的一级目录（工作区根内） */
  allowDirs: z.array(z.string()).default(["Space", "_Archive", "00_中转站", ".archon", "tools"]),
  /** 允许写入的根级文件（白名单外根级新增文件一律拒绝，落实"根目录不散落无主产物"） */
  allowRootFiles: z.array(z.string()).default(["README.md", "INFRA.md"])
});

/* ---------- 通用 helper ---------- */

const pad = (n) => String(n).padStart(2, "0");
const dateStr = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeStr = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** 时间戳式项目名（RULES §6-5 / INFRA §6-3：项目用主题命名，不用时间戳） */
const TS_NAME_RE = /^\d{4}[-_.]\d{1,2}[-_.]\d{1,2}/;
/** Windows 目录名非法字符（防路径注入 / 非法命名） */
const BAD_NAME_RE = /[<>:"/\\|?*\x00-\x1f]/;

/** 路径安全：p 解析后必须位于 root 之下（或等于 root）。Windows 路径大小写不敏感，按小写比对。 */
function isUnder(root, p) {
  const r = path.resolve(root).toLowerCase();
  const t = path.resolve(p).toLowerCase();
  return t === r || t.startsWith(r + path.sep);
}

/** 列出一个目录下的直接子目录名（不存在则返回空数组） */
async function dirNames(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** 递归复制目录（普通文件 + 子目录；归档=复制，不动源） */
async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(s, d);
    else await fs.copyFile(s, d);
  }
}

const exists = async (p) => {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
};

const isDir = async (p) => {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * 校验一个"项目名/主题名"是否可用。
 * @returns {string|null} 出错原因；null 表示可用
 */
async function validateProjectName(root, 名称, checkDup = true) {
  const t = String(名称 ?? "").trim();
  if (!t) return "名称为空。";
  if (TS_NAME_RE.test(t)) {
    return `「${t}」是时间戳式命名，禁止作为项目名（RULES §6-5：项目用主题命名非时间戳）。`;
  }
  if (BAD_NAME_RE.test(t) || t.includes("..") || t !== t.trim()) {
    return `「${t}」含非法字符（不允许 < > : " / \\ | ? * 或路径片段），请用纯主题短名。`;
  }
  if (t.length > 60) return "项目名过长（上限 60 字符）。";
  if (checkDup) {
    const s = await dirNames(path.join(root, "Space"));
    const a = await dirNames(path.join(root, "_Archive"));
    if (s.includes(t)) {
      return `「${t}」已存在于 Space\\（进行中项目），不能重复建（INFRA §7-3 项目名唯一化）。`;
    }
    if (a.includes(t)) {
      return `「${t}」已是 _Archive\\ 的已归档项目，应续进该项目而非新建（INFRA §1 接旧项目）。`;
    }
  }
  return null;
}

/**
 * 在 markdown 文件的"项目表"（表头行含「项目名」）末尾插入一行；
 * 项目名已存在则跳过（索引幂等，不双写）。
 */
async function upsertTableRow(file, 项目名, row, headerLine, sepLine) {
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    text = "";
  }
  if (text.includes(`| ${项目名} |`)) return { ok: true, skipped: true, file };
  const endsWithNl = text.endsWith("\n");
  const lines = text.split(/\r?\n/);
  const headerIdx = lines.findIndex((l) => /^\s*\|/.test(l) && l.includes("项目名"));
  if (headerIdx < 0) {
    lines.push("", "## 项目表", headerLine, sepLine, row);
  } else {
    let end = headerIdx + 1;
    while (end < lines.length && /^\s*\|/.test(lines[end])) end += 1;
    lines.splice(end, 0, row);
  }
  await fs.writeFile(file, lines.join("\n") + (endsWithNl ? "\n" : ""), "utf8");
  return { ok: true, skipped: false, file };
}

/** append-only 追加日志小节；新文件不加空行前缀 */
async function appendLog(file, section, body) {
  let prefix = "\n";
  try {
    const st = await fs.stat(file);
    if (!st.size) prefix = "";
  } catch {
    prefix = "";
  }
  await fs.appendFile(file, `${prefix}## ${section}\n${body}\n`, "utf8");
}

/** 在项目 MEMORY.md「进展」节 append-only 追加一行（不覆盖历史；同条幂等去重）。文件缺失则补最小骨架。 */
async function upsertProgress(file, 日期, summary) {
  const bullet = `- ${日期}：${summary}`;
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    text = "";
  }
  if (text.includes(bullet)) return; // 幂等：同摘要同日期不重复写
  if (/^##\s*进展/m.test(text)) {
    const lines = text.split(/\r?\n/);
    const idx = lines.findIndex((l) => /^##\s*进展/.test(l));
    let end = idx + 1;
    while (end < lines.length && !/^##\s/.test(lines[end])) end += 1;
    lines.splice(end, 0, bullet);
    await fs.writeFile(file, lines.join("\n") + "\n", "utf8");
  } else {
    const block = text ? `\n## 进展\n${bullet}\n` : `## 进展\n${bullet}\n`;
    await fs.appendFile(file, block, "utf8");
  }
}

/* ---------- apply：注册 5 个工具 ---------- */

function apply(ctx, cfg) {
  const root = cfg.root;
  const SPACE = path.join(root, "Space");
  const ARCHIVE = path.join(root, "_Archive");

  ctx.tools.register(defineTool({
    name: "classify_project",
    description:
      "Archon 产物归置：给定对话主题，判定它应归属到哪类 —— 新主题→建 Space 工作现场；" +
      "接旧项目→续进对应 _Archive 项目；未识别/杂事→进 00_中转站。调用前先读取 _Archive\\ 的" +
      "项目名列表作为 known_projects。纯函数，不做任何文件写入。",
    parameters: {
      主题: { type: "string", required: true, description: "本次对话的主题句，用于判定归属" },
      known_projects: {
        type: "array",
        items: { type: "string" },
        description: "已知已归档项目名列表（如来自 _Archive 目录），用于识别'接旧项目'"
      }
    },
    output: {
      schema: {
        type: "object",
        properties: {
          verdict: { type: "string", required: true, description: "归属判定类别" },
          reason: { type: "string", required: true, description: "判定理由" },
          target: { type: "string", required: true, description: "建议落点路径" }
        },
        additionalProperties: false
      },
      render: (_args, value) => [{
        type: "text",
        text: `归置判定 [${value.verdict}]：${value.reason}\n建议落点：${value.target}`
      }]
    },
    async execute(args) {
      const t = String(args["主题"] ?? "").trim();
      const 已知 = Array.isArray(args.known_projects) ? args.known_projects : [];
      if (!t) {
        return { verdict: "inbox", reason: "主题为空，不能判定归属。", target: "00_中转站\\inbox\\" };
      }
      const hit = 已知.find((p) => p && (p === t || p.includes(t) || t.includes(p)));
      if (hit) {
        return { verdict: "continue", reason: `命中已知归档项目「${hit}」，应把产物续进该项目。`, target: `_Archive\\${hit}\\` };
      }
      if (t.length < 2) {
        return { verdict: "inbox", reason: "主题过短，疑似随手杂事，先走中转站。", target: "00_中转站\\inbox\\" };
      }
      return { verdict: "new", reason: "这是一个新主题，应建 Space 工作现场，产出于归档后进 _Archive。", target: `Space\\${t}\\` };
    }
  }));

  ctx.tools.register(defineTool({
    name: "create_project",
    description:
      "Archon 强制工作流：校验通过后新建主题项目工作现场 Space\\<主题>\\（README + MEMORY + " +
      "outputs\\ + memory\\）。强制约束：主题名不得为时间戳式、不得与 Space\\ 或 _Archive\\ 已有项目" +
      "重名、不得含非法字符。判定归属请先调用 classify_project。",
    parameters: {
      主题: { type: "string", required: true, description: "主题项目名（用主题短名，非时间戳）" }
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean", required: true, description: "是否创建成功" },
          project: { type: "string", description: "项目目录相对路径（如 Space\\主题\\）" },
          created: { type: "array", items: { type: "string" }, description: "已创建的文件/目录相对路径" },
          reason: { type: "string", required: true, description: "结果说明 / 拒绝原因" }
        },
        additionalProperties: false
      },
      render: (_args, value) => [{
        type: "text",
        text: value.ok
          ? `已建工作现场：${value.project}\n${(value.created ?? []).join("\n")}`
          : `创建被拒绝：${value.reason}`
      }]
    },
    async execute(args) {
      const t = String(args["主题"] ?? "").trim();
      const err = await validateProjectName(root, t, true);
      if (err) return { ok: false, reason: `create_project 校验失败：${err}` };

      const dir = path.join(SPACE, t);
      if (!isUnder(root, dir)) return { ok: false, reason: "目标路径越出工作区根，拒绝创建。" };
      if (await exists(dir)) return { ok: false, reason: `Space\\${t}\\ 已存在，拒绝重复创建。` };

      const date = dateStr();
      const created = [];
      await fs.mkdir(path.join(dir, "outputs"), { recursive: true });
      await fs.mkdir(path.join(dir, "memory"), { recursive: true });
      created.push(`Space\\${t}\\outputs\\`, `Space\\${t}\\memory\\`);

      await fs.writeFile(
        path.join(dir, "README.md"),
        `# ${t}\n\n> 本工作现场由 create_project 工具建立（Archon 强制工具链，v0.2.0）。\n` +
        `> 归档时整目录（README/MEMORY/memory/outputs）复制到 _Archive\\${t}\\。\n\n` +
        `## 项目定位\n（一句话说明这个项目是什么、解决什么问题。）\n\n` +
        `## 项目信息\n- 项目名：${t}\n- 建立日期：${date}\n- 来源对话：（待填写）\n- 当前状态：进行中\n\n` +
        `## 内容清单\n| 文件 / 目录 | 说明 |\n|---|---|\n` +
        `| README.md | 本项目说明（本文件） |\n| MEMORY.md | 项目级约定与进展 |\n` +
        `| memory\\ | 每日工作日志 YYYY-MM-DD.md（append-only，用 append_memory 工具追加） |\n` +
        `| outputs\\ | 产出物（最终交付的可复用文件） |\n\n` +
        `## 归档检查单（project-archive 流程）\n` +
        `1. 确认 outputs\\ 产出自包含、可复用；\n` +
        `2. 用 archive_project 工具归档到 _Archive\\${t}\\（归档=复制，自动更新两处索引）；\n` +
        `3. 归档满 7 天且 _Archive 副本完整后，用 cleanup_space 清理本 Space 原件。\n`,
        "utf8"
      );
      created.push(`Space\\${t}\\README.md`);

      await fs.writeFile(
        path.join(dir, "MEMORY.md"),
        `# ${t} — 项目级约定与进展\n\n## 约定\n（本项目特有约定写这里；跨项目偏好写 .archon\\MEMORY.md。）\n\n## 进展\n- ${date}：项目建立（create_project）。\n`,
        "utf8"
      );
      created.push(`Space\\${t}\\MEMORY.md`);

      const log = path.join(dir, "memory", `${date}.md`);
      await fs.writeFile(
        log,
        `# ${date} — 项目建立\n\n## 做了什么\n- 由 create_project 工具建立项目工作现场（README + MEMORY + outputs + memory 骨架）。\n\n## 下一步\n- 确定产出内容后写入 outputs\\，归档时走 archive_project。\n`,
        "utf8"
      );
      created.push(`Space\\${t}\\memory\\${date}.md`);

      return {
        ok: true,
        project: `Space\\${t}\\`,
        created,
        reason: `项目「${t}」工作现场已建立（命名/重名校验通过）。`
      };
    }
  }));

  ctx.tools.register(defineTool({
    name: "archive_project",
    description:
      "Archon 强制工作流：把 Space\\<项目名>\\ 归档复制到 _Archive\\<项目名>\\（归档=复制，源保留，" +
      "RULES §6-1）。强制约束：源目录必须存在且骨架完整（README.md + outputs\\ + memory\\，RULES §6-2）；" +
      "归档后自动更新 _Archive\\README.md 项目表与 .archon\\MEMORY.md 已归档项目表（幂等，不双写）。",
    parameters: {
      项目名: { type: "string", required: true, description: "要归档的项目名（须与 Space\\ 下目录同名）" },
      归档时间: { type: "string", description: "归档日期 YYYY-MM-DD，缺省为今天" },
      来源对话: { type: "string", description: "来源对话描述，缺省为 archive_project" },
      内容摘要: { type: "string", description: "一句话摘要，缺省自动取项目 README 定位段" }
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean", required: true, description: "是否归档成功" },
          source: { type: "string", description: "源目录（保留）" },
          target: { type: "string", description: "归档目录" },
          updated: { type: "array", items: { type: "string" }, description: "已更新的索引文件" },
          reason: { type: "string", required: true, description: "结果说明 / 拒绝原因" }
        },
        additionalProperties: false
      },
      render: (_args, value) => [{
        type: "text",
        text: value.ok
          ? `已归档：${value.source} → ${value.target}\n索引更新：${(value.updated ?? []).join("、")}`
          : `归档被拒绝：${value.reason}`
      }]
    },
    async execute(args) {
      const t = String(args["项目名"] ?? "").trim();
      const err = await validateProjectName(root, t, false);
      if (err) return { ok: false, reason: `archive_project 校验失败：${err}` };

      const src = path.join(SPACE, t);
      const dst = path.join(ARCHIVE, t);
      if (!isUnder(root, src) || !isUnder(root, dst)) {
        return { ok: false, reason: "目标路径越出工作区根，拒绝归档。" };
      }
      if (!(await isDir(src))) {
        return { ok: false, reason: `Space\\${t}\\ 不存在，请先 create_project 或在 Space 下建项目。` };
      }

      // 完整性校验（RULES §6-2：每个项目必须有 README；骨架含 outputs\ + memory\）
      const missing = [];
      if (!(await exists(path.join(src, "README.md")))) missing.push("README.md");
      if (!(await isDir(path.join(src, "outputs")))) missing.push("outputs\\");
      if (!(await isDir(path.join(src, "memory")))) missing.push("memory\\");
      if (missing.length) {
        return { ok: false, reason: `项目「${t}」骨架不完整，缺 ${missing.join("、")}，拒绝归档（RULES §6-2）。` };
      }

      // 默认摘要：取 README 里「## 项目定位」后的第一段
      let 摘要 = args["内容摘要"];
      if (!摘要) {
        try {
          const readme = await fs.readFile(path.join(src, "README.md"), "utf8");
          const m = readme.match(/##\s*项目定位\s*\n([^\n#]+)/);
          摘要 = m && m[1].trim() ? m[1].trim() : `项目「${t}」归档（archive_project）`;
        } catch {
          摘要 = `项目「${t}」归档（archive_project）`;
        }
      }

      await copyDir(src, dst);

      const 日期 = String(args["归档时间"] ?? dateStr());
      const 来源 = String(args["来源对话"] ?? "Archon·archive_project");
      const updated = [];
      const arkIdx = path.join(ARCHIVE, "README.md");
      const memIdx = path.join(root, ".archon", "MEMORY.md");
      await upsertTableRow(
        arkIdx, t,
        `| ${t} | ${日期} | ${来源} | ${摘要} | 已归档 |`,
        "| 项目名 | 归档时间 | 来源对话 | 内容摘要 | 状态 |",
        "|---|---|---|---|---|"
      );
      updated.push("_Archive\\README.md");
      await upsertTableRow(
        memIdx, t,
        `| ${t} | ${日期} | ${摘要} |`,
        "| 项目名 | 归档时间 | 一句话摘要 |",
        "|---|---|---|"
      );
      updated.push(".archon\\MEMORY.md");

      return {
        ok: true,
        source: `Space\\${t}\\`,
        target: `_Archive\\${t}\\`,
        updated,
        reason: `项目「${t}」已复制归档（源保留）。`
      };
    }
  }));

  ctx.tools.register(defineTool({
    name: "append_memory",
    description:
      "Archon 强制工作流：向项目日志 memory\\YYYY-MM-DD.md 只追加写入一段记录（append-only，" +
      "RULES §5-1，绝不覆盖历史）。优先写 Space\\<项目>\\memory\\，若该处不存在则写 " +
      "_Archive\\<项目>\\memory\\。同步MEMORY 缺省开启：追加日志的同时把「进展摘要」append-only 同步到" +
      "项目 MEMORY.md 的「进展」节（记日志即自动带一条项目级进展，不再靠自觉）。完成实质工作后必须调用本工具沉淀。",
    parameters: {
      项目名: { type: "string", required: true, description: "项目名（Space 或 _Archive 下）" },
      内容: { type: "string", required: true, description: "要追加的日志正文（可含 ## 小节标题与列表）" },
      日期: { type: "string", description: "日志日期 YYYY-MM-DD，缺省为今天" },
      同步MEMORY: { type: "boolean", description: "缺省 true：同时在项目 MEMORY.md「进展」节 append-only 追加一行；false 则只写日志" },
      进展摘要: { type: "string", description: "同步到 MEMORY.md 进展节的一句话摘要；缺省从 内容 首行自动提取（去 #、限 60 字）" }
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean", required: true, description: "是否追加成功" },
          file: { type: "string", description: "写入的日志文件相对路径" },
          synced_memory: { type: "boolean", description: "是否同步了项目 MEMORY.md「进展」节" },
          reason: { type: "string", required: true, description: "结果说明 / 拒绝原因" }
        },
        additionalProperties: false
      },
      render: (_args, value) => [{
        type: "text",
        text: value.ok
          ? `已追加：${value.file}${value.synced_memory ? `\n已同步项目 MEMORY.md「进展」节` : ""}`
          : `追加被拒绝：${value.reason}`
      }]
    },
    async execute(args) {
      const t = String(args["项目名"] ?? "").trim();
      const body = String(args["内容"] ?? "").trim();
      if (!t) return { ok: false, reason: "项目名为空。" };
      if (!body) return { ok: false, reason: "日志内容为空。" };

      const 日期 = String(args["日期"] ?? dateStr());
      const sp = path.join(SPACE, t, "memory");
      const ar = path.join(ARCHIVE, t, "memory");
      let base = null;
      if (await isDir(sp)) base = sp;
      else if (await isDir(ar)) base = ar;
      if (!base) {
        return { ok: false, reason: `未找到项目「${t}」（Space\\ 与 _Archive\\ 均无 memory\\），请先 create_project。` };
      }
      const file = path.join(base, `${日期}.md`);
      if (!isUnder(root, file)) return { ok: false, reason: "日志路径越出工作区根，拒绝写入。" };

      // 进展摘要：显式提供优先，否则取内容首行（去 #、限 60 字）
      let summary = String(args["进展摘要"] ?? "").trim();
      if (!summary) {
        const first = (body.split("\n").map((l) => l.trim()).find((l) => l) ?? "");
        summary = first.replace(/^#+\s*/, "").slice(0, 60);
      }
      const syncMem = args["同步MEMORY"] !== false;
      let synced = false;
      if (syncMem) {
        const memMd = path.join(path.dirname(base), "MEMORY.md");
        if (isUnder(root, memMd)) {
          await upsertProgress(memMd, 日期, summary);
          synced = true;
        }
      }

      await appendLog(file, `${dateStr()} ${timeStr()} — append_memory`, body);
      const rel = file.startsWith(SPACE) ? `Space\\${t}\\memory\\${日期}.md` : `_Archive\\${t}\\memory\\${日期}.md`;
      return {
        ok: true,
        file: rel,
        synced_memory: synced,
        reason: `已 append-only 追加到 ${rel}` + (synced ? "；并同步项目 MEMORY.md「进展」节" : "")
      };
    }
  }));

  ctx.tools.register(defineTool({
    name: "cleanup_space",
    description:
      "Archon 强制工作流：清理 Space\\<项目名>\\ 原件。强制约束（INFRA §7-1）：仅当 _Archive\\<项目名>\\ " +
      "副本完整（README.md + outputs\\ + memory\\ 齐备）且归档已满 7 天（以 _Archive 目录 mtime 计）才允许删除；" +
      "满足条件先向 _Archive 副本 memory 追加清理记录，再删 Space 原件。",
    parameters: {
      项目名: { type: "string", required: true, description: "项目名" }
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean", required: true, description: "是否清理成功" },
          removed: { type: "string", description: "被清理的 Space 目录" },
          reason: { type: "string", required: true, description: "结果说明 / 拒绝原因" }
        },
        additionalProperties: false
      },
      render: (_args, value) => [{
        type: "text",
        text: value.ok ? `已清理：${value.removed}` : `清理被拒绝：${value.reason}`
      }]
    },
    async execute(args) {
      const t = String(args["项目名"] ?? "").trim();
      const err = await validateProjectName(root, t, false);
      if (err) return { ok: false, reason: `cleanup_space 校验失败：${err}` };

      const dst = path.join(ARCHIVE, t);
      const src = path.join(SPACE, t);
      if (!isUnder(root, dst) || !isUnder(root, src)) {
        return { ok: false, reason: "路径越出工作区根，拒绝清理。" };
      }
      if (!(await isDir(src))) {
        return { ok: false, reason: `Space\\${t}\\ 不存在（原件已清理或从未建立），无需操作。` };
      }

      // 副本完整性校验（INFRA §7-1：副本完整才允许删原件）
      let missing = [];
      if (!(await isDir(dst))) return { ok: false, reason: `_Archive\\${t}\\ 不存在，无归档副本，拒绝清理。` };
      if (!(await exists(path.join(dst, "README.md")))) missing.push("README.md");
      if (!(await isDir(path.join(dst, "outputs")))) missing.push("outputs\\");
      if (!(await isDir(path.join(dst, "memory")))) missing.push("memory\\");
      if (missing.length) {
        return { ok: false, reason: `_Archive\\${t}\\ 副本不完整（缺 ${missing.join("、")}），拒绝清理 Space 原件（INFRA §7-1）。` };
      }

      // 归档满 7 天校验
      let age;
      try {
        const st = await fs.stat(dst);
        age = (Date.now() - st.mtimeMs) / 86400000;
      } catch {
        return { ok: false, reason: `无法读取 _Archive\\${t}\\ 元数据，拒绝清理。` };
      }
      if (age < 7) {
        return { ok: false, reason: `归档未满 7 天（当前 ${age.toFixed(1)} 天），暂不清理 Space 原件（INFRA §7-1）。` };
      }

      // 先向归档副本 memory 追加清理记录，再删原件（先沉淀后清理）
      const log = path.join(dst, "memory", `${dateStr()}.md`);
      await appendLog(
        log,
        `${dateStr()} ${timeStr()} — cleanup_space`,
        `- Space\\${t}\\ 原件已清理（归档副本校验完整、归档 ≥7 天）。\n- 归档副本路径：_Archive\\${t}\\`
      );
      await fs.rm(src, { recursive: true, force: true });

      return { ok: true, removed: `Space\\${t}\\`, reason: `Space 原件已清理；清理记录已追加至 _Archive\\${t}\\memory\\。` };
    }
  }));

  // ---- Phase 2：write/edit 写入口硬闸（tools.guard，白名单外拒绝） ----
  // 拦截 write/edit 工具的 file_path：路径位于工作区根内但不在知识层白名单 → 返回拒绝原因。
  // 越出工作区根（如 DSH_HOME、临时目录）不拦截；write/edit 之外的工具（含 pwsh）不受影响。
  if (cfg.enforceWrites !== false) {
    ctx.tools.guard((execution) => {
      if (execution.name !== "write" && execution.name !== "edit") return undefined;
      const a = execution.arguments;
      const raw = a && typeof a === "object" ? a.file_path : undefined;
      if (typeof raw !== "string" || !raw) return undefined;
      const resolved = path.resolve(root, raw);
      if (!isUnder(root, resolved)) return undefined;
      const rel = path.relative(root, resolved);
      if (!rel) return undefined;
      const first = rel.split(path.sep)[0].toLowerCase();
      const ok =
        (rel.indexOf(path.sep) < 0 && cfg.allowRootFiles.some((f) => f.toLowerCase() === first)) ||
        cfg.allowDirs.some((d) => d.toLowerCase() === first);
      if (ok) return undefined;
      return (
        `Archon 写闸拦截：目标路径 ${resolved} 位于工作区根 ${root} 内，但不在知识层写入白名单` +
        `（允许目录：${cfg.allowDirs.join(" / ")}；根级仅允许 ${cfg.allowRootFiles.join(" / ")}）。` +
        `产物应归入对应项目（Space\\、_Archive\\）或待归类 00_中转站\\inbox\\，根目录不允许散落无主文件（INFRA 兜底原则）。`
      );
    });
  }
}

export { Config, apply, inject, name };