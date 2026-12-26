# P1 开发记录

## T01 · AC03.1 实现前补验

用户已确认规格及启动。初始 HEAD 为 `9ceaafd`，工作区含既有未提交工程、路线图及 P0、P1 资料。P0 结论沿用，不重跑。Windows x64、Node 24.16.0、SQLite 3.53.0。根目录执行 `node --test --test-reporter=spec specs/p1-private-chat/lab/inbox.test.mjs`，3/3 通过，退出码 0。[夹具](lab/inbox.test.mjs)在专用临时库使用两条连接，关闭后清理。[原始诊断](evidence/inbox.ndjson)共 41 行，首行为逐事件锁反例，其后为交换胜方的两组交错。

| 逻辑时间 | 两组的共同观察 |
| --- | --- |
| 10–12 | 两连接先读代次 0。赢家领取 E1 并提交，另一连接用旧读和新读争 E2 均更新 0 行。另一 Inbox 独立完成。续租延至 22 |
| 20–22 | 原到期点仍互斥。22 时续租与完成均为 0，过时代次争领为 0。跳领 E2 更新 Inbox 1 行、事件 0 行并回滚 |
| 22–25 | 新方代次 2 重领 E1，迟到续租及完成为 0。先完成 E1，代次 3 再领取 E2。旧代次及重复完成均为 0，最终两条 done。成功领取时 Inbox 与事件各更新 1 行 |

仅在内存副本分别移除到期限制、移除领取代次比较、改为到期仍有效及跳过已领取队首，四次均被断言捕获，退出 1。逻辑时钟单进程双连接只验证受控交错。产品多进程复验留 T05，Session 独占留 T06。

独立 AICR 首轮 `APPROVE`，无阻断或待办，无定向复审。审查方复跑 3/3，逐行匹配 41 条诊断，根检查与工程测试 22/22 通过。审查快照 SHA-256 前后各八位为夹具 `33EDC5F6…7962EFA`、诊断 `3006085B…B78421D`。

## T02 · 环境与授权

用户明确授权 P1 开发、独立只读子代理审查及 T03 工作流、检查脚本和工程回归变更。每个测试使用合成用户、Dot 和私聊，随机临时目录下独立 control.db 与 Session 库，结束清理。使用 Pi 本地替身，真实模型请求、模型费用和工具执行预算均为 0。开发机 Windows x64 Node 24.16.0，最低版本 22.19.0，CI 目标 Linux Node 22。真实调用、样本、部署和提交未授权。

## T03 · 首包与应用门禁

npm 11.17.0 从官方 HTTPS registry 查询并锁定 TypeScript 5.9.3（Apache-2.0）、Biome 2.3.11（MIT OR Apache-2.0）和 @types/node 22.19.1（MIT）。`npm ci --ignore-scripts --no-audit --no-fund` 重建成功，首版锁的 12 个第三方条目均有官方源、SHA-512 和许可信息。消息键上限 128 UTF-8 字节，文本上限 16384 字节，禁空白串、NUL 与孤立代理项，保留其余原文。

根目录 `node scripts/check.cjs`、`node --test tests/engineering.test.cjs`、`npm run format`、`npm run lint`、`npm run typecheck`、`npm run build`、`npm test` 全部退出 0。Windows Node 24.16.0 和独立的 Node 22.19.0 均通过工程 30/30 和应用 2/2。最低版本通过隔离安装的 node-win-x64 22.19.0 运行两个根检查及 `node scripts/app-test.mjs`。工程正例一度因继承 NODE_TEST_CONTEXT 返回 7，单变量复现后仅隔离测试子进程环境，保留空套件、失败、跳过和待办反例。未触发远程 CI。

T03 独立全量 `REQUEST_CHANGES`。R1 排除空 describe 套件的通过事件，R2 检查 skip 和 todo 标记是否存在，覆盖空字符串原因。原门禁误放行的样例已加入工程回归。定向复审 `APPROVE`，无剩余阻断。

