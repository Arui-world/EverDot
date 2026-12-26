# P1 本机私聊运行手册

常规启动仅开放合成身份、真实 Pi Durable 与本地模型替身。回答中的 `[local n]` 表示替身收到的用户消息数。常规入口不读取千问密钥，不外发消息。只用测试文本。会话和回答保存在本机 SQLite，未实现静态加密，数据目录仅限测试用户访问。

## T10 专项验证

在仓库根目录构建后，运行 `node evals/runners/p1.mjs --offline` 可离线演练完整流程，或运行 `node --test tests/app/qwen.test.mjs` 验证出站边界。两者都不读取密钥。日常服务仍用 local，不接受调用者指定的模型或端点。

2026-12-26 的真实运行命令为 `node evals/runners/p1.mjs --live-p1-v1`，本次 3 次授权已经用完。新运行须另获授权并确认新的批次、价格、端点与样本。不要清除或覆盖本次占用记录。仅专项入口从 Git 忽略的根目录 `.env` 读取 `QWEN_API_KEY`、`QWEN_BASE_URL`（北京兼容接口）和 `QWEN_MODEL`（qwen3.8-flash）。不在命令行传密钥。

真实批次在 Git 忽略的 `evals/runs/p1-v1/` 排他创建目录并预留额度，每轮发送前独占写入 started，收到有效响应后记录 usage，完成交付校验再记 result。按[评测说明](../evals/README.md)核对 summary。若只有 started 或出现 error，费用可能未知，按时间核对供应商账单。目录只能保护当前工作副本，跨副本不共享额度。独立临时数据库随演练结束清理，不留原文。真实请求的费用以人民币记录，Pi 的美元费用字段未换算，不能用其零值推断免费。

## 构建与自动验证

准备 Git、Node ≥ 22.19 和 npm。按[开发流程](development.md)在根目录执行以下命令。Windows PowerShell 若拦截 npm.ps1，使用 npm.cmd。

```powershell
node scripts/check.cjs
node --test tests/engineering.test.cjs
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run format
npm.cmd run lint
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
```

任何命令失败先排查，不用旧 dist 代替本次构建。单独验证双轮、重启和身份隔离可在构建后运行 `node --test tests/app/server.test.mjs`。该测试自动选择回环空闲端口、生成临时凭据、停机并清理。故障演练运行 `node --test tests/app/inbox.test.mjs tests/app/writer.test.mjs tests/app/runtime.test.mjs tests/app/outbox.test.mjs tests/app/restore.test.mjs`，强杀只针对测试创建的子进程。

## 手动试用

在 PowerShell 会话中执行一次初始化，保持此终端打开。以下配置使用系统临时目录，凭据只留在环境中。重新启动同一份数据时沿用原令牌和目录，重新执行初始化会创建另一套数据。

```powershell
$env:EVERDOT_DATA = node -p "require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'everdot-demo-'))"
$env:EVERDOT_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('hex')"
$env:EVERDOT_MODEL = 'local'
$env:EVERDOT_PORT = '3090'
$headers = @{ Authorization = "Bearer $env:EVERDOT_TOKEN" }
$url = 'http://127.0.0.1:3090/messages'
$service = Start-Process -FilePath node -ArgumentList 'dist/apps/server/src/main.js' -WindowStyle Hidden -PassThru
```

服务只监听 127.0.0.1。手动前台运行可用 `npm.cmd start`。同一端口只启动一次。若启动失败，检查目录是否存在且可写、凭据与原绑定是否匹配、模型是否为 local、端口和库版本是否有效。不要把令牌粘贴到日志、命令参数或仓库。

```powershell
$body = @{ key = 'demo-1'; text = 'hello' } | ConvertTo-Json
$receipt = Invoke-RestMethod -Method Post -Uri $url -Headers $headers -ContentType 'application/json' -Body $body
Invoke-RestMethod -Uri "$url/$($receipt.id)" -Headers $headers
Invoke-RestMethod -Uri $url -Headers $headers
```

查询可重复，只有 delivered 返回回答。重交 demo-1 与原文复用同一 ID，改文返回 409。第二轮改为新键 demo-2。消息键与文本分别最多 128 和 16384 个 UTF-8 字节。输入仅有 key 和 text，不能覆盖身份、目标或模型。未授权返回 401。端点返回 503 或响应遗失时先用原键核对。

## 状态、停机与恢复

- pending 等待消费，claimed 正在执行，awaiting 等待投递，delivered 已在私聊可查，failed 表示失败，review 暂停对账。临时投递错误至多累计 3 次失败，重复查询不触发投递。进程重启扫描原队列。租约 15 秒，活跃时每 5 秒续租，仍有旧写者时继续等待。
- 提交回执丢失后先在原 Session 核对请求与输入。控制库持续无法写入提交映射、Run 阶段或尝试记录时，事件保留 claimed，后续消息按序等待。存储恢复后等待租约换代，沿用原消息键查询。接管时先将遗留的 started 标成 interrupted 并确认没有漏项。修复失败不启动模型，已结算的请求复用原结果。
- 已耗尽本地重试或时间上限显示 budget_exhausted，明确的模型失败或超时显示 generation_failed。真实请求一旦存在未结算的尝试，暂停对账，不补发。旧版本已进入 review 的记录不会自动放行。
- 优雅停机先停止新派发，等待已接入的 HTTP 请求和在途任务结束。停机时仍可能收到 202，重启后查询原受理 ID。单条查询按事件 ID 定位，列表按受理顺序返回。
- 使用前台服务时按 Ctrl+C 停止。使用上方独立测试进程时可在同一终端执行 `if (!$service.HasExited) { Stop-Process -InputObject $service; $service.WaitForExit() }` 模拟中断。再次只运行启动行并用原 ID 查询。若宿主卡死或关闭失败，确认原进程已经退出再恢复，禁止删除锁文件强抢。
- 维护人员在受限本机目录用只读 SQLite 客户端核对 control.db。按 event.id 关联 run.event、attempt.event、outbox.event、delivery.event 和 visible.event。检查重复数、尝试状态、代次和未决事件，不导出对话正文、凭据校验值或 Session 文件。若需撤权，管理员可在专用库执行 `UPDATE binding SET enabled=0 WHERE id=1`。后续读取、领取与投递拒绝，不撤回已完成的动作。
- 迁移前停止全部使用该目录的进程，备份整个目录到受限位置，保留 WAL、控制库、会话与锁库。空库初始化，v1–v4 升至 v5，未知版本拒绝。在副本验证 `PRAGMA integrity_check`、原绑定、消息键、未决状态及回答。回退时停写，保留异常库，核对备份之后的新增事实后，使用与备份匹配的程序及完整数据副本。无法核对时保持只读，不单独替换 Session、不自动重放。
- 测试结束确认进程已退出，清理仅本次创建的临时目录，移除当前终端的 EVERDOT_TOKEN 和 headers。保留数据时应另外安全保管原凭据。本版本没有令牌找回或自动换绑功能。
