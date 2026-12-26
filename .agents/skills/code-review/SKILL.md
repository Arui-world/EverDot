---
name: code-review
description: 独立审查 Git Diff、PR、分支、提交、暂存区或工作区变更。适用于全量代码审查、合并前检查、修复后的定向复审和 code review。单纯实现功能、解释代码或整理格式时跳过。
---

# 代码审查

仅由用户在独立会话发起只读审查或复审。遵守[审查策略](references/review-policy.md)的边界、范围、判定和停止条件。Git 示例按目标选读，§3 仅分工时读，中断或接续按需读。

先核对可用上下文、交接与路径清单，锁定本轮范围和快照。依据原始需求、规格/AC、接口与测试判断预期，开发报告仅作线索。按逻辑合并读取变更段及必要上下文，复用同一快照已核实的证据。

## 风险参考

按变更选读下列命中章节，可多选。涉及 EverDot 身份、审批、执行、设备、恢复、记忆或分层时补读[项目约束](references/everdot.md)相关条款。

| 信号 | 规则 |
| --- | --- |
| 条件、计算、状态迁移、兼容性 | [业务逻辑](references/review-checklist.md#业务逻辑) |
| 外部输入、权限、隐私、工具执行 | [安全性](references/review-checklist.md#安全性) |
| 异步、共享状态、事务、重放、数据一致性 | [并发与一致性](references/review-checklist.md#并发与一致性) |
| 循环、查询、批量、缓存、资源占用 | [性能](references/review-checklist.md#性能) |
| 失败分支、超时、取消、重试 | [异常处理](references/review-checklist.md#异常处理) |
| 依赖方向、公共接口兼容性、跨模块契约 | [架构合理性](references/review-checklist.md#架构合理性) |

主审追踪可达输入、调用链和跨模块影响，主动检验上游校验、幂等、补偿等反证。按[验证方法](references/verify.md)选能区分预期与实际的最小检查。缺失断言单列，不代写业务测试。核对实际覆盖，按策略交付一份报告，不批准部分审查。
