---
name: code-review
description: 只读审查 Git Diff、PR、分支、提交、暂存区或工作区，支持定向复审。单纯实现或解释代码时跳过。
---

# 代码审查

用户发起只读审查。仅审实现前规格时走项目的 Spec Review 流程。

按[审查策略](references/review-policy.md)锁定范围与快照，确定判定和停止条件。Git 示例按目标选读，§3 仅分工时读，接续条款按需读。

## 风险参考

只读命中的检查项及项目约定的相关规则，可多选。

仅在 EverDot 审查身份、审批、执行、设备、恢复、记忆或分层变更时，补读[项目约束](references/everdot.md)对应条款。

| 信号 | 规则 |
| --- | --- |
| 条件、计算、状态迁移、兼容性 | [业务逻辑](references/review-checklist.md#业务逻辑) |
| 外部输入、权限、隐私、工具执行 | [安全性](references/review-checklist.md#安全性) |
| 异步、共享状态、事务、重放、数据一致性 | [并发与一致性](references/review-checklist.md#并发与一致性) |
| 循环、查询、批量、缓存、资源占用 | [性能](references/review-checklist.md#性能) |
| 失败分支、超时、取消、重试 | [异常处理](references/review-checklist.md#异常处理) |
| 依赖方向、公共接口兼容性、跨模块契约 | [架构合理性](references/review-checklist.md#架构合理性) |

从需求和契约独立判断预期，追踪可达输入、调用链和跨模块影响，检验上游校验、幂等、补偿等反证。按[验证方法](references/verify.md)核实已有证据，针对风险补验并保留可复用反例。核对覆盖后交付一份报告，不批准部分审查。
