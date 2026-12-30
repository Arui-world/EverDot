# 本机分层记忆试用

适用 [P5 v0.3](../specs/p5-memory/requirements.md) 的合成资料。单用户、单 Dot、一个私聊工作区，仅监听本机。个人和工作区视图共用属主令牌。请使用可信、独占的本机账户和空私有目录。普通聊天与 Pi 历史可能包含明文，凭据、业务数据、截图和日志请留在仓库外。

## 初始化与重开

在仓库根目录使用 Node ≥ 22.19、带 FTS5 的 SQLite 和 PowerShell。下列初始化只运行一次。示例使用临时目录，清理临时文件或关闭终端前须自行妥善保管目录和密钥。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
$env:EVERDOT_DATA = node -e "console.log(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'everdot-memory-')))"
$env:EVERDOT_KEYS = node -e "const key=()=>require('node:crypto').randomBytes(32).toString('hex');console.log(JSON.stringify({active:'v1',versions:{v1:{ledger:key(),object:key()}}}))"
$env:EVERDOT_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:EVERDOT_MODEL = 'local'
$env:EVERDOT_PORT = '3090'
$env:EVERDOT_MODE = 'memory-init'
npm start
```

确认初始化正常退出。保留原路径、密钥、令牌和模型配置，首次服务启动与以后重启均执行以下两行。

```powershell
$env:EVERDOT_MODE = 'memory'
npm start
```

在本机打开 `http://127.0.0.1:3090/`，在密码框输入本机访问令牌。勿将令牌放进 URL、聊天或日志。Ctrl+C 停止服务。无需手动操作 SQLite、启动浏览器服务或配置模型账号。

## 从创建到遗忘

1. 选择工作区记忆，填写主题、合成正文、分类及原因。可先搜索聊天与跟进，填入已完成的来源事件 ID。留空表示本人提供。个人域仅接受本人提供。
2. 提交后刷新审批与交付，打开对应卡片，核对域、原文、来源、目标版本和期限。选择批准或拒绝。即使待批时重启，也应处理原卡。以原事件的已确认效果和交付状态为准。
3. 创建含相同关键词的跟进，勾选使用已授权的记忆。按期查看使用记录及版本，点开原笔记查看历史和同主题条目。跟进只读。原始消息和记忆管理记录分开显示。
4. 个人笔记可以按版本授予 24 小时展示、跟进或两种用途。撤销立即收紧权限。修订须重新批准并重新授权。已交给接收端的内容无法追回。
5. 工作区同一版本经两个不同已结算 Run 引用并人工核验后，可将原文片段晋升为 7 天规则。正常降级可保留普通检索，纠错撤回会禁用两种注入。到期后仍可查看有效笔记。回滚使用下述 API。
6. **提交遗忘即禁用**。拒绝、撤回或超时仍禁用，需用原 ID 与版本重新提交遗忘。批准后生成不可恢复的墓碑。原聊天、审批及效果事实按原权限留存，磁盘不承诺安全擦除。

## API 与故障处理

本机请求使用 Bearer 认证和严格的 JSON 对象。完整路由见 [D2](../specs/p5-memory/design.md)，字段见 [parseChange](../packages/core/src/memory.ts)。变更示例如下，向 `POST /memory/workspace/changes` 发送一次即可。

```json
{"key":"demo1","action":"create","text":"周报先列已核验结果","category":"experience","source":"owner","topic":"周报","reason":"合成演示","observed":1,"expectedRevision":0}
```

- 保存返回的 event 和 id。同域同键原样重放返回原收据。409 时重新核对版本和原请求。用同域 `GET changes/:event` 查审批 ID，再用 `GET approvals/:id` 查卡。同一路径下 `POST decisions` 传新 key、卡片 revision、digest 和 action（approve、deny 或 revoke）。不确定时先用 `POST reconcile` 传 key 查原卡效果。
- 个人共享撤销同步生效，可用返回的 event 在个人域变更列表和详情核对 `revoked` 收据。没有待批卡或聊天交付。并发修订显示 `invalidated` 时，请先重读当前版本。
- 接收前记忆资格发生变化时，已确认未发送的请求释放预留，本次跟进以 `memory_changed` 停止。核对当前记忆后可重新委托。若来源跟进的原始证据不可用，先恢复原库并核验原委托，再提交笔记、晋升或回滚。
- 重新遗忘传新 key、action 为 forget、id、expectedRevision 和 reason。回滚额外要求工作区当前 rules 版本、previous 为仍有效的已降级规则事件、replace 为被替换的活动规则事件、原片段 text、verified 为 true、expires 为未来 UTC 毫秒且不超过 30 天。所有写入仍需逐笔审批，收紧共享权限可直接撤销。
- 503 时先停写，核查时钟、实例身份和密钥。恢复可信时间后再查原进度。效果未知、证据不一致或启动失败时保留现场，禁止反复新建请求、修改时间高水位或复制旧授权。
- 回退时停掉新服务，保留原位置的完整 v9 目录、密钥和回执供对账。用原代码、原模式与原目录运行 v7 或 v8。禁止混开、降版或用初始化覆盖。自动整理、向量后端和产品内手动压缩均未启用。

## 复现

构建后在仓库根目录执行。测试使用独立合成目录，压缩实验独立于生产入口。

```powershell
node --test tests/app/memory.test.mjs
node --test specs/p5-memory/lab/http.mjs specs/p5-memory/lab/limits.mjs specs/p5-memory/lab/compact.mjs
node specs/p5-memory/lab/search.mjs
node evals/runners/p5.mjs
```

结果及限制见[阶段报告](../specs/p5-memory/report.md#验收与交接)。
