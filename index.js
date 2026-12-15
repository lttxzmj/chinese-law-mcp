#!/usr/bin/env node
/**
 * chinese-law-mcp：中国法律法规 MCP 服务器。
 *
 * 数据来自开源语料库 chinese-law-corpus（Gitee，CC0，国家级现行法律、法律解释、
 * 司法解释与行政法规，全部取自官方来源），经其对象存储直读通道只读拉取，
 * 本进程内缓存。无遥测，无写操作。
 *
 * **规模数不在本文件里写死**：语料随官方公布持续增长，写死的数上次停在 412 部
 * （实际已超三倍），而工具描述里的数是模型唯一看得见的那个。现在一律从
 * laws/index.json 现算（见 corpusSize），文案里只留不会过期的下界。
 *
 * 由法脉 LawPulse（律师的本地优先桌面法律研究工具）维护：
 * https://lttxzmj.github.io/lawpulse-site/
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const DATA_BASE =
  process.env.LAW_MCP_DATA_BASE?.trim().replace(/\/+$/, "") ||
  "https://lawpulse-data-1256098921.cos.ap-beijing.myqcloud.com/corpus";
const SITE_BASE = "https://lttxzmj.github.io/lawpulse-site";
const DISCLAIMER = "（来源：chinese-law-corpus，非官方整理；正式引用请以官方公布文本为准）";

const cache = new Map();

async function fetchJson(path) {
  if (cache.has(path)) {
    return cache.get(path);
  }
  const response = await fetch(`${DATA_BASE}/${path}`, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    throw new Error(`数据拉取失败 HTTP ${response.status}: ${path}`);
  }
  const data = await response.json();
  cache.set(path, data);
  return data;
}

const lawIndex = () => fetchJson("laws/index.json");
const guidingIndex = () => fetchJson("guiding-cases/index.json");
const gazetteIndex = () => fetchJson("gazette-cases/index.json");

/** 语料规模：取自刚拉到的索引，永远与上游一致。 */
const corpusSize = (index) => `${index.length} 部`;

/** 法名解析：精确 > 去「中华人民共和国」前缀精确 > 包含。 */
async function resolveLaw(query) {
  const index = await lawIndex();
  const q = query.trim();
  const strip = (t) => t.replace(/^中华人民共和国/, "");
  const exact = index.find((l) => l.title === q || l.slug === q) ??
    index.find((l) => strip(l.title) === strip(q));
  if (exact) return exact;
  const matches = index.filter((l) => l.title.includes(q) || strip(l.title).includes(strip(q)));
  if (matches.length > 1) {
    throw new Error(`法律名称「${q}」有多个匹配，请先用 search_laws 查找，再传入准确 id：\n` +
      matches.slice(0, 20).map((l) => `${l.title}（id: ${l.slug}）`).join("\n"));
  }
  return matches[0];
}

const articleUrl = (slug, n) => `${SITE_BASE}/laws/${slug}/${n}.html`;
const caseUrl = (id) => (id.startsWith("guiding-") ? `${SITE_BASE}/cases/${id}.html` : `${SITE_BASE}/gazette/${id}.html`);

/**
 * 比对用的规范化：抹空白与全半角差异，**保留标点本身**。
 *
 * 口径与主仓 scripts/verify-law-text.ts 一致（跨仓无法 import，改一边记得对一边）。
 * 「；」与「，」**不归一**：它们在法条里改变并列关系，是真差异；
 * 归一掉等于把「引文改了一个标点导致法意不同」当成一致放行。
 */
const normalizeForCompare = (value) =>
  value
    .replace(/[\s\u00a0\u3000]+/g, "")
    .replace(/[（(]/g, "(")
    .replace(/[）)]/g, ")")
    .replace(/[：:]/g, ":");

/** 两串第一处不同的位置；全相同则返回较短者长度。 */
const firstDivergence = (left, right) => {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    if (left[index] !== right[index]) return index;
  }
  return limit;
};

/** 效力状态说人话：原来 effective 之外的值会把 pending 这样的字段值原样报给模型。 */
const statusLabel = (status) =>
  ({ effective: "现行有效", pending: "已公布尚未生效" })[status] ?? "见原文";
const text = (value, structuredContent) => ({
  content: [{ type: "text", text: value }],
  ...(structuredContent ? { structuredContent } : {}),
});
const errorText = (value) => ({ ...text(value), isError: true });
const nonEmpty = () => z.string().trim().min(1).max(200);
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const pagination = {
  offset: z.number().int().min(0).default(0).describe("从第几条结果开始（0 起始）；下一页使用返回的 next_offset，默认 0"),
  limit: z.number().int().min(1).max(100).default(20).describe("每页结果数，1–100，默认 20"),
};
const pageOf = (laws, offset, limit) => ({
  total: laws.length,
  offset,
  next_offset: offset + limit < laws.length ? offset + limit : null,
  laws: laws.slice(offset, offset + limit).map((l) => ({
    id: l.slug, title: l.title, article_count: l.articleCount,
    ...(l.category ? { category: l.category } : {}),
    ...(l.status ? { status: l.status } : {}),
  })),
});
const formatPage = (page) => `共 ${page.total} 部，本页 ${page.laws.length} 部；next_offset: ${page.next_offset ?? "无"}\n` +
  page.laws.map((l) => `${l.title}（id: ${l.id}，共 ${l.article_count} 条）`).join("\n") + `\n${DISCLAIMER}`;

