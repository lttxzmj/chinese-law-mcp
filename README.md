# chinese-law-mcp

[![Glama score](https://glama.ai/mcp/servers/lttxzmj/chinese-law-mcp/badges/score.svg)](https://glama.ai/mcp/servers/lttxzmj/chinese-law-mcp)

中国法律法规 MCP 服务器：让 Claude、Cursor 等 AI 助手直接逐条查询 **1500+ 部现行中国法律、法律解释、司法解释与行政法规**（56,000+ 条）。实时数量以上游语料为准，见 [chinese-law-corpus](https://gitee.com/chengzi_h/chinese-law-corpus)（其 README 计数由脚本生成）。

MCP server for Chinese statutes: search 1500+ Chinese statutes, judicial interpretations and administrative regulations in force and fetch any article verbatim, with citable source links. Install with `npx -y github:lttxzmj/chinese-law-mcp` — no API key, no telemetry, read-only.

```json
{ "mcpServers": { "chinese-law": { "command": "npx", "args": ["-y", "github:lttxzmj/chinese-law-mcp"] } } }
```

## 工具

法条（4）：

| Tool | 说明 |
| --- | --- |
| `list_laws` | 不知道法名时分页浏览目录，获取准确法律 id |
| `search_laws` | 按名称关键词或准确 id 搜索法律，可分页（如「民法典」「劳动合同」） |
| `get_article` | 取指定条文原文（如民法典第 577 条），带章节位置、施行日期与可引用链接 |
| `search_in_law` | 在指定法律全文内按关键词检索条文；逗号分隔可一次搜最多 5 部 |

核验（1）：

| Tool | 说明 |
| --- | --- |
| `verify_citation` | 核验一条引用是否属实：该条在不在、效力状态如何；给了引文还会逐字比对并指出第几字起不同 |

案例（3）：

| Tool | 说明 |
| --- | --- |
| `search_cases` | 按标题或关键词搜索指导性案例与公报案例 |
| `get_case` | 按 id 取案例结构化全文（裁判要点／基本案情／裁判理由／关联法条） |
| `find_cases_by_article` | 反查引用了某一条法律的案例（「这一条有没有判例」） |

建议先用 `search_laws` 查找法律，将返回的准确 `id` 传给 `get_article` 或 `search_in_law`。
名称存在多个匹配时会返回错误与候选，不自动选择第一部法律。
`list_laws` 和 `search_laws` 默认每页 20 部，`limit` 范围为 1–100，`offset` 从 0 开始；
返回的 `structuredContent` 包含 `total`、`laws` 和 `next_offset`，后者为 `null` 表示结束。
`search_in_law` 的多个关键词用空格分隔、按 OR 匹配；单部法返回前 10 条摘录、多部法每部前 5 条，
并报告各自全部命中数，完整原文请用 `get_article`。`law` 用逗号分隔可一次搜最多 5 部
（如 `labor-law,labor-contract-law`）——**这不是全库检索**，范围需先用 `search_laws` 定下来；
多部法中个别法名解析失败会逐个列出，不影响其余结果。
空白参数、歧义法名、缺失条文和取数失败会通过 MCP `isError` 标识；搜索无命中是正常空结果。
条号使用正整数，暂不支持“之一”等附加条号。目录可能包含已公布尚未生效的文本，效力状态以条文返回的全文元数据为准。

### 给调用方的结构化输出

八个工具都声明了 `outputSchema` 并返回 `structuredContent`，字段逐个带说明，
不用从文本里正则抠。几个值得知道的字段：

- `get_article` 返回 `amended_by` / `amended_on`：该条若已按已施行的修正案合并过正文，
  这两个字段给出来源修正案的法规 id 与施行日，可逐条溯源（例如刑法第 390 条
  → `xza-248a97da52`，2024-03-01 施行）。没合并过的条为 `null`。
- `verify_citation` 的 `verdict` 是四选一的枚举，`diverge_at` 给出引文与原文第几个
  字符起不同（已忽略空白与全半角）。
- `find_cases_by_article` 把结果分成 `cases_after_current_version` 与
  `cases_before_current_version` 两组，两组之和等于 `total`。
- `search_in_law` 的 `results` 里没命中的法律也会列出（`hit_count: 0`），
  这样能区分「这部法搜过但没有」与「这部法没被搜」。

工具定义质量用 [TDQS](https://tdqs.dev) 自测，当前 **A（4.7）**，
`tool definition quality A 4.6 · coherence A 5.0`，`tdqs lint` 零 error／warning／note。
复现：

```bash
npx mcp-tdqs lint  --command "node ./index.js"          # 确定性检查，不需要模型
npx mcp-tdqs score --command "node ./index.js" --base-url <endpoint> --model <id>
```

### `verify_citation` 的四种结论

AI 写的法条引用最常见的错有两种：条号是编的，和引文被改了字。这个工具分别给出
`verdict`：

| verdict | 含义 |
| --- | --- |
| `ok` | 该条存在；给了引文时，引文与原文逐字一致 |
| `quote_mismatch` | 该条存在，但引文与原文不符，并指出第几字起不同 |
| `article_not_found` | 该法没有这一条——这条引用不成立 |
| `law_not_found` | 库内无此法：法名有误，或引的是已被取代的旧法（如《合同法》已由《民法典》取代） |

比对忽略空白与全半角差异，但**不忽略「；」改「，」**——那会改变条文的并列关系。

### 案例的收录范围与一处真实局限

案例库是**两类官方编选案例**：最高人民法院指导性案例，与《最高人民法院公报》
案例文书。**不是裁判文书全库**（上亿篇，不在本项目范围）。

`find_cases_by_article` 的关联来自案例自带的关联法条与文书正文引用，法名须与库内
标题精确匹配。因此**引了已被取代旧法的案例反查不到**：一件案例写的是《合同法》
第 424 条，查《民法典》对应条不会命中它——官方编选时写的就是旧法条号。这是如实
反映数据，不是漏链；`get_case` 会把关联法条原样给出，不会替你改写成新条号。

## 使用示例

对 AI 助手直接说：

- 「民法典第 577 条写的是什么」→ `get_article`
- 「劳动合同法里关于竞业限制的条文」→ `search_laws` → `search_in_law`
- 「帮我核一下：民法典第 577 条是不是『当事人一方不履行合同义务…应当承担继续履行、
  采取补救措施或者赔偿损失等违约责任』」→ `verify_citation`
- 「民事诉讼法第 170 条有没有相关判例」→ `find_cases_by_article` → `get_case`
- 「有没有居间合同的指导性案例」→ `search_cases`

## FAQ

**要 API key 吗？** 不要。全部工具只读、匿名，不需要任何密钥，也不采集遥测。

**数据多久更新一次？** 随官方公布更新，上游语料仓同步后本服务器自动读到最新，
不需要升级版本。规模数不写死在代码里，工具描述里的数量由运行时索引现算。

**覆盖哪些、不覆盖哪些？** 收国家级现行法律、法律解释、司法解释与行政法规；
**不含**地方性法规、部门规章，案例只收上述两类官方编选案例。

**可以直接用在正式法律文书里吗？** 不可以直接用。本项目是非官方整理，每条返回都
附官方来源链接，正式引用请以官方公布文本为准。`verify_citation` 能告诉你引用对不对，
但代替不了你核对官方原文。

**为什么安装命令是 `github:` 而不是包名？** 包尚未发布到 npm。发布后会改为
`npx -y chinese-law-mcp`，在那之前文档里写的始终是当天真的能跑的命令。

## 安装

无需安装，`npx` 直接运行。Claude Desktop / Cursor / Cline 等客户端配置：

```json
{
  "mcpServers": {
    "chinese-law": {
      "command": "npx",
      "args": ["-y", "github:lttxzmj/chinese-law-mcp"]
    }
  }
}
```

容器运行（stdio，不开端口）：

```bash
docker build -t chinese-law-mcp .
docker run -i --rm chinese-law-mcp
```

无需配置环境变量。可用 `LAW_MCP_DATA_BASE` 指定同格式语料镜像；未设置或留空均使用默认公共地址。
语料按文件缓存于当前进程，重启进程可刷新。单次取数超时为 15 秒。

## 开发验证

```bash
npm install
npm test             # 本机夹具 + 真实 stdio MCP 协议回归，不依赖公网语料
npm run test:smoke   # 真实公共语料目录与民法典第 577 条冒烟，需要网络
```

`npm test` 覆盖分页、参数边界、法名歧义、效力状态、检索截断和上游 HTTP 故障恢复。
在 Glama 中使用构建步骤 `["npm install --omit=dev --no-audit --no-fund"]`，
启动参数 `["mcp-proxy", "--", "node", "./index.js"]`，无需 `npm run build` 或 API key。

## 配置教程

面向律师的图文配置步骤（含客户端选择、安全注意项与使用示例）：
[让 AI 助手直接查到现行法条：给律师的 MCP 入门](https://lttxzmj.github.io/lawpulse-site/blog/mcp-connect-ai-to-law.html)。
更多律师 AI 实务教程见 [律师 AI 实务手册](https://lttxzmj.github.io/lawpulse-site/blog/index.html)。

## 数据与合规

- 数据来自 [chinese-law-corpus](https://gitee.com/chengzi_h/chinese-law-corpus)（Gitee，CC0），经其对象存储直读通道只读拉取，进程内缓存；本服务器无遥测、无写操作。
- 法律文本依《著作权法》第五条不受著作权保护；本项目为非官方整理，正式引用请以官方公布文本为准，工具输出自带此提示。
- 每条结果附网页版链接（[法脉法律库](https://lttxzmj.github.io/lawpulse-site/)，57,000+ 页逐条可引用）。

## 关于

由 [法脉 LawPulse](https://lttxzmj.github.io/lawpulse-site/) 维护——给中国执业律师的本地优先桌面研究工具（离线法律库 + 法条笔记 + 引用可核实的合同审查）。数据随法律季度更新。

MIT License.

## 相关项目

- [chinese-law-skills](https://github.com/lttxzmj/chinese-law-skills)：同一语料的 Agent 技能库（法条引用核验、合同审查清单、诉讼计算器等 13 个，Claude Code 一条命令安装，plugin 已捆带本 MCP）。
- [法脉桌面端](https://lttxzmj.github.io/lawpulse-site/)：离线法律库 + 法条笔记 + AI 合同审查。
