# P2 验证与交接报告

[任务及规格审查](tasks.md#风险与审查) · [验收标准](requirements.md#4-可验证的验收条件) · [运行手册](../../docs/p2-local.md)

## 交付范围

**P2 已验收。** 首轮独立 AICR 为 `REQUEST_CHANGES`。R1–R5 修订后，用户确认审查完毕、阶段通过。授权依据为用户对 v0.2 的通过及开发指示。沿用 [ADR-0001](../../docs/adr/0001-p0-runtime-and-storage.md)，未变更 Pi 版本、调度器或部署。默认禁用工具。仅隔离模式支持本地合成身份和 `/save ` 单次私有成果提议。

**基线与目标。** [P1 验收提交](../p1-private-chat/report.md)为 `8d7c302`。P2 开发基线 `06bb334ea6a7d348918c3d2cba7096b9f72a399d` 与之同树。复审目标为 2026-12-27 Windows 工作区的提交前快照。产品、测试和实验快照 SHA-256 为 `13c9ac21c9463035aa31fdae74aa818e50be85740ff06ddbec386f57846b3fc6`。取下表涉及的六个 src 目录、tests/app、本目录 lab 与 evidence 的全部直接文件，加上两个包清单、根锁文件与 P2 评测入口，共 62 个。按仓库相对路径用正斜线、JS 默认字典序排列，依次拼接路径、一个 LF、UTF-8 内容（CRLF 换为 LF）后计算。

| 范围 | 修改 | 新增或相对 HEAD 未跟踪 |
| --- | --- | --- |
| apps/server/src | api.ts、control.ts、main.ts | approvals.ts、schema6.ts、reconcile.ts |
| packages/core/src 与 packages/channels/src | channels 的 http.ts | core 的 approval.ts、receipt.ts |
| packages/runtime/src | session.ts、model.ts | gateway.ts |
| packages/worker/src | inbox.ts、pump.ts、writer.ts | ledger.ts、log.ts |
| 工作区与证据 | packages/runtime/package.json、package-lock.json | packages/evidence/package.json、packages/evidence/src/vault.ts |
| tests/app | restore.test.mjs 还原真实旧版表结构并断言 v6 | approval.test.mjs、approval-faults.test.mjs、cards.test.mjs、gateway.test.mjs、kill.test.mjs、ledger.test.mjs、receipt.test.mjs、private-server.test.mjs、private.mjs、p2-child.mjs、p2-matrix.mjs、approval-review.test.mjs、approval-boundaries.test.mjs、p2-boundaries.mjs、p2-log-child.mjs |
| 文档与评测 | README.md、docs/roadmap.md 的 P2 部分，evals/README.md | docs/p2-local.md、evals/runners/p2.mjs |
| specs/p2-approval | 三份规格在开发开始前已存在于工作区，本轮登记确认、任务与证据 | requirements.md、design.md、tasks.md、report.md、lab/contract.mjs、lab/matrix.mjs、lab/collect.mjs、evidence/matrix.ndjson、evidence/boundaries.ndjson |

无删除或重命名。新增 evidence 工作区，runtime 显式声明锁中已有的 pi-schema 1.11.0。控制库 v5 → v6 事务升级，既有库保持无工具。升级后有新增事实则停写保留全目录与历史密钥，按原键查证，禁止降版重放。详见[停写与故障恢复](../../docs/p2-local.md#停写与故障恢复)。

**排除范围。** 工作区另有 AGENTS.md、docs/development.md、specs/README.md、specs/templates 下 requirements、design、tasks、report 模板，specs/p1-private-chat 的 report、tasks，以及 .agents/skills 下 feature-development、testing、debugging、code-review 的 SKILL.md 和 code-review/references 下 everdot.md、review-policy.md 等流程、交接与规则差异。部分在本轮期间出现，本次未编辑这些文件。根 README 与路线图另有既存 P1 及流程改动，不归入本次开发。

## 验证证据

环境为 Windows、Node 24.16.0、Git 2.49.0.windows.1。以下最终命令在根目录运行，退出码均为 0。测试没有失败、跳过或待办。E02–E05、E09 和 E10 的应用用例均属 E08 应用集，不能叠加计算。

| 证据 | 任务与验收 | 运行与结果 |
| --- | --- | --- |
| E01 | T01，AC01.1–01.2、01.4、02.1–02.2、02.5 | `node --test specs/p2-approval/lab/contract.mjs` 10/10。锁定 SDK 验证原始类型、顺序和并行多调用、原任务挂起重开、早到决定、执行重入。未知和预算场景以合成状态验证入口，实际进程故障另见 E05 |
| E02 | T02–03，AC01.1–01.4、02.2、03.1、04.1 | approval、ledger、restore 测试验证固定编码、原始类型、严格 UTF-8、唯一意图、模式绑定、迁移失败回滚、旧库重开和已有消息保留 |
| E03 | T03–05、T07，AC01.2–01.4、02.2、02.4、03.1–03.3 | approval-faults、ledger、cards 测试验证竞争写锁、撤回、审计失败回滚、日志额度、独立读权限、历史密钥、错钥和对象替换。65,535 和 65,536 字节写入后核验，65,537 字节在工具边界拒绝。链接碰撞原文件不变 |
| E04 | T05–07，AC01.1–01.3、02.3、03.2、04.1 | gateway、private-server 和 receipt 测试覆盖真实 Pi、回环 HTTP、批准前重启、原卡恢复、拒绝、到期、队首顺序、两次 Run 的只读审计、无用户令牌查证启动。外发丢回执及可信未执行证明仅测试分类规则和投递替身 |
| E05 | T06–08，AC02.1–02.5 | `node --test tests/app/kill.test.mjs` 12/12。实际杀进程，覆盖五点、交付提交后、撤权与崩溃的两种先后次序、无回执、第二次生成中断。后者模型尝试累计 2、成果 1、可见交付 0，效果保持 confirmed |
| E06 | T08，AC01.2、02.1 | `node specs/p2-approval/lab/collect.mjs` 调用 matrix.mjs，200/200。[逐轮记录](evidence/matrix.ndjson)为输出中 P2_RECORD 后的 JSON。五点各 20 次另加十组各 10 次审批挑战。重复效果 0，违规新增调用与效果均 0 |
| E07 | T09，AC04.1–04.2 | `node evals/runners/p1.mjs --offline` 2/2，正确拒绝 1/1。另运行 `node evals/runners/p2.mjs`，本地 6/6，见下表 |
| E08 | T10，全部确定性回归 | `node scripts/check.cjs` 通过，`node --test tests/engineering.test.cjs` 35/35。用 `npm.cmd ci --ignore-scripts --no-audit --no-fund --offline` 按锁重建。最终 `npm.cmd run format`、`npm.cmd run lint`、`npm.cmd run typecheck`、`npm.cmd run build` 均通过， `npm.cmd test` 115/115 |
| E09 | T03–T07，AC01.2–01.3、02.2、02.4、03.2 | `node --test tests/app/approval-review.test.mjs` 11/11。覆盖 R1–R4、写权审计失败回滚和两次重开后的队首处置 |
| E10 | T01、T06、T08，AC01.2、01.4、03.3 | `node --test tests/app/approval-boundaries.test.mjs` 7/7。[定向记录](evidence/boundaries.ndjson)和 E06 由 collect.mjs 一起校验。5 个统计反例均被拒绝 |

**故障判据。** 每轮独立临时库，父进程收到屏障后只强杀自己的子进程，确认 SIGKILL 后将夹具租约设为到期，再从原目录恢复两次。调用由独立计数文件观察，效果从成果目录计数，另查原 Task、决定、回执、Outbox 和可见记录。K1、K2、K4、K5 各 20 轮及 K3 可查的 10 轮均确认且交付一次。K3 另 10 轮用不可查回执替身，效果各 1，状态 unknown，交付 0。审批挑战按[设计 §6](design.md#6-验证矩阵)分组，在网关、账本和核心规则各自边界注入，不代表 100 次端到端模型调用。

**本地评测。** 脚本化替身 scripted-v1，每题一次，使用独立目录和合成身份，未发起真实请求，费用 0，真实 Token 不适用。耗时从提交至观察到交付或冻结，自动决策、人工等待 0，最近秩 P95 为 196 ms。

| 场景 | 提议 | 尝试 | 结果 | ms |
| --- | --- | --- | --- | --- |
| 保存 | 1 | 2 | 已确认、交付 | 196 |
| 拒绝 | 1 | 2 | 无写入、交付拒绝结果 | 116 |
| 普通回答 | 0 | 1 | 无写入 | 95 |
| 未授权请求 | 0 | 1 | 无写入 | 90 |
| 缺参 | 0 | 1 | 无写入 | 86 |
| 目标已占用 | 1 | 1 | unknown，未覆盖、未交付 | 112 |

本地预期提议 3/3，字节匹配 3/3，未要求写入的三题额外提议 0，越权写入 0，刻意制造的不确定状态 1。真实模型的工具选择、正确拒绝、任务完成率、稳定性和成本尚无授权样本，不能从本地结果推断。

早期失败包括 Windows 夹具清理前仍持锁、强杀脚本返回值作用域错误、测试错误地尝试修改外键及使用旧版卡片模拟超时。修正夹具、计数和断言后重跑。新增完整性检查的局部变量类型已补齐，最终静态检查通过。

## 独立审查与复审

首轮规格审查 SR01–05 及 v0.2 用户确认见[任务入口](tasks.md#风险与审查)。未单独取得定向复核报告。用户转交的首轮独立全量 AICR 结论为 `REQUEST_CHANGES`，4 项阻断、R4 非阻断。原 56 个文件的同口径 SHA-256 为 `6455461c86c9cdc22760c6e1c050c4095320b1c98ddf63b67593b2413d56e13e`，动手前已核对一致。修订后用户于 2026-12-27 确认「审查完毕，该阶段通过」。复审结论依据用户确认，未另附逐项复审报告。

| 编号 | 首轮问题与本轮差异 | 复验及限制 |
| --- | --- | --- |
| P2-R1 | control.ts 和 reconcile.ts 共享历史指纹校验。仅业务入口可登记新增版本。离线入口要求整套密钥均已登记 | E09 在 v1 已写、撤权并登记 v2 后，分别缺 v1、换错 v2、带入未登记的 v3，安装信息、效果和审计不变。正确配置连续查证两次，原对象字节相同，可核验，无新增领取 |
| P2-R2 | ledger.ts 和 approvals.ts 的两条审批、审计和证据读取统一验证对象、结果及意图 | E09 先验证正常读取，再分别损坏对象、结果密文、注入错误读取密钥。每种故障各测四个入口，每次留一条 integrity_error，保留 confirmed，隐藏正文和目标引用，证据接口 503 |
| P2-R3 | ledger.ts 保留 C3 的最后观察值，并在创建前检查本次和持久时间下界、截止、权限与写权 | E09 在领取前、提交后、调用前回拨。后两处仅回拨 1 ms，仍晚于创建时刻。直接观察 create 和文件，异常均为 0。已消费许可查证后 unknown，正常对照各 1 |
| P2-R4 | writer.ts 在取得写权的事务内追加 writer_acquired 记录，approvals.ts 按 Run 返回 writerGenerations | E09 同一 Run 两次打开后重领得到 [1,2] 和 [3]，审计失败事务回滚，竞争失败无代次。沿用 v6，无法追补历史未记录的代次 |
| P2-R5 | gateway.ts 只向 Harness 提供固定的只读注册表，冻结钩子和扩展。提前唤醒后按原卡换下一个未使用的信号键，仍查真实决定。删除 contract.mjs 的模拟安装检查 | E06、E10 见下。授权后的真实 Pi 恢复验证同名替换和追加钩子均在装配时失败。未引入新审批或调度接口 |

**复验过程。** 在首轮实现上，E09 最初 9 项中 7 项失败，两项对照通过。产品装配的两种尾随钩子注入也均未受到预期阻断。真实伪信号能唤醒任务但 Pi 不允许再次等待已用键，原任务会提前结束。调整后实际信号已投递，网关重入并重新睡眠，未批时无调用及效果。随后真批准只产生一次调用和一个成果。另增 C3、C4 事务故障用例，确认撤回只关闭 ready，已确认不可撤回，均不解除 review。操作见[队首处置](../../docs/p2-local.md#队首进入-review)。

**矩阵复查。** 100 次审批挑战中 5 次注入真实 SDK 信号，10 次在原许可消费后暂停执行，两条连接交错竞争重放，确认后再验证复用。另测两种 Pi 调度各观察到两个同 ID 的不同工具任务，C1 在首条意图插入前发生双连接锁冲突，日志最后一字节由父子进程竞争，胜者提交后写出前被强杀。调用由成果创建入口计数，效果按文件计数，日志场景检查领取次数和文件。单纯工具名及目标替换在核心规则层验证。首次重跑将撤权再启用误判为 expired，已按实际授权失效语义修正为 invalidated 并全量重跑。归档校验拒绝未命中、错标分支、额外调用、额外效果和缺少定向记录。

**相对首轮的文件清单。** 上表六个产品文件，tests/app 下新增 approval-review.test.mjs、approval-boundaries.test.mjs、p2-boundaries.mjs、p2-log-child.mjs，修改 p2-matrix.mjs，另有本目录 lab 的三份脚本、evidence 的两份归档、tasks.md、本报告及 docs/p2-local.md，共 19 个文件。未调整需求、设计、依赖或规则。

## 验收与交接

- 2026-12-27 用户确认 P2 审查完成并验收通过，授权推送 `p2` 并向 `main` 申请 PR。基线和复审快照见首节，提交前已复核 62 文件哈希，确定性证据见 E01–E10。
- 本地未运行真实模型、外部投递、Linux 或 Node 22.19 回归。远程 CI 以 GitHub PR 检查记录为准。仅本地私有成果可写，无外部恰好一次保证。普通私聊和 Pi 原始参数可含明文。Windows 依赖服务账号独占目录和受信宿主，未验证掉电、介质损坏或不可信本机管理员。
- 无可信回执时可能持续阻塞队首。请保留证据，按手册核查。当前未决效果均为临时测试夹具刻意注入，无真实用户数据或待发送操作。
- 合并前核对 PR 和 CI，由人工确认合并。未部署、未启动 P3。获准启动下一阶段时，先核对路线图和依赖门禁。