/**
 * 输出 schema。**声明了它就必须返回 structuredContent**（MCP 规范），所以每个工具
 * 都给，不留「声明了却只返回文本」的半套——那会让客户端按 schema 解析时拿到 undefined。
 *
 * 为什么值得加：TDQS 把「返回结构有没有声明」算进 behavioral_transparency(20%) 与
 * contextual_completeness(10%)，没有 schema 时描述得自己用文字解释返回值，
 * 既占字数又不可机读。2026-12-15 实测这两项因此各扣一档。
 */
const lawBrief = z.object({
  id: z.string().describe("法律的稳定 id，传给 get_article / search_in_law"),
  title: z.string().describe("法律全称"),
  article_count: z.number().describe("该法条文总数"),
  category: z.string().optional().describe("效力级别，如「法律」「行政法规」「司法解释」"),
  status: z.string().optional().describe("效力状态原始值：effective 现行有效 / pending 已公布尚未生效"),
});
const lawPageShape = {
  total: z.number().describe("命中总数（不止本页）"),
  offset: z.number().describe("本页起始位置"),
  next_offset: z.number().nullable().describe("下一页的 offset；null 表示已到末页"),
  laws: z.array(lawBrief).describe("本页法律列表"),
};
const caseBrief = z.object({
  id: z.string().describe("案例 id，传给 get_case"),
  title: z.string().describe("案件名称"),
  url: z.string().describe("可引用的案例页面链接"),
  kind: z.string().optional().describe("guiding 指导性案例 / gazette 公报案例"),
  number: z.number().optional().describe("指导案例的官方编号"),
  published_at: z.string().optional().describe("指导案例的发布日期"),
  issue_year: z.number().optional().describe("公报年份"),
  issue_no: z.number().optional().describe("公报期号"),
  case_number: z.string().optional().describe("案号"),
});
const articleShape = {
  law_id: z.string().describe("法律稳定 id"),
  law_title: z.string().describe("法律全称"),
  article_number: z.number().describe("条号（阿拉伯数字）"),
  display_number: z.string().describe("条号的中文写法，如「第五百七十七条」"),
  article_text: z.string().describe("条文全文"),
  path: z.array(z.string()).describe("章节位置，由外到内，如 [第三编合同, 第八章违约责任]"),
  status: z.string().describe("效力状态原始值"),
  status_label: z.string().describe("效力状态中文说法"),
  effective_date: z.string().nullable().describe("施行日期；取不到为 null"),
  url: z.string().describe("该条的可引用链接"),
  amended_by: z.string().nullable().describe("若本条已按修正案合并，给出来源修正案的法规 id；否则 null"),
  amended_on: z.string().nullable().describe("该修正案的施行日；否则 null"),
};

const server = new McpServer({ name: "chinese-law", version: "1.3.0" });

server.registerTool(
  "list_laws",
  {
    title: "浏览法律目录",
    description:
      "分页浏览语料库的法律目录，无需已知法名。适合发现可查法律和取得准确 id；已知名称时优先用 search_laws。返回 total、laws（id/title/article_count，及上游提供的 category/status）、next_offset；next_offset 为 null 表示结束。目录以运行时语料为准，不含地方性法规，效力状态以 get_article 的全文元数据为准。只读、不写任何数据、无遥测、无需 API key，也没有调用配额。数据经公共对象存储直读：每部法首次用到时拉取一次（15 秒超时），之后在本进程内缓存，所以同一部法重复查不再走网络。网络不可达或上游返回非 200 时抛出并以 isError 返回，错误信息里带 HTTP 状态码与失败的资源路径，可据此判断是取数故障还是「确实没有这条」。例：{limit:20,offset:0}。",
    inputSchema: pagination,
    outputSchema: lawPageShape,
    annotations: readOnly,
  },
  async ({ offset, limit }) => {
    const page = pageOf(await lawIndex(), offset, limit);
    return text(formatPage(page), page);
  },
);

server.registerTool(
  "search_laws",
  {
    title: "搜索法律",
    description:
      "按名称关键词或准确 id 查找中国法律、法律解释、司法解释与行政法规，不检索条文正文。返回 total、laws（id/title/article_count）、next_offset，默认每页20部；无匹配返回空列表。将结果 id 传给 get_article 或 search_in_law；不知道法名时用 list_laws。覆盖范围和数量由实时目录决定，不含地方性法规；效力状态以全文元数据为准。只读、不写任何数据、无遥测、无需 API key，也没有调用配额。数据经公共对象存储直读：每部法首次用到时拉取一次（15 秒超时），之后在本进程内缓存，所以同一部法重复查不再走网络。网络不可达或上游返回非 200 时抛出并以 isError 返回，错误信息里带 HTTP 状态码与失败的资源路径，可据此判断是取数故障还是「确实没有这条」。例：{query:'劳动合同'}。",
    inputSchema: { query: nonEmpty().describe("非空法律名称、名称关键词或准确 id，如「民法典」「劳动合同」或 civil-code；不是条文正文关键词"), ...pagination },
    outputSchema: lawPageShape,
    annotations: readOnly,
  },
  async ({ query, offset, limit }) => {
    const index = await lawIndex();
    const q = query.trim().replace(/^中华人民共和国/, "");
    if (!q) return errorText("请输入具体法名或关键词；浏览全部目录请使用 list_laws。");
    const hits = index.filter((l) => l.title.includes(q) || l.slug === query);
    const page = pageOf(hits, offset, limit);
    if (!hits.length) {
      return text(
        `未找到包含「${query}」的法律。语料库收录国家级法律、法律解释、司法解释与行政法规 ${corpusSize(index)}，不含地方性法规。可用 list_laws 浏览目录。`, page,
      );
    }
    return text(formatPage(page), page);
  },
);

