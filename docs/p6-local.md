# 本机团队管理试用

本手册用于 [P6](../specs/p6-collaboration/tasks.md) 本机合成验证。使用独占账户和全新私有目录，只填合成资料。SQLite、Pi 执行记录、角色、成员标识、聊天和引用可能含明文。批准意图与工具结果密封。请勿将目录、令牌、密钥或页面截图提交到仓库。当前只启用本机属主 Web 和本地模型替身，真实 IM、任意外部服务及外部 CLI 均未开启。

## 初始化

在根目录使用 Node ≥ 22.19 和 PowerShell。下列示例生成独立临时实例，密钥和令牌只保存在当前进程环境。关闭终端前如需保留实例，应在仓库外安全保存原目录位置、密钥和令牌。避免将其写入日志或截图。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
$env:EVERDOT_DATA = node -e "console.log(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'everdot-team-')))"
$env:EVERDOT_KEYS = node -e "const key=()=>require('node:crypto').randomBytes(32).toString('hex');console.log(JSON.stringify({active:'v1',versions:{v1:{ledger:key(),object:key()}}}))"
$env:EVERDOT_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:EVERDOT_MODEL = 'local'
$env:EVERDOT_PORT = '3090'
$env:EVERDOT_MODE = 'collaboration-init'
npm start
```

## 启动与核对

初始化成功退出后，在同一环境运行以下命令。重开只执行本段，使用原目录、令牌和密钥。

```powershell
$env:EVERDOT_MODE = 'collaboration'
npm start
```

打开 [本机团队页](http://127.0.0.1:3090/)，使用属主令牌登录。新建同名 Dot，按短编号区分。建两个群，分别邀请同一个 Dot。在一个群移除后重新邀请，另一个群的成员关系应保持。停用 Dot 会退出所有群，当前没有恢复入口。多窗口同时编辑如遇冲突，先刷新核对，不要盲目重复提交。

## 试用协作

1. 分别打开两个 Dot 的私聊并发送不同的合成标记。选择群中的 `@Dot`，发布一条群观测。点击“刷新会话”查看本地回答、委托状态和已用步骤。群内观测面向当前受众，判断仅对相应 Dot 的上下文可见。属主可切换视图。
2. 发送前设置写提议上限，默认为 0。以 2 为例，A 提议后交给 B，B 在自己的群视图确认接手。每笔提议建卡即占一份额度。旧卡随交接失效，B 需要重新提议与批准。每笔委托为一个逻辑效果，执行成功后结束。认领最长 5 分钟，到期可接手，整个 Run 最长 30 分钟。未决任务禁止换人重发。
3. “邀请只读成员”登记合成渠道身份，不发送邀请。添加、移除或重新邀请成员都会变更群受众，旧记录与引用从当前视图移除。资料引用只能指向本群当前可见的观测或已授权片段，不接受文件路径。需要重新分享时，在成员变更前记下原始观测编号。在新受众下发起新委托，回答后选择重新授权，填写原编号和原文片段。操作会发布新片段，旧判断保持隔离。
4. 进入 Dot 能力页启用核对技能，连续提交两份合成观测后发送 `/check`。检查返回的来源和比较结果。停用后重试应提示未启用。群内还可单独限制工具。启用群工具不会代替 Dot 授权。
5. 选择 HTTP、SSE 或受支持的 STDIO 样例，核实本机目标后同意启动与发现，再单独确认清单。HTTP 和 SSE 临时独占 `127.0.0.1:39471`，冲突时停止本次连接。仅提供 `inspect`（字节计数）和 `record`（密封记录）。在有余额的已回答委托里提议参数，核对卡片再逐笔决定。刷新查看状态，`confirmed` 表示已核验样例收据。出现 `unknown` 时保留数据等待可信回执，不要再发。

### STDIO 固定样例

仅在 Windows x64、Node v24.16.0 和受信本机 NTFS 上试用。使用独占账户，确保项目、Node 安装和数据目录均无重解析点，系统与安装目录不允许非受信写入。按锁文件安装依赖，宿主通过 Koffi 2.14.1 调用 Windows API。无需为应用提升权限。只支持内置的程序与工具清单，不接受命令、脚本文件、任意参数或额外环境变量。

属主在“能力 · stdio”中查看解释器、启动参数和各依赖摘要。脚本和工具清单参数以 SHA-256 展示，工作目录固定为数据目录下的 `.stdio-peer`。每次启动都要读取并核对 Node 和依赖，并复制一次 Node 到独占目录。请预留可容纳一份 Node 的空间。同一实例请串行使用该样例。任何启动校验失败或断连后，先检查权限、版本、清单和未决记录，再重新同意与确认。其他传输的能力页也可以撤销当前授权。

正常退出会清理本次副本。异常中止如遗留 `.stdio-peer`，后续启动会拒绝覆盖。停止服务并确认没有相关进程后，单独核实并隔离遗留目录，保留控制库和回执。不能通过重发处理未决效果。

## 验证与回退

以下命令从仓库根目录运行。应用测试和故障矩阵分别独占上述端口，依次执行。矩阵只强杀由脚本新建的测试进程。

```powershell
npm run build
npm test
node evals/runners/p6-crash.mjs
node evals/runners/p6.mjs
```

关闭服务使用 Ctrl+C。新版本在已核验的首批 v10 团队库内一次性补齐协作表，已有协作表不全时拒开。优先用独立空目录试用。旧版本仅在各自原目录重开。遇到身份、标记或版本不符时保留现场，不能删除标记、复用旧库初始化或降版覆盖。回退时停用协作入口并保留原库、标记和密钥供原版本对账。实际范围与缺证见[交接记录](../specs/p6-collaboration/report.md#验收与交接)。
