# NetSuite MCP 配置

本领域描述扩展如何将已连接的 NetSuite 工作区提供给支持的编码 Agent。

## Agent 配置

**Cline 全局 MCP 项**：Cline 用户级设置中的唯一 NetSuite MCP 注册项，一次指向一个已选工作区 profile。
_避免_：Cline 工作区级 MCP 项、每工作区 Cline 项

**Antigravity 工作区 MCP 项**：Antigravity 在当前工作区 `.agents/mcp_config.json` 中使用的固定短键 `netsuite-mcp`，指向该工作区已选的 NetSuite 连接。
_避免_：Antigravity 全局 MCP 项

## NetSuite 工具范围

**SuiteApps 模式**：按 `environment.json` 顶层 `SuiteApps` 数组指定的 SuiteApp applicationId 暴露 MCP 工具；数组顺序决定重名工具保留哪个定义。

**全部 tools 模式**：通过 NetSuite `/services/mcp/v1/all` 端点暴露当前账号可用的聚合工具集合。