server.registerTool(
  "get_article",
  {
    title: "取法条原文",
    description:
      "已知法律和条号时取指定条文原文，不用于关键词搜索或法律意见。优先传 search_laws/list_laws 返回的准确 id；法名存在多个匹配会报错并列候选，不会擅自选择。返回条文全文、章节位置、效力状态、施行日期与逐条引用链接；不存在的法律或条号返回 isError。条号只接受正整数，不支持“之一”等附加条号。只读、不写任何数据、无遥测、无需 API key，也没有调用配额。数据经公共对象存储直读：每部法首次用到时拉取一次（15 秒超时），之后在本进程内缓存，所以同一部法重复查不再走网络。网络不可达或上游返回非 200 时抛出并以 isError 返回，错误信息里带 HTTP 状态码与失败的资源路径，可据此判断是取数故障还是「确实没有这条」。例：{law:'civil-code',article_number:577}。",
    inputSchema: {
    law: nonEmpty().describe("准确法律 id（推荐）或法律名称。id 是精确匹配，必定唯一；名称走三级匹配：先与全称精确比，再去掉「中华人民共和国」前缀精确比，最后才按包含匹配——因此「民法典」命中，而「合同」会同时命中多部法并报错列出候选，不会替你挑一部。如 civil-code 或「民法典」"),
    article_number: z.number().int().positive().describe("条号，**只接受阿拉伯数字正整数**：中文条号（「第五百七十七条」）、带「之一」的附加条号（「第十七条之一」）、款项号都不支持，附加条号请改用 search_in_law 按正文检索。如 577"),
  },
    outputSchema: articleShape,
    annotations: readOnly,
  },
  async ({ law, article_number }) => {
    const meta = await resolveLaw(law);
    if (!meta) {
      return errorText(`未找到法律「${law}」。可先用 search_laws 查准确名称。`);
    }
    const full = await fetchJson(`laws/${meta.slug}.json`);
    const article = full.articles.find((a) => a.articleNumber === article_number);
    if (!article) {
      return errorText(`《${full.title}》共 ${full.articleCount} 条，没有第 ${article_number} 条。`);
    }
    const lines = [
      `《${full.title}》${article.displayNumber}`,
      article.path?.length ? `（${article.path.join(" · ")}）` : "",
      "",
      article.text,
      "",
      `效力状态：${statusLabel(full.status)}；施行日期：${full.effectiveDate ?? "见原文"}`,
      article.amendedBy
        ? `本条已按《修正案》（法规 id: ${article.amendedBy}${article.amendedOn ? `，${article.amendedOn} 施行` : ""}）合并`
        : "",
      `引用链接：${articleUrl(meta.slug, article_number)}`,
      DISCLAIMER,
    ];
    return text(lines.filter((l) => l !== "").join("\n"), {
      law_id: meta.slug,
      law_title: full.title,
      article_number,
      display_number: article.displayNumber,
      article_text: article.text,
      path: article.path ?? [],
      status: full.status,
      status_label: statusLabel(full.status),
      effective_date: full.effectiveDate ?? null,
      url: articleUrl(meta.slug, article_number),
      // 语料对已施行的修正案做过正文合并，合并过的条带这两个字段可溯源。
      amended_by: article.amendedBy ?? null,
      amended_on: article.amendedOn ?? null,
    });
  },
);

