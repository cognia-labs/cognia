# Cognia TUI 内置 Diff 升级与伴生扩展安装计划

**状态**　2026-12-16 已实现 A1、A2 和 B1–B3 的代码，正在验证。A3 已完成可行性实验，体积和改名识别未达标，未接入产品。发布限制和复验结果见[实施记录](../evidence/2026-12-15-tui-diff-and-extensions.md)。

**结论**　保留两条主线、六个阶段。先让工具卡片、审批和 `/diff` 对同一处修改给出一致的行配对，再增强审查交互。语义 Diff 单独验证，普通 Git 补丁始终可回看。
伴生工具统一从 `/extensions tools` 进入，原有 `/tools` 继续浏览内置工具。安装程序、修改外部配置、启用 Skill 和授权 Agent 操作页面分别征得同意。
`/preview` 默认只供用户手动预览。显式选择 `/preview --agent` 后，Agent 只能对本次预览申请限定操作，每次执行仍须用户批准。没有通用 `eval`。

**核验基线**　`dev` 的 `c945a28799` 及工作区、[CLI 依赖](../../cli/package.json)、[sidecar 依赖](../../sidecar/package.json)、本机 `terminal-browser v0.13.4`、隔离运行的[官方 v0.19.0](https://github.com/zenbu-labs/terminal-browser/releases/tag/v0.19.0)、[Homebrew cask](https://formulae.brew.sh/cask/terminal-browser) 和 npm 发布包。版本仅代表本次核验的样本。上游源码支持、已安装版本能力和本机实测结果分开记录。

**范围**　独立 CLI/TUI、共享 Diff 与 Skill/插件市场逻辑、Agent 工具分发、CLI 打包、双语 `cliUi*.json`。未更改插件镜像、插件契约、数据库结构或生产依赖。

**设计依据**　[ADR-0050 CLI TUI 操作体验](../content/docs/en/adr/0050-cli-tui-operation-experience.md)、[ADR-0052 CLI TUI 固定区布局](../content/docs/en/adr/0052-cli-tui-fixed-region-layout.md)、[ADR-0053 CLI TUI 渲染与工具调用](../content/docs/en/adr/0053-cli-tui-rendering-and-tool-invocation.md)、[ADR-0077 TUI 外部 Agent 托管](../content/docs/en/adr/0077-tui-external-agent-hosting.md)、[ADR-0210 插件携带 Pi 包](../content/docs/en/adr/0210-a-plugin-can-carry-a-pi-package.md)、[ADR-0243 运行授权](../content/docs/en/adr/0243-a-run-acts-for-someone-and-says-who.md) 和 [外部 Agent 策略](../../protocol/external-agent-security-policy.json)。

---

## 一、核心边界与交付依赖

```text
A1 统一行配对、分侧着色 → A2 Git 审查交互 → A3 本地语义验证 → 达标后方可集成
B1 伴生安装与 Skill 发现 → B2 市场与聚合入口
                      └→ B3 手动预览 → 验证目标绑定与审批 → 按后端开放限定操作
```

- **Track A 内置渲染。** 用户无需安装 `delta` 或 `difftastic`。以仓库已有的 Myers 实现作对照和回退，评估 [vscode-diff 3.0.1](https://registry.npmjs.org/vscode-diff/3.0.1) 的行内变化和移动检测。沿用已安装的 Shiki 4.6.0。[@git-diff-view/cli 0.1.11](https://registry.npmjs.org/@git-diff-view/cli/0.1.11) 要求 Ink `^6.1.0`，CLI 使用 `^8.0.0`。不整包替换渲染器，也不依赖仍在讨论的 [difftastic WASM 构建](https://github.com/Wilfred/difftastic/issues/407)。
- **Track B 独立安装。** 首批只收录 `terminal-browser`、`agent-browser`、`gh`。前者负责可视预览，第二个提供独立浏览器自动化，第三个用于 GitHub 操作。已有的 Tree-sitter 解析和 `ast_grep_search` / `ast_grep_replace` 不重复推荐。B2 的市场适配可独立开发，聚合入口复用 B1。B3 依赖 B1 的环境检查和安装引导，不依赖市场上线。
- **共同约束。** 保持 `plugins/` 镜像、`packages/plugin-contract/`、Dexie schema 和外部 Agent 沙箱策略不变。不扩大环境变量继承、AppleScript 或 socket 权限。工具来源、归属、授权范围和失败后的残留状态必须可见。A3 或 B3 的前置条件未满足时，其余阶段仍可交付。

---

## 二、实施前的实现与缺口

本节记录 2026-12-15 的源码基线，保留原编号便于追溯。第三、四节是确认过的设计与验收条件。第六节记录实现选择和实际覆盖范围。

### Track A · Diff 渲染与语义能力

| 编号 | 当前行为与影响                                                                                                                                                                                                                                                                                                                                        | 阶段 |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| D1   | [patch-view.ts](../../cli/src/tui/components/patch-view.ts) 的 `pairDelAddLines` 与 `splitPairs` 分别按下标配对。一次插行即可让后续改行对错对象。                                                                                                                                                                                                     | A1   |
| D2   | `parsePatchBody` 未要求 `requireMixed`，工具路径另有该限制。两者均缺少[桌面端](../../lib/artifacts/diff-view-model.ts)的相似度判定，无关行可能整行高亮。                                                                                                                                                                                              | A1   |
| D3   | `highlightHunk` 混合新旧行和元数据，`renderDiffRows` 还可能跨越折叠缺口传递词法状态。删除的注释起始符会影响新代码。                                                                                                                                                                                                                                   | A1   |
| D4   | [终端高亮](../../cli/src/tui/markdown/highlight.ts) 使用 `cli-highlight`。CLI 已依赖 Shiki，但[桌面缓存](../../lib/shiki/highlight-cache.ts)不能直接代替终端 span 和刷新逻辑。                                                                                                                                                                        | A1   |
| D5   | [diffStringPair](../../cli/src/tui/markdown/diff.ts) 去掉公共前后缀后才做二维 LCS。**剩余任一侧超过 300 行**就整段删增，文件总行数不是触发条件。[共享 Myers](../../lib/artifacts/diff.ts) 已有工作量上限。                                                                                                                                            | A1   |
| D6   | Split 单元格截断长行。[Git 清单](../../cli/src/tui/runtime/git-diff.ts) 未指定算法或空白过滤，[GitDiffOverlay](../../cli/src/tui/components/overlays/GitDiffOverlay.tsx) 和 [DocumentViewer](../../cli/src/tui/components/overlays/DocumentViewer.tsx) 未接入这些选项和可信跳转。[CellView](../../cli/src/tui/components/CellView.tsx) 已有文件链接。 | A2   |
| D7   | [代码图解析器](../../sidecar/src/services/code-graph/parser.ts) 使用 web-tree-sitter 0.25.10 和 TypeScript、TSX、Rust、Python 四种语法。当前 `/diff` 没有语义操作与折叠层。                                                                                                                                                                           | A3   |

### Track B · 伴生工具与扩展市场

| 编号 | 当前行为与影响                                                                                                                                                                                                                                                                                         | 阶段 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| E1   | [backend-install.ts](../../cli/src/tui/runtime/backend-install.ts) 与 [BackendInstall](../../cli/src/tui/components/BackendInstall.tsx) 服务于后端恢复，包含用户管理的命令和 Cognia 托管的 DeepSeek Harness。[命令注册表](../../cli/src/tui/commands/registry.ts) 已将 `/tools` 绑定到 `toolBrowser`。 | B1   |
| E2   | [detectGraphics](../../cli/src/tui/format/terminal-graphics.ts) 选择 Cognia 的图像输出协议，无法证明另一程序能分屏。旧版安装产物也无法代表新版，例如 v0.19.0 已有 [iTerm2 适配器](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/pixel/packages/pixel/src/terminal/terminals/iterm2.ts)。 | B1   |
| E3   | [磁盘发现](../../cli/src/skill/discover-skills.ts) 按顺序去重，[Skill 面板](../../cli/src/tui/runtime/skill-controller.ts) 已会触发导入。[会话装配](../../cli/src/agent/session-context.ts) 对持久化选择读取启用 ID 并应用工作区等过滤。发现文件、写入数据库和下一轮可用是三个状态。                   | B1   |
| E4   | [skills.sh 适配器](../../lib/skills/marketplace-skillssh.ts) 依赖设置 store，[HTTP 层](../../lib/skills/skillssh-http.ts) 和 [registry](../../lib/skills/marketplace-registry.ts) 引用平台实现。registry 默认可从可变的 `main` 下载单个 SKILL.md。CLI 缺少相应市场命令与可核对的安装快照。             | B2   |
| E5   | [插件控制器](../../cli/src/tui/runtime/plugin-controller.ts) 已支持管理市场源、预览和安装。无源时仅提示，[推荐源](../../lib/plugin/package/recommended-marketplace-sources.ts) 当前为空，[目录解析器](../../lib/plugin/package/github-marketplace.ts) 已解析的 Preset 没有传入浏览器。                 | B2   |
| E6   | 外部 Agent 的默认继承列表与[内置沙箱执行](../../sidecar/src/platform/process/exec.ts)的环境过滤不同。受限环境不能依赖宿主终端标识或控制能力。内置和外部工具分发也有两条路径，单独注册 broker 无法覆盖两者。                                                                                            | B3   |

---

## 三、Track A · 内置 Diff

### Phase A1 · 让三处 Diff 共用一份配对结果

**行配对。** 在 `cli/src/tui/components/diff-engine.ts` 集中处理配对和列范围，由 `patch-view.ts` 与 `markdown/diff.ts` 共用。现有解析与布局各自配对，单改其中一处会让词级高亮和并排位置不一致。

1. 保留 Git 的文件、scope、hunk、原始行序和行号。只在相邻删除段与新增段之间找配对，不跨上下文、元数据或缺口。每个旧行和新行最多使用一次，配对顺序单调，未配对行在另一侧留空。Unified 保留补丁原序，Split 读取同一映射。
2. 候选引擎 `vscode-diff@3.0.1` 为 MIT、无运行时依赖。[DefaultLinesDiffComputer](https://github.com/micnil/vscode-diff) 返回变化范围、可选的 `innerChanges`、`moves` 和 `hitTimeout`。多行范围不能直接当作逐行配对表。先用不变行作锚点，在剩余小块内按相似度做有界顺序匹配。按桌面端口径，共同字符数除以较短行长度至少为 0.4，空行、低相似度和歧义配对不加 `hot`。列范围先换成字符串偏移，再按字素和终端列宽渲染。
3. `diffStringPair` 保留公共前后缀和 `CONTEXT_RADIUS = 3`，移除 300 行硬切换。比较候选与共享 `computeDiff` 在同一组样本上的配对质量、耗时与包体，只有额外收益明确时才在 `cli/package.json` 引入候选并更新锁文件。若不引入，仍用共享 Myers 加同一配对层交付。
4. **250 ms 是单份文档的增强计算预算**，不允许每段同步占用 250 ms。渲染先得到可读的基础结果，重计算移出输入与绘制路径。给引擎传剩余时间，超时、异常或无可靠映射时保留基础增删，停止进一步精修。缓存按内容、范围及选项复用，改变列宽只重排。文件切换、关闭或新请求取消旧任务，过期结果不得回写。
5. **同文件移动。** 有双侧全文时评估 `computeMoves: true`。只有补丁片段时，在同一文件、同一 scope 内跨 hunk 查找唯一且连续的相同块，至少 3 个有效行。局部配对关闭 `computeMoves`。用 `⇄`、来源/去向和中性色标注，保留增删符号、行号和计数。重复块不猜测，仅忽略缩进后才能匹配的块保留原始变化。

**分侧高亮。** 旧侧收集 context 与 del，新侧收集 context 与 add。元数据不进入词法分析，文件、hunk 和折叠缺口分别重置状态。Split 的两侧 context 分开着色，Unified 的 context 使用新侧。缺失文件前文时只保证两侧互不污染，不假定能恢复完整语法状态。

- 参考 [Shiki 性能建议](https://shiki.style/guide/best-performance)，用 `shiki/core` 和 `shiki/engine/javascript` 按需载入语言与主题。由 [shiki-terminal.ts](../../cli/src/tui/markdown/shiki-terminal.ts) 把 `codeToTokens` 结果直接转换为 `TerminalSpan[][]`。语言别名要区分 TSX 与 TS、JSX 与 JS。高亮实例复用，按语言、主题、侧别和内容限制缓存条目与总字节。
- 保持 `preparePatchLines`、`renderDiffRows` 同步。首次加载期间按侧用原高亮，失败或低色模式回到经典配色，读屏保留纯文本。语言就绪只通知仍在显示该内容的视图，刷新 [DiffView](../../cli/src/tui/components/DiffView.tsx)、DocumentViewer 和[全屏单元格缓存](../../cli/src/tui/render/cell-terminal-block.ts)。不重放已写入终端历史的行。

**验收。** 同一份“首行新增、下方三行修改”样本在卡片、审批与审查中指向相同旧行。无关行无整行 `hot`。删除注释开头或反引号不会改变新侧着色。中段超过 300 行且夹有共同内容时保留共同部分。分别验证唯一移动、重复块、超时、切换主题和关闭后迟到的回调。

### Phase A2 · Git 范围、键盘与跳转保持一致

1. **`w` 重新查询 Git，默认关闭。** [Git 的 `-w`](https://git-scm.com/docs/git-diff#Documentation/git-diff.txt---ignore-all-space) 忽略行内空白，包括字符串里的空格。`ignoreTrimWhitespace` 只影响首尾空白，不能代替 Git 过滤。标题和底栏明确提示可能隐藏有意义的修改。关闭时仅弱化可确认的首尾空白，显示空格 `·`、Tab `→`，保留缩进差异与增删标记。审批预览不继承过滤状态。
2. **刷新链路。** 保持 `loadGitDiff(cwd, baseRef?, exec?)` 现有调用兼容，增加可选查询选项。贯通 [命令效果](../../cli/src/tui/commands/types.ts) → [异步执行](../../cli/src/tui/components/app/use-apply-effect.ts) → [状态归并](../../cli/src/tui/state/reducer.ts) → [覆盖层](../../cli/src/tui/components/app/AppOverlays.tsx) → 文件列表和详情。只在 Git 审查注入切换回调，搜索输入优先。沿用请求 ID，刷新保留 baseRef、scope、路径筛选、已读状态和仍有效的选中路径。过滤后清单为空仍能按 `w` 返回。失败保留上次结果及对应开关，提示重试。
3. **查询一致性。** staged、unstaged、branch、untracked 的 `--no-index` 和逐路径回退使用一致的过滤与算法选项。仅在确认用户未设置 `diff.algorithm` 时采用 `--diff-algorithm=histogram`，读取配置失败则沿用 Git 默认。跟踪文件的合并查询保留 `--no-renames` 与 `--raw -z --patch`。继续禁用外部 diff 和 textconv，保留字面路径、空文件和目录处理。过滤后原始记录和补丁数量不同必须回退，不能把下一文件的补丁配给上一文件。
4. **并排长行。** 左右分别用 `wrapTerminalSpans` 按终端显示宽度换行，预留行号和续行符 `↳`，短侧补空行。行号只印一次。无法容纳两栏时切回 Unified 并提示。重排后按逻辑行恢复搜索命中、滚动及 `[` / `]` 跳转位置。
5. **OSC-8 链接。** 将仓库根和 Git 清单路径传至列表、section 及 hunk 标题。只对根内可定位的本地文件用 [terminalFileHref](../../cli/src/tui/runtime/editor.ts) 生成可信链接，交给 [TerminalSpans](../../cli/src/tui/components/TerminalSpans.tsx) 的 `trustedHref` 与终端能力检查。不得从任意补丁标题授信。VS Code 在行号对应当前文件时可定位到行，通用 `file://` 只打开文件。删除、越界、目标缺失或不支持链接时显示可读路径和行号。

**验收。** 用真实临时 Git 仓库覆盖同一文件同时暂存和未暂存、分支比较、空白变化、空文件、特殊路径、二进制和冲突。验证用户算法配置不被覆盖、连续切换不会展示过期结果。用 CJK、emoji、Tab 和超宽代码校验无丢字、无超栏，切换布局后 hunk 与搜索仍可定位。保留原有 `s`、`Enter`、空格和读屏操作。

### Phase A3 · 先验证语义 Diff，未达标就保持普通审查

**A3 先做可行性验证。** 候选 [@plannotator/sem-jiff 0.2.6](https://registry.npmjs.org/@plannotator/sem-jiff/0.2.6) 依赖 `web-tree-sitter ^0.27.1`、`@vscode/diff ^0.0.2-133` 和 `diff ^8.0.4`。其中 `@vscode/diff` 与 A1 的 `vscode-diff` 是两个包。优先隔离候选依赖，保留现有代码图运行时。不启用远程 `secondOpinion`，源码和补丁只在本机处理。

| 验证项       | 通过条件                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 运行时和语法 | 用实际构建产物离线加载 TypeScript、TSX、Rust、Python、Go，验证解析、语义结果和原有四种代码检索。只有版本、ABI、语法行为与打包路径都验证兼容才可共享资源。                         |
| 体积         | 按同一平台、同一构建选项比较 A2 与候选。每种拟发布形态的解包增量上限为 **6,000,000 字节**，包括实际安装的依赖、JS、worker、WASM 和重复副本。另报下载和完整安装体积。              |
| 响应性       | 用 500–2,000 行的真实 TypeScript/Rust 变更分别测冷启动、热缓存和快速切换。单文件从请求到结果预算 **800 ms**，到期终止隔离任务并保留原补丁。仅停止等待 Promise 无法终止 CPU 计算。 |
| 审查正确性   | 用固定样本核对移动、改名、格式化、重排、提取、内联及移动后编辑。无法核对内容、坐标或分类时不折叠，保留原始 Git 证据。                                                             |

**体积证据。** 对照 npm 发布包的完整性摘要后，五个 grammar 加 `web-tree-sitter.wasm` 共 **4,847,514 字节**，整包解包为 **21,477,674 字节**。程序化 `copyWasm(destDir, files)` 可选子集，默认复制全部。已有 `tree-sitter.wasm` 与候选运行时文件名不同。只计算六个文件无法证明达标，尤其要检查 npm 外置依赖是否带入整个包。若做不到，暂停该形态集成并记录差额，不调高预算。

**输入版本必须与 Git 清单一致。** 拟由 `cli/src/tui/runtime/semantic-diff.ts` 按选中文件和 scope 读取。复用已校验的引用和仓库根，固定比较时的对象与内容，不把 `all` 拼成一次全文比较。

| scope     | 旧侧                                 | 新侧                    |
| --------- | ------------------------------------ | ----------------------- |
| staged    | HEAD，新仓库或新增文件为空           | 暂存区 stage 0          |
| unstaged  | 暂存区 stage 0                       | 工作区文件              |
| untracked | 空                                   | 未跟踪的普通文件        |
| branch    | `merge-base(base, HEAD)` 对应提交    | 比较时的 HEAD           |
| all       | 分别处理 staged、unstaged、untracked | 不含 branch，不跨段配对 |

删除文件的新侧为空。不存在与读取失败分别处理。遇到二进制、特殊文件、冲突、子仓库、超限或补丁与全文不一致时只展示 Git 结果。缓存键包含仓库、路径、scope、双侧内容摘要和引擎选项。切换文件、刷新和关闭时取消任务并丢弃过期结果。

**通过后才集成。** [上游返回契约](https://github.com/plannotator/sem-jiff) 要求 `semanticOperations`、`semanticFolds` 与返回的 `patch` 对齐。仅在明确开启的 `m` 语义视图中使用这组结果，不能把位置直接套到 Git histogram 或 `-w` 的补丁。开启空白过滤时暂停语义视图并说明原因。保留原始 Git 补丁和计数，随时可切回。默认只显示摘要和徽标，对确认可折叠的纯格式化块允许用 `f` 展开或折叠。改名、重排、提取和编辑保持展开。搜索优先，[Enter 关闭](../../cli/src/tui/components/overlays/DocumentViewer.tsx)和[空格翻页](../../cli/src/tui/components/ScrollableDocumentBody.tsx)不变。

---

## 四、Track B · 伴生工具和扩展市场

### Phase B1 · 从 `/extensions tools` 检查、安装并按需启用

**入口与归属。** 在 [registry.ts](../../cli/src/tui/commands/registry.ts) 注册 `/extensions tools`，使用 [FilterableListPanel](../../cli/src/tui/components/FilterableListPanel.tsx) 展示安装版本、环境限制、后续配置和 Skill 状态。[快速操作](../../cli/src/tui/runtime/build-quick-actions.ts)及 `/tools` 继续打开内置工具目录。[/doctor](../../cli/src/tui/runtime/doctor-controller.ts) 只做无副作用的检查，不能在诊断时运行安装、setup、打开页面或修改终端设置。

- 将现有 `pickInstallMethod`、`runInstall` 的前置检测、流式进度和取消能力抽到 `runtime/tool-install.ts`。保留后端安装入口、托管分发选择和恢复流程。伴生工具用独立面板状态，复用进度展示，不触发后端重连。
- `runtime/companion-tools.ts` 只接受内置目录中审核过的 ID、二进制、版本探测、安装方法、兼容条件、可选后续步骤、Skill 提示及官方链接。外部市场元数据不能指定可执行命令。每次执行前展示完整命令、来源、影响和 `user-managed` 标签，默认不选后续操作。
- 状态依次为检查、确认、安装、重新探测、可选配置和可选启用。每个工具只允许一个安装任务。用固定程序和参数启动，限长并清理终端输出，支持 Ctrl+C。区分未安装、版本过低、命令不可见、配置未完成及取消后可能残留。POSIX 验证进程组退出，Windows 单独验证进程树清理。无论退出码如何，都以重新探测为准。Cognia 不自动卸载全局程序或撤销用户的外部配置。

| 工具                                                                            | 安装与后续动作                                                                                                                                                                                    | 可用判据                                                                                                                                                                                       |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [terminal-browser](https://github.com/zenbu-labs/terminal-browser/tree/v0.19.0) | 有匹配 cask 时提供 `brew install --cask terminal-browser`。官方脚本 `curl -fsSL https://terminal-browser.sh/install \| bash` 仅作为独立、明确确认的备选，说明会执行远端脚本，不自动切换安装方式。 | 二进制、图形显示、分屏、Skill 分别报告。装好程序不等于当前终端能预览。                                                                                                                         |
| [agent-browser](https://agent-browser.dev/installation)                         | `npm install -g agent-browser`。另行确认 `agent-browser install` 下载 Chrome，或使用已验证可用的浏览器。Linux 缺系统依赖时提供指引，不自动提权。                                                  | 区分 CLI 可执行、浏览器可启动及可选 Skill 已启用。它可用于自动化，但不能替代可见分屏。                                                                                                         |
| [gh](https://cli.github.com/)                                                   | macOS 提供 `brew install gh`，其他平台指向官方安装说明。                                                                                                                                          | [`/pr`](../../cli/src/tui/runtime/pr-controller.ts) 创建草稿 PR 需要 gh，缺失时保留草稿文本。[普通 `/review`](../../cli/src/tui/commands/review-command.ts) 不以 gh 为前提。安装不代表已登录。 |

**终端探测。** 拟在 `runtime/terminal-browser-compat.ts` 复用 [terminal-caps](../../cli/src/tui/terminal-caps.ts) 和 [multiplexer](../../cli/src/tui/multiplexer.ts) 的信号。按已安装版本、平台、真实 TTY、图形通道、窗格控制与授权分别判断。下表是 [v0.19.0 适配器](https://github.com/zenbu-labs/terminal-browser/tree/v0.19.0/pixel/packages/pixel/src/terminal/terminals) 的预期能力，不能直接套用到本机 v0.13.4。结果可为可分屏、仅可显示、明确不支持或未知，显示依据和缺失条件。

| 环境                         | 判断及用户可见行为                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Ghostty                      | macOS 需 1.3.0 及以上且允许自动化。Linux 的该适配器不提供原生分屏，若处于 tmux 则按实际复用器判断。                            |
| Kitty                        | 检查远程控制是否已获授权并可用。未授权时只提示，不代改终端配置。                                                               |
| WezTerm                      | 检查 WezTerm CLI 与当前窗格是否可用。该版本的适配器调用 `split-pane` 时不传尺寸。                                              |
| iTerm2                       | 新版适配器可向右或向下分屏，仍需图形支持与 macOS 自动化授权。旧版和权限未知时不保证成功。                                      |
| tmux                         | 同时检查客户端图形透传、当前 pane 和服务端控制。v0.19.0 修复了 tmux 内被拒绝启动的问题。                                       |
| VS Code、Terminal.app        | VS Code 内置适配器无 `split()`，还需检查图像设置。Terminal.app 无可用图形通道时提示改用支持的终端，不接管正在运行的 TUI。      |
| Windows、WSL、远程或未知终端 | 上游 Windows 路径要求 WSL 及兼容终端。原生 Windows 不套用 Linux 安装命令。远程连接不推断本机可控，无法确认时给诊断或手动引导。 |

**配置有外部副作用。** 上游 [main.ts](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/main.ts) 在版本与帮助查询后，对多种普通命令调用 `ensureSetup()`，包括 `open` 和 `ls`。首次使用或更新也可能写配置。只用已核实无写入的方式探测版本，首次执行可能写入的命令前说明并确认。拒绝时不再用其他命令间接触发。

显式 [`terminal-browser setup`](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/setup.ts) 可能读取 `/dev/tty`、修改多个 Agent 的 Skill 链接和编辑器图像设置，并涉及 Linux AppArmor 配置。它可能替换已有链接或共享目录内的同名文件。先展示冲突，未经明确同意不覆盖。不把它接成忽略 stdin 的自动后处理。交互时让出 TTY，结束或失败后恢复 TUI。上游读取不到 TTY 时会默认同意安装 Skill，因此无 TTY 时只提供手动步骤和重新检查。

**Skill 启用与安装分离。** 默认共享目录为 `~/.agents/skills`，上游也支持 `AGENT_SKILLS_HOME`。使用 Cognia 现有扫描根和 `externalSkills` 选项，尊重项目优先、同名首个来源优先及软链去重。外部扫描关闭、目录不在扫描范围、同名遮蔽或链接失效时显示原因，不自动扩大扫描范围。

1. 重新发现并核对真实路径与 `cli-disk:<source>:<id>`。`seedDiskSkills` 只返回统计信息，不能用计数或裸 slug 推断成功。复用 [upsertSkillByCanonicalId](../../lib/db/skills.ts) 返回的 `skill.id`，或按已核实的 canonical ID 回读记录。
2. 显示实际来源并单独询问是否启用。沿用 [skill-state.ts](../../cli/src/skill/skill-state.ts)、[App](../../cli/src/tui/components/App.tsx) 和现有运行时持久化及会话失效流程，避免重复刷新。写入失败时保留已安装状态并允许重试。验证下一轮实际可加载，受工作区或策略限制时说明原因。

**验收。** 覆盖上表各类环境、旧版本和未知版本、拒绝、取消、安装后 PATH 未更新、配置失败及同名 Skill。验证 `/tools` 和后端恢复不受影响。经用户选择启用后，无需重启即可在 `/skill` 和下一轮会话核对。模拟环境只能证明分支逻辑，支持声明须有对应版本和真实终端记录。

### Phase B2 · 复用市场能力，保留各入口的交互约定

**Skill 市场。** 在 [skill-commands.ts](../../cli/src/tui/commands/skill-commands.ts)、[runtime/index.ts](../../cli/src/tui/runtime/index.ts) 和 `skill-controller.ts` 一并接入 `/skill marketplace [query]` 与 `/skill install <owner/repo/slug|https://skills.sh/…>`。验证命令实际分发到新动作，避免落入原有默认面板。

1. **平台适配。** 将请求、token 获取和内置 registry 数据源作为边界。共享层只负责解析、映射、评级和快照校验。桌面保留设置与平台代理，CLI 采用 Node fetch、超时和取消，默认匿名。可选凭据只走现有受控配置，不新增明文存储。CLI 入口不得静态引入设置 store、Tauri 或 Capacitor，网络故障不得一律提示 CORS。
2. **发现与审计。** registry 读取打包的 [skills-lock.json](../../skills-lock.json)，断网仍可浏览。skills.sh 查询至少两个字符，取消旧请求，展示空结果、限流和重试。来源只接受合法三段标识或规定的 HTTPS 站点。区分 `safe/low/medium/high/critical`、`unknown`、暂无报告和请求失败。修正现有 `worstOf` 以 `unknown` 起算导致全部 safe 仍显示 unknown 的问题。无报告或失败不显示为安全，高风险突出警示。审计只作参考，不替代来源、内容和用户确认。
3. **端点以实测为准。** 当前仓库匿名适配器使用 `/api/search`、`/api/download/…` 和 `add-skill.vercel.sh/audit`。[上游 Skills CLI](https://github.com/vercel-labs/skills/blob/main/src/security/audit.ts) 另有批量和详情接口。保留独立适配与响应契约测试，不把某次匿名请求成功推断为永久可用。认证失败只能在有公开等价数据时降级，不能把凭据转发到其他来源。
4. **预览即安装内容。** registry 单文件与 skills.sh 多文件分别标明范围。复用 [skillssh-install.ts](../../lib/skills/skillssh-install.ts) 的文件树、解析和摘要，以及 [bundle 限制](../../lib/skills/bundle/limits.ts)。校验唯一根 `SKILL.md`、规范化路径、文件数和实际字节，拒绝越界、重复路径与链接。显示来源、版本或内容摘要、可信度、文件清单及可阅读的完整文档。校验服务端或 lock 摘要前先核对算法与覆盖范围，缺少同口径摘要时明确标为未验证。确认后只写同一份快照，内容变动重新确认。
5. **落盘与恢复。** 使用 [resolveHome](../../cli/src/config/load.ts) 得到的 CLI home，写入 `<home>/skills/<slug>/`。参考 [插件安装](../../cli/src/plugin/install.ts) 在同一文件系统的非扫描区暂存，按目标互斥，覆盖前展示来源差异并另行确认。替换失败恢复旧目录，中断后识别并清理本次暂存。落盘、数据库导入、启用独立报告，导入失败允许原地重扫，复用 B1，不默认启用。

**插件市场。** 保留 `/plugin marketplace add|list|remove` 和 `/plugin sources`。TUI 把已解析的 CLI home 传给 [marketplace-sources.ts](../../cli/src/plugin/marketplace-sources.ts)，该模块再追加 `.cognia/plugin-marketplace-sources.json`。默认实际路径为 `~/.cognia/.cognia/plugin-marketplace-sources.json`。沿用同一个读写器并测试自定义 home，不静默迁移。

- 现有 `readSources` 在读取异常时也返回空数组。增加可区分的读取结果。仅在确实无源时展示添加表单及示例，有已验证推荐源时才给选择器。文件损坏或无权限时给出恢复提示，不写回空列表。
- 将 `fetchAllSourceEntries` 成功项的 `catalog.presets` 连同来源与错误经状态类型、AppOverlays 传到 [MarketplaceBrowser](../../cli/src/tui/components/MarketplaceBrowser.tsx)。按目录和 Preset ID 区分同名项，列出 `members`、`missingPlugins`、已安装项和版本冲突。不可解析的成员明确列出，不能静默跳过并报整组成功。
- 批量操作按成员串行复用预览、commit 固定、权限确认及安装流程。拒绝或取消后停止未开始的项目，保留已完成项并展示分项结果。重试只选择未完成项，来源改变时重新确认。

**聚合入口。** `/extensions` 展示 Tools、Skills、Plugins、MCP，保留 `/extensions tools` 直达。MCP 复用 [McpPanel](../../cli/src/tui/components/McpPanel.tsx) 和 [preset-catalog](../../cli/src/mcp/preset-catalog.ts) 的 `/mcp presets`、`/mcp add --preset`。只挂载活动面板，外层导航获得焦点时才接收左右键。子面板保留 Tab、搜索、Esc 和选择位置。原 `/plugin`、`/skill`、`/mcp`、`/tools` 均保留。

**验收。** 从空配置添加来源直至浏览、预览、安装并核对状态。覆盖损坏源、部分目录失败、Preset 缺成员、批量取消与续装、全部 safe、无审计、断网、内容变更、同名覆盖和回滚。用真实 CLI 产物验证市场可在无桌面运行时的环境启动，Tab 不会同时切换两层面板。

### Phase B3 · 先支持手动预览，再按后端开放限定操作

**第一步由用户打开页面。** 新增 `/preview <path|url>`，由 `commands/preview-command.ts` 和 `runtime/preview-controller.ts` 处理。只在本地交互 TUI 注册。未安装时进入 B1 确认流，配置和安装完成后由用户决定是否继续。分屏、TTY 或授权条件不满足时说明原因，不在当前 TUI 窗格直接启动浏览器。

- 路径和 URL 分开解析。仅允许当前已授权工作区内的普通文件，`.cache/` 也必须在该根内。解析真实路径并复核软链、绝对路径和文件类型。`file://` 按本地文件处理。HTTP(S) 显示目标来源并遵守现有网络授权，拒绝其他 scheme、含凭据的 URL 和选项式输入。
- 使用固定参数调用 [`terminal-browser open`](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/help.ts)，请求 `--split right --size 0.55`。尺寸只是请求，不承诺适配器精确执行。只传当前宿主控制终端所需的环境和 TTY，不继承整份环境给 Agent，不自动放宽沙箱。设置超时，失败可重试，取消时不关闭用户已有的其他页面。
- **预览成功不授予自动化权限。** [上游 action 的目标选择](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/action.ts) 在未给选择器时可落到活动标签。宿主必须能将本次新建页面与会话、工作区、浏览器及标签唯一关联。若新页面无法唯一识别，只保留手动预览。

**第二步按能力开放 Agent 操作。** 通过已有[模块工具贡献](../../lib/claude/build-options.ts)及每次运行的能力授权，在构建选项时决定工具可见性。不要事后修改已解析的 `SendOptions`。两条路径复用 [CLI 工具处理器](../../cli/src/agent/configured-plugin-tool-handle.ts) 对接的受限执行逻辑，各自保留审批入口。

| 路径       | 现有分发                                                                                                                                | 上线条件                                                                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内置 Agent | [session-runner.ts](../../cli/src/agent/session-runner.ts) 订阅 sidecar 的 `plugin_tool_exec`                                           | 绑定活动会话和轮次，接入当前审批与取消。没有交互审批人、授权被拒或轮次结束时不执行。                                                                                                                                                          |
| 外部 Agent | [external-agent-session.ts](../../cli/src/agent/external-agent-session.ts) 按能力启动 [broker](../../cli/src/agent/tool-host/broker.ts) | 满足 [canHostCogniaTools](../../cli/src/tui/runtime/backend-capabilities.ts)、桥接就绪和 [visibleHostTools](../../cli/src/agent/tool-host/policy.ts) 过滤。Pi 还需验证对应扩展。分别验证 Pi、Claude、Codex 的实际协议，保持原有连接失败语义。 |

- `terminal_browser_open` 只能请求与手动入口相同的受限预览，逐次确认目标。使用互斥的 `path` 或 `url` 字段，避免把网络地址交给现有路径字段 `target` 处理。不得由 Agent 触发安装或修改配置。
- `terminal_browser_action` 只接收当前会话的预览标识和有类型的动作。读取快照、保存截图分别授权，点击、填写逐次显示目标及效果并确认。宿主构造固定参数，**不接受通用 `eval`、任意命令、原始 argv、调试端口或调用方指定的浏览器和标签**。结束提示由宿主自动清理。
- 每次操作前重验会话、轮次、浏览器、标签和页面目标，显式指定已绑定的浏览器与标签。目标改变、页面跳转、关联失效或有歧义时立即停止，重新确认后才继续。不得回退到活动标签。若特定版本不能可靠锁定目标，该版本只提供手动预览。
- 只向已确认的工作区缓存子目录写入宿主生成名称的截图，防止覆盖及链接越界。操作授权与将页面内容发送给模型分开处理。文本经 [PII 检查](../../packages/redact/src/index.ts)，截图默认留在本地。取消、超时、切换工作区或结束会话时撤销绑定，清理本次临时文件和提示，不影响其他会话。

**插件缺失依赖引导。** 在 `/plugin show` 和安装预览中保留 `manifest.requires.binaries`。复用 [binary-status](../../lib/plugin/cli-tools/binary-status.ts) 的状态和最低版本语义。[detectCli](../../lib/cli-bridge/detect-cli.ts) 在非 Tauri 环境返回不可用，独立 CLI 应走 [commandExists](../../cli/src/runtime/external/node-backend.ts) 和有超时的固定版本探测。仅目录命中的工具提供 B1 安装入口，未知项只说明要求。插件授权不包含全局安装许可。

**验收。** 用户手动预览与 Agent 功能可分别关闭。对内置和每个声明支持的外部后端，验证批准、拒绝、取消、目标改变、跨会话、无桥接、无审批人及清理。给定两个标签，切换后绝不能操作未获授权的页面。无法通过该测试的后端不展示自动化工具。验证任意脚本请求被拒绝，插件依赖探测区分缺失、过旧、未知和可用。

---

## 五、风险、观测与回退

| 风险与停止条件                                 | 回退和恢复                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 配对或着色阻塞输入、错行、丢字                 | 停止增强计算，使用有界基础结果与分侧经典高亮。布局异常切回 Unified。                             |
| Git 刷新失败、语义坐标不符、体积或响应预算超限 | 保留最后一次成功的 Git 视图和对应选项。停用语义入口，原代码图运行时与普通审查保持可用。          |
| 安装被取消、setup 改动外部配置或 Skill 被遮蔽  | 重新检测各步骤，列出残留和手动恢复说明。停用安装入口不会删除用户管理的软件、Skill 或状态。       |
| 市场请求失败、确认后内容变化、批量安装部分成功 | 保留本地浏览和原有命令。内容变化作废旧确认，单项替换失败恢复旧目录。已完成的独立项目不连带卸载。 |
| 预览目标或权限无法确认                         | 停止动作、取消待处理请求并撤销关联。可单独停用 Agent 操作，保留已满足条件的手动预览。            |

以本地诊断为主，按阶段记录耗时、超时/降级原因、缓存命中、安装步骤、审批结果与清理状态。限制日志长度和字段取值，不记录源码、完整文件路径、页面内容、URL 参数、填写值、令牌、截图或调试端口。沿用既有观测同意设置，不新增远程上报。各阶段可独立停止发布，无需数据库迁移或覆盖既有配置。

---

## 六、验证与交付门禁

### 2026-12-16 实施与使用

| 阶段 | 可用入口与实际行为                                                                                                                                                                                                                      |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1   | [配对引擎](../../cli/src/tui/components/diff-engine.ts) 复用仓库 Myers 实现。工具卡片、审批和 Git 审查共享行配对与词级变化，按侧加载 Shiki。候选 `vscode-diff` 没有加入依赖。                                                           |
| A2   | `/diff` 内按 `w` 让 Git 重新查询，按第二次恢复。查询保留比较范围与用户配置。支持长行折行、移动标记、hunk 导航与可信本地文件链接。                                                                                                       |
| A3   | 五个语法和运行时合计 4,847,514 字节，但发布包本身解包即达 21,477,674 字节，且独立改名被归类为编辑。保留普通补丁，未注册语义按键或随包分发 WASM。                                                                                        |
| B1   | `/extensions tools [id]` 复用现有安装进度面板和版本检查，`/tools` 仍显示内置工具。探测、安装、setup、导入和启用分开执行。                                                                                                               |
| B2   | `/extensions` 进入工具、Skill、插件及 MCP 四个入口。原有 `/skill`、`/plugin` 和 `/mcp` 保留。`/skill marketplace` 与 `/extensions skills` 打开同一市场。`/skill install owner/repo/slug` 先预览再安装。插件 Preset 逐项审阅并支持续装。 |
| B3   | `/preview index.html` 打开手动预览确认。`/preview --agent index.html` 还要求可用的交互审批、兼容版本、配置完成和唯一新标签。快照、截图、点击、填写和打开新目标均逐次审批。发送快照另行确认，截图保留在本机。                            |

**Skill 复用路径。** [磁盘扫描](../../cli/src/skill/discover-skills.ts) 仍决定来源优先级及去重。[安装后核对](../../cli/src/skill/installed-skill.ts) 只处理用户选中的目录，按 canonical ID 导入，核对真实路径和数据库 ID，沿用原启用状态、工作区可见性与缓存刷新。关闭外部扫描时不扩大范围，也不建立第二份 Skill 索引。

两个浏览器工具都先核对当前 Cognia 目录中由市场安装的 Skill，再由同一个扫描器判定是否被项目中的同名 Skill 覆盖。检查 [上游 setup](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/setup.ts) 的写入冲突时，检查共享目录以及本机安装清单列出的 Agent 目录。[0.19.0 的清单](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/skill/skills.json)包含 Claude、Codex、Cursor 和 Gemini。相对的 `AGENT_SKILLS_HOME` 按子进程工作目录（系统用户主目录）解析。已有本地副本不会掩盖共享目录中的冲突。

**预览授权。** 手动模式只执行 `open`，不额外执行会枚举其他页面的 `ls`。首次 `open` 仍可能触发上游配置，在确认页提示。只有显式请求 `--agent`、已完成配置且版本兼容时才比对打开前后的标签。外部 Agent 尚未开始对话时，沿用 [MCP 会话初始化](../../cli/src/agent/external-agent-session.ts)建立工具桥，无需先发一轮模型请求。首次打开和重试都检查过滤后的可见工具。若 `terminal_browser_action` 被禁用、桥接失败或需要重启才能建立连接，保留手动预览。若[页面元数据](https://github.com/zenbu-labs/terminal-browser/blob/v0.19.0/cli/src/instances.ts)提供 `timeOrigin`，同一 URL 重载造成的值变化或丢失也会撤销绑定。若从未提供该值，只能核对浏览器、活动标签、目标 ID 和 URL，无法单靠这些字段识别同址重载。

[模块声明](../../lib/terminal/module.ts)中的 `consent: "allow"` 只允许将已绑定会话的请求转交给 [CLI 宿主](../../cli/src/tui/runtime/preview-agent.ts)，避免重复弹出可永久放行的通用提示。原有策略和沙箱检查仍有效。宿主展示具体页面和操作，按回车默认拒绝，没有永久授权选项。[外部工具桥](../../cli/src/agent/tool-host/broker.ts)只对当前会话已绑定、由终端模块声明的工具省去重复审批。策略要求的额外询问仍生效。

**0.19.0 操作兼容。** 实机上跨进程复用 `@eN` 会返回 `Unknown ref`。宿主从 [结构化快照](../../cli/src/tui/runtime/preview-agent.ts)记录引用、角色和可访问名称。审批时展示目标和拟填值，批准后本地重读快照，检查引用仍指向同一角色和名称，且匹配唯一。再在绑定的目标上按角色和名称精确操作。重名、无名称或已变化时拒绝执行。内部复核的快照不会发给模型。

**实机结果。** 2026-12-16 在 macOS arm64 上用打包的 CLI、独立 tmux、`terminal-browser 0.19.0`、Pi 1.10.0（`pi-rpc`）和 `deepseek/deepseek-flash` 验证。首轮完成三次快照、填写、点击和本地截图，六次操作和三次内容发送都单独审批。截图与模型读回的标题均为 `Saved IVORY`。另测通过更换预览、拒绝读取、仅本地读取、同址重载、切换标签、取消后重新授权，以及禁用工具后重试。

**上线边界。** `COGNIA_DISABLE_PREVIEW_AGENT=1` 关闭 Agent 操作，`COGNIA_DISABLE_PREVIEW=1` 一并关闭预览。Pi 通过已有扩展校验。测试在无图形客户端的 tmux 中进行，只在测试环境跳过图形能力预检。已验证分屏、真实页面和截图。Ghostty 窗口中的图像显示、其他终端及 Claude Code、Codex 的真实会话仍待验证。保留本机 0.13.4 安装，未将上游 Skill 安装到用户目录。各平台支持状态以[验证明细](../evidence/2026-12-15-tui-diff-and-extensions.md)为准。

### 2026-12-15 基线证据

- [现有测试](../../package.json) 通过 `pnpm test` 指定 12 个套件运行，**430/430 通过**。范围包括 `git-diff`、`patch-view`、`GitDiffOverlay`、`DocumentViewer`、`markdown/diff`、`backend-install`、`skill-controller`、`plugin-controller`、`discover-skills`、`marketplace-skillssh`、`tool-host/broker` 和 `tool-host/policy`。
- [当前代码图解析测试](../../sidecar/src/services/code-graph/parser.test.ts) 9/9 通过。已安装的 Shiki 4.6.0 在 Node 中用 JS 引擎完成两行 TypeScript 分词。Git `--no-index` 样本中，`"a b"` 改为 `"ab"` 在默认模式有差异，`-w` 后无输出。
- 以公开的 `vercel-labs/agent-browser/agent-browser` 为样本，匿名搜索、下载、原审计端点和 v1 审计详情均返回 HTTP 200。下载样本含 `files` 和 `hash`，须核实摘要口径。本次未执行 Skill 安装，也未验证所有来源或认证接口。
- 基线只反映实施前的代码和依赖样本。实施后的候选引擎对比、打包测量和命令测试见上方实施记录。

### 逐阶段验证清单

1. **行为回归。** 先用失败样本固定各阶段的问题，补齐同目录测试。A1/A2 覆盖引擎、语法状态、卡片、审批、Git 查询、布局、搜索与刷新。将旧的截断预期更新为逐行可还原且不超宽。A3 增加双侧版本、语义坐标、超时与真实语法加载。B1/B2 覆盖命令分发、安装取消、发现、启用、市场适配与 Preset 恢复。B3 分别覆盖两条分发与审批路径。
2. **命令与终端。** 先按实际路径运行 `pnpm test -- --runTestsByPath cli/src/tui/components/patch-view.test.ts cli/src/tui/runtime/git-diff.test.ts` 等相关套件，再运行 `pnpm test:changed`、`pnpm test:pty`。在隔离的 CLI home 和临时 Git 仓库驱动实际命令，覆盖窄屏、全屏、读屏、低色与中英文。Jest 的 Shiki 替身不能证明真实分词或打包可用。
3. **类型和仓库约束。** 运行 `pnpm --filter @cognia/agent-cli typecheck`、`pnpm typecheck`、`pnpm lint`、`pnpm audit:colocated-tests`、`pnpm audit:modules`。更新两种语言的 `i18n/messages/{en,zh-CN}/cliUi*.json`，运行 `pnpm i18n:build`、`pnpm i18n:build:check` 和 `pnpm lint:i18n`。共享平台适配变更增加 `pnpm lint:static-export` 和桌面/移动原路径回归。
4. **构建与离线验证。** 涉及依赖、懒加载或资源路径时运行 `pnpm scripts:test:build`、`pnpm test:build`。核对 [npm](../../scripts/build/build-cli.mjs)、[Bun full/slim](../../scripts/build/build-cli-bun.mjs)、[Node/pkg 与布局](../../scripts/build/build-cli-binary.mjs) 及 [Agent Host 资源清单](../../scripts/build/verify-agent-host-package.mjs)。[verifyCliArtifactLayout](../../scripts/build/cli-artifact-integrity.mjs) 只能核验布局与摘要，还要脱离源码目录离线启动产物。A3 另跑 `pnpm sidecar:typecheck`、`pnpm sidecar:test` 和 `cli/src/runtime/code-search-backend.test.ts`，不能用模拟 loader 替代真实解析。
5. **发布。** 用户可见的阶段按实际修复或新增能力附 `cognia-next` changeset，纯计划与独立验证记录无需 changeset。按明确文件路径隔离提交，记录平台、版本、样本、结果和未覆盖项。未实测的平台保持待验证状态。

---

## 七、执行顺序与评审记录

| 交付顺序               | 责任角色              | 进入下一步的条件                                           |
| ---------------------- | --------------------- | ---------------------------------------------------------- |
| A1 → A2，建议优先      | TUI Diff 维护者       | 三处配对一致后再改 Git 审查，原补丁始终可还原。            |
| B1 → B2，可与 A 线并行 | CLI 扩展维护者        | 工具探测、安装控制、Skill 来源与启用闭环后再聚合市场。     |
| B3，依赖 B1            | CLI Agent Host 维护者 | 先验收手动预览，后按后端验证授权、目标绑定与清理。         |
| A3，依赖 A2            | CLI 构建维护者        | 提交体积、耗时、准确性和离线加载结果，全部通过再决定集成。 |

| 日期       | 已确认的修订                                                                                       | 保留的选择                                                              |
| ---------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 2026-12-15 | 保留两条主线与六阶段，使用 `/extensions tools`，保留 `/tools`。按新旧版本分别描述能力，A3 先验证。 | A1 是否引入候选包取决于对照结果。具体排期未定。                         |
| 2026-12-15 | B3 先做手动预览，再开放获批的限定操作。移除通用 `eval`。                                           | 每个外部后端按实测能力单独开放。                                        |
| 2026-12-16 | A1 继续用共享 Myers。A3 停留在验证阶段。B1、B2 沿用现有发现、状态、确认和安装流程。                | B3 已验证 tmux 分屏与 Pi 实际会话。其他终端、后端和完整发布包仍待验证。 |

**命令选择。** 首版使用 `/extensions` 和子命令，未增加 `/store` 别名。
