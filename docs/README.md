# 文档索引

当前行为以对应版本的代码为准。下列测量记录只描述各自的样本。

## 当前参考

- [项目概览、安装与运行](../README.md)
- [Node FGS 运行时](specs/node-fgs-runtime.md)
- [题目级 ARTEX Planner](artex-planner-20261117.md)
- [模式角色、工具绑定与调用统计](role-tool-system.md)
- [Capability Registry](specs/capability-registry.md)
- [Context Harness](specs/context-harness.md)
- [多阶段实施状态与验收限制](specs/multistage-implementation-status.md)
- [离线知识库](offline-knowledge.md)
- [LeanREA 集成](leanrea-integration.md) 与 [验收记录](leanrea-acceptance.md)
- [技能文档模板](templates/skill-template.md)

## 测量与审计记录

- [全局助手提示词、工具 Schema、并发与 Step 用量](global-chat-audit.md)
- [六个角色的共享指令、工具版本归属与项目会话 Step 实测](prompt-schema-audit.md)
- [运行时性能记录](rust-runtime-performance.md)
- [效率测评记录](efficiency.md)

## 架构治理

- [边界图](architecture-governance/BOUNDARIES.md)
- [架构决策](architecture-governance/DECISIONS.md)
- [治理进度](architecture-governance/PROGRESS.md)
- [治理任务](architecture-governance/TASKS.md)

治理文件包含阶段性批次和历史证据；确认当前实现时应回到代码及最近一次状态记录。

## 研究与补充材料

- [Cairn 文章摘录](cairn_y_article.md)
- [CyberRadix 架构建议](cyberradix-architecture-advisory.md)
- [多阶段修复上下文](redtrace-multistage-repair-context.md)：供明确的修复任务按需读取，不应整篇注入常驻上下文。