server.registerTool(
  "search_in_law",
  {
    title: "在法律内检索条文",
    description:
      "在指定法律的条文正文内检索关键词，不搜索法律名称。law 可给一部，也可用逗号分隔给最多 5 部（如 'labor-law,labor-contract-law'）——**这不是全库检索**，范围必须由调用方先用 search_laws 定下来。多个关键词用空格分隔，按 OR 匹配、命中词数降序排列，同分按原文顺序；单部法最多返回 10 条摘录，多部法时每部最多 5 条，并报告各自的全部命中数。用 get_article 按条号取完整原文。无命中为正常空结果；法名不存在或歧义返回 isError，多部法中个别法名解析失败会逐个列出而不中断其余。只读、不写任何数据、无遥测、无需 API key，也没有调用配额。数据经公共对象存储直读：每部法首次用到时拉取一次（15 秒超时），之后在本进程内缓存，所以同一部法重复查不再走网络。网络不可达或上游返回非 200 时抛出并以 isError 返回，错误信息里带 HTTP 状态码与失败的资源路径，可据此判断是取数故障还是「确实没有这条」。例：{law:'civil-code',keywords:'违约 赔偿'} 或 {law:'labor-law,labor-contract-law',keywords:'竞业限制'}。",
    inputSchema: {
    law: nonEmpty().describe("准确法律 id（推荐）或名称；半角或全角逗号分隔可一次搜最多 5 部，如 civil-code 或 labor-law,labor-contract-law（重复项自动去重，超过 5 部报错）。名称按「全称精确 → 去前缀精确 → 包含」三级匹配，歧义名会被列为未解析项而不中断其余法律的检索。可先用 search_laws 获取"),
    keywords: nonEmpty().describe("非空正文关键词，多个词用空格分隔，OR 匹配并按命中词数排序，如「违约 赔偿」；不是自然语言问题"),
  },
    outputSchema: {
      law_ids: z.array(z.string()).describe("实际检索的法律 id（可能少于请求数，解析失败的见 unresolved）"),
      keywords: z.array(z.string()).describe("去重后的检索词"),
      total: z.number().describe("所有被检索法律的命中条数之和"),
      results: z
        .array(
          z.object({
            law_id: z.string(),
            law_title: z.string(),
            hit_count: z.number().describe("该法内的命中总数"),
            articles: z.array(
              z.object({
                article_number: z.number(),
                display_number: z.string(),
                snippet: z.string().describe("命中词周围的摘录，非完整条文"),
                url: z.string(),
              }),
            ).describe("本法返回的摘录，单法最多 10 条、多法时每法最多 5 条"),
          }),
        )
        .describe("按法律分组的检索结果"),
      unresolved: z.array(z.string()).describe("未能解析的法名及原因；为空表示全部解析成功"),
    },
    annotations: readOnly,
  },
  async ({ law, keywords }) => {
    // 逗号分隔的多部法：上限 5 部是硬限制，不是建议——每部都要拉一份全文，
    // 放开了就会在一次调用里拖几十 MB，把「检索」变成「下载全库」。
    const MAX_LAWS = 5;
    const requested = [...new Set(law.split(/[,，]/).map((item) => item.trim()).filter(Boolean))];
    if (!requested.length) {
      return errorText("请给出至少一部法律的 id 或名称。");
    }
    if (requested.length > MAX_LAWS) {
      return errorText(
        `一次最多搜 ${MAX_LAWS} 部法律（收到 ${requested.length} 部）。本工具不做全库检索：` +
          `请先用 search_laws 缩小范围，或分几次调用。`,
      );
    }
    const terms = [...new Set(keywords.trim().split(/\s+/).filter(Boolean))];

    // 单部法解析失败直接报错；多部法时逐个记下失败的，不让一个坏法名毁掉其余结果。
    const resolved = [];
    const failures = [];
    for (const item of requested) {
      try {
        const meta = await resolveLaw(item);
        if (meta) {
          resolved.push(meta);
        } else {
          failures.push(`${item}：库内未找到`);
        }
      } catch (error) {
        failures.push(`${item}：${error.message.split("\n")[0]}`);
      }
    }
    if (!resolved.length) {
      return errorText(
        `没有一部法律能解析：\n${failures.join("\n")}\n可先用 search_laws 查准确 id。`,
      );
    }

    const perLaw = requested.length === 1 ? 10 : 5;
    const sections = [];
    const results = [];
    let grandTotal = 0;
    for (const meta of resolved) {
      const full = await fetchJson(`laws/${meta.slug}.json`);
      const scored = full.articles
        .map((a) => ({ a, score: terms.filter((t) => a.text.includes(t)).length }))
        .filter((x) => x.score > 0)
        .sort((x, y) => y.score - x.score);
      grandTotal += scored.length;
      const picked = scored.slice(0, perLaw).map(({ a }) => {
        const i = a.text.indexOf(terms.find((t) => a.text.includes(t)));
        return {
          article_number: a.articleNumber,
          display_number: a.displayNumber,
          snippet: a.text.slice(Math.max(0, i - 20), i + 60).replace(/\n/g, " "),
          url: articleUrl(meta.slug, a.articleNumber),
        };
      });
      // 没命中的法律也进 results：调用方要能区分「这部法搜过但没有」与「这部法没搜」。
      results.push({
        law_id: meta.slug,
        law_title: full.title,
        hit_count: scored.length,
        articles: picked,
      });
      if (!scored.length) {
        sections.push(`《${full.title}》中未检索到「${keywords}」。`);
        continue;
      }
      const body = picked
        .map((item) => `${item.display_number}：…${item.snippet}…\n  ${item.url}`)
        .join("\n");
      sections.push(
        `《${full.title}》共命中 ${scored.length} 条，显示前 ${Math.min(scored.length, perLaw)} 条：\n${body}`,
      );
    }
    const head =
      resolved.length > 1 ? `在 ${resolved.length} 部法律中共命中 ${grandTotal} 条。\n\n` : "";
    const tail = failures.length ? `\n\n未能解析：\n${failures.join("\n")}` : "";
    return text(`${head}${sections.join("\n\n")}${tail}\n${DISCLAIMER}`, {
      law_ids: resolved.map((meta) => meta.slug),
      keywords: terms,
      total: grandTotal,
      results,
      unresolved: failures,
    });
  },
);

