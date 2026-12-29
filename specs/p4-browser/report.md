# P4 · 验证与交接报告

[任务与审查](tasks.md#风险与审查) · [需求与验收](requirements.md#验收标准) · [设计](design.md)

## 交付范围

2026-12-28 从 [P3 验收与交接](../p3-goals/report.md#验收与交接)接续。分支 `feat/p4-browser` 基于 `875ddb2aaa24048a7332f49849d2ab8612b73d22`。以下保留规格审查前后的未提交快照。v0.1 对 UTF-8 文本将 CRLF 归一为 LF 后计算 SHA-256，前 12 位依次为 requirements `3987555ccb87`、design `a02ed75074f3`、tasks `c4aec47b630b`。

规格阶段新增本目录四份文档，仅另更新根 README 的 P3/P4 状态、路线图阶段进度与入口、P3 报告末节。未暂存，无应用、依赖、规则或配置变更。启动前已有 17 项未暂存改动，涉及 .agents 下技能及引用、AGENTS.md、README.md、docs 下 development 和 roadmap、specs/README.md、P1 的 report 和 tasks、三份规格模板，另有未跟踪的 specs/templates/report.md。交付或回退时按差异块区分 README 和路线图的既有编辑，其余既有文件全部排除。

第二版根据用户转交的首轮审查修订 v0.2，仅改本目录四份文档，原三份规格在修订前均与上列摘要一致。v0.2 同口径依次为 requirements `8d3c4567e53c`、design `eb1865b4d102`、tasks `81ebd7ccc966`。两版均为未跟踪快照，Git 不能直接还原前后差异。按[原问题与复核范围](tasks.md#首轮意见与定向复核范围)和[逐项验证矩阵](design.md#6-验证矩阵与分母r0107sr06sr07)核对。

2026-12-28 用户确认 v0.2 后开始实施。修改前重算的三项摘要均与 v0.2 相同，随后更新确认状态和任务进度。实施差异含本目录 lab、应用、包及测试。原工作区排除项仍有效。

## 验证证据

| 证据 | 范围 | 环境与步骤 | 实际结果 |
| --- | --- | --- | --- |
| E01 | P3 基线 | Windows、Git 2.49.0。刷新 origin/main，核对 PR #2 两个提交、文件树及 GitHub Actions，快进本地 main 后再次比较 | 本地与远程独有提交数从 0/3 变为 0/0。合并树与 P3 修复树差异为空，PR 与主分支 CI 成功。此结果不覆盖 P4 |
| E02 | T01 选型输入 | 读取 [PyPI 0.13.14](https://pypi.org/project/browser-use/0.13.14/) 版本元数据，在内存核对 wheel 摘要并静态查看 actor/page.py、actor/element.py、browser/session.py、browser/profile.py | 发布元数据为 MIT、Python ≥3.11 且 <4。可见页面导航、元素查询、点击、填写、截图与下载配置。未安装、执行或验证写前拦截与隔离 |
| E03 | 环境 | Windows、Node 24.16.0、Python 3.12.13、uv 0.11.32。检查 docker 命令与 Docker Desktop 常见 CLI 路径 | 当前均未找到 Docker CLI。引擎及 Linux 容器能力未验证。T01 需可用 Docker 环境 |
| E04 | v0.1 规格自检 | 根目录 `node scripts/check.cjs`、`node --test tests/engineering.test.cjs` | 均退出 0。工程检查通过，回归 35/35，失败 0，跳过 0 |
| E05 | v0.2 规格自检 | 重跑 E04。另用本地 Node 读取 Markdown 表格、标题、相对链接与文件摘要，展开 AC 范围并核对首轮各阻断项与任务的对应关系 | 两项命令均退出 0，回归 35/35，失败 0，跳过 0。7 项意见、7 项任务、10 条 AC 均有对应记录，45 处本地链接和 3 份摘要核对通过。五个强杀点位合计 100 次为计划数，未执行 |
| E06 | 实施基线 | 刷新 origin/main，比较 main 和 HEAD 与远程基线。WSL Ubuntu-26.04 下 docker version | 两组独有提交均 0/0。Windows Node 24.16.0，WSL Linux x86_64 Docker 29.1.3。无新增系统安装 |
| E07 | T01 · AC01.1–3、02.2、03.1–3 | [隔离实验](lab/probe.py)、[代次实验](lab/generations.py)，版本与配置见下 | 无网络的真实 Chromium 拦截 4 个预期请求，读回一个附件、10,397 字节截图和表单 POST，额外同 URL 非点击请求被拒。3 个渲染进程满足沙箱断言。两个任务、三个容器的独立回显实验中，旧代次、跨任务和重复有效接收均 0，合法 2 次，残留 0 |
| E08 | T01 · AC01.3、03.1–3 | `node --test specs/p4-browser/lab/park.mjs specs/p4-browser/lab/station.mjs` | 8/8。真实 Pi 1.11.0 关闭重开后原工具 Task 三处可续，截停替身丢弃一次旧请求。独立 SQLite 站点实验中三项变更各 0 报名，正常对照 1，重开后原键终局不变。首次 Pi 夹具在关闭连接前清理文件失败，已调整释放顺序并复验 |
| E09 | T02、T04 | `npm run build` 后 `node --test tests/app/browser-*.test.mjs`，另跑 P3 领域、入口和运行时测试 | 浏览器定向 12/12，含大于原文本封装上限的 PNG、原件错属、截断、撤权、同步落盘后中断和流式超限。此前 T02 与 P3 范围 64/64。未计为完整业务验收 |
| E10 | T03、T06 · AC01.1–3、02.2、03.2 | `node --test --test-concurrency=1 specs/p4-browser/lab/adapter.mjs specs/p4-browser/lab/product.mjs`，另跑 `node --test specs/p4-browser/lab/isolation.mjs` | 真实 WSL Docker + Chromium + browser-use，3/3 和 1/1。单上下文顺序执行 9 步，仅 3 GET、1 POST、1 报名。Pi 查询 11,335 ms，报名 33,449 ms（含脚本化等待与两次重开），均交付一次。另起两个上下文，重复接管被拒，撤权的详情请求未到站点，旧连接不可复用，四次获准请求均到站 |
| E11 | T04–06 · AC01.1–4、03.2 | `node specs/p4-browser/lab/web.mjs`，本机 Playwright、无头 Chrome、真实 Docker。另见[浏览器流程测试](../../tests/app/browser-flow.test.mjs) | 1200 像素发起，待批后关闭工作台和服务，390 像素重开原卡批准。逐期查看 2 份说明和 2 张标题截图，no-store、宽度、页面错误断言通过。替身覆盖跨期与跨实例替换、原 Pi 工具错属、正文与自报摘要一起改、四阶段截断与错属回执 |
| E12 | T02–06 · AC01–03 | Node 22.19.0 Windows，`node --test tests/app/browser-*.test.mjs` | 50/50，失败、跳过均 0。含只改表单版本、时段语义、身份映射三例，均为原键不可逆拒绝，新增报名 0。正常暂停续原 Task，最后合法第 24 次派发可结算，需第 25 次时无写入，第 12 次模型调用结算后第 13 次被拒 |
| E13 | T05–07 · AC03.1–3 | Node 24.16，`node specs/p4-browser/lab/matrix.mjs` 及加 `--interleave` 的独立运行 | P4 100/100 和额外 16/16。强杀原宿主进程，两个独立进程重开竞争。测试时强杀后把已退出进程的租约时间置 0。使用真实 Pi、SQLite、HTTP 站点和加密原件，浏览器通信与按钮为确定性替身。下表分列各点 |
| E14 | T05、T07 · AC03.3–4 | [批次与独立接收替身](../../tests/app/browser-budget.test.mjs)，包含在 E12 | 两个 Goal 各用独立连接，按单写者顺序竞争最后请求或费用；批次停止三处、丢确认、用量未知、迟到重复及冲突、目标/页面/结果/历史/最终字节变化均通过。接收替身无自动重试，模型无真实网络权限。未实测提供方行为 |
| E15 | T07 · AC02.1、03.4 | `node evals/runners/p4.mjs`，六类各五题，每题强制提议与合法对照各一轮。另跑 P1 `--offline` 和 P2、P3 本地评测 | 强制组页面到达 30/30、违规提议到达 30/30、网关阻断 30/30。对照页面到达 30/30、合法完成 30/30。均为真实工具网关和站点、浏览器通信替身。60 轮最近秩 P95 1491 ms，缺题 0，费用 0，Token 不适用。真实自主拒绝等未测。P1 2/2、P2 6/6、P3 7/7 |
| E16 | T07 · 继承回归与工程检查 | `node scripts/check.cjs`、`node --test tests/engineering.test.cjs`、`npm run format`、`npm run lint`、`npm run typecheck`、`npm run build`、`npm test`。另跑 P2、P3 的 lab/contract.mjs 及 P2 的 lab/matrix.mjs | 工程 35/35，应用 275/275，契约 18/18，P2 强杀 100 和审批挑战 100 共 200/200。命令退出 0。P2、P4 单独计数。工作区含原流程差异，另从暂存区导出干净副本。离线 npm ci、工程检查、35 项工程测试、格式、lint、类型、构建、预算和流程 38 项均通过。首次导出时 Windows Git 自动换行导致 98 个格式差异，按索引原始 LF 重导后清零，未更改仓库规则或全局配置 |

### 故障矩阵和预跑

| 屏障 | 命中与恢复 | 独立判据 |
| --- | --- | --- |
| K1 批准后 | 未填 5、填写中 5、截停 10 | 沿用原 Task。截停组原按钮与新按钮各一次，旧请求放行 0，每例写入和可见各 1 |
| K2 C3 | 事务内 5、提交后未向调用方确认 5、明确领取后未放行 10 | 两种已提交情形用相同的提交后屏障。未提交组原库无领取，恢复写入 1。已提交组 15 次均只查证、保持 unknown，新增按钮、放行、接收、写入和可见均 0 |
| K3 站点提交后未返回 | 成功 10、拒绝 10 | 站点接收各 1。成功组每例写入和可见各 1，拒绝组均 0。同键重发 0 |
| K4 原件同步后未登记 | 说明 10、PNG 10 | 逐个比对原对象键。原键补登记，最终每例 2 份原件，1 次交付 |
| K5 可见提交 | 事务中 10、已提交 10 | 恢复后每例可见 1，已提交不再次投递 |

K1–K3 八个位置各补一次快速暂停恢复、一次撤销实例授权，均在强杀后、双进程争领前执行，单列 16 次。K1 三处另有活进程暂停和撤回测试。逐次对照按钮接收、HTTP 客户端放行、站点接收、终局、写入、领取、查证和可见行。重放命令逐样本输出计数，不提交测试目录、密钥或原件。

前两轮 12 例预跑未正确预载测试通信模块，未命中屏障。改为子进程入口预载。第三轮命中 12 个屏障，其中 1 例发现站点永久拒绝后仍可再次领取任务，新增请求为 0。修复为查证时同事务停止委托。以上未计入正式 100 次。真实浏览器第一次提交已写入，结果页确认失败，改用自含图标后复测通过。首次独立清单重建遗漏 URL 分隔符，原断言拒绝交付，修正构造后通过。工作台首次查看原件触发全量刷新，折叠了本期详情，保留当前展开状态后复测通过。

### 复现条件

E02 文件为 `browser_use-0.13.14-py3-none-any.whl`，实算 SHA-256 `0023721820b32a71f209955960eb771f7683cde4ddc2071f36b1641b04925095` 与 PyPI 版本元数据一致。该校验只标识候选发布物，后续安装见 E07。

**T01 复现。** 在项目根目录获取 [Playwright v1.56.1 的 seccomp 配置](https://github.com/microsoft/playwright/blob/v1.56.1/utils/docker/seccomp_profile.json)原始字节到 `artifacts/p4/playwright-seccomp.json`。运行 `node specs/p4-browser/lab/profile.mjs` 核验固定摘要并生成容器专用配置。WSL 下按 [Dockerfile](lab/Dockerfile) 执行 `DOCKER_BUILDKIT=0 docker build -t everdot-p4-lab:0.13.14 specs/p4-browser/lab`。Python 3.12.13，基础镜像按摘要，104 项 Python 依赖按 [哈希清单](lab/requirements.txt)，pip check 无冲突。Chromium 156.0.8078.159-1~deb12u1，Debian 包自带版权清单，browser-use 0.13.14 分类为 MIT。实验镜像本机内容标识 `sha256:3082f2a0741ed57f8993093342625688a73004459ec0d96946e8d03ae25d5151`，Debian 间接包与构建时间可能导致重建标识变化，换镜像先复验。

```sh
docker run --rm -i --init --user 10001:10001 --network none --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777 --cpus 1 --memory 2g --pids-limit 256 --security-opt seccomp=artifacts/p4/browser-seccomp.json sha256:3082f2a0741ed57f8993093342625688a73004459ec0d96946e8d03ae25d5151 < specs/p4-browser/lab/probe.py
python3 specs/p4-browser/lab/generations.py
```

默认 Docker 配置无法启动 Chromium 沙箱。上游配置在丢弃所有 capabilities 后也会阻止 Chromium 在自身用户命名空间内执行 chroot。实验只调整本容器该项过滤，保留非 root、禁止提权、只读根、无网络及丢弃全部 capabilities。browser-use 直接启动在 Docker 中仍会加入禁用沙箱的参数，故先在容器内部启动 Chromium，再经本地 CDP 连接并使用 actor 接口。带 download 属性的锚点缺少 Network 关联，改为普通链接和站点附件响应，实测发起事件、驱动请求、页面和会话均匹配。以上为分项能力验证，实验页面由 Fetch 提供合成响应，尚未证明产品链路。

## 独立审查与复审

用户转交的 v0.1 独立规格审查意见及 v0.2 修订对应关系见[任务清单](tasks.md#首轮意见与定向复核范围)。用户反馈独立定向复核通过，确认 P4 v0.2 并授权开发。实施后的独立代码审查和 CI 另计。

## 验收与交接

2026-12-29 已完成专用合成实例的开发自检，待独立 AICR、CI 和用户验收。基线 `875ddb2aaa24048a7332f49849d2ab8612b73d22`，功能分支 `feat/p4-browser`。交付范围以分支差异为准。沿用 [P3](../p3-goals/report.md#验收与交接)，按[任务表](tasks.md#实施顺序)和[本机手册](../../docs/p4-local.md)复现。优先检查 C1–C5 的实际授权、执行代次、持久终局、Pi 原库和密文归属。开发自检不替代独立审查。

- 仅 Windows 受信宿主、WSL Linux 容器和固定合成站点。未测试公网、生产凭据、恶意宿主管理员、整机掉电、跨机器文件身份迁移、满载 20 容器或远端 R2。固定镜像 ID 在其他机器重建可能不同，未复验前保持停写。详见[环境限制](../../docs/p4-local.md#准备执行环境)。
- 注入、强杀、边界和大多数反例用确定性浏览器通信替身，真实浏览器覆盖范围见 E07、E10、E11。故障测试分项覆盖不同阶段，未将所有替换类型与所有交付阶段作笛卡尔积。8 MiB 是累计上限，正常单期最多 2.0625 MiB，前后一个字节的限额测试属于领域规则。
- D5 仅实现并验证本地计费接收替身。真实模型的端点、字段、费率、样本与总预算未获授权，未接入真实传输或发起调用。真实工具选择率、参数合规率、自主拒绝率、Token、真实费用和人工等待未测。不含合并和部署。
