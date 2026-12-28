# P2 本机审批与恢复

使用 Node ≥ 22.19，在根目录运行 `npm ci --ignore-scripts --no-audit --no-fund` 和 `npm run build`。Windows PowerShell 可用 npm.cmd。先运行 `node evals/runners/p2.mjs` 在一次性目录完成六个本地场景。它使用 Pi 和脚本化本地替身，费用为零，不读真实模型密钥。强杀和审批挑战复现见[验证报告](../specs/p2-approval/report.md)。

## 启动隔离实例

默认 `EVERDOT_MODE=readonly`，沿用 [P1](p1-local.md) 的无工具模式。P2 控制库版本为 v6，当前代码启动时升级至 [P3 的 v7](p3-local.md#升级与复现)。先停机备份整个数据目录，旧实例不能就地启用写工具。只给隔离实例使用新的空目录，目录需在仓库外，服务独占，禁止其他账号写入或使用链接。Windows 须在可信宿主上配置用户专属 ACL，应用不管理 Windows ACL。只输入合成文本，原始私聊、Pi Session 和进程环境不受成果加密保护。

在 PowerShell 中设置本次试用环境。先保管好本次令牌和密钥。重启沿用同一组值，勿再次生成。不要粘贴到聊天、提交到仓库或写入日志。

```powershell
$env:EVERDOT_DATA = node -e "console.log(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'everdot-p2-')))"
$env:EVERDOT_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:EVERDOT_KEYS = node -e "const k=()=>require('node:crypto').randomBytes(32).toString('hex');console.log(JSON.stringify({active:'v1',versions:{v1:{ledger:k(),object:k()}}}))"
$env:EVERDOT_MODE = 'private'
$env:EVERDOT_MODEL = 'local'
$env:EVERDOT_PORT = '3090'
$base = 'http://127.0.0.1:3090'
$headers = @{ Authorization = "Bearer $env:EVERDOT_TOKEN" }
$server = Start-Process -FilePath node -ArgumentList 'dist/apps/server/src/main.js' -PassThru -WindowStyle Hidden
```

也可在前台直接运行 `npm start`，用持有同一令牌的单独客户端操作。服务只绑定回环地址。密钥版本是 `active` 指定的条目，每个版本分别提供两个不同的 32 字节随机密钥，以小写十六进制编码。轮换前停机并保留全部历史版本，新增条目再修改 active。业务启动校验历史密钥指纹，错钥时停写，不覆盖旧记录。

## 提议和决定

本地替身仅将以 `/save ` 开头的消息解释为写提议。消息最多 16 KiB，成果上限 64 KiB 在工具入口执行。用户和模型均不能选路径。先提交，再查询卡片。审批等待占据原队首，其他消息仍可入库。

```powershell
function Send-EverDotRequest($path, $payload) {
  $json = ConvertTo-Json -InputObject $payload -Compress
  Invoke-RestMethod -Method Post -Uri "$base$path" -Headers $headers -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($json))
}
$msg = Send-EverDotRequest '/messages' @{key='example-1'; text='/save synthetic sample'}
$url = "$base/messages/$($msg.id)"
$card = Invoke-RestMethod -Uri "$url/approvals" -Headers $headers
$card | Format-List
```

如果列表为空，稍后重查。核对用户、Dot、工具版本、目标、正文、转义文本、UTF-8 字节数、权限和截止时间。截止时间为 Unix 毫秒。创建后十分钟或事件受理后三十分钟取较早者。确认只写本次内容后才执行下一段。要拒绝则将 action 改为 deny。

```powershell
$card = @($card)[0]
$path = "/approvals/$($card.id)"
$vote = @{key='vote-1'; revision=$card.revision; digest=$card.digest; action='approve'}
Send-EverDotRequest "$path/decisions" $vote
Invoke-RestMethod -Uri $url -Headers $headers
Invoke-RestMethod -Uri "$base$path" -Headers $headers
Invoke-RestMethod -Uri "$base/audit/runs/$($card.run)" -Headers $headers
```

- 重发原决定使用同键同请求。修改内容、版本冲突或已派发后撤回返回 409。撤回需先 GET 最新卡片，再以新键、当前 revision 和 digest 提交 revoke，仅 approved 且尚未领取时有效。
- 确认后请求 `GET /evidence/{target}` 查看正文和回执。回答未交付时仍可按卡片和 Run 核实效果。生成预算耗尽后不得用新请求补做已确认的写入。
- 独立审计默认关闭。启动前可单独注入 `EVERDOT_AUDITOR` JSON，字段为独立随机 token、卡片上的 session、毫秒过期时间 expires、布尔 content。默认应设 content 为 false。该令牌仅用于审计与获授权的证据读取。撤权或过期后不可读，不能提交决定。
- `unknown` 阻塞队首。当前用户可用 `Send-EverDotRequest "$path/reconcile" @{key='query-1'}` 请求按原键查证。再次查询状态。缺少可信回执时保持冻结，禁止删库、移除残件、换键或换目标重发。

## 停写与故障恢复

先停止接收新请求，等待在途提交结束。前台服务使用 Ctrl+C。上面用 Start-Process 启动的隔离演示进程可在检查进程身份后用 `Stop-Process -InputObject $server` 停止，这属于异常退出。重启前确认旧进程已退出，等待原租约到期。普通恢复沿用目录、身份、模式和密钥。未决效果由原 Worker 在获得同一宿主锁后核实。

授权关闭后可仅保留 EVERDOT_DATA 和 EVERDOT_KEYS，设置 `$env:EVERDOT_MODE = 'reconcile'` 并运行 `node dist/apps/server/src/main.js`。此命令只处理已有私有实例的未决效果，不创建 HTTP 入口或业务 Run。退出 0 表示完成扫描，回执仍缺失时结论仍可为 unknown。宿主锁被占用时待原进程退出后再查。不得以重新授予用户权限作为查证前提。

离线对账只接受已登记且指纹一致的完整密钥集。业务启动可登记新增版本。离线模式不能登记版本，历史版本缺失、指纹变化或带入未登记版本都会在修改效果前退出。请从安全备份恢复对应版本，核对 active 后重复原命令。切回业务前恢复原模式和授权配置。

出现不兼容先停写。仅当升级后没有新增事实时才可恢复升级前的一致副本。已受理事件或有执行记录时保留控制库、Session、对象和密钥，按原键查证，禁止旧程序打开新库或从备份重放。

### 队首进入 review

1. 停止提交新消息，按上文停机，保留数据目录的一致副本和单独保管的密钥。先排除磁盘、事务或时钟故障。保留原事件、Run、审批 ID 和脱敏错误码。授权仍有效时，用原身份查看消息、审批卡和 Run 审计。按 runs 中的 epoch 和 writerGenerations 对照 history 的写权取得顺序。旧版本没有记录的代次会显示空数组。
2. C1 回滚时检查原消息是否已有回答、审批列表是否为空。没有卡时无许可可关。若存在 pending 卡且决定放弃，用当前版本和新决定键提交 deny。
3. C3 回滚后若仍为 approved 且效果 ready，可由当前授权用户在原卡上撤回。按下例重新读取最新版本。冲突时重新核对状态，已消费则进入下一步。授权关闭时保留关闭状态，离线对账不能代签撤回。

```powershell
$latest = Invoke-RestMethod -Uri "$base$path" -Headers $headers
if ($latest.state -eq 'approved' -and $latest.effect -eq 'ready') {
  Send-EverDotRequest "$path/decisions" @{action='revoke'; key=[guid]::NewGuid().ToString('N'); revision=$latest.revision; digest=$latest.digest}
}
```

4. C3 已消费或 C4 提交失败时，按原键离线查证 inflight、unknown。已确认的写入不能撤回。对照审计中的 receipt、delivery 和消息状态分别核实成果和交付。若出现 integrityError 或证据接口返回 503，保留原件并核对密钥和备份，禁止覆盖成果或再次派发。
5. 关闭许可或确认效果后仍须检查队首。P2 没有人工解除 review 的操作。保留阻塞并把上述标识、状态和恢复结果交给维护者核查原 Pi 提交。禁止手改数据库跳过队首、复制批准或以新消息重做。