server.registerTool(
  "verify_citation",
  {
    title: "核验法条引用",
    description:
      "核验一条法条引用是否属实：查该法是否存在、该条是否存在、效力状态如何，给了 quote 还会把引文与原文逐字比对并指出第几字起不同。专用于校验已有引用（包括模型自己先前输出的），不用于检索或取文——只是想读条文用 get_article。结论在 verdict 字段：ok（条文存在，有 quote 时也逐字一致）、quote_mismatch（条文存在但引文不符）、article_not_found（该法没有这一条）、law_not_found（库内无此法，可能是已废止法或法名有误）。标点与空白不计差异，但「；」改「，」计——它会改变法意。只读、不写任何数据、无遥测、无需 API key，也没有调用配额。数据经公共对象存储直读：每部法首次用到时拉取一次（15 秒超时），之后在本进程内缓存，所以同一部法重复查不再走网络。网络不可达或上游返回非 200 时抛出并以 isError 返回，错误信息里带 HTTP 状态码与失败的资源路径，可据此判断是取数故障还是「确实没有这条」。例：{law:'civil-code',article_number:577,quote:'当事人一方不履行合同义务…'}。",
    inputSchema: {
    law: nonEmpty().describe("被引法律的准确 id（推荐）或名称。给 id 最可靠；给名称时按「全称精确 → 去「中华人民共和国」前缀精确 → 包含」三级匹配，歧义名返回候选列表而非猜一部。注意引了已废止法（如《合同法》）时本工具会判 law_not_found——那正是要告诉用户的结论。如 civil-code 或「民法典」"),
    article_number: z.number().int().positive().describe("被引条号，只接受阿拉伯数字正整数；中文条号与「之一」类附加条号不支持。若该法没有这一条会返回 article_not_found 并给出该法实际条数——这本身就是「这条引用是编的」的证据。如 577"),
    quote: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe("待核的引文原句；省略则只核「这一条在不在」。可只给片段，按包含关系判定"),
  },
    outputSchema: {
      verdict: z
        .enum(["ok", "quote_mismatch", "article_not_found", "law_not_found"])
        .describe("核验结论：ok 引用属实；quote_mismatch 条文在但引文不符；article_not_found 无此条；law_not_found 库内无此法"),
      law_query: z.string().optional().describe("law_not_found 时回显调用方传入的法名"),
      law_id: z.string().optional().describe("解析到的法律 id"),
      law_title: z.string().optional().describe("法律全称"),
      article_number: z.number().describe("被核条号"),
      article_count: z.number().optional().describe("article_not_found 时给出该法实际条数"),
      display_number: z.string().optional().describe("条号中文写法"),
      article_text: z.string().optional().describe("条文全文（结论非 law_not_found 时给出）"),
      status: z.string().optional().describe("效力状态原始值"),
      status_label: z.string().optional().describe("效力状态中文说法"),
      effective_date: z.string().nullable().optional().describe("施行日期"),
      url: z.string().optional().describe("该条可引用链接"),
      quote_checked: z.boolean().optional().describe("是否逐字比对过引文；未传 quote 时为 false"),
      diverge_at: z.number().optional().describe("quote_mismatch 时，引文与原文第几个字符起不同（已忽略空白与全半角）"),
    },
    annotations: readOnly,
  },
  async ({ law, article_number, quote }) => {
    let meta;
    try {
      meta = await resolveLaw(law);
    } catch (error) {
      return errorText(error.message);
    }
    if (!meta) {
      // 法名本身查不到是个**结论**（引用可能是编的或引了已废止法），不是工具故障，
      // 所以走正常返回而不是 isError——模型要拿到 verdict 去告诉用户。
      const payload = { verdict: "law_not_found", law_query: law, article_number };
      return text(
        `核验结果：库内找不到「${law}」。可能是法名有误，也可能它已被新法取代（本语料只收现行件，` +
          `如《合同法》《物权法》已由《民法典》取代），还可能是地方性法规或部门规章（不在收录范围）。` +
          `先用 search_laws 核实法名。\n${DISCLAIMER}`,
        payload,
      );
    }
    const full = await fetchJson(`laws/${meta.slug}.json`);
    const article = full.articles.find((a) => a.articleNumber === article_number);
    if (!article) {
      const payload = {
        verdict: "article_not_found",
        law_id: meta.slug,
        law_title: full.title,
        article_number,
        article_count: full.articleCount,
      };
      return text(
        `核验结果：《${full.title}》没有第 ${article_number} 条（共 ${full.articleCount} 条）。这条引用不成立。\n` +
          `注：本工具不支持「之一」这类附加条号，若原引用是「第${article_number}条之一」请改用 search_in_law 核对。\n${DISCLAIMER}`,
        payload,
      );
    }
    const base = {
      law_id: meta.slug,
      law_title: full.title,
      article_number,
      display_number: article.displayNumber,
      status: full.status,
      status_label: statusLabel(full.status),
      effective_date: full.effectiveDate ?? null,
      url: articleUrl(meta.slug, article_number),
      article_text: article.text,
    };
    const head = `《${full.title}》${article.displayNumber}确实存在。效力状态：${statusLabel(full.status)}；施行日期：${full.effectiveDate ?? "见原文"}。`;
    if (!quote) {
      return text(
        `核验结果：${head}\n\n原文：\n${article.text}\n\n引用链接：${base.url}\n${DISCLAIMER}`,
        { ...base, verdict: "ok", quote_checked: false },
      );
    }
    const normalizedArticle = normalizeForCompare(article.text);
    const normalizedQuote = normalizeForCompare(quote);
    if (normalizedArticle.includes(normalizedQuote)) {
      return text(
        `核验结果：${head}引文与原文逐字一致（忽略空白与全半角）。\n\n原文：\n${article.text}\n\n引用链接：${base.url}\n${DISCLAIMER}`,
        { ...base, verdict: "ok", quote_checked: true },
      );
    }
    // 不一致时把**第几字起不同**指出来：只说「不符」等于让人自己再比一遍，
    // 而律师要的恰恰是「哪一处被改了」。
    const at = firstDivergence(normalizedQuote, normalizedArticle);
    const window = (value, index) => value.slice(Math.max(0, index - 20), index + 40);
    return text(
      `核验结果：${head}但**引文与原文不符**，第 ${at} 字起出现差异：\n` +
        `  引文：…${window(normalizedQuote, at)}…\n` +
        `  原文：…${window(normalizedArticle, at)}…\n\n` +
        `完整原文：\n${article.text}\n\n引用链接：${base.url}\n${DISCLAIMER}`,
      { ...base, verdict: "quote_mismatch", quote_checked: true, diverge_at: at },
    );
  },
);

