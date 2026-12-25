# EverDot

面向长期委托的个人智能体。当前工程基线提供规格、开发约定和结构检查，不包含可运行服务。

先读 [架构基线](docs/architecture.md)，再按任务阅读 [项目指令](AGENTS.md) 和 [开发流程](docs/development.md)。准备 Git 与 Node ≥ 22.19，在根目录运行 `node scripts/check.cjs` 和 `node --test tests/engineering.test.cjs`。无需安装 npm 包或提供私有文档、网络和密钥。

- [需求、设计与任务](specs/README.md) · [决策模板](docs/adr/template.md)
- [软件测试](tests/README.md) · [Agent 效果与可观测性](evals/README.md)
- [待确认问题](docs/decisions-pending.md) · [部署条件](infra/README.md)

架构原文包含本机路径和内部资料引用，已加入根目录忽略规则。仅持有原文时可另外运行 `node scripts/check.cjs --local-architecture` 核对版本。未经许可不要上传原文、凭据或运行数据。
