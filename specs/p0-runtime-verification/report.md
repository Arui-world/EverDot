# P0 运行时验证报告

2026-12-25 · **用户确认 P0 验收通过。** 定向复审结论为 `APPROVE_WITH_COMMENTS`。修复后两轮及独立复跑各 23/24，退出码 1，唯一失败为无保护写者对照。宿主独占方案在双进程实验中失效写入为 0。见[复审记录](revision.md)及 [ADR-0001](../../docs/adr/0001-p0-runtime-and-storage.md)。

## 范围与初态

用户在本次会话指示“根据p0的spec，开始开发项目吧”。按[需求](requirements.md)和[设计](design.md)限定为隔离实验。只在本目录下保存实验、锁文件和脱敏证据，使用官方 npm HTTPS 源，经沙箱审批联网。没有改产品、生产 CI、架构、Skill 或全局 npm 配置。仅本地合成模型和独立 SQLite 效果记录，无真实模型、账户、消息或设备操作，模型费用 0。

- 初始 HEAD 为 `9ceaafd`，分支 master。原有未暂存改动为 AGENTS.md、feature-development 与 testing 两份 Skill，原有未跟踪文件为路线图与 P0 三份规格。Git 读取用户全局忽略文件有权限警告，仓库状态查询成功。
- Windows 10.0.22631 x64，Node v24.16.0，Git 2.49.0.windows.1，npm 11.17.0。npm 可直接锁版并离线重建，本次只作为实验管理器。Node 满足包声明的 ≥22.19.0，未测试最低版本。
- 根目录初检 `node --version`、`git --version`、`git --no-optional-locks status --short -uall`、`node scripts/check.cjs`、`node --test tests/engineering.test.cjs`、`node scripts/check.cjs --local-architecture` 均退出 0。工程测试 22/22，原文版本 v1.5。

## EXP-01 来源与重建

在仓库根执行以下 PowerShell 命令。已有依赖时可直接运行探针。重建时 `npm ci` 会替换实验目录中的 node_modules。

```powershell
Set-Location specs/p0-runtime-verification/lab
$flags = @('--registry=https://registry.npmjs.org','--ignore-scripts','--no-audit','--no-fund','--fetch-retries=1','--fetch-timeout=20000','--cache=../../../artifacts/p0-npm')
npm.cmd view @earendil-works/pi-durable versions --json @flags
npm.cmd view @earendil-works/pi-durable@1.11.0 version license dist.integrity repository.url dependencies peerDependencies deprecated --json @flags
npm.cmd view protobufjs@7.6.6 scripts --json @flags
npm.cmd ci @flags
npm.cmd ci --offline @flags
npm.cmd ls --all --offline --json
node run.mjs 01
```