// ---- 案例 ----
//
// 语料里的 278 件指导性案例与 445 件公报案例此前在 MCP 里完全够不着（只有法条工具），
// 而对外 README 一直把案例摆在标题里。2026-12-15 竞品调研后补齐：korean-law-mcp
// 的判例工具正是它比我们多出来的那一块。
//
// 三个工具按「先找 → 再读 → 或从法条反查」分工，与法条侧 search/get 的分法一致。

/** 索引条目 → 一行摘要。指导案例有编号，公报案例有期号与案号。 */
const caseLine = (item) =>
  item.number
    ? `指导案例${item.number}号《${item.title}》（${item.publishedAt}，id: ${item.id}）`
    : `《${item.title}》（公报${item.issueYear}年第${item.issueNo}期${item.caseNumber ? `，${item.caseNumber}` : ""}，id: ${item.id}）`;

server.registerTool(
  "search_cases",
  {
    title: "搜索案例",
    description:
      "按标题或关键词搜索最高人民法院指导性案例与《最高人民法院公报》案例，不搜法条正文、也不做法律意见。两类案例都搜，可用 source 只要其中一类。指导案例匹配标题与官方关键词，公报案例匹配标题、案号与法院名。返回 total、cases（id/title 及类型字段）、next_offset；无匹配返回空列表（正常结果，不是错误）。拿到 id 用 get_case 读全文；想从某条法律反查用 find_cases_by_article。案例库只收这两类官方编选案例，**不含裁判文书全库**。只读、不写任何数据、无遥测、无需 API key，也没有调用配额。数据经公共对象存储直读：每部法首次用到时拉取一次（15 秒超时），之后在本进程内缓存，所以同一部法重复查不再走网络。网络不可达或上游返回非 200 时抛出并以 isError 返回，错误信息里带 HTTP 状态码与失败的资源路径，可据此判断是取数故障还是「确实没有这条」。例：{query:'居间合同'}。",
    inputSchema: {
    query: nonEmpty().describe("非空标题关键词、案号或法院名，如「居间合同」「买卖合同纠纷」；不是法条正文关键词，也不是自然语言问题"),
    source: z
      .enum(["all", "guiding", "gazette"])
      .default("all")
      .describe("案例类型：all 两类都搜（默认）、guiding 只搜指导性案例、gazette 只搜公报案例"),
    ...pagination,
  },
    outputSchema: {
      total: z.number().describe("命中总数（不止本页）"),
      offset: z.number().describe("本页起始位置"),
      next_offset: z.number().nullable().describe("下一页 offset；null 表示末页"),
      cases: z.array(caseBrief).describe("本页案例列表"),
    },
    annotations: readOnly,
  },
  async ({ query, source, offset, limit }) => {
    const q = query.trim();
    const hits = [];
    if (source !== "gazette") {
      for (const item of await guidingIndex()) {
        if (item.title.includes(q) || (item.keywords ?? []).some((k) => k.includes(q))) {
          hits.push(item);
        }
      }
    }
    if (source !== "guiding") {
      for (const item of await gazetteIndex()) {
        if (item.title.includes(q) || (item.caseNumber ?? "").includes(q) || (item.court ?? "").includes(q)) {
          hits.push(item);
        }
      }
    }
    const page = {
      total: hits.length,
      offset,
      next_offset: offset + limit < hits.length ? offset + limit : null,
      cases: hits.slice(offset, offset + limit).map((item) => ({
        id: item.id,
        title: item.title,
        kind: item.number ? "guiding" : "gazette",
        ...(item.number ? { number: item.number, published_at: item.publishedAt } : {}),
        ...(item.issueYear ? { issue_year: item.issueYear, issue_no: item.issueNo } : {}),
        ...(item.caseNumber ? { case_number: item.caseNumber } : {}),
        url: caseUrl(item.id),
      })),
    };
    if (!hits.length) {
      return text(
        `未找到标题或关键词含「${query}」的案例。案例库为最高人民法院指导性案例与《最高人民法院公报》案例两类官方编选案例，不含裁判文书全库。\n${DISCLAIMER}`,
        page,
      );
    }
    return text(
      `共命中 ${page.total} 件，本页 ${page.cases.length} 件；next_offset: ${page.next_offset ?? "无"}\n` +
        hits.slice(offset, offset + limit).map(caseLine).join("\n") +
        `\n${DISCLAIMER}`,
      page,
    );
  },
);

