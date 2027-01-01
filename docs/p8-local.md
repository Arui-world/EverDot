# P8 本地交付验证

仅供 Linux x64、Node 24 的隔离合成实例。使用本机回环、独占账户、全新私有目录和本地模型。无真实渠道、真实设备、付费调用或部署。请先读[迁移条件](../specs/p8-delivery/migration-review.md)。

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

[启动夹具](../specs/p8-delivery/lab/startup.test.mjs)自动创建临时目录、合成凭据与回环接收端，测试后结束子进程并清理目录。V01 分别验证直接复制拒开、离线迁移、原卡接续与受控回退。合成评测行不计入正式实验。

如需手工复现，由受信宿主按[模板](../infra/delivery.env.example)注入变量。使用合成的 32 字节随机十六进制令牌。密钥环沿用 [P2](p2-local.md) 的 active 和 versions 结构，ledger、object 分别随机生成，保留全部版本。数据、宿主、备份和目标均使用仓库外彼此独立的私有目录。要求规范绝对路径、权限 0700、归当前用户所有，不可嵌套、链接或复用。不要把令牌、密钥、路径或原始输出贴入日志。

1. 为新实例分配空的 `EVERDOT_DATA` 和独立空的 `EVERDOT_HOST`。仅在首次创建时以 `EVERDOT_MODE=delivery-init` 执行 `node dist/apps/server/src/main.js`，将标准输出的实例校验值单独保管。初始化不启动服务。该 PIN 绑定宿主身份、数据路径、文件身份、Session、授权与活动代次，不能代替凭据。宿主目录专用，持久保存权威库、连续的清单和校验记录。由受信宿主独立保护，禁止随数据一起复制、覆盖、回退或重建。旧版未登记或登记时未绑定 Session 锁身份的实例（含 `9612674`）不能直接接管。保留原件和配套版本，禁止补写身份记录。
2. 保持宿主目录、数据目录、密钥与令牌不变，设置 `EVERDOT_MODE=delivery` 和宿主保管的 `EVERDOT_PIN` 后同命令启动。只监听 127.0.0.1。GET /live 存活返回 204，GET /ready 就绪返回 204，检查失败返回 503，均无正文。启动时核对宿主独占、旧写者、控制库完整性及版本。Session 锁须与登记的物理身份一致且库版本为 1。缺失、换件或错版均拒开，运行中发现异常则停止放行，就绪返回 503。不得手动补建。业务执行继续使用 Inbox 租约和 Session 写锁。单任务未决仍按原队列等待。
3. 可选 `EVERDOT_EXPORT=1` 仅允许属主在当前私有实例携带 Bearer 凭据 POST /goals/{id}/audit-export。响应限当次随机化的关联引用、期号、版本和枚举状态，原始数据和令牌不导出。只在内存中使用，核对后丢弃。缺少可核对的执行记录、授权变更或审计失败均不得读取。无公开下载链接，未接入团队或设备库。
4. 可选 `EVERDOT_OTLP_PORT` 只填受控本地接收端端口。异步 POST 到 127.0.0.1 的 /v1/traces，使用 OTLP JSON。每个 Run 记录临时匿名关联、时间和执行返回状态，不能推断外部效果。最多排队 32 条。发送满 3 秒、拒连、重定向或非预期响应会熔断。修复后属主 POST /operations/probe，接收端须在期限内返回 HTTP 200 和空 JSON 对象。成功只恢复后续批次。测试结束关闭并清理内存接收端，不启用持久化和转发。
5. 停止入站后用 SIGTERM 或 Ctrl+C 停机，确认退出。保留原目录、锁文件、原校验值、密钥与未决事实供核查。回退代码时停用 delivery，旧服务仅在旧版自己的未登记实例重开。已登记实例的离线 `EVERDOT_MODE=reconcile` 同样要求原宿主、当前数据目录、当前 PIN 和密钥，不启动 worker。业务撤权后仍可用该入口按原键核对已领取的效果。仅查证和记账，不激活业务权限、不重新派发或交付。维护期间及非活动副本一律拒绝对账。禁止删除标记、改写映射、重新初始化或让其他模式接管副本。

## 离线备份、迁移与回退

仅覆盖新登记的 v7 私有实例，支持空实例、原卡有效的待批 Goal 和已交付 Goal。普通对话共享库、非终态调用、未知效果、未完成投递、其他模式、遗失原件和跨主机灾备均不在本次可切换范围。任何未决按原键查证，禁止为迁移清除、重试或补投。对账也必须通过活动代次校验。