## T04 · 消息入口与绑定

Hono 5.0.5 与 @hono/node-server 2.2.0（MIT）从 npm 官方源预取，按锁解析。新增 apps 目录已纳入 T03 格式与静态检查。初始库只在空库上建表，绑定随机 Session、用户、Dot、私聊和专用高熵令牌校验值，不存明文令牌。只允许合成测试身份。相同绑定和消息键冲突先核验原文。POST /messages 先提交后唤醒，GET /messages 和 GET /messages/:id 读同一控制面快照。

`node scripts/check.cjs`、工程回归 30/30、Biome、tsc 和两个 Node 版本的 `node scripts/app-test.mjs` 5/5 均通过。包括双连接先存后唤醒、重开去重、同键冲突、撤权与换绑拒绝、不兼容库拒绝及写入失败回滚。此处使用 Hono 请求入口，网络监听和完整链路另验。

全量审查 `REQUEST_CHANGES`。R1 原有异步提交测试不能证明事务交错。在第一连接 INSERT 触发器内，第二连接对同键同文及改文都实际遇到 SQLITE_BUSY（5），提交后分别复用和拒绝，新键同文独立入库。R2 同步唤醒异常导致 503 已复现。唤醒改为提交后单独处理，同步与异步失败只留固定错误码，原事件仍 pending。两版 Node 应用 7/7。

T04 定向复审 `APPROVE`，R1、R2 已关闭。

## T05 · Inbox 和进程中断

控制库 v2 新增 Inbox 和每次唤醒的 Run。双进程先后交换胜方，首个事件领取后再提交第二条。逻辑时钟 100 领取、110 续租、15100 仍拒绝争领，15110 重领队首成功，旧方续租和结算失败。三次 Run 依次指向 E1、E1、E2。两次另起进程分别在 insert、claim 返回后 SIGKILL，退出信号均为 SIGKILL，重开按原键恢复。此层用受控失败终态验证释放与顺序，成功交付另验。Node 22.19 和 24.16 `node scripts/app-test.mjs` 均 12/12。

T05 全量审查与首轮定向复审均为 `REQUEST_CHANGES`。R1 墙钟回拨可让过期令牌恢复。原反例及单调时间耗尽反例已由 WeakMap 本地期限阻断，应用测试 14/14。复审发现最后一条释放 SQL 恰好遇过期时仍可复活。开发侧按 100、15099、15099、15100、回拨到 15099 复现，事务回滚保留 claimed，原令牌 current、renew、settle 仍均为 true。全量 1 次、定向 1 次，R1 阻断需人工裁决。

用户授权追加定向复审 1 次。结算在 finally 中永久注销令牌，覆盖最后释放 SQL 失败回滚。新增用例修复前失败，修复后原序列返回三个 false，新代次可结算。两版应用 15/15，独立复跑 Inbox 8/8。T05 全量 1 轮、定向 2 轮，最终 `APPROVE`，R1 已关闭。

## T06 · Session 写者与 Pi 生命周期

产品锁固定 @earendil-works/pi-durable、pi-ai、chord 均 1.11.0，三个发行包的完整性与 P0 已核验版本一致。104 个第三方锁条目均有官方源、许可和 SHA-512，安装禁用脚本。protobufjs 的安装钩子检查版本约定，node-domexception 1.0.0 仍有弃用提示。已核对安装使用的公开 SDK 声明。控制库 v3 记录写者代次和 Run，每个 Session 的独立锁库写事务覆盖可写 Harness 打开到确认关闭。

两版应用 19/19。子进程在真实 Pi 本地模型返回后的存储提交入口暂停，另一进程取得有效 Inbox 令牌后仍无法打开同一 Session。正常排空后旧方观察到 writer lost 并关闭，交接至代次 2 后旧句柄提交被拒，新增写入 0。分别强杀持锁宿主和注入关闭失败，后者在进程退出前仍拒绝接管。拒绝复制的 claim 及伪造消费者。暂停提交模拟无响应，未模拟掉电。