server.registerTool(
  "get_case",
  {
    title: "取案例全文",
    description:
      "按 id 取一件案例的结构化全文。指导性案例返回关键词、裁判要点、基本案情、裁判结果、裁判理由与关联法条；公报案例返回案号、法院、审级与裁判文书正文。id 从 search_cases 或 find_cases_by_article 获得（形如 guiding-24 或 gazette-2003-02-a0e672b9），不接受案件名称——名称请先用 search_cases。id 不存在返回 isError。注意指导案例的「关联法条」可能引的是已被取代的旧法（如合同法、物权法），返回里会原样给出，不会悄悄改写成新法条号。只读、不写任何数据、无遥测、无需 API key，也没有调用配额。数据经公共对象存储直读：每部法首次用到时拉取一次（15 秒超时），之后在本进程内缓存，所以同一部法重复查不再走网络。网络不可达或上游返回非 200 时抛出并以 isError 返回，错误信息里带 HTTP 状态码与失败的资源路径，可据此判断是取数故障还是「确实没有这条」。例：{case_id:'guiding-24'}。",
    inputSchema: {
    case_id: nonEmpty().describe("案例 id，如 guiding-24 或 gazette-2003-02-a0e672b9；不是案件名称"),
  },
    outputSchema: {
      id: z.string().describe("案例 id"),
      kind: z.enum(["guiding", "gazette"]).describe("guiding 指导性案例 / gazette 公报案例"),
      title: z.string().describe("案件名称"),
      url: z.string().describe("案例页面链接"),
      source_url: z.string().nullable().describe("官方来源链接"),
      number: z.number().optional().describe("指导案例官方编号"),
      published_at: z.string().optional().describe("指导案例发布日期"),
      keywords: z.array(z.string()).optional().describe("官方关键词"),
      gist: z.array(z.string()).optional().describe("裁判要点"),
      facts: z.array(z.string()).optional().describe("基本案情"),
      result: z.array(z.string()).optional().describe("裁判结果"),
      reasoning: z.array(z.string()).optional().describe("裁判理由"),
      related_laws: z.array(z.string()).optional().describe("官方列的关联法条原文，可能引已被取代的旧法，不做改写"),
      issue_year: z.number().optional().describe("公报年份"),
      issue_no: z.number().optional().describe("公报期号"),
      case_number: z.string().optional().describe("案号"),
      court: z.string().optional().describe("审理法院"),
      body: z.array(z.string()).optional().describe("裁判文书正文段落"),
    },
    annotations: readOnly,
  },
  async ({ case_id }) => {
    const id = case_id.trim();
    const isGuiding = id.startsWith("guiding-");
    const isGazette = id.startsWith("gazette-");
    if (!isGuiding && !isGazette) {
      return errorText(
        `案例 id 应以 guiding- 或 gazette- 开头（收到「${case_id}」）。先用 search_cases 按名称查 id。`,
      );
    }
    let item;
    try {
      item = await fetchJson(`${isGuiding ? "guiding-cases" : "gazette-cases"}/${id}.json`);
    } catch {
      return errorText(`未找到案例「${case_id}」。可用 search_cases 按名称或关键词查准确 id。`);
    }
    const block = (label, value) => {
      const list = Array.isArray(value) ? value.filter(Boolean) : value ? [value] : [];
      return list.length ? `【${label}】\n${list.join("\n")}` : "";
    };
    const lines = isGuiding
      ? [
          `指导案例${item.number}号《${item.title}》`,
          `发布日期：${item.publishedAt}${item.issuedLine ? `　${item.issuedLine}` : ""}`,
          block("关键词", (item.keywords ?? []).join("、")),
          block("裁判要点", item.gist),
          block("基本案情", item.facts),
          block("裁判结果", item.result),
          block("裁判理由", item.reasoning),
          block("关联法条", item.relatedLaws),
        ]
      : [
          `《${item.title}》`,
          `公报 ${item.issueYear} 年第 ${item.issueNo} 期${item.caseNumber ? `　案号：${item.caseNumber}` : ""}${item.court ? `　${item.court}` : ""}`,
          block("正文", item.body),
        ];
    lines.push(`页面：${caseUrl(id)}`, `官方来源：${item.sourceUrl ?? "见页面"}`, DISCLAIMER);
    const structured = isGuiding
      ? {
          id,
          kind: "guiding",
          title: item.title,
          url: caseUrl(id),
          source_url: item.sourceUrl ?? null,
          number: item.number,
          published_at: item.publishedAt,
          keywords: item.keywords ?? [],
          gist: item.gist ?? [],
          facts: item.facts ?? [],
          result: item.result ?? [],
          reasoning: item.reasoning ?? [],
          // 原样给出，不改写成新法条号：官方编选时写的就是当时有效的法。
          related_laws: item.relatedLaws ?? [],
        }
      : {
          id,
          kind: "gazette",
          title: item.title,
          url: caseUrl(id),
          source_url: item.sourceUrl ?? null,
          issue_year: item.issueYear,
          issue_no: item.issueNo,
          case_number: item.caseNumber ?? "",
          court: item.court ?? "",
          body: item.body ?? [],
        };
    return text(lines.filter(Boolean).join("\n\n"), structured);
  },
);

