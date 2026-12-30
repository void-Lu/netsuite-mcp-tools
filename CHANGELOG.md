# 更新日志

本文件记录 NetSuite MCP Tools 扩展的版本变更。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.5.1] - 2026-12-30

### 修复

- 修复 OAuth 重新授权取消竞态，避免取消留下未处理拒绝或覆盖等待期间轮换的有效凭据；健康检查 401 时正确回滚旧凭据。

## [0.5.0] - 2026-12-28

- CLI 支持环境增删改与影响预览、回调地址查询、重新授权、损坏配置备份重置、SuiteApps 管理及五种 Agent 配置安装和清理。
- 增加 Windows 独立后台与 netsuite-mcp CLI，插件通过当前用户命名管道共用连接。关闭客户端后继续服务。
- 升级须安装配套 npm 包并重新授权。后台用 Windows DPAPI 保存凭据，区分网络中断与授权失效。
- 固定端口冲突直接报告，校验本地 MCP Origin。保留一级菜单预览与纯工具名复制。

## [0.4.2] - 2026-12-28

### 变更

- 已连接时，从一级菜单预览当前账号的 `/all` 工具。点击工具或按回车即可复制工具名并关闭列表。

## [0.4.1] - 2026-12-07

### 新增

- **多环境免重认证切换**：按工作区保存当前活跃连接，优先恢复并静默刷新 SecretStorage 凭据；切换时刷新已生成的本机 Agent MCP URL。
- **连接状态可见**：状态栏提示当前 Account ID，环境列表显示 `connected`；手动断开保留全部凭据和 `verified` 状态。
- **新增环境账号预填**：根据当前或已有环境预填 `<base>-sb`，填写时可补上沙盒编号或删去 `-sb` 填写生产账号。

### 变更

- **Account ID 校验**：新增、编辑和 `environment.json` 加载只接受生产账号（如 `1234567`）或带正整数编号的沙盒账号（如 `1234567-sb1`、`1234567_SB2`）。裸 `-sb`、`-sb0` 和其他后缀会被拦截。

### 安全

- 活跃连接指针保存在本机 workspace state，不写入共享 `environment.json`；代理只允许当前活跃连接路由。

## [0.4.0] - 2026-12-03

### 新增

- **环境配置看板**：通过状态栏原生向导新增环境，管理 Account ID、环境类型与 Public Client ID，并复制精确 Redirect URI；支持热更新、编辑、删除和损坏文件备份重置。
- **并发配置保护**：环境写操作通过串行队列从磁盘重新加载后修改；原子写入临时文件名加入 UUID，避免并发冲突。
- **凭据失效保护**：修改 Account ID 或 Client ID、删除环境时清除对应 SecretStorage 凭据与代理路由；外部文件变更会使不匹配的活跃会话立即失效。
- **配置引导更新**：README 与设置指南改为看板主线，并补充 Cline、Antigravity 与 SecretStorage 续连说明。

### 安全

- 损坏的 `environment.json` 不会被静默覆盖；看板提供原文件修复与先备份再重置流程。
- Public Client ID 拒绝 URL、空白、PEM、Bearer 与 JWT 特征输入，错误提示不回显输入内容。

## [0.3.8] - 2026-12-03

### 新增

- **SuiteApp 候选与 `/all` 工具预览**：添加 custom tools 支持从内置、项目共享和本机历史候选中多选，保留手动输入，并可分页预览当前 Role 在 `/all` 下可见的工具。
- **SuiteApp 候选历史**：`environment.json` 保存项目级 `knownSuiteApps`，VS Code 机器级 `netsuiteMcp.knownSuiteApps` 保存本机历史；本机历史不会反向写入项目配置。
- **MCP 工具分页发现**：健康检查和 `/all` 预览完整读取 `tools/list` 的 `nextCursor` 页面，并限制最多 20 页。


## [0.3.7] - 2026-12-03

### 新增

- **已连接看板管理 Custom Tools**：支持切换 NetSuite `/all`、按 SuiteApp `applicationId` 添加或移除工具，并初始化为标准 MCP Tools 列表。添加和切换前会先检查目标端点；多 SuiteApp 工具由本机代理聚合并按 SuiteApps 顺序处理重名。更新后需在 Agent 客户端刷新或重连 MCP。
- **environment.json 工具配置**：新增顶层 `toolsMode` 与 `SuiteApps`，旧配置自动采用标准 SuiteApp 默认值。

## [0.3.6] - 2026-11-25

### 新增

