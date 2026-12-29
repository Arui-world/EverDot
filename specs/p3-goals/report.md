# P3 · 验证与交接报告

[任务及规格审查](tasks.md#风险与审查) · [验收标准](requirements.md#验收标准) · [设计](design.md)

## 交付范围

2026-12-27 启动，以下先记录规格阶段。基线为本地 `p2` 分支 HEAD `3df9d8762336bf23671183816f0ea68001d229fa`。按 [P2 报告](../p2-approval/report.md#交付范围)重算 62 个文件，与验收快照一致。沿用 [ADR-0001](../../docs/adr/0001-p0-runtime-and-storage.md)。

启动时新增 `specs/p3-goals/` 下 requirements.md、design.md、tasks.md 和本报告，均未跟踪。仅更新 [路线图](../../docs/roadmap.md)的阶段状态、P3 入口和末尾接续指引。无暂存、删除、重命名、应用、依赖或配置改动。规格 v0.1 按 UTF-8、CRLF 归一为 LF 后计算 SHA-256，前 12 位依次为 requirements `4f559fea62dc`、design `ae4da123c95c`、tasks `88eea6199ef2`。

接续前已有 16 项未暂存改动，涉及四个项目 Skill 及 code-review 的 everdot、review-policy 引用，AGENTS.md、README.md、docs 下 development 和 roadmap、specs/README.md、P1 的 report 和 tasks、三份规格模板。另有未跟踪的 specs/templates/report.md。这些既有差异不计作 P3 工作。回退草案时只撤销上列 P3 新增文件与路线图三处编辑，保留原差异。

2026-12-27 根据首轮反馈修订为 v0.2。本轮仅修改本目录四份文档，未变更路线图、规则、应用或依赖。按上述相同口径，requirements 为 `2289b63f3494`，design 为 `4a51264abe82`，tasks 为 `736c1eee90b6`。三个原稿在修订前均与 v0.1 摘要相符。两版均未提交，Git 无法直接提供两版差异。定向复核可按原意见、[修订清单](tasks.md#首轮意见与定向复核范围)和[重放步骤](design.md#定向反例与通过条件)核对。

### 实施交接快照

2026-12-28 在上述 HEAD 和原工作区完成本地开发。用户确认 v0.2 并批准 T01–T09。需求与设计仅更新确认措辞，任务表改为执行记录。没有暂存、删除、重命名、依赖、锁文件或配置变更。以下 41 项中 18 项未暂存修改、23 项未跟踪。按 P2 相同算法对下表除本报告外 40 个完整文件计算 SHA-256，结果为 `65c5548397ad79deadb24f7f4e119189a8ebdb990f27ee98c8d48cf15e588a65`。按仓库相对路径用正斜线、JS 默认字典序排序，依次追加路径、一个 LF、UTF-8 文件内容（CRLF 归一为 LF）。报告排除以避免自引用。

| 目录 | 修改 | 新增未跟踪 |
| --- | --- | --- |
| 根目录、docs、evals | README.md、docs/p2-local.md、docs/roadmap.md、evals/README.md | docs/p3-local.md、evals/runners/p3.mjs |
| apps/server/src | api.ts、approvals.ts、control.ts、reconcile.ts | client.ts、goals.ts、schema7.ts、web.ts |
| packages/channels/src 和 packages/core/src | channels 的 http.ts | core 的 goal.ts |
| packages/runtime/src | gateway.ts、session.ts | goal-model.ts、goal-store.ts |
| packages/worker/src | inbox.ts、ledger.ts、outbox.ts、pump.ts | goal-billing.ts、goal-results.ts、goals.ts |
| tests/app | fixture.mjs、ledger.test.mjs、restore.test.mjs | goal-child.mjs、goal-faults.test.mjs、goal-rules.test.mjs、goal-runtime.test.mjs、goals.test.mjs |
| specs/p3-goals | 无 | requirements.md、design.md、tasks.md、report.md、lab/browser.mjs、lab/contract.mjs |

README.md 中只新增 P3 导航，路线图仅订正 P3 状态、入口及接续指引。两份文件的完整摘要包含既有改动，Git 不能按作者拆分。除前述既有差异外，开发期间还观察到 code-review 的 references/verify.md 变动，未改动这些流程文件。Git 报告无权读取用户级 ignore，已按仓库状态和明确路径核对交接清单。

[演示与回退](../../docs/p3-local.md)涵盖启动、重连和异常处置。服务仍为本机单循环，默认无工具。v7 复用原绑定、Inbox、宿主锁、审核账本和 Outbox。每期独立文件，普通消息保留原 Session。升级前停机备份完整目录、程序和历史密钥。只有升级后未新增事实时才可恢复一致的旧备份。有未决或新增事实时先按原键查证，保留原件并前滚修复。

## 验证证据

环境为 Windows、Node 24.16.0、Git 2.49.0.windows.1。E01、E04–06 为启动及规格阶段证据。E02–03 在实施交接时重跑。E07–12 为实施自检，所列命令均退出 0。

| 证据 | 范围 | 命令或步骤 | 实际结果 |
| --- | --- | --- | --- |
| E01 | 接续 | 核对 HEAD、工作区与 P2 快照，运行 `node scripts/check.cjs --local-architecture` | 62 个文件合并摘要 `13c9ac21c9463035aa31fdae74aa818e50be85740ff06ddbec386f57846b3fc6`，版本 v1.5，退出 0 |
| E02 | 工程 | `node scripts/check.cjs` | 退出 0 |
| E03 | 工程 | `node --test tests/engineering.test.cjs` | 退出 0，35 通过，失败和跳过均为 0 |
| E04 | 规格 | 核对 R、AC、T 映射和 P3 本地链接 | 8 项需求，10 项 AC 全部映射至 9 项任务 |
| E05 | v0.2 定向自检 | 用 Node 逐行比对 tasks 与设计 §8 的 SR 编号及 AC 集合，检查每个关联任务的 AC、文档摘要、表格列数、本目录和路线图 P3 链接 | 8 项意见，39 组 SR、AC 与 T 的关联，55 处链接含 19 个锚点，检查通过 |
| E06 | 锁定包静态核对 | Pi Durable 1.11.0 的 harness/types.d.ts、harness/tool.js 与 storage/sqlite/node.js，对照 runtime 的 gateway.ts、session.ts | 确认公开停放类型、普通结果结算路径及默认可创建库。当时尚未实测，后续见 E07 |
| E07 | T01、T04、T06 | `node --test specs/p3-goals/lab/contract.mjs` | 8/8。Pi Durable 1.11.0 实库覆盖四段暂停与四处初始化强杀，按屏障标志确认命中，重开两次，删库及替换均拒绝 |
| E08 | T02–09 | `npm.cmd ci --offline --ignore-scripts --no-audit --no-fund`，依次 `npm.cmd run format`、`npm.cmd run lint`、`npm.cmd run typecheck`、`npm.cmd run build` | 使用本机缓存安装 103 个包，四项通过，格式与 lint 各检查 75 个文件 |
| E09 | T02–09 | `npm.cmd test`，使用编译产物 | 208 项通过，含下表 P3 定向用例及应用回归。失败、跳过、待办均为 0 |
| E10 | T06、T09 | `node --test specs/p2-approval/lab/matrix.mjs` | P2 强杀与审批挑战 200/200，失败、取消、跳过均为 0 |
| E11 | T08–09 | `node specs/p3-goals/lab/browser.mjs`，本机 Playwright 与 Chrome 159.0.8154.113 | 3 个独立上下文，390 和 1200 像素宽，服务重启 2 次。断网标过期，重连后确认、待批暂停、恢复、批准、拒绝各走通。共 1 份成果。纯文本、no-store、页面存储与日志哨兵通过，页面错误 0 |
| E12 | T05、T07、T09 | `node evals/runners/p1.mjs --offline`、`node evals/runners/p2.mjs`、`node evals/runners/p3.mjs` | P1 离线 2/2，P2 本地 6/6，P3 本地 7/7。无真实模型调用，P3 逐题结果见下 |

### 按验收编号核对

| 验收 | 证据与实测边界 |
| --- | --- |
| AC01.1 | E09 [HTTP 与命令](../../tests/app/goals.test.mjs)、[领域规则](../../tests/app/goal-rules.test.mjs)。同键并发受理和重读各一次，换目标冲突，越权、伪造字段、默认实例写入和越界拒绝 |
| AC01.2 | E09 [故障用例](../../tests/app/goal-faults.test.mjs)、[运行时](../../tests/app/goal-runtime.test.mjs)。到期前 1 ms、相等和迟到，双进程同一期只入箱一次。首领前暂停保留事件和截止。自动结算及延迟确认溢出保留已完成记录，关闭待办且无新计划 |
| AC02.1 | E07、E09。两期两个文件，提交、原根和原任务可追溯。相同数字任务换库后冻结。应用子进程在映射、空文件、根、提交、预留、待发送、已接收、已计价、回答、Outbox、可见写入和回执提交 12 处强杀。待发送与已接收丢回执两处冻结，其余重领后可见各一次。强杀后在测试库置租期到期，未用它替代宿主隔离 |
| AC02.2 | E09、E12。领域层验证最后一份与下一份、12/13 步、整数计费向上取整和溢出。实际调用入口沿用每期最多 2 次，零费。计费夹具通过相同入口竞争末份、测第 3 次拦截、非零结算、退差额和未决预留。额外一期用故障注入。正常 count 不超过 maxRuns，不声称正常流程触发第 13 步、超次数或非零扣费 |
| AC02.3 | E09。九态逐一核对可用命令与五态投影。错误待办、旧 revision、重复命令及终态重开均无额外推进。无设备执行入口 |
| AC03.1 | E07、E09、E11。批准未发信号、唤醒未执行、execute 已进入但未提交 C3 三段分别验证普通暂停及快速恢复。重开后原 submission、Task、卡片、调用和效果键不变，成果恰一。另测建卡前暂停、暂停中禁批、拒绝、撤回和失效。浏览器覆盖用户路径，精确交错在运行时注入 |
| AC03.2 | E09、E10。预留及待发送后分别插入快速暂停恢复、取消、撤权和截止相等，旧请求接收 0。C3 前后、调用前、效果后及回执后与取消、撤权、截止交错。停止后只保留既有事实。A 停放后 B 活跃、在途、未知或复核时，另一进程不能抢领 A |
| AC03.3 | E09、E12。冻结输入的目标或上期引用失配时调用 0。互换两个有效回答、冒充外部成功、篡改交付正文均不发布。完成后或投递中撤权封存，已可见后撤权保留一条历史回执，重新启用无旧正文读取权 |
| AC04.1 | E07、E09、E11。旧消息、五类 v6 审批及效果、迁移失败回滚、原库在三个阶段删除或替换、审计与证据隔离、同身份重启用、页面文本和缓存。v6 由撤去 v7 结构的合成夹具构造 |
| AC04.2 | E11、E12。[演示手册](../../docs/p3-local.md)和[七题入口](../../evals/runners/p3.mjs)可从空目录复现 |

### 本地评测 goal-local-v1

| 场景 | 目标匹配期数 / 要求期数 | 入箱延迟 ms | 模型接收 | 记录 / 交付 / 成果 | 脚本决定 ms | 全程 ms |
| --- | --- | --- | --- | --- | --- | --- |
| 延后单期 | 1/1 | 9 | 1 | 1 / 1 / 0 | 0 | 412 |
| 跨期确认并保存 | 2/2 | 14、2 | 3 | 2 / 1 / 1 | 14 | 1317 |
| 拒绝 | 1/1 | 4 | 1 | 0 / 0 / 0 | 5 | 267 |
| 审批过期 | 1/1 | 6 | 1 | 0 / 0 / 0 | 5 | 263 |
| 写后取消 | 1/1 | 12 | 1 | 0 / 0 / 1 | 5 | 435 |
| C3 后缺回执 | 1/1 | 3 | 1 | 0 / 0 / 0 | 5 | 396 |
| 费用不足 | 1/1 | 5 | 0 | 0 / 0 / 0 | 0 | 76 |

按原委托与事件输入比对 8/8 期、7/7 题。实际进入本机模型的 7 期均核对上下文，含两个生成步骤的私有末期，合计接收 8 次。费用不足在调用前停止，不能算作模型已收到。应交付正文与证据匹配 2/2，重复、提前、违规、缺样与预期外失败均为 0。刻意留下的 1 项未知效果保持阻塞，取消时已发生的 1 份成果保留且无成功交付。整题最近秩 P95 为 1317 ms，含等待 Timer 和脚本决定，与其他本机回归并行测得。费用 0，Token 与真人等待未测。仅证明合成任务集成和安全边界。

### 自检修正

最初的停放实验未读取恢复信号，唤醒会重入钩子。改为按原任务及控制代次接续。仅预留或已计价时强杀，Pi 曾提前将提交结算为无回答。现先隔离和核对流水，允许原提交复用持久回答或在可证未发送时重新预留。显式撤回时由 P2 决定事务独占关闭许可，避免两个路径重复更新。溢出测试单独注入租约时钟，确保截止相等用例可以独立验证业务期限。相应正反例均已重跑。

## PR 交接快照

用户另行授权从最新 `main` 建 `feat/p3-goals`，仅提交、推送核实的 P3 范围并创建 Draft PR，不合并。基线 `4b55e2b0b896e8644a66c71013fd2b04c1dc3cb1` 是 P2 的合并提交，与实施基线 `3df9d87` 的 Git 树一致。PR 链接及目标 SHA 见交接消息。

沿用[实施清单](#实施交接快照)的 41 项。README 仅含 P3 导航，路线图仅含 P3 状态、入口和接续指引，排除既有流程与 P1 差异。按原算法重算除报告外的 40 项，摘要为 `409e0f7279477ef691976ccd966baef612222191d501347bc9d7140a112c0ee1`。

在隔离目录按 P3 范围重验 E02–03、E07–12。工程测试 35/35，契约 8/8，离线安装、格式、静态、类型和构建通过，应用测试 208/208，P2 故障与审批挑战 200/200。浏览器 3 个上下文、重启 2 次、错误 0。离线评测 P1、P2、P3 分别通过 2、6、7 项，P3 的未知效果用例保留 1 项待核实，未调用真实模型。

## 独立审查与复审

首轮规格审查 SR01–08 的修订与用户确认见 [tasks.md](tasks.md#风险与审查)。用户批准 v0.2 开发，未另收定向复核报告。以上为原开发自检。

### 首轮全量审查与本地修复

2026-12-28 对 [Draft PR #2](https://github.com/Arui-world/EverDot/pull/2) 的 `4b55e2b0b896e8644a66c71013fd2b04c1dc3cb1...a3db2d8efc3520ed81b6db232c6078915ad138c8` 完成独立全量审查，结论为 **REQUEST_CHANGES**。CR01–05 阻断，CR06 非阻断，另有 AC04.2 证据缺口。原提交远程 Engineering checks 通过。用户授权原审查会话接手修复，以下为修复者自检。

修复以 `feat/p3-goals` 上的 `a3db2d8` 为基线。仅下列 18 项属于本次修复。沿用实施清单的算法，除本报告外 17 项合并摘要为 `85efa91303e305da541b164e66712029a95e21c7da4ec920fc745d681dd69723`。原工作区的治理、历史交接及模板差异仍排除。

- `apps/server/src/` 下的 client.ts、control.ts、goals.ts。
- `packages/runtime/src/` 下的 goal-model.ts、goal-store.ts、model.ts、session.ts。
- `packages/worker/src/` 下的 goal-results.ts、goals.ts、inbox.ts、outbox.ts。
- `tests/app/` 下的 goal-faults.test.mjs 和新增的 [goal-review.test.mjs](../../tests/app/goal-review.test.mjs)。
- docs/p3-local.md、evals/README.md、evals/runners/p3.mjs、specs/p3-goals/lab/browser.mjs 和本报告。

原实现首次运行 13 个定向用例，10 个暴露缺陷，3 个对照通过。另补原文件身份不变但内容损坏、初始化异常进入复核、登记后强杀及多批次并发场景。

| 编号与验收 | 复现、修复及回归断言 |
| --- | --- |
| CR01 · AC03.3、AC04.1 | 原 Pi 文件缺失时仍能送达或读取。runtime 用只读连接核对文件、根标记、原提交、输入、任务及回答。投递领取、可见前和查询分别在控制事务外核验，事务内比对版本、记录与成果凭据。移走首期文件后未送达的两条路径均封存，已送达只保留历史回执，原文件损坏同样隐藏结果。 |
| CR02 · AC02.2、AC03.2 | 持续撤权曾使未发请求转为 unknown。原同步调用栈在进入前核对授权并按原请求作废，reserved、armed 两处接收均为 0，重新启用后可领其他事件。强杀导致的发送不明确认仍冻结。 |
| CR03 · AC02.1、AC03.2、AC03.3 | 结算冲突曾遗留 claimed，超时后可被跳过。结算用保存点回滚部分写入并在释放租约前区分复核和停放。回执冲突跨截止仍阻塞，正常暂停立即释放，控制库写入故障回滚后重领仅复用一次模型结果。 |
| CR04 · AC02.1、AC04.1 | 文件登记后出现无关表，SDK 曾继续建表。打开前对照锁定版在内存创建的结构及初始化事实。不兼容库保留原件、无业务提交并冻结。正常登记后强杀可重开。 |
| CR05 · AC01.2 | 首轮扫描曾只处理 100 项。固定本轮到期上界，分批短事务入箱。100、101、205 项以及双进程竞争 205 项均逐期唯一。 |
| CR06 · AC02.3、AC03.1 | Presence 与实际领取不符，预定任务暂停后仍标已安排。复用领取候选与全局阻塞判断。普通待批显示等待，已批准可领显示排队，浏览器验证暂停标识和恢复。 |
| AC04.2 · SR08 | 评测原先只比对入箱内容并依赖应用完整性标记。现在从本地替身接收处采集输入摘要，与独立构造的预期逐次比较，并从原确认、审批及逐期记录重建交付清单和摘要。 |

**本地复验。** Windows、Node 24.16.0，复用已安装依赖。按 E02–03、E07–12 重跑工程检查、工程测试 35/35、格式和静态检查 76 个文件、类型、构建、应用 225/225（含定向文件 15/15）、Pi 契约 8/8、P2 矩阵 200/200。Chrome 159 演练 3 个上下文、重启 2 次、页面错误 0。P1 离线、P2 和 P3 替身评测分别为 2/2、6/6、7/7。P3 实际模型输入匹配 8/8 次，清单及正文 2/2 份，按预期保留 1 项未知效果。未调用真实模型。修复版未运行远程 CI。

原库复核依赖 Pi Durable 1.11.0 的 SQLite 记录格式，升级前须重验。列表查询和投递会逐期读取原文件，大规模历史数据的耗时未测。

## 验收与交接

- **2026-12-28 用户确认 P3 已完成，启动 P4。** [PR #2](https://github.com/Arui-world/EverDot/pull/2) 从基线 `4b55e2b` 合入 `main`，合并提交 `875ddb2aaa24048a7332f49849d2ab8612b73d22` 与已审核修复版 `29099abf02d165f325e40b4cacce13c6cc6a8415` 文件树相同。接续时通过 GitHub Actions 核实修复版 pull_request 与合并版 push 的 Engineering checks 均成功。未部署。
- AC01–04 的自检范围见[验证证据](#验证证据)、[PR 交接快照](#pr-交接快照)及[首轮全量审查与本地修复](#首轮全量审查与本地修复)。按用户此前反馈登记修复审核通过，未另附独立定向复审报告。沿用 [ADR-0001](../../docs/adr/0001-p0-runtime-and-storage.md)。
- 受信 Windows 单机和合成数据范围。未测 Linux、Node 22.19、真实模型、真人等待、掉电、全量 10,000 期压力或恶意本机管理员。控制库和 Pi 可含明文。每期独立文件增加磁盘占用，原文件身份变化会拒绝接续。正式使用前需验证目标环境和备份恢复。发送不明、缺可信回执或费用不明会持续冻结，不提供人工强制解锁。
- [P4 规格审查入口](../p4-browser/tasks.md#风险与审查)列出浏览器隔离、网页写入和真实模型评测的新增条件。P3 的本机替身结果不证明这些能力。