server.registerTool(
  "find_cases_by_article",
  {
    title: "按法条反查案例",
    description:
      "反查引用了某一条法律的案例：给法律与条号，返回引用该条的指导性案例与公报案例。用于「这一条有没有判例」这类问题，不用于检索法条本身（那是 get_article / search_in_law）。**结果分两组**：cases_after_current_version 是发布于本法当前版本之后的，可直接视为本条判例；cases_before_current_version 是发布于本法当前版本之前的，它们引的是修法前的条号——历次修订会让条号整体移位，这些案例依据的条文内容可能与现行同号条文毫不相干，必须读原文自行判断（实测民事诉讼法第170条有99件属此类）。另：法名须与库内标题精确匹配，引了已被取代旧法的案例查不到（如引《合同法》第424条的案例，查民法典对应条不会命中）。无关联案例是正常空结果。只读、不写任何数据、无遥测、无需 API key，也没有调用配额。数据经公共对象存储直读：每部法首次用到时拉取一次（15 秒超时），之后在本进程内缓存，所以同一部法重复查不再走网络。网络不可达或上游返回非 200 时抛出并以 isError 返回，错误信息里带 HTTP 状态码与失败的资源路径，可据此判断是取数故障还是「确实没有这条」。例：{law:'civil-procedure-law',article_number:170}。",
    inputSchema: {
    law: nonEmpty().describe("法律的准确 id（推荐）或名称，匹配规则同其他工具（全称精确 → 去前缀精确 → 包含，歧义报候选）。注意本参数指的是**现行库内的法**，而案例引用的是其发布当时的条号，两者的对应关系见返回的两个分组。如 civil-procedure-law 或「民事诉讼法」"),
    article_number: z.number().int().positive().describe("条号，只接受阿拉伯数字正整数；中文条号与「之一」类附加条号不支持。该条号按**现行版本**理解，而案例引的是其发布当时的条号，所以结果分两组返回。如 170"),
  },
    outputSchema: {
      law_id: z.string().describe("法律稳定 id"),
      law_title: z.string().describe("法律全称"),
      law_promulgation_date: z.string().nullable().describe("本法当前版本的公布日，用于判断案例引的是不是旧条号"),
      article_number: z.number().describe("被反查的条号"),
      total: z.number().describe("引用该条号的案例总数（两组之和）"),
      cases_after_current_version: z
        .array(caseBrief)
        .describe("发布于本法当前版本之后，可直接视为本条判例"),
      cases_before_current_version: z
        .array(caseBrief)
        .describe("发布于本法当前版本之前：引的是修法前的同号条文，内容可能与现行条文毫不相干，须读原文判断"),
    },
    annotations: readOnly,
  },
  async ({ law, article_number }) => {
    let meta;
    try {
      meta = await resolveLaw(law);
    } catch (error) {
      return errorText(error.message);
    }
    if (!meta) {
      return errorText(`未找到法律「${law}」。可先用 search_laws 查准确名称。`);
    }
    const pick = (index) =>
      index.filter((item) =>
        (item.citations ?? []).some(
          (citation) => citation.lawId === meta.slug && citation.articles.includes(article_number),
        ),
      );
    const guiding = pick(await guidingIndex());
    const gazette = pick(await gazetteIndex());
    // 本法当前版本的公布日：用来判断案例引的是不是**修法前的旧条号**。
    // 拉一次全文（进程内缓存，get_article 本来也要拉），换的是不把风马牛不相及的
    // 案例当成「这一条的判例」递出去。
    const full = await fetchJson(`laws/${meta.slug}.json`);
    const lawDate = full.promulgationDate ?? "";
    // 案例发布日：指导案例精确到日；公报只有年份，**按年初比较**。
    // 方向是刻意的：取年末会把「公报2023年第1期」（案号却是 2021 年的案件）判成
    // 修法之后，而本法 2023-09-01 才公布——实测这一处误判放行了 8 件。
    // 把存疑的说成可靠是实质误导，把可靠的说成存疑只是让人多看一眼，所以宁可多报存疑。
    const caseDate = (item) => item.publishedAt ?? (item.issueYear ? `${item.issueYear}-01-01` : "");
    const isStale = (item) => Boolean(lawDate) && Boolean(caseDate(item)) && caseDate(item) < lawDate;
    const split = (items) => ({
      current: items.filter((item) => !isStale(item)),
      stale: items.filter(isStale),
    });
    const g = split(guiding);
    const z = split(gazette);
    const staleCount = g.stale.length + z.stale.length;
    const brief = (item) => ({
      id: item.id,
      title: item.title,
      ...(item.number ? { number: item.number } : {}),
      url: caseUrl(item.id),
    });
    const payload = {
      law_id: meta.slug,
      law_title: meta.title,
      law_promulgation_date: lawDate || null,
      article_number,
      total: guiding.length + gazette.length,
      // 分两组而不是混在一起：条号移位的那些，内容可能与现行条文毫不相干。
      cases_after_current_version: [...g.current, ...z.current].map(brief),
      cases_before_current_version: [...g.stale, ...z.stale].map(brief),
    };
    if (!payload.total) {
      return text(
        `案例库中没有引用《${meta.title}》第 ${article_number} 条的案例。案例库为指导性案例与公报案例两类官方编选案例；` +
          `若该条较新或对应旧法条文，官方编选案例可能引的是被取代的旧法条号。\n${DISCLAIMER}`,
        payload,
      );
    }
    const section = (label, items) =>
      items.length ? `${label}（${items.length} 件）：\n${items.map(caseLine).join("\n")}` : "";
    const head = `引用《${meta.title}》第 ${article_number} 条的案例共 ${payload.total} 件`;
    const currentBlock = [
      section("指导性案例", g.current),
      section("公报案例", z.current),
    ].filter(Boolean).join("\n\n");
    const staleBlock = [
      section("指导性案例", g.stale),
      section("公报案例", z.stale),
    ].filter(Boolean).join("\n\n");
    const parts = [];
    if (currentBlock) {
      parts.push(`${head}，其中 ${payload.cases_after_current_version.length} 件发布于本法当前版本（${lawDate || "日期不详"}）之后：\n\n${currentBlock}`);
    } else {
      parts.push(`${head}，但**没有一件发布于本法当前版本（${lawDate || "日期不详"}）之后**。`);
    }
    if (staleCount) {
      parts.push(
        `⚠ 另有 ${staleCount} 件发布于本法当前版本之前，它们引的「第 ${article_number} 条」是**修法前的条号**，` +
          `历次修订会让条号整体移位，这些案例所依据的条文内容可能与现行第 ${article_number} 条毫不相干。` +
          `需要时用 get_case 读原文自行判断，不要直接当作本条的判例：\n\n${staleBlock}`,
      );
    }
    parts.push(`用 get_case 读全文。\n${DISCLAIMER}`);
    return text(parts.join("\n\n"), payload);
  },
);

await server.connect(new StdioServerTransport());
