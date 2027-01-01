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
2. 交给 `execute(guard, permit)` 的是原设备节点与已登记许可。宿主的 `scope` 须独立确认操作键、摘要、进程、窗口、控件和快照，确保读写目标及采集范围可被强制限制。核销前和发送前核对相同参数。缺少证明即停止。每份许可最多一次工具调用。单独截图、写入或失败后关闭。只读结束、等待中止或失效时宿主须显式关闭仍保留的连接。
3. 新连接的 `supports("write")` 为假。仅在另有授权时用原连接执行一次 `Snapshot` 窗口读取，关闭视觉和 DOM。限定 0.9.1 合成受控应用模板，窗口表的 Handle 必须与宿主指定句柄一致，UI 树内唯一编辑框名称等于许可的 control，取其单行非空 value 原文摘要比对独立记录。缺值、引号或反斜线引起的歧义、额外字段、其他窗口匹配及不支持的格式均不采信。宿主须保证只采集允许的内容，事后解析不能代替采集前隔离。
   读取通过后按原键完成对账。仅在同一进程、同一节点守卫、同一身份和原目标仍有效时才可使用另行精确批准的写许可。宿主须独立确认窗口句柄及标签仍属于该控件。每个成功快照至多接续一次 `Type`，不自动补读，不跨连接继承，不发送回车。截图只用 `Screenshot` 的明确区域。禁用全屏回退、另行点击和通用命令。上游标签会转成坐标，不能证明控件身份。真实桌面若无法保证目标锁定、最小观察范围及接管，必须保持关闭。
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

## R05 本机登录与可信客户端

仅供 P7 隔离验证。常规入口未加载登录模块。实验不改系统信任库、DNS、部署、旧实例或个人及团队工作台。V05 手机接入仍关闭。

### 复现

Linux x86_64、Node 24、OpenSSL、NSS certutil、/usr/bin/chromium 及外置 Playwright。按本页开头的步骤安装并构建，按 Web 实验约定设置 EVERDOT_PLAYWRIGHT。实验使用临时 HOME、专属浏览器配置和回环 HTTPS，结束后清理。

```sh
node specs/p7-device/lab/v04.mjs
node --test --test-reporter=spec tests/app/login.test.mjs
node specs/p7-device/lab/login.mjs
```

[V04](../specs/p7-device/lab/v04.mjs) 独立验证 Linux 属主管理通道、双申请、浏览器存储及代次边界。[T06 集成实验](../specs/p7-device/lab/login.mjs) 在临时设备实例挂载实际登录 API，宿主通过私有 Unix 套接字确认。两端的测试页面、核对操作及代次切换都由合成夹具驱动，不代表正式安装器、手机或统一 UI 已验收。

### 宿主与 UI 接口

- 仅在隔离新实例由宿主调用 [loginWeb](../apps/server/src/login-web.ts)，显式初始化一次。传入已打开的设备控制库、固定任务目标和 [LoginHost](../apps/server/src/trusted-clients.ts)。实例取原 binding 的 Session 标识，属主须匹配 principal。普通重开不可重新初始化。只有独立受保护的宿主通道可访问 owner.pending、decide 和 reset，核对实例、申请编号、客户端类型和比对码后单独确认。网页不能获得该接口。
- 宿主负责 TLS、证书、专用主机名及所有端口的隔离。exclusive 须每次确认独占来源。current 须在控制库事务内确认有效的活动实例、物理身份及备份外代次，owner 须核验管理通道的操作系统属主。禁止正式部署用实验桩替代。Cookie 不按端口隔离，无法保证来源独占时保持关闭。P8 切换须先停旧写者，提供更高代次并由属主确认，废止所有旧登录与未兑换申请。登录代次不能替代 P8 启动 PIN 或迁移门禁。
- 全部请求使用同源 HTTPS、X-EverDot-Client 头（值为 v1）和浏览器托管 Cookie。POST 另需精确 Origin 和 application/json。禁止同时携带 Bearer。服务端只存申请凭据与登录凭据的摘要。申请、管理确认、兑换各自每实例每分钟最多 20 次。2 分钟申请期，空闲上限 7 天，绝对上限 30 天。后台查询不续期。
- POST /login/request 仅传 kind（web、pwa 或 electron），显示实例和核对码。按返回 id 调用 POST /login/status、/login/cancel 或 /login/exchange。兑换响应丢失先查 GET /login，再按原申请查证，已消费不得重发。无法恢复时由其他受信端撤销该项，全部端遗失时宿主验证后 reset 再申请。
- GET /login 返回当前上下文、到期时间与防跨站请求值。后续受保护请求传 X-Login-Context，写操作再传 X-Login-CSRF。GET /login/clients 列举本人客户端，POST /login/revoke 传其他客户端 id。POST /login/activity 仅用于明确的用户活动，POST /login/logout 退出当前端，两者请求体为空对象。GET、POST /tasks 沿用设备任务与精确审批契约。成功响应统一从 result 取值。超时不重放业务命令。
- [客户端模块](../apps/server/src/login-client.ts)供后续统一 UI 使用。挂载时调用 attach，初次进入与恢复时先 recheck，通过后才能调用 protectedCall。每 30 秒前台重验，60 秒显示上限从请求发起时计。通知失效调用 lock，清理回调必须同步移除私有视图。离线退出仅持久保留待退出端的非秘密引用，重连先查证并完成原退出，未确认时不得宣称已退出服务端。无任何视图可自动复用已释放的响应。
- 回退先停用专属入口并在可信宿主废止登录代次，保留审计和原任务。隔离实例不得降级为正式业务库。原 Bearer 入口保持独立，禁止失效后自动降级。