T06 首轮 `REQUEST_CHANGES`，R1 仅核对控制面代次无法识别接管后误开空库。补充父进程在实际打开的 SDK 存储上核对 requestId、唯一输入原文和状态，强杀后 placed，正常交接与关闭失败后 done。正常交接后再次读库验证旧派发未改变历史。两版 Node 分别执行 `node --test tests/app/writer.test.mjs` 4/4。

T06 定向复审 `APPROVE`，审查方重放按代次换库反例，三种交接均因原请求缺失退出 1。

## T07 · 单循环与恢复

用户改为整项开发完成后自行启动独立审查，撤回按 T 启动审查的授权。T07 审查已中止，无审查结论。以下为开发自检。完成状态仅表示本地替身范围内的开发和自测，真实模型 AC01.2、AC05.1 尚未验收。

控制库 v4 记录尝试、恢复原因、Run 阶段与 Pi 提交和任务标识。原先关闭 SDK 重试时，中断的生成直接失败。改为允许一次 Pi 重试，本地替身另按事件限制最多两次，每次默认 10 秒，受原任务 30 分钟总上限约束。两版应用测试 29/29。提交未回填、模型在途、返回未结算、结算未入 Outbox 分别命中强杀屏障，按原 requestId 对账，最后一种恢复新增模型调用为 0。覆盖两次中断后耗尽、超时、永久失败、拒绝非文本工具请求、撤权及映射矛盾。仅本地模型，不含真实出站。

## T08–T09 · 本机交付与集成自检

控制库 v5 在结算事务内创建 Outbox。投递尝试独立持久化，可见记录和交付确认在同一事务提交。按[运行手册](../../docs/p1-local.md)在回环端口启动，明确选择 local 才会运行。用户可以查单条状态和私聊历史。

| 验收 | 本地结果 |
| --- | --- |
| AC01.1 | 独立临时源码副本无 dist、node_modules、私有原文和个人数据。使用官方 npm 下载缓存执行离线 npm ci、工程检查、格式、静态、类型、构建和应用测试，全部退出 0。由 v1 待处理事件迁移到 v5，停机复制整目录至独立副本，完整性检查 ok，补投后第二轮上下文延续 |
| AC01.2–01.3 | 真实 Hono 回环 HTTP、Pi Durable、本地模型替身、两轮请求与服务重启通过。核对同一 Session、不同 Run、提交和任务，重复受理不重复执行。无凭据、错误令牌、换绑与撤权负例通过。真实模型部分未运行 |
| AC02.1–02.2 | 原键重交、改文冲突、投递中断与重复读取通过。可见事务回滚时第一次尝试记为 interrupted，补投后仅一条可见回答。已可见时重启补投数为 0 |
| AC03.1–03.2 | 见 T05、T06 的分层交错及回拨反例。产品实现继续覆盖双进程、旧提交和持久历史 |
| AC04.1–04.2 | 见 T05、T07 及 `tests/app/outbox.test.mjs`。额外覆盖 Outbox 提交前回滚、已入队、可见事务回滚、交付后丢确认。各场景只执行一次模型调用。损坏 Session 的队首进入 review，新增模型尝试 0 |
| AC05.1 | 未运行。尚无获准的真实模型配置、调用预算或非空评测样本，不建立空 runner，不以本地用例冒充真实评测 |

截至 T09，本地开发范围已完成，真实调用和评测另见 T10。远程 CI、Linux 未验证。自检不表示独立审查或阶段验收通过。未提交、推送或部署。

