# P8 启动记录与验收证据索引

[需求](requirements.md) · [设计](design.md) · [任务](tasks.md) · [路线图](../../docs/roadmap.md)

## 本轮范围

S01 规格草案，基线为 [main d0447ca](https://github.com/Arui-world/EverDot/commit/d0447ca31685e5176f69f1035e9551bfb8ea2e97)。仅新增本目录四份文档。P7 尚在独立分支，引用固定快照。本轮回退可直接撤回文档变更，无数据迁移。

## 前序证据与待补项

表中仅登记历史事实和正式复跑入口。P0–P4 验收见路线图，P5 见阶段报告。合并状态与用户验收分别记录。

| 来源 | 已有依据 | P8 需要重新核对 |
| --- | --- | --- |
| [P0](../p0-runtime-verification/report.md) | Pi Durable 契约、跨库不一致及写者竞争 | 按 [ADR-0001](../../docs/adr/0001-p0-runtime-and-storage.md) 对照最终锁版与宿主，旧写者隔离、跨库查证 |
| [P1](../p1-private-chat/report.md) | 私聊接续与专项模型样本 | [当前启动入口](../../apps/server/src/main.ts) 的常规模式限定 local。历史专项调用不证明集成版真实模型链路，须另核对数据范围、预算和接入 |
| [P2](../p2-approval/report.md) | K1–K5、审批挑战与本机成果 | 校准候选版本的故障位置和独立计数。历史 [CI 失败](https://github.com/Arui-world/EverDot/actions/runs/52924445044/job/163852069248) 曾读到空屏障，原因未定。V03 覆盖此反例，历史通过次数不结转 |
| [P3](../p3-goals/report.md) | Goal 跨期、预算与每期文件身份 | 新目录恢复、撤权与委托接续，核对原键和实际费用 |
| [P4](../p4-browser/report.md) | 隔离浏览器及六类注入样本 | 固定镜像、真实浏览器与真实模型边界、站点效果和完整语料复跑 |
| [P5](../p5-memory/report.md) | 已验收，记忆隔离和压缩分别验证 | 复测撤权、跨域、注入上限及长期记忆质量。按[待确认事项](../../docs/decisions-pending.md)裁决整理实验 |
| [P6](../p6-collaboration/report.md) | [PR #8](https://github.com/Arui-world/EverDot/pull/8) 已进入 main，报告仍标未验收 | 真实 IM 0/3。飞书、Telegram、钉钉分别补真实配对、合法链路和错误绑定等反例，补用户验收 |
| [P7 c7b0f74](https://github.com/Arui-world/EverDot/blob/c7b0f74f826e1d01a0ce111fb13991b4ef772013/specs/p7-device/report.md) | [Draft PR #10](https://github.com/Arui-world/EverDot/pull/10) 的 Linux 合成故障 50/50，未进入本分支 | 按该快照，CR01–03 待独立复审，Windows 真机 0/50。缺指定设备应用、macOS/KimiCU 契约、可安装 PWA、正式连接、工具网关、三端联调与阶段验收 |

## 验收与交接

P8 尚未验收。V01–03、T01–07 与正式矩阵均未执行。下一入口为[独立规格审查](tasks.md#风险与审查)，范围以实际提交的四份文档和直接影响为准。工程自检结果随 Draft PR 记录。不得据此开放真实设备、发送消息、调用付费模型或部署。