- **状态栏增加环境配置**：未连接与已连接看板均可追加 sandbox 或 production 草稿；sandbox 自动补充下一个 `sb` 编号，production 已存在时跳过。
- **Antigravity 工作区 MCP 配置**：在 Agent 配置生成和清理中支持 Antigravity，将 `serverUrl` 写入当前工作区 `.agents/mcp_config.json`。生成时补充 Git 忽略规则，并保护已跟踪配置和其他服务器条目。

### 变更

- **environment.json 移除 schemaVersion**：新写入不再包含版本字段；历史版本 1、2、3 继续兼容，并在下一次保存时移除该字段。

### 修复

- **Antigravity 服务器短名**：`.agents/mcp_config.json` 现使用固定短键 `netsuite-mcp`，避免 Antigravity 将工具名拼成 `mcp_<server>_<tool>` 后超过 64 字符并丢弃全部 `ns_*` 工具。生成、端口刷新和清理会把本扩展托管的旧 `netsuite-mcp-<workspaceId>` 条目安全迁移或删除，同时更新过时的短名 URL，并保留其他服务器及未通过 loopback 所有权检查的条目。Antigravity 不读取项目 `.mcp.json`，该文件仍由 Claude Code 使用长名。
- **Windows 路径大小写保护**：检查 Antigravity 配置是否被 Git 跟踪时忽略路径大小写，避免大小写不同的已跟踪路径被误覆盖。

### 变更

- **关闭 VS Code 保留未过期 Token**：关闭只断开本机代理，Token 留在 VS Code SecretStorage。再次打开时，距过期超过 5 分钟直接续连；已过期或进入 5 分钟窗口则静默刷新一次，失败会清除凭据。只有「断开连接」或删除档案会主动清除凭据。
- **授权改回系统默认浏览器**：启动连接和重新授权不再优先打开 Edge/Chrome 独立用户目录，改为系统默认浏览器。已有的 `%LOCALAPPDATA%\netsuite-mcp-tools\browser-profile` 不会自动删除。

## [0.3.5] - 2026-10-15

### 修复

- **Cline resources/templates/list HTTP 400**：NetSuite 对 `resources/templates/list`（以及部分其它未实现方法）返回 HTTP 400 + JSON-RPC `Capability not supported`。Cline Streamable HTTP 把非 2xx 当成传输错误并触发 reconnect 循环（UI 一直 restarting）。代理现对 `resources/templates/list` 本地返回 HTTP 200 空 `resourceTemplates`；其它上游 HTTP ≥400 且 body 为带 `error` 的 JSON-RPC 时，将状态改写为 200，保留原错误体。
- **SuiteCloud 工具描述长度**：本地 MCP 代理在转发 `tools/list` 时将每个 tool `description` 截断至最多 4000 字符（SuiteCloud Developer Assistant 对超过 4096 的描述返回 HTTP 204 空 body），并移除 `inputSchema` / `parameters` 根级 `title`，避免 Cline 报 `AI_EmptyResponseBodyError`。
- **Cline tools/list gzip**：转发并改写 `tools/list` 时，若上游返回 `content-encoding: gzip`（或其它压缩），先解压再做描述截断；写出明文 JSON 时删除 `content-encoding`。此前把 gzip 字节当 UTF-8 解析却仍保留 gzip 头，Cline 解压报 `incorrect header check` 并不断 restarting。tools/list 请求同时设置 `Accept-Encoding: identity`。
- **Cline Streamable HTTP GET/SSE**：本地 MCP 代理对 `/{profileId}/mcp` 的 GET/HEAD 直接返回 **405 Method Not Allowed**（`Allow: POST`），不再转发到 Oracle。Oracle 对 `Accept: text/event-stream` 返回 406；Cline 的 Streamable HTTP 客户端仅将 405 视为“不支持 SSE”，其它状态会重连循环并导致 tools 列表起不来。

### 新增

- **Cline MCP 配置**：Agent 配置生成和清理现已支持 Cline。写入用户级 `mcpServers.netsuite-mcp`（`streamableHttp`），路径由 `CLINE_MCP_SETTINGS_PATH` 指定或默认为 `~/.cline/data/settings/cline_mcp_settings.json`。生成选择完整 profile URL；端口刷新仅更新 profile 路径匹配的现有条目；清理仅删除通过 loopback 所有权检查的精确键，并保留 `netsuite-mcp-*` 兄弟条目。

## [0.3.4] - 2026-09-14

### 修复

