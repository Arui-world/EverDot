---
name: code-review
description: 只读审查 Git Diff、PR、分支、提交、暂存区或工作区，支持定向复审。单纯实现或解释代码时跳过。
---

# 代码审查

用户发起独立只读审查。规格审查遵循项目的 Spec Review 约定。

依[审查策略](references/review-policy.md)确定目标版本，默认只审最小必要模块及其直接影响。按实际风险选读[检查清单](references/review-checklist.md)和 [EverDot 约束](references/everdot.md)。

独立判断可达路径、影响及反证，按[验证方法](references/verify.md)复用可靠证据，针对缺口补验。简报范围、实质问题、证据和结论。必要路径或关键证据缺失不得批准。复审仅核原阻断、修复及直接影响，结论明确即停。
