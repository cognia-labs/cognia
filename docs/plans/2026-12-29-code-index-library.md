# 代码索引先修准，再拆成公开库

| 项目     | 内容                                                                                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 状态     | **实现中** · 2026-12-29                                                                                                                                                                                                                                                                    |
| 深度     | Deep：新的公开包、索引格式升级、四种发行物的打包都会变                                                                                                                                                                                                                                     |
| 影响     | `sidecar/src/services/code-graph`、`sidecar/src/tools/builtin/code-graph`、`lib/retrieval`、`cli/src/runtime`、`scripts/build`、`packages/code-index`（新增）                                                                                                                              |
| 相关     | [ADR-0282](../content/docs/zh/adr/0282-the-code-index-becomes-a-library-others-can-embed.md) · [ADR-0115](../content/docs/zh/adr/0115-unified-memory-rag-infrastructure.md) · [ADR-0268](../content/docs/zh/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md) |
| 代码基线 | `dev` 的 `cd49b8141f`。准确度和耗时在 `017d1fff4f` 上测得，两者之间引擎目录没有提交                                                                                                                                                                                                        |

> **摘要**
>
> - **做什么**：先修三个已影响成品的问题，再把引擎收成 `packages/code-index`，修完 35 项问题，达标后搬到独立仓库并发布 0.1。之后逐项加关联测试、存疑核实和仓库地图。
> - **不做什么**：不内嵌 CodeGraph，不做命令行工具和 MCP server，不用 Rust 重写，不加向量检索。
> - **为什么**：37,914 次可核对的调用里，878 次指向错误的文件，502 次没有调用边。在这张图上加新能力，只会把错误放大。
> - **默认值**：代码图保持默认关闭，评测达标才改。

## 1. 目标

| 目标            | 现在                                              | 完成标准                                                                 |
| --------------- | ------------------------------------------------- | ------------------------------------------------------------------------ |
| G1 成品里能用   | npm 版 CLI 找不到搜索入口，打包后写入线程没有启动 | 四种发行物都从独立安装目录搜到结果，写入在自己的线程里                   |
| G2 调用目标正确 | 37,914 次里错 878 次、漏 502 次                   | 错 0 次，漏不超过 37 次，且每一处都报告为存疑                            |
| G3 结果说得清   | 57% 的调用边有多个候选，工具不显示                | 有依据的和存疑的分开计数；空结果注明是否可靠                             |
| G4 查询不扫全仓 | 空闲 1.5 秒后再查，重读全部文件，约 845 毫秒      | 没有改动时，查询不读取源文件，也不枚举目录                               |
| G5 改完就能查到 | 保存后约 2 秒内返回空结果，且没有提示             | 1 秒内更新并返回；做不到就列出哪些文件还没更新                           |
| G6 别人能用     | 引擎在 sidecar 里                                 | `@cognia/code-index` 0.1 可从 npm 安装，在 Node 24、26 和 Bun 下通过测试 |

## 2. 已经定下的事

| 问题       | 决定                                                 |
| ---------- | ---------------------------------------------------- |
| 定位       | 先做到可信，再用评测决定要不要默认开启               |
| 对外形态   | 只做可嵌入的库                                       |
| 许可       | Apache-2.0，移植部分保留 CodeGraph 的 MIT 声明       |
| CodeGraph  | 只作评测对照和做法参考                               |
| 建仓时机   | 先收成仓内包，修好再搬                               |
| 语言       | TS/JS 达标；Python、Rust 注明部分支持                |
| 存疑关系   | 单独列出，不混进结果                                 |
| 查询新鲜度 | 只等已知改动，上限约 1 秒                            |
| 运行环境   | Node 24 以上和 Bun                                   |
| 发布       | `@cognia/code-index`，本地手动发                     |
| 修复范围   | P1、P2 里除 CI25 以外的 34 项，加 CI37               |
| 新能力     | 0.1 之后按关联测试、存疑核实、仓库地图的顺序各发一版 |
| 工具入口   | 前两项并入现有工具，只新增 `codegraph_map`           |

## 3. 根因

