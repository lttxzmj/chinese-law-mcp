// 真实 stdio MCP 冒烟：服务器、公共语料通道及条文格式必须全部可用。
//
// 工具名列表是**硬断言**：加/删/改名一律在这里先红一次，逼着同步 README 的工具表
// （korean-law-mcp 的 docs-code 一致性门禁同款思路）。只数数量不行——改名会漏过。
import assert from "node:assert/strict";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const EXPECTED_TOOLS = [
  "find_cases_by_article",
  "get_article",
  "get_case",
  "list_laws",
  "search_cases",
  "search_in_law",
  "search_laws",
  "verify_citation",
];

const transport = new StdioClientTransport({
  command: process.execPath, args: ["index.js"],
  // Docker 曾设置此变量为空字符串；确保默认公共数据地址仍可用。
  env: { ...process.env, LAW_MCP_DATA_BASE: "" },
});
const client = new Client({ name: "live-smoke", version: "1.0.0" });
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED_TOOLS);

  // 工具定义质量的**棘轮**：达到的水位不往回跳。
  //
  // 为什么不交给 `tdqs lint`：它把「缺 outputSchema」归为 note 级，而 `--fail-on`
  // 最低只到 warning——2026-12-15 实测：故意删掉一个工具的 outputSchema，lint 仍然
  // exit 0。所以 CI 里的 tdqs 门禁守的是通用退化（描述缺失、参数无说明），
  // 我们自己这一水位得自己断言。
  for (const tool of tools) {
    assert.ok(tool.title, `${tool.name} 缺 title`);
    assert.ok(tool.outputSchema, `${tool.name} 缺 outputSchema`);
    assert.ok(tool.annotations?.readOnlyHint, `${tool.name} 缺 readOnlyHint`);
    const props = tool.inputSchema?.properties ?? {};
    const undocumented = Object.entries(props)
      .filter(([, value]) => !value.description)
      .map(([key]) => key);
    assert.deepEqual(undocumented, [], `${tool.name} 的参数缺描述：${undocumented.join(",")}`);
  }

  // README 的工具表必须与实际注册的工具逐个对得上：文档少一个工具，用户就用不到它；
  // 多一个就是对外承诺了不存在的能力。
  const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf-8");
  for (const name of EXPECTED_TOOLS) {
    assert.ok(readme.includes(`\`${name}\``), `README 没有列出工具 ${name}`);
  }

  const page = await client.callTool({ name: "list_laws", arguments: { limit: 1 } });
  assert.ok(!page.isError, JSON.stringify(page));
  assert.ok(page.structuredContent.total > 0);

  const art = await client.callTool({ name: "get_article", arguments: { law: "民法典", article_number: 577 } });
  assert.ok(!art.isError, JSON.stringify(art));
  const text = art.content[0].text;
  assert.ok(text.includes("第五百七十七条") && text.includes("civil-code/577.html"), text.slice(0, 300));

  // 核验工具的三条结论各验一次——只验 happy path 的话，报错分支坏了也看不出来。
  const quote = text.split("\n").find((line) => line.startsWith("当事人一方不履行合同义务"));
  assert.ok(quote, "没能从第 577 条正文里取到引文样本");
  const ok = await client.callTool({
    name: "verify_citation",
    arguments: { law: "civil-code", article_number: 577, quote },
  });
  assert.equal(ok.structuredContent.verdict, "ok", JSON.stringify(ok.structuredContent));
  const tampered = await client.callTool({
    name: "verify_citation",
    arguments: { law: "civil-code", article_number: 577, quote: quote.replace("继续履行", "解除合同") },
  });
  assert.equal(tampered.structuredContent.verdict, "quote_mismatch", JSON.stringify(tampered.structuredContent));
  const missing = await client.callTool({
    name: "verify_citation",
    arguments: { law: "civil-code", article_number: 99999 },
  });
  assert.equal(missing.structuredContent.verdict, "article_not_found");

  // 案例三件套：搜得到、读得出、反查得着。
  const cases = await client.callTool({ name: "search_cases", arguments: { query: "居间合同", limit: 5 } });
  assert.ok(!cases.isError, JSON.stringify(cases));
  assert.ok(cases.structuredContent.total > 0, "search_cases 没搜到「居间合同」");
  const caseId = cases.structuredContent.cases[0].id;
  const detail = await client.callTool({ name: "get_case", arguments: { case_id: caseId } });
  assert.ok(!detail.isError, JSON.stringify(detail));
  assert.ok(detail.content[0].text.includes(cases.structuredContent.cases[0].title));
  const byArticle = await client.callTool({
    name: "find_cases_by_article",
    arguments: { law: "civil-procedure-law", article_number: 170 },
  });
  assert.ok(!byArticle.isError, JSON.stringify(byArticle));
  const shift = byArticle.structuredContent;
  assert.ok(typeof shift.total === "number");
  // 条号移位分组是此工具的正确性核心，不是附加信息：现行民诉法第 170 条是
  // 「不宜适用简易程序的转普通程序」，而绝大多数命中案例引的是修法前同号条文
  // （二审裁判方式）。分组一旦坏掉，就会把九十多件风马牛不相及的案例当成本条判例。
  assert.ok(Array.isArray(shift.cases_before_current_version), "缺条号移位分组");
  assert.ok(Array.isArray(shift.cases_after_current_version));
  assert.equal(
    shift.cases_after_current_version.length + shift.cases_before_current_version.length,
    shift.total,
    "两组之和必须等于总数（屏幕上同时出现的两个数必须加得起来）",
  );
  assert.ok(shift.cases_before_current_version.length > 0, "民诉法 170 条应有旧条号案例被标出");
  assert.ok(byArticle.content[0].text.includes("修法前的条号"), "文本输出未警示条号移位");

  console.log(
    `live smoke OK: ${page.structuredContent.total} laws; art.577 verified; ` +
      `citation ok/mismatch/not-found; cases ${cases.structuredContent.total} hits, ` +
      `by-article ${byArticle.structuredContent.total}`,
  );
} finally {
  await client.close();
}
