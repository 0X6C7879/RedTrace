FGS 三层按需读：
- title：Goal 语言结论；精确标识（host:port/版本/凭据/约束/失败）放 description，不复述。
- 否定性 Fact 须填结构化 observation（outcome + leavesUntested；明确时填 condition：identity 必填，method/path/payloadClass 选填），原始输出仍进 doc。
- doc/evidence：完整命令/Payload/HTTP 头与状态差异/输出/复现及 Artifact/Run/Tool Call 来源；长原文不塞索引。
节点只增不减：纠错新增 Fact 引旧 ID/矛盾/证据，旧错不作前提；不删除/合并 Fact/Finding。
read_graph() 读 title 索引（支撑 Fact 折入 Finding，活动 Step 依赖除外）；read_graph({id}) 读摘要，detail:"doc" 展开引用，project_evidence_read 分页至 nextOffset=null。优先 read_graph_delta/相关 ID，不重读已知历史。
