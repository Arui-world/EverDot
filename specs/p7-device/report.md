# P7 启动与规格修订记录

本地基线 work 与已有 origin/main 同指 d0447ca，启动前工作区干净。未重新获取远端。P2–P4 已验收。[P6](../p6-collaboration/report.md#验收与交接) 本地协作已合入，真实 IM 暂缓，未据此认定 P6 验收。

## 规格自检

[需求](requirements.md)将路线图三项出口展开为设备权限与输入互斥、真机执行与恢复、三端接续。[设计](design.md)列出等待设备时取消的现有约束、撤权与在途的分界及回执缺失时的处理。[任务](tasks.md)将未证实的平台能力列为 V01–03。受控应用、实际平台版本和测试资源待确定。五组各十次为建议分配，未执行。

## 独立规格审查与修订

初审对象 fb7a5b7，基线 d0447ca；结论 REQUEST_CHANGES（SR01 P1、SR02 P1、SR03 P2，均高置信）。用户授权修订 v0.2：

- SR01：D1–3、AC01.2/02.2–3、V02/T01–02 明确旧许可不复活、核销与停止的竞争、终态只查证及原授权有效时才结算交付。
- SR02：D3、AC02.1/02.3、V01–02/T03 要求原键独立应用终局与认证回执相互校验，无证或矛盾保持 unknown。
- SR03：D1/3、AC02.5、V01/T03 明确截图边界、原授权与证据完整性及越界、错属、撤权后访问负例。

修订时仅修改对应规格，未独立复核。Linux / Node v24.24.0：工程检查、工程测试 36/36 及差异空白检查通过。未运行应用构建、设备或模型评测，不将规格自检视为实验通过。

## 定向复核

独立复核 fb7a5b7 → d85e4e6：APPROVE，SR01–03 规格层面关闭。D2/D3、AC01.2/02.2–3、V02 约束失效与在途查证；D3、AC02.1/02.3、V01 要求独立应用终局且缺证保持 unknown；D3、AC02.5、V01/T03–04 明确截图授权、越界与旧授权访问反例。未发现直接影响范围内的新阻断。复用 v0.2 自检证据；本次仅同步审查记录，工程检查、36/36 工程测试及差异检查通过。未执行平台验证、业务测试或评测。

## 隔离实验

从 Draft PR #10 的 af39f3d 接续，origin/main 为 d0447ca。用户确认开始开发并单独授权 V01–03，仅限隔离环境及合成数据，真机待指定。以下均为实验入口，未接入业务。Linux x86_64，Node v24.22.3，内置 SQLite 3.54.1。未使用真实模型或账户。

### V01 · 待指定 Windows 11 测试机

恢复时记录 Windows 构建号、UIA 提供程序、Windows-MCP 来源与版本、受控应用版本及合成字段。先确认应用能独立按原键读取目标、内容、效果次数与不可迟到的终局。若只提供文本读回，写能力仍关闭。

1. 在隔离会话准备同标题双窗和邻窗合成标记，记录原进程实例、控件与限定区域。替换同名窗口、重开应用和移动控件后分别复测，失配时输入计数为 0。
2. 正例只对批准字段定向写一次，独立核对应用记录。接管后旧授权新增输入为 0。暂不进行 T03 的 50 次故障矩阵。
3. 用区域内外不同合成标记核对采集调用与实际图像边界。缺权限、越界请求不得采集，错属、越界或来源不明的图像不得入证。不能确认采集边界时关闭截图。

### V02 · 双进程实验通过

运行 `node --test --test-reporter=spec specs/p7-device/lab/v02.test.mjs`。[测试进程](lab/v02.test.mjs)管理[控制库](lab/control.mjs)和独立的合成应用库。[节点子进程](lab/node.mjs)只写节点日志，使用临时 Ed25519 密钥签名。每例独立建库并清理。节点被强制结束后重新启动，控制库和应用库关闭重开。交错由 IPC 检查点控制，期限用合成时钟。

首轮 11/12。节点拒绝到期授权后仍保留待处理请求，回拨至有效时间再次送达时误写。改为首次响应即消费待处理请求，准备时持久占用原键，旧键无法重建请求。复跑 12/12。分离应用写入端并补充应用无记录反例后，最终 13/13，失败和跳过均 0。

| 场景 | 观察 |
| --- | --- |
| 失效先提交、接管、到期、回拨、目标变化、重连 | 6 例均无写入或交付 |
| 登记后调用前、应用提交后回执前 | 应用记录分别为 0、1，均保持 unknown，重开未补写 |
| 签名有效但应用内容不符或缺记录 | 均保持 unknown，交付 0 |
| 正常、撤权、超时 | 各写入一次，重复查询后效果可核实，交付数分别为 1、0、0 |

另核对错误签名和错键。实验以单任务、受信本机 IPC 和应用记录为边界，未验证物理设备、真实时钟、生产密钥存储、独立应用最终性或生产 Outbox。仅节点进程被强杀，不能抵扣 T03。

### V03 · 部分验证

- [Electron](lab/electron.cjs) 45.8.3（MIT）。独立目录取 npm electron@45.8.3 的 checksums.json，核对 [Linux x64 官方包](https://github.com/electron/electron/releases/tag/v45.8.3) SHA-256 为 `274b637d90afc70e027efac2423161769b4ccc953c3af248d0287af6e6fe5d4c`。在仓库根执行 `electron --ozone-platform=headless --disable-gpu specs/p7-device/lab/electron.cjs`，退出 0。隐藏窗口使用内存会话，核对沙箱和上下文隔离设置、页面无 Node 全局、弹窗和导航被阻止、服务仅收到一次请求。系统 D-Bus 不可用，未验证桌面集成。
- [PWA](lab/pwa.mjs) 使用环境自带 Playwright 1.62.0 的 Node 模块和 Debian Chromium 156.0.8078.79。将 EVERDOT_PLAYWRIGHT 指向 Playwright 模块绝对路径，执行 `node specs/p7-device/lab/pwa.mjs`。临时配置下 Cache Storage 仅有静态壳，离线重载成功，合成私有请求离线失败，联网恢复，安装条件检查无错误。实际安装返回 kWebAppDisabled，退出 1。本机管理策略 WebAppInstallByUserEnabled 为 false，未改策略。待允许安装的隔离环境复跑安装、启动和卸载。
- [Kimi 官方插件说明](https://www.kimi.com/code/docs/kimi-code-cli/customization/plugins)列出 Kimi Computer Use v0.5.4，辅助功能用于交互，屏幕录制用于观察。未取得该版本的可复核工具契约与拒绝、目标漂移、断连、能力不支持的返回样本。macOS 契约未验证。

## 跨平台开发与本地验证

用户允许提前开发和测试平台无关代码，保留 V01–03 及全部验收条件。[本地手册](../../docs/p7-local.md)列出运行、失败和回退方式。主服务未注册设备模式。以下结果只覆盖隔离实例和合成数据。

- [设备任务](../../packages/worker/src/devices.ts)复用 Goal、Inbox、会话写锁、授权代次、审计与 Outbox。版本 11 使用独立设备表，单委托固定一次动作、无模型费用。意图密封，审批绑定摘要和版本。[配对](../../packages/worker/src/device-pairing.ts)使用一次性挑战、属主核对的公钥指纹及重连证明。[节点](../../packages/computer/src/device-guard.ts)持久占用操作键和租约，核销后再次检查连接、时钟、接管和目标。失联后不自动补发。
- [网关校验](../../packages/runtime/src/device.ts)交叉核对签名回执与宿主提供的独立终局。[受限图像](../../packages/evidence/src/device.ts)要求另有可信区域及像素摘要。测试验证错区域、额外字节、错像素与撤权后读取。真实平台的独立终局、截图边界和人工接管仍缺证。未决结果无可信证据时持续阻塞，未实现权威未执行终局的解冻。
- [应用回归](../../tests/app/device.test.mjs)覆盖 20 项。新增 Web 测试时混用真实和模拟时钟，挑战与租约到期两项未到预期时点，已将两种时钟分开。按锁文件安装后工程检查、工程测试 36/36、格式、静态、类型、构建及全量应用测试 386 项通过。未改依赖或运行模型。
- [合成强杀](lab/crash.mjs)在派发登记后、节点执行登记后、应用提交后、节点回执后、服务结算后各 10/10。每次终止同一合成宿主进程，父进程重开控制库、节点库及应用库。前两组各写 0 次，第三组每例写 1 次，前三组均未决且无交付。末两组每例写 1 次、交付 1 次。总计 50/50，无重复派发，Windows 验收仍为 0/50。
- [跨端测试](lab/web.mjs)使用两个独立临时 Chromium 配置和无头 Electron 45.8.3，验证 Web 创建、另一页面审批、旧页冲突、断网清屏、恢复重读、Electron 查询同一 Goal 和退出。无痕配置无法检查安装条件，改用临时普通配置后 Page.getInstallabilityErrors 为空。实际安装仍受管理策略限制。Electron 输出系统总线与字体缓存警告，断言通过。尚未验证安装后的 PWA、跨端真实设备操作或截图呈现。
- [device-local-v1](../../evals/runners/p7.mjs) 四题各一次。批准、离线恢复、目标漂移、未决恢复分别耗时 160、161、102、90 ms，最近秩 P95 为 161 ms。批准、离线恢复、未决恢复各写 1 次并交付 1 次。目标漂移在核销后阻止输入，保持未决。模型调用、费用、人工等待均 0，未衡量模型自主选择。
- [Windows UIA 探针](lab/v01.ps1)和[合成应用](lab/ui-application.ps1)仅通过 tree-sitter-powershell 0.26.4 语法解析。Windows 11、Windows-MCP、真实窗口与截图测试均未执行。

## 独立 AICR 修复自检

PR #10 初审对象为 [026567d](https://github.com/Arui-world/EverDot/commit/026567de5e6c616c6809531802d56c9fa6b83efa)，结论 **REQUEST_CHANGES**。用户授权修复 CR01–03 及直接影响。以下记录修复者自检，独立定向复审待用户发起。未改数据库结构、依赖、正式服务入口及平台授权。

### CR01 · P1 · AC01.2

在已审构建上，节点首次在许可截止时拒绝，关闭数据库、回拨 100 ms 后重开，同一许可核销和输入各 1 次。[节点守卫](../../packages/computer/src/device-guard.ts)现在在检测到到期时把已跨过的截止时间写入现有 observed 字段，取最大值，覆盖首轮尚无 node_action 的拒绝路径。回拨后两次调用合计核销 0、输入 0。时钟低于已记录的时间时，节点继续拒绝输入。

### CR02 · P1 · AC02.2–3

已审版本在设备先上线再创建读任务、先上线再批准写任务、未决期间上线后成功对账三种情况下都未领取到目标。[设备任务](../../packages/worker/src/devices.ts)在创建读任务或批准写任务时尝试匹配，领取前再检查实际连接，覆盖 Web 和 worker 不共用连接状态的情况。未决时不推进待办，旧连接、过期任务、取消任务和未经批准的写入不能派发。对账解除阻塞后，原设备当前连接无需重复上线即可领取。

### CR03 · P2 · AC03

[浏览器实验](lab/web.mjs)先拦截未抵达服务端的创建，再让用户重试并丢弃已落库的成功响应。已审版本重提后出现 2 个 Goal。[客户端](../../apps/server/src/device-client.ts)现在仅在当前页面内存保留未确认的请求键、目标、正文及原截止时间。断线清屏，重连先读取属主任务列表，按 requestKey 查证。未找到时由用户明确重试原请求，已找到时标明原任务，另建委托需显式操作。退出或离开页面清除内存状态，不跨页面重载保留正文。

### 本轮验证与复审入口

Linux x86_64、Node v24.22.3，命令在仓库根运行。对比 026567d 至本轮修复提交，复审限定以上三项及直接影响。

- `node scripts/check.cjs`、`node --test --test-reporter=dot tests/engineering.test.cjs`（36/36）、`npm ls --depth=0` 以及依次执行的 `npm run format`、`npm run lint`、`npm run typecheck`、`npm run build`、`npm test`（391 项）均退出 0。
- 构建后执行 `node --test --test-name-pattern=CR0 tests/app/device.test.mjs`，CR01 一项与 CR02 四项均通过。[设备测试](../../tests/app/device.test.mjs)全文件 25/25，含合法输入、撤权、跨连接审批与过期对照。
- 按[手册](../../docs/p7-local.md)设置 Playwright 和 Electron 后运行 `node --test specs/p7-device/lab/web.mjs`，通过。CR03 创建与查证顺序为 POST、GET、POST、GET，两次 POST 参数完全一致。再次提交及刷新后只有一个 Goal，未产生第三次创建，Electron 接续原交付。沿用 V03 的无头系统总线和字体缓存警告。
- `node --test specs/p7-device/lab/v02.test.mjs` 13/13。`node specs/p7-device/lab/crash.mjs` 五处各 10/10，合成强杀 50/50。`node evals/runners/p7.mjs` 4/4，按题序 386、183、172、630 ms，P95 为 630 ms。目标漂移时写入与交付均 0，其余各写入和交付一次。模型调用及费用为 0。

## Windows-MCP 隔离增量

以 `c7b0f74` 为基线，用户确认继续在 P7 开发平台无关接入。仅限受信宿主提供的隔离 stdio 和合成数据。主服务不注册设备工具，不提供真实进程启动入口。执行与回退见[本地手册](../../docs/p7-local.md#windows-mcp-隔离适配)。

### 接口依据与限制

对照 CursorTouch/Windows-MCP [项目版本 0.9.1](https://github.com/CursorTouch/Windows-MCP/blob/ac46422f5803fe13d9f20a05f17b20b6f80f4c86/pyproject.toml)、[输入接口](https://github.com/CursorTouch/Windows-MCP/blob/ac46422f5803fe13d9f20a05f17b20b6f80f4c86/src/windows_mcp/tools/input.py#L320-L402)与[观察及截图接口](https://github.com/CursorTouch/Windows-MCP/blob/ac46422f5803fe13d9f20a05f17b20b6f80f4c86/src/windows_mcp/tools/snapshot.py#L123-L267)。仅静态核对。模拟进程使用简化的参数定义和合成版本声明，真实 serverInfo、完整工具清单、版本与参数摘要仍须在指定环境实测并独立保管。

- [客户端](../../packages/computer/src/windows-mcp.ts)完成 initialize、initialized、tools/list 和单次 tools/call。仅映射 Snapshot、Type、Screenshot，拒绝额外工具、清单漂移、重复名称、分帧超限、错误响应编号与非预期消息。断连、超时和不明效果不自动补发。
- [节点](../../packages/computer/src/device-guard.ts)仍在原键登记和单次核销后同步发起调用，等待在途应答期间保留互斥。核销前和发送前核对同一目标及参数。只有可信应用记录与原许可一致时才签发回执。截图另核对编码摘要、实际区域和原始像素。取消后迟到的效果仅对账。
- 上游 Type 可把标签转换为坐标，截图的窗口和区域不能同时指定。标签来源、实际控件锁定、窗口内观察最小范围、采集前边界及人工接管仍需真机证明。未新增通用点击授权、坐标回退、任意脚本或全桌面采集。真实适配器缺少可靠目标隔离时不得开放。

### 自检记录

Linux x86_64、Node v24.22.3，从干净分支检出后叠加本轮代码与测试，按锁离线安装。工程检查通过，工程测试 36/36。依赖、格式、Lint、类型和构建通过。全套应用回归 37 个文件、412 项通过。

- [设备回归](../../tests/app/device.test.mjs) 46/46，含新增的 Windows-MCP 21 项。配合[独立模拟进程](../../tests/app/windows-mcp-peer.mjs)，通过 stdio 协商和调用，另经 IPC 让受控应用夹具写入独立 SQLite 记录。读、写、截图正例各调用和交付 1 次，并发及重连不重复。错误目标、越界、接管、伪造校验对象均无新增调用。超时、落盘后退出、错误响应、证据缺失或不一致均无成功交付。另验取消后只结算已有事实。测试夹具与应用记录均为合成证据。
- V02 双进程 13/13，与设备回归合计 59/59。Linux 原故障矩阵五处各 10/10，合计 50/50。脚本化评测 4/4，批准、离线、漂移、恢复依次为 87、62、47、67 ms，P95 为 87 ms，模型调用与费用均为 0。该矩阵和评测沿用原合成执行器，不能计为 Windows-MCP 真机次数。

## 登录与可信客户端规格增量

在 [P7 167af4d](https://github.com/Arui-world/EverDot/commit/167af4d46f341e784eece240a252a174893edf30) 上核对了三端 D4、各入口 Bearer 校验与回环监听。[P8 e39a27d](https://github.com/Arui-world/EverDot/blob/e39a27d3c132046d8b8b7c9b3c1df29163354d4b/specs/p8-delivery/requirements.md) 已要求安装、恢复和原任务接续。[统一 UI #12](https://github.com/Arui-world/EverDot/pull/12) 在 91486e3 保留独立实例和令牌。尚缺首次认领、免重复登录和端级失效契约。

本轮仅补 [R05 与六项验收](requirements.md#r05-验收增量)、[D5](design.md#可信客户端) 及[分工和前置验证](tasks.md#登录与可信客户端增量)。宿主证明、专属 HTTPS、时限及手机接入均为待审方案。未改业务代码、P8 或统一 UI，未开启新入口，未运行登录实验、应用测试或真机验证。

规格自检覆盖首次确认、重开接续、扫码授权、退出撤销、审批隔离与旧视图清理。Linux、Node v24.22.3，工程检查与差异空白检查通过，工程测试 36/36 通过。

## 增量审查修复自检

用户反馈 [026567d → ed14ca4](https://github.com/Arui-world/EverDot/compare/026567de5e6c616c6809531802d56c9fa6b83efa...ed14ca49e8514351d09958bd1216c9984d78c3ec) 独立只读审查为 **REQUEST_CHANGES**，原 CR01–03 定向复审通过。以下三项为作者修订，未自行复审。

对照上游固定版本的 [标签解析](https://github.com/CursorTouch/Windows-MCP/blob/ac46422f5803fe13d9f20a05f17b20b6f80f4c86/src/windows_mcp/tools/input.py)、[快照结构](https://github.com/CursorTouch/Windows-MCP/blob/ac46422f5803fe13d9f20a05f17b20b6f80f4c86/src/windows_mcp/tools/_snapshot_helpers.py)、[窗口表](https://github.com/CursorTouch/Windows-MCP/blob/ac46422f5803fe13d9f20a05f17b20b6f80f4c86/src/windows_mcp/desktop/window_list.py)及[字段格式](https://github.com/CursorTouch/Windows-MCP/blob/ac46422f5803fe13d9f20a05f17b20b6f80f4c86/src/windows_mcp/tree/views.py)。在隔离副本构建 ed14ca4，原 Windows-MCP 21/21 通过。模拟对端改为要求进程内已有快照且返回包含元数据的窗口树，原读写正例均失败，截图对照成功。

- **CR04** 原版本在新连接执行 Type 时已核销 1 次。修订后不自动补读，独立读许可成功后才在同一进程保留一次写入准备状态。写入另行审批，重验节点守卫、身份、连接、目标快照、窗口句柄及标签。新连接、重连、换标签、换窗口或换快照的写许可核销和 Type 调用均 0。合法对照按两个操作键分别核销、对账及交付。
- **CR05** 原版拒绝带元数据的正确快照，却接受碰巧等于字段的裸文本。现以获准窗口内唯一指定编辑框的值核对独立记录。常规及缩进变体均成功。重复、邻控件、错值、错句柄、裸文本或无指定窗口时均无签名回执及交付。补验发现仅凭同名同值无法排除邻窗，已加入句柄反例并验证由失败转通过。仅支持[受控模板](../../docs/p7-local.md#windows-mcp-隔离适配)，未验证真实桌面。
- **SR04** [验收时序](requirements.md#ac044ac046-撤销与在途响应sr04)分开记录撤销提交、读取放行、通知或失效拒绝、渲染及锁定。服务端立即拒绝新访问，已放行响应在客户端获知失效后不得回填。发现失联立即锁定，通知缺失时保留 60 秒上限。仅规格自检，未实施登录或运行登录实验。

Linux x86_64、Node v24.22.3，按锁离线安装。格式、Lint、类型、构建、工程检查、工程测试 36/36 和差异空白检查通过。全套应用 37 个文件 423 项通过。随后补充窗口句柄校验，重建并复跑全部受影响用例，设备 58/58（含 Windows-MCP 33/33）、V02 双进程 13/13。核对其余编译产物与应用测试文件一致，复用未受影响项。Linux 合成强杀五组各 10/10，脚本化评测 4/4，P95 159 ms，模型调用及费用均 0。以上均不计入 Windows 真机验收。

## R05 本机验证

用户确认 [476796a](https://github.com/Arui-world/EverDot/commit/476796af652510ccbbe5180fc32d78501c245353) 的 CR04、CR05、SR04 定向复审通过。此后单独授权 V04 并确认通过后继续 T06 本机实施。详见[任务范围](tasks.md#登录与可信客户端增量)与[操作手册](../../docs/p7-local.md#r05-本机登录与可信客户端)。

### V04 可行性

Linux x86_64、Node v24.22.3、Playwright 1.62.1、Chromium 156.0.8078.79。在临时 HOME 建立独立 NSS 库、测试证书及浏览器配置。仅监听回环，实验结束清理。宿主确认走当前 UID 持有的私有目录和 Unix 套接字，分别检查 0700、0600。网页无管理路由。使用合成属主与独立 SQLite 记录，未验证实际安装器、其他操作系统或真实手机。

[实验](lab/v04.mjs)中两个浏览器配置同时申请，选中一端后另一端仍无权，重复确认被拒。明确授权后同配置新标签和正常重开可接续。脚本看不到 HttpOnly 凭据。独立主机名无原 Cookie，错主机请求被拒，同一主机换端口仍适用原 Cookie。宿主切换活动代次后旧登录失效。首次检查错主机时空 403 触发浏览器导航错误，改为固定拒绝正文后核实状态码。V04 仅在独立安全来源及可信宿主条件下通过。

### T06 隔离实现

- [登录记录与管理入口](../../apps/server/src/trusted-clients.ts)绑定原属主、实例、入口、业务授权与活动代次。申请、确认、兑换独立限频。登录凭据与申请证明只存摘要。当前会话、撤销及任务命令在同一控制库写事务内裁决，失效拒绝与时间水位持久化。恢复演练在 SQLite 备份后撤销一端，再以更高代次打开旧副本。备份中两项有效记录都不能登录，原宿主代次被拒。这是合成宿主接口验证，未运行 P8 真实迁移。
- [同源 API](../../apps/server/src/login-web.ts)与旧 Bearer 入口分离，共用设备任务校验。读取不推进或终止 Goal。验证旧端撤销后批准失败，合法端按原卡批准，效果未决时退出也不重派，按原键对账与交付各成功一次。业务撤权后旧登录不能取回任务。独占来源丢失时曾把写请求误报为普通冲突 409，已补反例并改为 503，客户端锁定。
- [客户端模块](../../apps/server/src/login-client.ts)将页面上下文与登录记录分开，拒绝过期重验、迟到回填和断线业务重放。[浏览器联调](lab/login.mjs)使用实际登录 API 和合成属主确认，验证确认前拒绝、同配置共享、独立配置隔离、浏览器和服务重开免输 Token、失联后退出及恢复时先退出。旧 Web 与 Electron 合成接续另跑通过，未据此认定新登录已在 Electron 或已安装 PWA 验收。
- 最终[登录测试](../../tests/app/login.test.mjs) 15/15，设备回归 58/58、V02 双进程 13/13，合计 86/86。覆盖 SR04 交错、跨源、混合凭据、审计失败、期限、回拨、代次与原审批接续。
- 按锁离线安装，格式、Lint、类型、构建、工程检查与工程测试 36/36 通过。全套应用 38 个文件、438 项通过。补入旧备份用例并修正宿主错误分类后，在最终副本重建，复跑上述 86 项及 HTTPS 浏览器实验。核对除 login-web.js 与 login.test.mjs 外的构建产物和应用测试文件一致。Linux 合成强杀 50/50，脚本化评测 4/4，P95 128 ms，模型调用及费用均 0。

## 验收与交接

[Draft PR #10](https://github.com/Arui-world/EverDot/pull/10) 截至 476796a 的 SR01–04 与 CR01–05 已关闭。本轮独立 AICR 待用户发起，范围为相对 476796a 的 T06、V04 证据和直接影响。CI 以最终提交 GitHub 检查为准。

仅完成 R05 本机隔离范围。主服务未注册登录或设备模式。V05、T07 待指定手机与受信连接，T08 待统一 UI、三端实装和正式 P8 初始化及安装恢复验收。真实设备能力保持关闭。Windows 11 真机故障矩阵 0/50，仍需指定隔离测试机与受控应用、macOS/KimiCU 契约样本及允许安装 PWA 的环境。正式设备连接、工具网关和阶段验收未完成。
