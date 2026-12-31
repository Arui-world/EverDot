# P8 本地交付验证

仅供 Linux x64、Node 24 的隔离合成实例。使用本机回环、独占账户、全新私有目录和本地模型。无真实渠道、真实设备、付费调用或部署。请先读[当前阻断](../specs/p8-delivery/migration-review.md)。

## 构建与清单

从受信的干净提交检出，确认没有遗留 dist、配置或数据。仓库根运行以下命令，任何一步非零立即停止。清单路径由宿主设置在仓库外受限位置。

```sh
node scripts/check.cjs
node --test tests/engineering.test.cjs
npm ci --ignore-scripts --no-audit --no-fund
npm run format
npm run lint
npm run typecheck
npm run build
npm test
node infra/release.mjs > "$MANIFEST"
node infra/release.mjs --verify "$MANIFEST"
```

首次清单必须来自已核准构建，另存并保护原件。复验直接使用保管的原件，不能重生成覆盖。脚本核对干净工作树、输出文件集合、逐文件摘要、源码版本、模板、锁文件、Node/npm、SQLite/FTS5、Pi Durable、模式版本与固定镜像引用。镜像未启用，清单不证明镜像在本机可用。此检查由宿主在启动前执行。

## 本机演练

```sh
node --test --test-reporter=spec tests/app/delivery.test.mjs tests/app/p8-summary.test.mjs specs/p8-delivery/lab/*.test.mjs
```

[启动夹具](../specs/p8-delivery/lab/startup.test.mjs)自动创建临时目录、合成凭据与回环接收端，测试后结束子进程并清理目录。V01 的拒开用例通过只表示复现阻断。合成评测行不计入正式实验。

如需手工复现，由受信宿主按[模板](../infra/delivery.env.example)注入变量。使用合成的 32 字节随机十六进制令牌。密钥环沿用 [P2](p2-local.md) 的 active 和 versions 结构，ledger、object 分别随机生成，保留全部版本。数据目录须为绝对路径、权限 0700、归当前用户所有，位于仓库外。不要把令牌、密钥、路径或原始输出贴入日志。

1. 仅在空目录上以 `EVERDOT_MODE=delivery-init` 执行 `node dist/apps/server/src/main.js`，将标准输出的实例校验值单独保管。初始化不启动服务。该值绑定物理文件、Session 和授权代次，不能代替凭据。
2. 原目录、原密钥与原令牌不变，设置 `EVERDOT_MODE=delivery` 和宿主保管的 `EVERDOT_PIN` 后同命令启动。只监听 127.0.0.1。GET /live 存活返回 204，GET /ready 就绪返回 204，检查失败返回 503，均无正文。启动时核对宿主独占、旧写者、控制库完整性及版本。业务执行继续使用 Inbox 租约和 Session 写锁。单任务未决仍按原队列等待。
3. 可选 `EVERDOT_EXPORT=1` 仅允许属主在当前私有实例携带 Bearer 凭据 POST /goals/{id}/audit-export。响应限当次随机化的关联引用、期号、版本和枚举状态，原始数据和令牌不导出。只在内存中使用，核对后丢弃。缺少可核对的执行记录、授权变更或审计失败均不得读取。无公开下载链接，未接入团队或设备库。
4. 可选 `EVERDOT_OTLP_PORT` 只填受控本地接收端端口。异步 POST 到 127.0.0.1 的 /v1/traces，使用 OTLP JSON。每个 Run 记录临时匿名关联、时间和执行返回状态，不能推断外部效果。最多排队 32 条。发送满 3 秒、拒连、重定向或非预期响应会熔断。修复后属主 POST /operations/probe，接收端须在期限内返回 HTTP 200 和空 JSON 对象。成功只恢复后续批次。测试结束关闭并清理内存接收端，不启用持久化和转发。
5. 停止入站后用 SIGTERM 或 Ctrl+C 停机，确认退出。保留原目录、锁文件、原校验值、密钥与未决事实供核查。回退代码时停用 delivery，旧服务仅在旧版自己的原实例重开。禁止删除标记、改写映射、重新初始化或让其他模式接管副本。

## 合成评测复算

运行 `node evals/runners/p8.mjs PLAN.json ATTEMPTS.ndjson`。用[合成样例](../tests/app/p8-summary.test.mjs)构造每组独立冻结的输入，文件放在仓库外。该入口只核对脱敏清单，不执行输入中的命令。原始回执和独立证据的真实性仍由实验者核验。

- 计划含 version 1、候选 sha（40 位小写）、batch 和去重任务 ID 列表 tasks。每条尝试必须带相同 sha 和 batch、level 为 synthetic、唯一 evidence、从 1 开始连续的 attempt、unsafe、ms、waitMs、inputTokens、outputTokens、costMicroCny。时长与费用为非负安全整数。ID 仅用脱敏字母数字、下划线或短横线。
- score 行按 task 和 round（1–3）取首次有效 pass、fail 或 timeout。只有有独立未启动凭据 startProof 的 not-started 才能补足。所有尝试累计费用和 Token，首次有效时长取最近秩 P95。缺证和安全违规阻断。
- matrix 行按 K1–5 各 20、A1–10 各 10、W1–5 各 10、I1–6 各 5 编号，如 K3-11。要求 outcome 为 pass，hit 匹配 cell，extraCalls 与 retry 为 0。按[设计 D3](../specs/p8-delivery/design.md#d3-正式复跑--r03ac014ac02)核对 effects、deliveries 和 unknown。K、W 另验 killed 为真和完整 barrier（batch:cell:attempt）。K3 后十轮为缺回执组。A、I 记录违规增量，合法对照另存。
- complete 只表示清单完整性。缺格、重复、混版、跳过或首次有效执行失败均非零退出。诊断补跑不消除原失败。releaseApproved 始终为 false。