首次沙箱查询返回 EACCES，退出 1。获准访问官方源后重查成功。版本列表最高为 1.11.0，精确版本未标记废弃。发行包 CHANGELOG.md 标注 2026-12-21，README.md 第 3 行明确接口仍属实验性。包中未附独立 LICENSE，README 末节和 package.json、官方 npm 元数据均标明 MIT。仓库字段指向 [earendil-works/pi](https://github.com/earendil-works/pi) 的 packages/durable。依据为[官方版本元数据](https://registry.npmjs.org/@earendil-works/pi-durable/1.11.0)与下载的对应发行包，未以网页或其他版本替代实测。

- 显式查询 `@earendil-works/pi-ai@1.11.0` 和 `@earendil-works/chord@1.11.0` 的 `license repository.url dist.integrity --json`，均与锁版一致。三者先用 `npm.cmd install --package-lock-only @flags` 解析，再审计锁文件和脚本。首次 `ci` 13 秒，离线重建 15 秒。为直接使用信号 schema，将已有传递依赖用 `npm.cmd install --offline --save-exact @earendil-works/pi-schema@1.11.0 @flags` 显式声明，再次离线重建 16 秒。以上均退出 0，实际安装数量均为 92。
- [清单](lab/package.json)锁定四个直接依赖 1.11.0。完整版本树、依赖边、来源和逐包校验值见[锁文件](lab/package-lock.json)。92 个条目均来自 registry.npmjs.org，有 SHA-512 和许可证字段，声明涵盖 MIT、Apache-2.0、BSD-3-Clause、0BSD。唯一安装钩子为 protobufjs 的版本约定检查，已读脚本，全部安装禁用生命周期。npm 提示 node-domexception@1.0.0 已废弃，未修改上游树。可选同伴依赖未全装，`npm ls` 无必需依赖错误。未做漏洞扫描或法律合规评估。
- pi-durable 完整性为 `sha512-QlHKmPuH4u2ck9/aXcYO8uzJK8MSNGPWPzahTT6arBjNqS/HoZAkxiE9OlhRdLz22/AwvuNKwzDI0rQbx8LVKw==`。锁文件按 LF 归一后的 SHA-256 为 `97cabf4fc75a59394a816cada6877d6bc19789073f7a8e7f5aa0f557e4e37899`。

## 公开契约与运行证据

下表定位于 pi-durable 1.11.0 发行包。行号前一组为 README.md，类型路径以 dist/ 为根，HT 代表 harness/types.d.ts。根导出由 index.d.ts 和 EXP-01 实际导入核对，实例方法由[会话探针](lab/session.mjs)调用。未读取 SDK 私有表。

| 能力 | 文档和声明 | 实际入口及观察 |
| --- | --- | --- |
| 装配与模型 | 46–78，harness/harness.d.ts、index.d.ts 第 9 行；pi-ai 的 dist/providers/faux.d.ts | `Harness.open`、`createRegistry`、`root`，通过 pi-ai/models 的 `createModels` 注册 providers/faux 的 `fauxProvider`，EXP-02–09 真正执行 SDK |
| 文件存储 | 115–127、1062–1070，storage/sqlite/node.d.ts | 子路径 `/storage/sqlite/node` 的 `openNodeSqliteStorage`，EXP-02 独立进程重开。文档说明 WAL/NORMAL，未测机器掉电 |
| 提交、读取 | 129–139，HT 88–94、930、962、1010 | `submit`、`submission`、`status`、`wait`、`entries`，EXP-02/03 验证键复用，未见冲突拒绝 |
| 所有权 | 93–100、127、1126，HT 845 附近只读选项 | EXP-04 同文件两次可写打开，未找到可接收宿主租约并逐写校验的公开参数。只读视图未测试 |
| 检查点与续跑 | 115–127、261–265、991–1006，HT 863–903、991–1010，harness/generation.d.ts、harness/tool.d.ts | `inspect`、`getTask`、`resume`，EXP-05/08/09 取得原任务和阶段。inspect 只列活任务，终态另查 |
| 审批与信号 | 216–257、793–824，HT 1022、1062、1231，signals.d.ts | `defineSignal`、`hook(ToolTask)`、`beforeTool`、`readSignal`、`signal`，EXP-06/07 观察睡眠、唤醒、阻断。身份认证和授权由项目承担 |
| 工具重放 | 341、432，HT 394、1231–1249，harness/tool.d.ts | `defineTool`、`execute`、`afterTool`，EXP-08–10 观察 safe 重进与 unsafe 中断，未验证嵌套工具及真实外部幂等 |

## 复跑与原始记录

在 lab 目录用 `node run.mjs` 跑全套，或按下表用两位尾号单跑。输出为 NDJSON，每行按 exp 和 scenario 定位。父进程只要有失败就退出 1。**不要忽略 EXP-04 的非零结果。**

| 记录 | 场景 | 子进程强杀 | 场景累计耗时 | 父进程 |
| --- | --- | --- | --- | --- |
| [早期整轮](evidence/first.ndjson) | 20 通过，1 失败 | 8 | 17.854 秒 | 1 |
| [完整第一轮](evidence/round-1.ndjson) | 22 通过，1 失败 | 10 | 19.311 秒 | 1 |
| [完整第二轮](evidence/round-2.ndjson) | 22 通过，1 失败 | 10 | 19.548 秒 | 1 |

早期手动冒烟时，竞争后尝试从失败连接读取，出现 SessionFailed，原因是 ID 7 已占用，退出 1。改由新连接观察已落盘事实。早期整轮仅检查打开第二连接，未显式变更宿主代次。完整两轮增加代次切换、intent 和 expire-on-resume，改写参数时使原批准失效。三轮均只有 writers 失败。早期日志保留作历史，本节为首次审查前的记录。修复后每次单跑也先执行 EXP-01，EXP-04 新增 exclusive 场景，见[修复第一轮](evidence/revision-1.ndjson)和[修复第二轮](evidence/revision-2.ndjson)。

[驱动与断言](lab/run.mjs)每个场景新建临时目录，重启沿用同目录。父进程收到明确屏障后只向自己 fork 的子进程发 SIGKILL，日志中正常退出为 code 0，强杀为 code null、signal SIGKILL。每步超时 20 秒，子进程另有 22 秒退出保护。父进程等子进程关闭再清理临时库。控制面夹具在父进程同步执行。实验安装和下载缓存位于 Git 忽略目录，未归档实际库、凭据或 npm 日志。

初始请求 `req-1`，内容 `input-A`，对照为 Session B 和 `req-2`。工具 record 的参数为 target=box、text=hello，审批主体 dot-A，逻辑时钟 100，有效期至 101，过期边界为 100。计数为同场景累计值。model 计合成响应工厂调用，gate 计前置检查，execute 计工具适配器入口，invoke 计模拟外部调用，effects 从独立库实数读取。工具输出与最终回答分别断言。

| 命令 | 屏障、观察与结论 |
| --- | --- |
| `node run.mjs 01` | 见来源与公开契约。运行时导入及锁版检查通过 |
| `node run.mjs 02` | A 提交 8、任务 9、结果 answer-A。关闭重开，原任务 terminal，重复提交不增加模型调用。B 从空库得到 answer-B，两个库内 ID 可相同 |
| `node run.mjs 03` | 两个并发请求、串行重交、同键改内容均返回 8。新键返回 13。两个用户条目、两个回答、模型 2、工具和效果 0。控制面需另做内容冲突检查 |
| `node run.mjs 04` | [Inbox 夹具](lab/control.mjs)两连接先同读 0，依次竞争，只有 A 领取。到期后 B 接管，旧令牌和重复完成均更新 0 行。Session 双连接竞争分别报锁冲突与 ID 冲突，重开有一条输入。宿主代次改变后旧连接完成一次写；新连接提交后旧连接再写报 ID 冲突。该冲突无法代替租约核验 |
| `node run.mjs 05` | before、request、response 在模型前、请求中、回答提交前强杀，均观测任务 9 的 request 阶段，恢复时 pending，结算后 terminal，模型总次数 1、2、2。intent 在批准已存但 SDK 尚处 call 时杀，重开再查批准，任务 12 成功一次。与 EXP-09 的 execute 构成检查点两侧对照 |
| `node run.mjs 06` | 任务 12 sleeping/call，提交 8 placed，执行与效果均 0。新进程发信号 delivered，原工具任务完成，回执 ack-12，执行、调用、效果各 1 |
| `node run.mjs 07` | 拒绝、过期、主体或参数不符均未进入 execute。后置钩子改参进入适配器一次，外部调用 0。重复信号先 duplicate 后 closed，效果共 1。批准后强杀至恢复时已过期，safe 两次进入适配器，外部调用 0 |
| `node run.mjs 08` | 任务 12 结果和回执已存，后续生成任务 14 请求中杀进程。恢复后模型累计 3，原结果仍在，调用和效果维持 1 |
| `node run.mjs 09` | 写入后丢响应并强杀，重开先把 inflight 转 unknown。unsafe 恢复返回 interrupted，对账前后调用、效果均 1。可查唯一回执转 confirmed，不可查保持 unknown。prewrite 在 execute 已提交、领取动作之前中断，safe 重进共 2 次，仅调用并写入 1 次 |
| `node run.mjs 10` | 控制面事务回滚无 intent，外部事务回滚后控制面仍保留尝试，查无回执保持 unknown。另在控制面回执落盘、SDK 结果未落盘时强杀，恢复显示 interrupted，控制面仍为 confirmed，效果 1 |

## 验收与交接

| P0-AC | 验收判定 | 依据或缺口 |
| --- | --- | --- |
| 01.1 | 通过 | EXP-01 与 R3，依赖故障注入后 SDK 子进程为 0 |
| 01.2 | 通过 | EXP-01–09 与 R3，单跑与全套均先核验 |
| 02.1 | 通过 | EXP-02 与 R2，注入关闭故障时父子进程均退出 1 |
| 02.2 | 通过 | EXP-03，仅对提交去重成立 |
| 02.3 | 通过（宿主独占实验） | EXP-04 与 R1。无保护对照仍失败，双进程独占交接后旧写入为 0。Inbox 仅验证同一事件竞争 |
| 02.4 | 通过 | R2 正常关闭对照已复验，EXP-05/08/09，范围限所列屏障。未定位首次准入提交前、SQLite 提交内部或掉电时刻 |
| 02.5 | 通过 | EXP-06/07，仅验证单一合成工具与审批接缝 |
| 02.6 | 通过 | EXP-08/09，仅测试可查与不可查回执，未授权生产自动结算 |
| 02.7 | 通过 | EXP-08–10 与[故障窗口和责任](decisions.md)，SDK 结算不等于效果确认 |
| 03.1 | 通过 | [决策依据](decisions.md)及 [ADR-0001](../../docs/adr/0001-p0-runtime-and-storage.md)。Goal 映射与 P2 工具策略另议 |
| 03.2 | 通过 | [复审记录](revision.md)归档全量与定向结论，P0 无未关闭阻断项 |
| 03.3 | P0 已验收，P1 未启动 | 用户已采纳版本、工作区管理器、宿主独占和分库存储四项决定。P1 前置验证及启动授权单列 |

未运行正式生产构建、类型检查或业务 CI，仓库未配置这些命令。未进行真实模型连通性、Agent Evaluation、生产故障矩阵或跨平台验证。开发自检不能替代独立审查。

P1 实现前补验同一 Inbox 多事件竞争，确认专用测试身份、独立数据库和获准的模型配置。P2 审批与对账细节见[决策依据](decisions.md)。