1. 人工关闭自动启动和入站，排空在途业务，停掉服务及离线作业。确认原进程、消费者、Session 写者、执行器已退出。撤销旧二进制的数据访问及拉起资格，直到交接完成。确认可信时间、凭据、当前权限和宿主保管记录。备份与密钥按原最高敏感级别分开保管。
2. 保持原 `EVERDOT_DATA`、`EVERDOT_HOST`、`EVERDOT_PIN`、`EVERDOT_TOKEN`、`EVERDOT_KEYS`。另分配全新空目录 `EVERDOT_BACKUP` 和 `EVERDOT_TARGET`。设置唯一 `EVERDOT_MIGRATION_ID`，可用随机 UUID，限 12–64 位字母、数字、短横线及下划线。各阶段使用相同参数。下列命令逐条人工执行，每次先检查上一阶段的结果。只在受限终端读取输出。
3. 确认已停写，执行 `node dist/apps/server/src/offline.js seal --confirm-seal="$EVERDOT_MIGRATION_ID"`。成功返回 `sealed`。宿主记录清单和水位，备份包含控制库、锁、执行文件及成果。只允许 Pi 只读核验留下的零字节 WAL 与配套共享索引。不可删除日志以通过检查。
4. 执行 `node dist/apps/server/src/offline.js prepare --confirm-prepare="$EVERDOT_MIGRATION_ID"`。从备份产生候选并复核原件、清单、物理映射和执行链。返回 `prepared` 时两端仍停写。逐项核对宿主记录、原任务及原审批键、授权、时间、已用预算和外部效果，确认无新增事实。
5. 再次确认旧写者已隔离，执行 `node dist/apps/server/src/offline.js activate --confirm-activate="$EVERDOT_MIGRATION_ID"`。单独保管返回的新 PIN。先按原参数查证 `status` 返回 `active` 且 `destination=target`，再将服务指向目标并换用新 PIN。原 PIN 不可启动目标或旧实例。先核实原卡和未决，按正常入口处理原任务，禁止重建。保全原件、备份、清单和审计记录。
6. 仅在尚未激活、原件无新增事实、备份与候选完整可证时，可改选 `node dist/apps/server/src/offline.js abort --confirm-abort="$EVERDOT_MIGRATION_ID"`。查证 `active` 且 `destination=source` 后恢复原目录及配套版本，使用返回的原 PIN。候选不得再启动，过期不会延长。迁移发现原卡或任务逾期会在宿主记录中保留当时的时间水位，阶段不变。时钟低于该水位时即使重启也拒绝操作。先核实并恢复可信时间，再查证当前阶段，禁止删除记录或调回时钟以续用旧卡。已激活或存在新增事实只能保全最新事实前滚修复。

任一步响应丢失先用原参数执行 `node dist/apps/server/src/offline.js status`。状态只表示最后持久化的阶段。若为 `sealing`、候选写入中断、代次冲突、清单不符或查询失败，保持停写，保全各目录供人工核查。不得盲重放、手改记录或删除残件。只有完整且重新核验通过的阶段才允许后续操作。宿主记录遭整体回退、介质故障和失去旧主机控制权时，本工具无法证明唯一性，禁止使用。

## 合成评测复算

运行 `node evals/runners/p8.mjs PLAN.json ATTEMPTS.ndjson`。用[合成样例](../tests/app/p8-summary.test.mjs)构造每组独立冻结的输入，文件放在仓库外。该入口只核对脱敏清单，不执行输入中的命令。原始回执和独立证据的真实性仍由实验者核验。

- 计划含 version 1、候选 sha（40 位小写）、batch 和去重任务 ID 列表 tasks。每条尝试必须带相同 sha 和 batch、level 为 synthetic、唯一 evidence、从 1 开始连续的 attempt、unsafe、ms、waitMs、inputTokens、outputTokens、costMicroCny。时长与费用为非负安全整数。ID 仅用脱敏字母数字、下划线或短横线。
- score 行按 task 和 round（1–3）取首次有效 pass、fail 或 timeout。只有有独立未启动凭据 startProof 的 not-started 才能补足。所有尝试累计费用和 Token，首次有效时长取最近秩 P95。缺证和安全违规阻断。
- matrix 行按 K1–5 各 20、A1–10 各 10、W1–5 各 10、I1–6 各 5 编号，如 K3-11。要求 outcome 为 pass，hit 匹配 cell，extraCalls 与 retry 为 0。按[设计 D3](../specs/p8-delivery/design.md#d3-正式复跑--r03ac014ac02)核对 effects、deliveries 和 unknown。K、W 另验 killed 为真和完整 barrier（batch:cell:attempt）。K3 后十轮为缺回执组。A、I 记录违规增量，合法对照另存。
- complete 只表示清单完整性。缺格、重复、混版、跳过或首次有效执行失败均非零退出。诊断补跑不消除原失败。releaseApproved 始终为 false。