- **Cline resources/templates/list HTTP 400**：NetSuite 对 `resources/templates/list`（以及部分其它未实现方法）返回 HTTP 400 + JSON-RPC `Capability not supported`。Cline Streamable HTTP 把非 2xx 当成传输错误并触发 reconnect 循环（UI 一直 restarting）。代理现对 `resources/templates/list` 本地返回 HTTP 200 空 `resourceTemplates`；其它上游 HTTP ≥400 且 body 为带 `error` 的 JSON-RPC 时，将状态改写为 200，保留原错误体。
- **OAuth 使用独立浏览器用户目录**：授权改为优先用 Edge/Chrome 的 `--user-data-dir`（`%LOCALAPPDATA%\\netsuite-mcp-tools\\browser-profile`）打开，不碰默认浏览器配置。找不到 Edge/Chrome 时回退系统默认浏览器。

## [0.3.3] - 2026-07-29

### 变更

- **Codex 配置生成一致性**：Codex 现在与 VS Code Copilot、Claude Code 一样，只新增或更新当前工作区的受托管配置条目；不再在生成后扫描或提示清理历史条目。用户仍可通过 **清理 MCP 配置** 显式移除历史受托管条目。
- **MCP Standard Tools 前置条件**：README 的故障处理新增说明：仅完成 OAuth 和 MCP 健康检查不代表已发布工具；目标 NetSuite 账号还必须安装并启用 Oracle NetSuite 的 **MCP Standard Tools** SuiteApp。

## [0.3.2] - 2026-07-29

### 变更

- **Codex 项目级 MCP 配置**：生成、刷新和清理 Codex MCP 配置时，扩展改为仅操作当前工作区的 `.codex/config.toml`，不再读取或修改用户级 `~/.codex/config.toml`。项目配置被 Git 跟踪时会拒绝改写。
- **环境配置迁移修复**：重新打开 v3 模板不会再误报“已补全”；已有 v2 read/write profile 会正确迁移为单一 profile。

## [0.3.1] - 2026-07-29

### 变更

- **端口占用自动恢复**：当 `environment.json` 中持久化的 `listener.port` 被其他进程占用时，扩展不再要求用户手动释放端口，而是自动分配一个新的高位端口并更新 `environment.json`。由于 NetSuite 遵循 RFC 8252 对 loopback Redirect URI 不校验端口，OAuth 授权不受影响，无需在 Integration 中更新 Redirect URI。
- **MCP 配置自动刷新**：端口变更后，扩展自动调用 `refreshExisting` 同步更新已生成的 MCP 配置（`.vscode/mcp.json`、`.mcp.json`、`~/.codex/config.toml`）中的 URL，确保 Agent 连接地址与当前监听端口一致。刷新失败不影响代理启动，用户仍可通过"生成 Agent 配置"手动更新。
- **代理启动竞态重试**：`ensureProxyStarted` 在 `proxy.start` 遇到 `EADDRINUSE` 竞态时自动重试（最多 3 次），每次重试会通过 `getOrAllocate` 检测到旧端口被占用并分配新端口，而非直接报错。
- **UI 提示更新**：状态栏"需要修复"状态、`oauth-callback-unavailable` 错误及故障处理表中涉及"请释放端口"的文案已更新为"请重试"，反映端口冲突现在被自动处理。

## [0.3.0] - 2026-07-29

### 新增

- **断开连接**：已连接状态下可从下拉框选择"断开连接"，清除当前工作区的内存 token、停止本机代理服务器，并将 profile 状态回退为 `registered`。已生成的 MCP 配置不会被自动清理，方便后续重新启动连接。
- **Agent 多选**：生成 Agent 配置和清理 MCP 配置时，弹出多选下拉框选择目标 Agent（VS Code Copilot、Claude Code、Codex CLI），允许多选，空选静默返回。
- **Codex 陈旧条目检测**：生成 Codex 配置时，扫描已有的 `netsuite-mcp-*` 条目，检查其 URL 中的端口是否仍在当前机器的 `allocatedPorts` 列表中。不在列表中的条目被视为陈旧残留，提示用户清理。
- **重新授权保留旧 token**：点击"重新授权"时不再提前清除当前 token。旧 token 在新授权完成前继续有效，避免授权中途或失败导致连接意外中断。
- **Schema v3 迁移**：`environment.json` 从 v2 自动迁移到 v3，将 read/write 两个 profile 合并为一个（优先保留已验证的，其次保留有 clientId 的），移除 `access` 字段。

### 变更