**目标只按名字选。** `resolver-pass.ts` 的 `rankingFor` 先选同文件的，再选导出的，最后按字母顺序。它不看导入，所以 116 次改名导入没有一次正确，改一行注释也可能换掉目标。CI04 到 CI08 都出自这里。

**更新范围太大。** 查询前会先同步，同步又会枚举整个仓库。新增一个无关文件，会重写 8,100 条导入边。CI13、CI14 和 CI16 都出自这里。

**资源靠相对路径找。** 写入线程和 `schema.sql` 都按 `import.meta.url` 定位。合并打包后这个地址指向宿主，线程起不来，写入就悄悄退回宿主线程（CI02）。

## 4. 库的接口

名称已在 WP2 定稿，完整类型见独立仓库的 [`src/api.ts`](https://github.com/cognia-labs/cognia-code-index/blob/v0.1.0/src/api.ts)。

```ts
interface OpenIndexOptions {
  root: string
  /** SQLite 文件，位置由宿主指定。Cognia 仍用 <仓库>/.cognia/codegraph.db */
  database: string
  /** .gitignore 写法，仓库自己的规则不能把它们加回来 */
  exclude?: readonly string[]
  watch?: boolean
  /** 宿主合并打包时，说明线程入口和语法文件放在哪里 */
  resources?: { worker?: string | URL; grammars?: string; treeSitter?: string }
}

interface CodeIndex {
  reportChanges(paths: readonly string[]): void
  search(query: string, options?: SearchOptions): Promise<Answer & { hits: SearchHit[] }>
  inspect(
    target: string,
    options?: InspectOptions
  ): Promise<Answer & Lookup & { source: Excerpt | null }>
  traverse(
    target: string,
    options: TraverseOptions
  ): Promise<Answer & Lookup & { traversal: Traversal | null }>
  files(options: FilesOptions): Promise<Answer & { files: IndexedFile[]; next: string | null }>
  status(): Promise<IndexStatus>
  statistics(): Promise<IndexStatistics>
  refresh(options?: QueryOptions): Promise<void>
  close(): Promise<void>
}

interface Answer {
  revision: number
  coverage: {
    building: boolean
    unchecked: boolean
    /** 已知有改动、但还没更新的文件 */
    stale: string[]
    files: { indexed: number; pending: number; skipped: number; incomplete: number }
    failure: string | null
  }
}

interface Traversal {
  /** 只有代码本身能确定的关系 */
  reached: Reached[]
  incomplete: boolean
  /** 无法确定的关系：总数、少量样本和原因 */
  uncertain: { total: number; atLeast: boolean; samples: Uncertain[] }
}
```

- **不公开**：SQLite 表、语法树、Cognia 的会话对象和工具协议。
- **符号编号只在同一 `revision` 内有效**（CI24）。跨版本要重新查找。
- **每个查询都接受 `AbortSignal`**（CI34）。
- **搜索过滤**包括路径、语言、符号种类和是否含测试，在截取候选之前生效（CI37）。

**归属不变的部分**：根目录选择、沙箱范围、敏感路径名单、设置、会话和跨域排序仍在 Cognia。`secret-paths.ts` 留在 sidecar，由宿主把名单转成 `exclude` 传入，库里不复制一份。

## 5. 工作包

每个包单独评审、单独提交。

| 工作包                          | 状态                                                                                                                                                                                                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WP1                             | 已完成：`ddde8d462d`                                                                                                                                                                                                                                     |
| WP3、WP4、WP5，及 CI32          | 已在原位置完成，结果见 [`docs/evidence/2026-12-29-code-index-corrections.md`](../evidence/2026-12-29-code-index-corrections.md)                                                                                                                          |
| WP2：换成 `node:sqlite`         | 已完成：`a2bfb635d6`。`cli/package.json`、根工作区配置和根锁文件里剩下的 `better-sqlite3` 随搬迁删除                                                                                                                                                     |
| WP2：搬到 `packages/code-index` | 已完成：`610d57670f`。在 WP3–WP5 之后做的，因为根目录的几个文件当时有别的改动在进行                                                                                                                                                                      |
| WP6                             | 已完成（2027-01-02）：[`@cognia/code-index` 0.1.0](https://www.npmjs.com/package/@cognia/code-index) 已发布，仓库是 [cognia-labs/cognia-code-index](https://github.com/cognia-labs/cognia-code-index)。主仓已改用 npm 版本，`packages/code-index` 已删除 |
| WP7–WP10                        | 未开始。WP7 要跑真实模型，开始前再问你                                                                                                                                                                                                                   |

### WP1　先修成品里的三个问题

| 编号 | 改法                                                                      | 验收                                                       |
| ---- | ------------------------------------------------------------------------- | ---------------------------------------------------------- |
| CI01 | 把搜索后端做成独立的发行入口，`code-search-backend.ts` 不再按源码路径加载 | 在独立目录安装 npm 包，`retrieval_search` 能搜到结果       |
| CI02 | 写入线程单独打包，由构建显式给出入口；启动失败要报告，不再悄悄退回        | Tauri、npm、Bun 三种成品里都收到 `ready`，写入不在宿主线程 |
| CI03 | 同一行的同名定义按声明位置区分；去掉覆盖冲突行的写法；索引版本加一        | 改写、删除、重开后旧词都搜不到，FTS5 一致性检查通过        |

这一步在原位置修。它修的是现有用户会遇到的问题，不等后面的搬迁。

### WP2　评测集和仓内包

1. **评测集先行。** 把对照用的取样、编译器核对和增量计时脚本写进 `packages/code-index/bench`，并固化以下用例：
   - 878 次错链和 502 次漏连；
   - CodeGraph 漏掉的 4 次重导出调用；
   - 同名、同行访问器、JSX、回调、配置变化、Markdown、中文和前缀搜索。
2. **语料只记录提交号**，运行时检出，不复制源码。
3. **对照时才安装 CodeGraph**，不进依赖。运行时设置 `CODEGRAPH_TELEMETRY=0` 和 `DO_NOT_TRACK=1`，索引写在临时目录。
4. **搬迁引擎**到 `packages/code-index`，包的形式参照 `packages/hooks-kernel`，旧路径不留转发文件。`lib/retrieval` 和 CLI 从包入口引用类型和函数，不再引用 sidecar 源码。
5. **换成 `node:sqlite`**，从 sidecar、CLI、构建脚本和工作区配置里删掉 `better-sqlite3`。`schema.sql` 改为编译进代码，Bun 的源码替换补丁随之删除。
6. **修 CI32**：基准能在当前仓库直接生成样本。

### WP3　调用目标和符号

覆盖 CI04–CI08、CI22–CI24、CI26。

- 解析顺序：先找模块，再找导出名、局部别名和作用域，最后才考虑同名候选。同名候选一律算存疑。
- 模块解析用 `get-tsconfig` 读配置、`enhanced-resolve` 找文件，都是纯 JS。本仓 167,899 条 TypeScript 导入的结果与编译器完全一致。解析结果只连接到索引范围内的文件。
- 候选按语言和种类限定，Markdown 标题不能作为调用目标。
- 导入、重导出、类型、JSX 和作为值传递的函数各记一种引用，与调用分开。
- 变量初始化里的调用归外层函数。

**验收**：G2 达标；冷建和增量的结果一致；只改注释或改变文件枚举顺序，结果不变。

### WP4　增量更新

覆盖 CI12–CI16、CI19–CI21、CI27。

- 改动有两个来源：写文件的工具上报路径，监听负责外部编辑。sidecar 里已有工具写完文件后通知语言服务的位置，在同一处上报。
- 收到事件时立刻标记，不等防抖结束。
- 失效只波及受影响的导入方、未解析的引用和相关配置。
- 解析环境出错不算成功，不提交文件指纹，保留上一个可用版本。
- 冷启动期间，已写入的部分可以先搜，并注明仍在构建。

**验收**：G4、G5 达标；漏事件、目录改名、切换分支和忽略规则变化之后，结果与重新建库一致。

### WP5　搜索和结果

覆盖 CI09–CI11、CI17、CI18、CI28–CI31、CI33–CI35、CI37。

- `retrieval_search` 保留全文索引给出的顺序，不再二次筛掉命中。
- 六个工具改用 `Answer` 的含义：有依据的、存疑的、未更新的和跳过的分开写。
- 补中文词中匹配和标识符拆词；全文索引出错时报告出错，不再换成模糊匹配。
- 工具名不变，界面文案有变化时同步中英文。

**验收**：从用户调用的 `retrieval_search` 检查，而不只检查引擎。

### WP6　独立仓库和 0.1

1. 从成品验收四种发行物：npm CLI、Tauri、Bun 可执行文件、Headless Host。
2. 建 `cognia-labs/cognia-code-index`，带上许可、MIT 声明、说明文档和更新日志。CI 只测试，覆盖 Node 24、26、Bun 以及 macOS、Linux、Windows。
3. 你在本地发布 0.1，主仓改用固定的 npm 版本，删除 `packages/code-index`。

此后引擎只在独立仓库里改：改完发布新版本，再同时提高 `sidecar/package.json` 和 `cli/package.json` 里的版本号，并更新两份锁文件。

### WP7　评测默认值

- 给 `scripts/bench/coding-replay` 加代码索引的开关，现在没有。
- 任务是现有的 10 个提交回放，加约 30 道答案可核对的导航题。
- 同一模型、每个任务在开和关下各跑多轮，报告波动范围。10 个任务的样本偏小，15% 的差异如果落在波动范围内，就按没有达标处理。
- 不达标就保持默认关闭，并记录原因。

### WP8–WP10　三种新能力

| 工作包 | 版本 | 内容                                                              | 验收                                               |
| ------ | ---- | ----------------------------------------------------------------- | -------------------------------------------------- |
| WP8    | 0.2  | `codegraph_impact` 附带关联测试，每条写明依据                     | 用历史提交核对：改动对应的测试文件是否排在前面     |
| WP9    | 0.3  | 调用方和影响范围可要求核实存疑关系，由 `lsp_*` 背后的语言服务回答 | 语言服务不可用时明确说明未核实；不要求时不启动进程 |
| WP10   | 0.4  | 新工具 `codegraph_map`，按任务和 token 预算选符号                 | 预算不超；导航题表现好于没有地图时                 |

## 6. 风险和退路

| 风险                                                   | 怎么发现                   | 退路                                     |
| ------------------------------------------------------ | -------------------------- | ---------------------------------------- |
| 漏连降不到 0.1%                                        | WP3 每次改动都跑编译器核对 | 不发布，回到你这里重新定门槛             |
| 存疑数量太多，工具显得没用                             | WP5 统计常用查询的存疑占比 | 先改进解析，不把猜测放回结果             |
| CLI 里两个进程共用一个索引，其中一个不知道另一个的改动 | WP4 的双进程测试           | 靠各自的监听发现改动，并列出未更新的文件 |
| 新索引格式有问题                                       | 索引版本不符会自动重建     | 索引是缓存，回退代码后重建即可           |
| npm 组织 `cognia` 注册不到                             | WP6 开始前先注册           | 重新定包名                               |

## 7. 验证

- **每个工作包**：受影响的单元测试、类型检查、`pnpm audit:package-boundaries` 等相关检查。不跑全量测试和覆盖率。
- **WP1 和 WP6**：必须从安装目录启动成品，不能借用仓库源码。
- **WP3 起**：编译器核对和增量计时都要跑，结果记入 `docs/evidence/`。
- **影响用户的工作包**（WP1、WP4、WP5、WP8–WP10）各附一个 changeset。

## 8. 不做

- CI25：Python 和 Rust 的完整解析。
- CI36：跨包检索。CI38：源码全文检索。CI39：更多语言和未保存的文件。
- 不调整 `lsp_*` 工具本身。

## 9. 需要你做或同意的

1. 评审 ADR-0282 和本计划，通过后从 WP1 开始。
2. npm 组织 `cognia`、独立仓库和 0.1.0 的发布已于 2027-01-02 完成。以后每个新版本发布前再问你。npm 要求双重验证，所以发布命令要在你自己的终端里运行。
3. WP7 跑真实模型前，由你确认模型和接口。
