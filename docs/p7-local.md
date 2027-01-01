# P7 设备委托 · 隔离验证

适用 [v0.2 任务清单](../specs/p7-device/tasks.md)。仅使用合成数据。常规服务没有设备模式开关，以下入口不接入真实设备、桌面输入、IM 或模型。不要将测试实例用于实际任务。

## 复现跨平台部分

在空白检出使用 Node ≥ 22.19 和 npm，仓库根目录执行。测试新建和清理临时目录，强杀只针对脚本创建的子进程。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test tests/app/device.test.mjs
node --test specs/p7-device/lab/v02.test.mjs
node specs/p7-device/lab/crash.mjs
node evals/runners/p7.mjs
```

- 应用用例使用真实 SQLite、会话写锁、Inbox 和 Outbox。审批快照以设备专用表保存，沿用 P2 决策规则及密封存储。测试调用方持有模拟节点的临时私钥。实际配对的人机双端确认、传输和设备安全存储仍需平台适配。
- V02 单独验证双进程协议。crash 使用编译后的业务模块，在五个检查点分别结束十个合成宿主。父进程重新打开三份记录核验，不向任何设备发送命令。
- device-local-v1 每题从独立实例开始，固定一项写入额度、一个任务、60 秒有效期。检查批准成功、离线等待、目标变化和对账恢复。脚本代替模型和真人，成本与等待只按实际调用记录。

## Windows-MCP 隔离适配

构建后执行 `node --test --test-reporter=spec --test-name-pattern=Windows-MCP tests/app/device.test.mjs`。测试仅拉起仓库内的 [Node 模拟进程](../tests/app/windows-mcp-peer.mjs)，不安装或启动 Windows-MCP，不读取真实桌面。应用记录与 MCP 响应分开，应用只使用临时 SQLite、合成字段和单像素样本。

[客户端](../packages/computer/src/windows-mcp.ts)由受信宿主提供独占 stdio、固定服务版本、已核准的工具参数定义摘要和每次 RPC 的超时。待处理的任务不能指定命令、路径、端点或参数模板。宿主须先独立验证进程来源、隔离及权限。握手和服务自报名称不能证明对端可信。

1. 在领取前用 `connectWindowsMcp` 协商 MCP 2025-06-18。核对 `supports(action)`。只支持完整单页清单，最多 64 个工具。仅启用白名单内且与宿主预存的 `inputSchema` 序列化摘要一致的操作。不能从本次响应自动登记摘要。单帧上限 1 MiB，每次 RPC 最长 15 秒。
2. 交给 `execute(guard, permit)` 的是原设备节点与已登记许可。宿主的 `scope` 须独立确认操作键、摘要、进程、窗口、控件和快照，确保读写目标及采集范围可被强制限制。核销前和发送前核对相同参数。缺少证明即停止。一次连接最多调用一个工具，结束即关闭。未使用的连接由宿主显式关闭。
3. 读取使用 `Snapshot` 的窗口参数，关闭视觉和 DOM，要求隔离目标只返回获准内容。写入只用 `Type` 和受信标签，固定替换原值、不发送回车。截图仅用 `Screenshot` 的明确区域，从原任务换算左右上下边界。禁用全屏回退、另行点击和通用命令。上游标签会转成坐标，不能证明控件身份。真实桌面若无法保证目标锁定、最小观察范围及接管，必须保持关闭。
4. 仅当宿主独立取得与原操作一致的应用记录时，才可签发节点回执。截图还要求已验证 PNG 摘要、独立区域和 RGBA 像素证明。交付仍由控制库按原键对账。失败返回不能推断没有效果，不得重发。回退时关闭适配器并保留节点、应用和控制库供查证。

本次仅验证协议与合成适配。真实进程启动与认证、工具清单锁定、UIA 定向隔离、受控应用独立终局、图像核验和正式设备连接仍需 V01。模拟清单与合成回执不可作为真机证据。

## Web 和 Electron

使用已安装的 Playwright 1.62.0、Debian Chromium 和经过校验的 Electron 45.8.3 Linux x64 二进制。校验依据见[阶段报告](../specs/p7-device/report.md)。将 EVERDOT_PLAYWRIGHT 设为 Playwright 的 Node 模块路径，EVERDOT_ELECTRON 设为 Electron 二进制绝对路径。执行 `node --test specs/p7-device/lab/web.mjs`。缺少后一个变量只运行浏览器部分。

脚本监听随机本机端口，使用临时浏览器配置。网页 A 创建委托，网页 B 核对并批准。A 的旧批准失效。离线时清空视图，恢复后重新获取服务端状态。Electron 隐藏窗口查询同一委托并断开，不从命令行接收令牌。另用 `node specs/p7-device/lab/pwa.mjs` 验证独立静态壳。安装受策略禁止时应保留失败结果。

## Windows 待验证

仅在用户指定的隔离 Windows 11 交互式桌面上，以普通用户、64 位 Windows PowerShell 5.1 执行 `powershell.exe -NoProfile -File specs/p7-device/lab/v01.ps1`。须符合本机脚本策略。它创建同标题的 WPF 合成窗口，按子进程、窗口句柄与 AutomationId 定位，定向写入样例字段一次，复核邻窗、停用标记、重开及应用原键记录。脚本只清理本次创建的样例文件。未覆盖真实接管、Windows-MCP 或截图。该脚本未在当前 Linux 环境执行。

## 未决与回退

真实设备验收前，适配器不得提供输入或图像。失联、节点日志与应用证据不一致、回执缺失时，保留原操作键和未决状态。不可通过新建委托、重配或换设备重试。无权威终局时可能持续阻塞原 Inbox。实验完成后的临时目录不适合作为持久实例。

设备控制库使用独立新目录和版本 11。回退时停止实验入口，既有实例继续使用原目录与原版本。需要保留现场时应整体保护控制库、节点库、独立应用记录和密钥，禁止用旧服务打开或降级新库。