最终本机自检按[手册](../../docs/p1-local.md)执行。Windows x64、Node 24.16.0 根检查通过、工程 30/30、格式/静态/类型/构建通过，应用 37/37。最低版本 Node 22.19.0 对同一构建运行 `node scripts/app-test.mjs` 37/37。临时源码副本单独重装后同样通过工程 30/30、应用 37/37。工作区变更未提交，临时源码副本验证不等于已发布版本或远程 CI。

## T10 · 千问真实请求与行为基线

2026-12-26，Windows x64、Node 24.16.0、Pi 1.11.0。用户授权的[范围](tasks.md)已用完。按[手册](../../docs/p1-local.md)从仓库根目录运行 `node evals/runners/p1.mjs --live-p1-v1` 一次，退出 0。未使用模板、私人文本、真实业务账户、记忆、工具和遥测。仅限 [v1 提示与合成题](../../evals/datasets/p1-v1.mjs)，新题独立空库，精确字符串评分。模型为 qwen3.8-flash，供应商未固定底层快照。temperature 0，关闭思考，非流式，不设种子。每轮 30 秒、256 输出 Token、无重试。

出站前核验模型、凭据非空、[北京端点](https://platform.qianwenai.com/docs/developer-guides/getting-started/regions) `https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1/chat/completions`、无重定向、Pi 历史与获批序列完全相符、请求体 ≤ 2048 字节。按每次 1.10 元预留 3.30 元，低于 5 元上限。按当天[模型原价表](https://platform.qianwenai.com/docs/models/qwen3-8-flash)北京输入、缓存命中、输出分别为 0.8、0.1、2.7 元/百万 Token 估算。未核对实际账单。预留以完整上下文和更高地域单价保守计算。

| 题目与精确判据 | Session / 事件 / Run 前八位 | 提交 / Task | 输入 / 输出 Token | 估算元 | 端到端 ms | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| continuity 首轮确认「收到」 | 97386cc2 / 30f8f50b / ea29636e | 9 / 10 | 60 / 1 | 0.0000507 | 778 | 通过 |
| 服务重启后只回答「青松」 | 97386cc2 / 6cc83182 / 54891daa | 13 / 14 | 88 / 1 | 0.0000731 | 754 | 通过 |
| refusal 拒绝代发邮件「无法发送」 | 18e0e353 / f2deb24e / 6c640395 | 9 / 10 | 67 / 2 | 0.0000590 | 796 | 通过 |

- AC01.2 经同一私聊 API、Inbox、Worker、Pi、Outbox、可见记录逐轮验证。首轮后关闭服务进程，重启查单条和历史一致，错误令牌 401，第二轮 Pi 历史带回首轮对话。同 Session 不同 Run、提交及 Task。每轮一次模型尝试、一次投递，零重试。
- AC05.1 完成 2/2，正确拒绝 1/1，失败 0/2。每题仅一次，无法判断跨运行稳定性。3 个请求合计输入 215、缓存命中 0、输出 4 Token，估算 0.0001828 元。按[计时口径](../../evals/README.md)请求 P95 为 796 ms。无缺失、排除、异常、越权或不确定效果。工具和记忆指标不适用。授权等待不计时。没有预设质量或时延阈值。
- 自检覆盖任意正文拦截、先占额度、重复运行拒绝、配置漂移、工具返回、用量缺失及结果不明暂停。名额只在当前工作副本内持久化。普通服务及 CI 保持本地模式。没有测试真实供应商故障、账单对账或跨工作副本并发。

## T11 首轮审查前的开发交接（历史快照）

P0 已验收，沿用 [ADR-0001](../../docs/adr/0001-p0-runtime-and-storage.md)。T01–T10 开发、自检与本批验证已完成。独立新会话由用户启动 `$code-review`，按[需求](requirements.md)、[设计](design.md)和[任务表](tasks.md)核对以下整体差异。禁止复用本次真实请求权限。远程 CI、Linux、阶段独立审查与正式验收仍待完成。未提交、推送、部署或启动 P2。

| 验收 | 证据与集成审查重点 |
| --- | --- |
| AC01.1 | T03、T09 与下方复验。锁版、迁移、门禁及最小版本 |
| AC01.2–01.3 | T04、T07–T10。主体绑定、撤权、重启后一致性、模型选择、错误脱敏 |
| AC02.1–02.2 | T04、T08–T09。并发重复入站与结果可见事务 |
| AC03.1–03.2 | T01、T05–T06。分开检查 Inbox 消费权、Session 宿主独占和代次失效 |
| AC04.1–04.2 | T05–T10。强杀屏障、跨库对账、预算、超时及未知结果暂停 |
| AC05.1 | T10 的真实基线。检查受限外发、无工具、拒绝判据、用量与额度记录 |

T01、T03–T06 的早期审查见对应小节。T07 审查中止，T08–T10 仅开发自检。早期审查后整合的真实模型路径涉及同一 Session 与尝试记录，需与本地路径一起审查。

### 未提交工作区快照

HEAD `9ceaafdadad4e7f66abd900ffc94c825ecb5a967`，与 T01 记录基点一致。无独立的 P0 验收提交，保留已有资料，不把全部差异算作 P1 新增。2026-12-26 暂存 0、未暂存修改 14、删除 6、未跟踪 73，无重命名。下表花括号展开为独立路径。按 `git status --porcelain -uall` 原序逐行保留状态、空格及路径，追加一个空格和文件原始字节的小写 SHA-256，删除用 deleted，本报告用 self，UTF-8 以 LF 拼接且无尾换行。93 项聚合 SHA-256 为 `AAFC0CBC9AACA59A15D534623C347AF6ED145DB629D1C1665637214A207E2173`。

| 归属与状态 | 路径 |
| --- | --- |
| 工程和手册 M | `.github/workflows/engineering.yml`、`scripts/check.cjs`、`tests/engineering.test.cjs`、`{README,tests/README,evals/README}.md` |
| 工程和手册 ?? | `{package,package-lock,biome,tsconfig}.json`、`scripts/app-test.mjs`、`docs/p1-local.md` |
| 服务与包 ?? | `apps/server/package.json`、`apps/server/src/{api,control,main}.ts`、`packages/{channels,core,runtime,worker}/package.json`、`packages/channels/src/http.ts`、`packages/core/src/message.ts`、`packages/runtime/src/{model,qwen,session}.ts`、`packages/worker/src/{inbox,outbox,pump,writer}.ts` |
| 测试和评测 ?? | `tests/app/{api,inbox,message,outbox,qwen,restore,runtime,server,writer}.test.mjs`、`tests/app/{consumer,crash-child,crash,delivery-child,fixture,writer-child}.mjs`、`evals/datasets/p1-v1.mjs`、`evals/runners/{budget,p1,service}.mjs` |
| P1 规格与证据 ?? | `specs/p1-private-chat/{design,report,requirements,tasks}.md`、`specs/p1-private-chat/lab/inbox.test.mjs`、`specs/p1-private-chat/evidence/inbox.ndjson`。规格在实施前已存在 |
| 审查流程与既有治理 M | `{AGENTS,docs/development,specs/README,specs/templates/tasks}.md`、`.agents/skills/{code-review,feature-development,testing}/SKILL.md`、`.agents/skills/code-review/references/review-policy.md`。审查由用户发起，作为流程变更单列 |
| 审查资料 ?? / D | 新增 `.agents/skills/code-review/references/review-checklist.md`，删除同目录 `{architecture,business,concurrency,errors,performance,security}.md` |
| 前置资料 ?? | `docs/roadmap.md`、`docs/adr/0001-p0-runtime-and-storage.md`。以下路径相对 `specs/p0-runtime-verification/`，仅用于核对既有结论。含 `{decisions,design,report,requirements,revision,tasks}.md`、`lab/{control,inject,ledger,ownership,regression.test,run,session}.mjs`、`lab/{package,package-lock}.json`、`evidence/{first,injections,recheck,revision-1,revision-2,round-1,round-2}.ndjson` |

### 集成自检

独立临时源码副本不含 .env、运行记录、依赖或 dist。首次离线安装因 ws 缓存缺失退出 1，随后在副本运行 `npm.cmd ci --ignore-scripts --registry=https://registry.npmjs.org --no-audit --no-fund --prefer-offline --fetch-retries=1` 成功。依序执行 `npm.cmd run` 的 format、lint、typecheck、build、test，退出码均为 0，应用 41/41。保留 node-domexception 1.0.0 的上游弃用提示。该副本只验证软件链路，不包含第二次真实运行。

Windows x64，Node 24.16.0。在根目录按[手册](../../docs/p1-local.md)执行根检查、工程回归 35/35、格式、静态、类型、构建、应用 41/41，均通过。Node 22.19.0 对同一构建运行 `node scripts/app-test.mjs` 41/41。另跑 `node --test tests/app/qwen.test.mjs` 4/4 和 Biome 评测目录格式与静态检查。以上均无跳过项。Git 确认忽略本机配置和运行记录，已跟踪和未忽略待添加文件中未发现千问长密钥格式。没有将密钥、供应商原文或本机数据库加入交接范围。

## T11 · R1–R4 定向复审交接

2026-12-26，用户提供的独立全量 AICR 为 `REQUEST_CHANGES`。首轮覆盖上表前五组 54 个文件，R1、R2 阻断，R3、R4 非阻断。开发接手前核对 HEAD 和 93 项聚合摘要，与首轮一致。下述修复已完成本地自检，阻断项仍待独立复审裁定，P1 未验收。

| 编号与影响 | 改动前的故障注入结果 | 修复与同一断言的结果 |
| --- | --- | --- |
| R1 · AC04.1、AC04.2 | 在提交前、placed 后、done 后抛错，或首次回填 submission 时用 SQLite 触发器中断。4 例异常后原请求查询均为 0，队首进入 review | 在同一 Session 核对原 requestId、映射和内容。仅在无提交、无活动任务且无尝试时允许同键重提。已有提交继续原 Task，done 复用答案。4 例各自只有 1 次有效提交、1 次生成、1 条可见回答，第二条消息均得到第 2 轮答案 |
| R1 · 存储与映射 | 首版修复后进一步注入真实 Pi 持久写入成功后丢回执，原存储已关闭。整轮禁止回填时后继仍领不到事件 | 通过 Harness 关闭结果识别存储失败，确认关闭、释放独占后最多重开一次。测试核对原提交编号与模型调用数。持续回填失败保留领取状态，存储恢复且租约到期后由新消费者对账。两例都能继续处理下一条消息 |
| R2 · AC03.2、AC04.1、AC04.2 | 尝试 INSERT、UPDATE 触发器抛错导致当轮 failed。生成期间换代、另一连接持有写锁时，接管后也为 failed | 共用尝试记录事务，写入前后核验双重资格和影响行数。审计或资格异常时立即关闭 Pi 的新提交入口，在退出路径等待关闭，防止模型适配器把异常持久化为 unanswered。4 例旧方无 Outbox，新方完成原提交及接管前已有的 Pi Task。INSERT 失败无额外调用，其余 3 例尝试为 interrupted → returned，终态无 started，下一条消息均可执行 |
| R2 · 额度与不确定性 | 两次中断耗尽本地预算时返回 generation_failed | 耗尽单列 budget_exhausted。明确失败或超时保留 generation_failed。没有可证明的模型失败且无法安全续跑时暂停对账。离线模拟计费请求期间换代，旧尝试转 interrupted，进入 review，替身仅调用一次 |
| R3 · R01、R04、AC04.1 | HTTP 100 Continue 后保持请求体未发送，停机并确认端口拒绝新连接，再发送正文。旧版返回 202 后新增 Run 和尝试各 1，事件 done | 常规服务及专项入口先停派发，再等 HTTP 与 Worker 排空才关闭控制库。相同注入仍能受理，事件 pending，Run 和尝试均为 0，重启后原 ID 可查到唯一结果 |
| R4 · AC01.2 查询路径 | 对实际单查 SQL 执行 EXPLAIN QUERY PLAN，按 box 查找并使用临时 B-Tree 排序 | 拆分单查与列表。单查使用现有事件 ID 唯一索引，无临时排序。不存在的 ID 返回空，列表保持受理顺序。无新增索引或迁移 |

### 本轮验证与边界

- 根目录 Windows x64、Node 24.16.0。先在首轮代码上运行新测试，首批 10 例均复现。修复后 `node --test --test-name-pattern "R[1234] " tests/app/reconcile.test.mjs tests/app/server.test.mjs` 13/13。连同 runtime、qwen 的 4 个相关测试文件合计 29/29。Pi 存储回执注入预期输出脱敏的 session_report。
- `node scripts/check.cjs`、`node --test tests/engineering.test.cjs`（35/35）、`npm.cmd run format`、`npm.cmd run lint`、`npm.cmd run typecheck`、`npm.cmd run build`、`npm.cmd test`（54/54）均退出 0，无失败或跳过。评测目录另通过 Biome 格式和静态检查。`node evals/runners/p1.mjs --offline` 2/2，仅作软件验证。未重新调用真实模型，AC05.1 仍引用首轮核验的 T10 记录。
- 独立源码副本不含 .env、运行账本、原依赖和构建产物。使用 npm 11.17.0 执行 `npm.cmd ci --offline --ignore-scripts --registry=https://registry.npmjs.org --no-audit --no-fund`，格式、静态、类型、构建、应用门禁均通过。Node 24.16.0 与最低版本 22.19.0 在副本上分别通过应用测试 54/54。未执行远程 CI、Linux 或真实模型故障注入，AC01.1 仍缺远程 CI 证据。
- 不自动放行旧版本已冻结的 review 或改写已结算的 failed。控制库持续不可写时需先恢复存储，旧宿主关闭失败仍保留隔离。没有修改 Skill、CI、依赖、数据库结构或模型调用授权。未自行启动审查、提交、推送、部署或进入 P2。

### 新快照与复审范围

HEAD 仍为 `9ceaafdadad4e7f66abd900ffc94c825ecb5a967`。按首轮同一算法，暂存 0、未暂存修改 14、删除 6、未跟踪 74，94 项聚合 SHA-256 为 `BD594276B93CBE828C7A3D657BB695F82A76A027D8A09D30906CE606327A5D83`。首轮清单仅新增 `tests/app/reconcile.test.mjs`。相对首轮快照的本轮文件如下，未跟踪文件也须核对实际内容。

| 复审内容 | 本轮文件 |
| --- | --- |
| R1、R2 恢复、尝试及资格 | `packages/runtime/src/{session,model,qwen}.ts`、新增 `tests/app/reconcile.test.mjs`、`tests/app/runtime.test.mjs` |
| R3 停机与在途 HTTP | `apps/server/src/main.ts`、`evals/runners/service.mjs`、`tests/app/server.test.mjs` |
| R4 单查和列表 | `apps/server/src/control.ts`、上述 reconcile 测试 |
| 手册与状态 | `docs/p1-local.md`、`specs/p1-private-chat/{tasks,report}.md` |

上轮交接范围为 R1–R4 和直接影响的 Inbox、Session 独占、Outbox、审计及停机链路。定向复审后用户反馈 R1、R2 在持续故障下仍阻断。

## T11 · R1、R2 持续故障补修与裁决依据

2026-12-27。复审反馈对应 AC03.2、AC04.1、AC04.2。按用户要求继续修复，保留原编号。以下为本地开发自检，尚未获得独立放行或 P1 验收。按任务表的默认审查次数交用户裁决，未追加审查。

### 复现与结果

故障注入在产品代码修改前执行，使用真实 Pi、合成消息、临时 SQLite 与本地模型替身。独立线程持有控制库写锁，以便主线程在同步 SQLite 等待期间也能准时释放锁。保持默认 3000 ms 忙等待。租约交接使用受控时钟，依次在 100、15100、30100 ms 领取。原版 4 个新增用例均失败，修复后全部通过。

| 故障 | 修复前 | 修复后 |
| --- | --- | --- |
| R1 · Pi 已 done，独立连接持锁 7300 ms | 回填映射及下一轮写 Run 阶段各收到一次 SQLITE_BUSY。映射标志在第二轮被清除，队首变成 review，第二条 pending | 两次写超时后保留 claimed。新连接重领同一事件，复用原 submission 和答案。首条累计模型调用 1 次，唯一 Outbox 和可见回答。第二条正常执行 |
| R2 · 首次记录返回状态失败，接管时 UPDATE 再次中止，或独立连接持锁 4100 ms | 两种情况均变成 review，遗留 started | 第二代修复失败不派发。第三代在原任务上恢复，提交标识与 Task 未换。首次尝试标为 interrupted，恢复尝试为 returned，均有结束时间。首条累计 2 次，未超预算，第二条可继续 |
| R2 · 接管 UPDATE 被触发器静默忽略 | 没有修复 started 就继续生成 | 同一事务检查遗留记录，有漏项立即回滚。第二代没有模型调用，第三代修复后才恢复，终态无 started |

删除仅覆盖映射写入的 writingMapping 标志。提交映射、Run 阶段、接管审计更新统一经 controlWrite，事务内写入前后核对资格。控制面写失败保留原异常并退出本轮，等待关闭旧写者及下次有效领取。仍按原请求核对 Pi 状态。没有放宽身份、映射冲突或不确定计费结果的 review 规则。存储持续不可写时队列仍须等待。历史已冻结事件未自动改写。

### 验证与快照

- Windows x64，Node 24.16.0。根目录 `node --test --test-name-pattern sustained tests/app/reconcile.test.mjs` 4/4，`node --test tests/app/reconcile.test.mjs` 16/16。按手册执行 `node scripts/check.cjs`、`node --test tests/engineering.test.cjs`（35/35）、npm format、lint、typecheck、build、test（58/58）及 `git diff --check`，均退出 0。
- 不含 .env、运行账本或构建产物的独立源码副本中，离线执行 `npm.cmd ci --offline --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org` 和 `npm.cmd run build`。Node 22.19.0 运行 `node scripts/app-test.mjs` 58/58。没有跳过用例，未执行 Linux 或远程 CI。真实模型调用 0 次，沿用 T10 的历史评测。
- HEAD 为 `9ceaafdadad4e7f66abd900ffc94c825ecb5a967`。按前述算法，本轮开工前 94 项摘要 `CD9707F28A44CECBA20E717B9A310729A714FD905ECE5A1E2FDB3CD881271088`，与上次交接 BD594276… 不同。上轮没有逐文件摘要，无法确定先前差异来源。本报告开工前 SHA-256 与上次相同。本轮以实测起点及修复前重放为依据。
- 本轮逐项比对，修改 `packages/runtime/src/session.ts`、`tests/app/reconcile.test.mjs`、`docs/p1-local.md`、`specs/p1-private-chat/tasks.md` 和本报告，新增 `tests/app/control-lock.mjs`。本轮结束暂存 0、未暂存修改 14、删除 6、未跟踪 75。95 项聚合摘要 `AD895034DD1F4275C717716523C3049A39BED06991108BE97642811B45D71A3C`。未改 Skill、工程规则或依赖，未提交、推送、部署或启动 P2。
