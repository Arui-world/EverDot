# EverDot

面向长期委托的个人智能体。P1 单机私聊链路已验收，见 [P1 验收记录](specs/p1-private-chat/report.md) 和[本机试用手册](docs/p1-local.md)。

[P2 精确审批与副作用恢复](specs/p2-approval/report.md#验收与交接)已验收。默认禁用工具，审批写入仅限新建隔离实例，见[本机审批与恢复手册](docs/p2-local.md)。

[P3 本机委托工作台](docs/p3-local.md)已验收并合入主分支，见[验证与交接](specs/p3-goals/report.md#验收与交接)。[P4 浏览器委托](docs/p4-local.md)已验收，仅在专用合成活动实例开放，见[验收范围与限制](specs/p4-browser/report.md#验收与交接)。

先读 [架构基线](docs/architecture.md)，再按任务阅读 [项目指令](AGENTS.md) 和 [开发流程](docs/development.md)。准备 Git 与 Node ≥ 22.19，在根目录运行 `node scripts/check.cjs` 和 `node --test tests/engineering.test.cjs`。无需安装 npm 包或提供私有文档、网络和密钥。

- [需求、设计与任务](specs/README.md) · [决策模板](docs/adr/template.md)
- [P0 验收报告](specs/p0-runtime-verification/report.md) · [已采纳的四项决策](docs/adr/0001-p0-runtime-and-storage.md) · [阶段路线图](docs/roadmap.md)
- [软件测试](tests/README.md) · [Agent 效果与可观测性](evals/README.md)
- [待确认问题](docs/decisions-pending.md) · [部署条件](infra/README.md)

架构原文包含本机路径和内部资料引用，已加入根目录忽略规则。仅持有原文时可另外运行 `node scripts/check.cjs --local-architecture` 核对版本。未经许可不要上传原文、凭据或运行数据。