- **移除 read/write 区分**：每个工作区只有一个 profile 和一个 MCP 连接。实际读写权限完全由 NetSuite Role 控制，本地不再做 read/write 区分。移除了 `AccessMode` 类型、`enableWrite`/`disableWrite` 命令、`writeEnabled` 状态栏状态、`ensureWriteProfilesForReadEnvironments` 等全部 write 相关逻辑。
- **MCP 命名改为 workspaceId**：JSON 和 Codex 配置统一使用 `netsuite-mcp-<workspaceId>` 命名，不再区分 read/write，不再包含 accountId。
- **"测试连接"改名为"启动连接"**：未连接状态下的操作菜单中，"测试连接"改名为"启动连接"；已连接状态下保留"重新授权"。
- **状态栏文案更新**："未配置"改为"未连接"，"只读已连接"改为"已连接"，tooltip 根据 clientId 是否已填写区分"点击启动连接"和"点击配置连接"。
- **代理路由判断**：`resolveProxyRoute` 的启用条件改为 `profile.status === "verified" && hasActiveSession`，移除了 `ProxyRoute.enabled` 字段。
- **`beginAuthorization` 清理旧 pending**：开始新的授权流程时，自动清理同一 profileId 的旧 pending authorization，避免连续点击产生竞态。

### 移除

- **移除 `enableWrite` / `disableWrite` 命令**：不再提供"启用写入连接"和"关闭写入连接"操作。
- **移除 `getCodexConflictUrl`**：新命名以 workspaceId 保证唯一性，不再需要冲突检测。
- **移除 `codexServerName` 函数**：统一使用 `managedServerName(workspaceId)`。
- **移除 `ProfileStatus` 中的 `"active"`**：当前代码未使用此值。

## [0.2.0] - 2026-07-29

### 新增

- **状态栏路由命令**：点击状态栏按钮的行为现在根据当前连接状态自动切换，无需通过 Ctrl+Shift+P 搜索命令。
  - **未配置**：无有效配置时同时打开 `environment.json` 和操作下拉框；有有效配置时仅弹出下拉框。
  - **只读已连接 / 写入已启用**：点击弹出操作下拉框，展示当前状态下所有可用操作。
  - **需要修复**：点击弹出端口占用错误提示。
- **Token 丢失检测**：状态栏现在区分"磁盘上 verified"与"运行时持有内存 token"。VS Code 重启后若 OAuth 会话丢失，状态栏会回退显示"未配置"而非误报"已连接"。
- **启用写入连接按需创建**：选择"启用写入连接"时，自动为缺少 write profile 的 environment 创建 draft 模板；若 clientId 为空则弹输入框引导填写。
- **清理 MCP 配置操作**：新增轻量操作，扫描 `.vscode/mcp.json`、`.mcp.json` 和 `~/.codex/config.toml`，按 `netsuite-mcp-*` 名称模式删除所有由本扩展托管的条目，保留无关配置。
- **Codex CLI 支持**：生成 Agent 配置时同时写入 `~/.codex/config.toml` 的 `[mcp_servers.netsuite-mcp-<access>]` TOML 表（简化名称，不带 accountId，全局唯一 read/write 各一个）。切换工作区重新生成时若检测到已有条目指向不同 URL，弹窗确认是否覆盖。
- **单 profile 自动选中**：当操作目标仅有一条符合条件的 profile 时，跳过 QuickPick 选择框直接执行。

### 变更

- `configureProfile` 的 InformationMessage 不再阻塞后续操作，文件打开后下拉框立即弹出。
- `enableWrite` 流程增强：支持 draft write profile 的按需创建、clientId 交互输入、未验证时自动发起 OAuth 授权。
- `pickProfile` 在仅一条结果时自动选中，减少不必要的交互步骤。

### 移除

- **移除 `removeProfile` 命令**：不再从命令面板提供"移除连接"操作。如需清理，请手动编辑 `environment.json` 并使用"清理 MCP 配置"操作移除残留的 MCP server 条目。

## [0.1.0] - 2026-07-28

### 新增

- 通过本机浏览器 OAuth 2.0 Authorization Code + PKCE 代理将 NetSuite AI Connector 安全接入 VS Code MCP 客户端。
- 本机 loopback HTTP 代理：自动获取和刷新 access token，注入 `Authorization: Bearer` 头后转发 MCP 请求到 NetSuite SuiteTalk 端点。
- 零数据健康检查：授权后执行 `initialize` → `notifications/initialized` → `tools/list` 四阶段验证，不产生任何业务数据写入。
- `environment.json` 配置模板：自动初始化、迁移 v1 证书配置、字段级校验和补全。
- 只读 / 写入 profile 分离：写入连接每次 VS Code 会话需显式启用，重启后自动关闭。
- MCP 配置写入：自动生成 `.vscode/mcp.json` 和 `.mcp.json`，支持 JSONC 注释，不覆盖非本扩展管理的条目。
- 端口分配隔离：跨工作区端口冲突检测和共享端口索引。
- 脱敏日志：profile ID、token、client ID 等敏感信息在日志中自动脱敏。
