# NetSuite MCP Tools

用于 Windows 本机 VS Code 的内部扩展：它通过 NetSuite OAuth 2.0 **Authorization Code + PKCE** 在系统默认浏览器中授权，在本机提供 Streamable HTTP MCP 代理，并为 VS Code Copilot、Claude Code、Codex CLI、Cline 与 Antigravity 生成无凭据的本地 MCP 配置。

当前版本：**v0.3.8**。版本变更详见 `CHANGELOG.md`。

> 这不是 M2M 或 mTLS 客户端证书代理。扩展使用 NetSuite Public Client Integration，授权码、PKCE verifier、state、access token 与 refresh token 只在当前 VS Code Extension Host 内存中存在。

## 支持范围

- Windows Desktop 上的本地单文件夹工作区
- 当前稳定版 VS Code Copilot、Claude Code CLI、Codex CLI 与 Cline，以及同一工作区内的 Google Antigravity VS Code 扩展
- 默认使用官方 NetSuite AI Connector SuiteApp：`com.netsuite.mcpstandardtools`；可在已连接看板选择 `/all` 或配置其他 SuiteApp applicationId
- NetSuite Public Client Integration 与非 Administrator Role

不支持 WSL、Remote SSH、Dev Container、Codespaces、macOS、Linux、局域网访问、任意 MCP URL、私钥迁移或其他 MCP 客户端。

## 安全模型

- 只监听 `127.0.0.1`；不监听局域网或 IPv6 地址。
- 每个工作区保存 `/.netsuite-mcp/environment.json`。其中只含可共享的非机密连接元数据、固定端口和端口排除清单。扩展将 `/.netsuite-mcp/logs/`、`/.vscode/mcp.json` 和 `/.mcp.json` 加入 `.gitignore`，并在生成 Antigravity 配置时补充 `/.agents/mcp_config.json`。
- `environment.json` 只保存非机密 profile 元数据、Public Client `clientId` 和受控的 loopback Redirect URI。
- 不生成或保存证书、私钥、Client Secret、授权码、PKCE verifier、state、access token 或 refresh token。
- 授权材料、认证头和 HTTP 正文不落盘、不写日志。
- 同一 Windows 用户下的恶意进程理论上可发现 loopback 端口，因此必须使用 NetSuite 最小权限 Role，且不要在不可信共享帐户上运行。

## 状态栏交互

扩展在状态栏左侧显示连接状态。**点击状态栏按钮**是所有操作的主入口，无需通过 Ctrl+Shift+P 搜索命令。

| 状态 | 文案 | 点击行为 |
| --- | --- | --- |
| 未连接（无有效 clientId） | `NetSuite MCP：未连接` | 打开 `environment.json` + 弹出操作下拉框 |
| 未连接（有有效 clientId） | `NetSuite MCP：未连接` | 弹出操作下拉框 |
| 已连接 | `NetSuite MCP：已连接` | 弹出操作下拉框 |
| 需要修复 | `NetSuite MCP：需要修复` | 弹出代理启动失败提示 |

VS Code 重启后，即使 `environment.json` 中 profile 标记为 `verified`，若内存中无 OAuth token，状态栏仍显示"未连接"而非误报"已连接"。

未连接看板在 **打开连接配置** 下方提供 **增加环境连接配置**；已连接看板在 **打开 environment.json** 下方提供相同操作。选择 sandbox 或 production 后会追加草稿配置；已有 production 时会跳过。sandbox 按已有 `sb` 最大编号继续补号。

已连接看板在 **断开连接** 下方提供 **添加 custom tools**、**移除 tools** 和 **初始化 tools 列表**。添加 custom tools 提供候选 SuiteApps 多选、手动输入、全部 tools 和 `/all` 可用工具预览；候选来源包括内置标准工具、当前项目历史和本机历史。预览按自定义工具与标准工具分组，只读查看；用户可从预览顶部切换为全部 tools。新添加的 SuiteApp 会在目标检查成功后记入项目共享 `knownSuiteApps` 和本机候选历史。每次更新后，请在 Agent 客户端刷新或重连 MCP 以重新发现工具。

## 安装 VSIX

1. 从发布物取得 `netsuite-mcp-tools-<version>.vsix`。
2. 在 VS Code 执行 **Extensions: Install from VSIX…**，选择该文件。
3. 重新打开一个 Windows 本地文件夹工作区。
4. 点击状态栏的 `NetSuite MCP：未连接` 按钮。

## 首次配置

1. 点击状态栏的 `NetSuite MCP：未连接` 按钮。扩展会创建并打开 `/.netsuite-mcp/environment.json`，同时弹出操作下拉框；需要另加环境时，选择 **增加环境连接配置**，再选 sandbox 或 production。之后所有人工配置都在这个文件完成，不会逐字段弹窗询问。
2. 在模板中编辑以下人工配置：
   - 将 `YOUR_NETSUITE_ACCOUNT_ID` 同时替换为 `environments` 的键和其中的 `accountId` 值；两处必须完全一致。
   - 将 `environmentType` 设为 `sandbox` 或 `production`。
   - 填写 Public Client Integration 的 `clientId`。`toolsMode` 默认是 `suiteapps`，顶层 `SuiteApps` 默认是 `["com.netsuite.mcpstandardtools"]`；扩展以 `knownSuiteApps` 保存当前项目已用过的候选，通常通过状态栏菜单管理工具。`netsuiteMcp.knownSuiteApps` 是本机用户级历史，仅用于候选合并，不会写回当前项目。不要手工编辑 `id`、`status`、端口、`allocatedPorts` 或 `workspaceId`；这些是扩展维护的派生状态。打开配置命令会显示由该工作区持久化端口派生的 Redirect URI。
3. 在 NetSuite 创建专用 Integration，并配置：
   - 勾选 **Public Client** 与 **Authorization Code Grant**；
   - 将"打开连接配置"操作显示的 Redirect URI 原样填入 Redirect URI；
   - 启用 **NetSuite AI Connector Service** scope；
   - 使用非 Administrator 的最小权限 Role。该 Role 必须有 **MCP Server Connection**、**OAuth 2.0 Access Tokens**，并在使用 MCP Standard Tools SuiteApp 时具有 **REST Web Services** 权限。
4. 回到 `environment.json` 填写 `clientId` 并保存，然后点击状态栏按钮，从下拉框选择 **启动连接**。扩展会启动仅限 `127.0.0.1` 的临时回调、打开系统浏览器完成 NetSuite 登录/同意，再执行 MCP `initialize` 与 `tools/list` 健康检查，不读取业务数据；健康检查成功后会把档案标记为已验证，并将该工作区固定端口加入共享的 `allocatedPorts` 和当前主机的插件用户级排除清单。
5. 验证后，点击状态栏按钮，从下拉框选择 **生成 Agent 配置**。弹出多选下拉框，选择需要配置的 Agent（VS Code Copilot、Claude Code、Codex CLI、Cline、Antigravity，允许多选），确认后写入对应的配置文件。

## 权限模型

每个工作区只有一个 MCP 连接和一份 profile。实际的读写权限完全由 NetSuite Role 控制，本地不再区分 read/write profile。只要 Role 具有相应权限，同一 MCP 连接既可读取也可写入。这简化了配置流程，同时将权限边界保持在 NetSuite 服务端。

## 生成的 MCP 配置

生成的配置仅包含 `http://127.0.0.1:<port>/<profile-id>/mcp`，没有 Client ID、Client Secret、授权码、PKCE verifier、JWT 或 access token。

**VS Code Copilot**（工作区级）：配置写入 `.vscode/mcp.json`，server 名称为 `netsuite-mcp-<workspaceId>`。

**Claude Code**（工作区级）：配置写入 `.mcp.json`，server 名称为 `netsuite-mcp-<workspaceId>`。

**Codex CLI**（工作区级）：配置写入 `.codex/config.toml` 的 `[mcp_servers.netsuite-mcp-<workspaceId>]` 表，仅包含 `url` 字段，不会读取或修改用户级 `~/.codex/config.toml`。与其他 Agent 一样，生成时仅新增或更新当前工作区的受托管条目；需要移除历史受托管条目时，请使用 **清理 MCP 配置** 操作。

**Cline**（用户级）：配置写入 `mcpServers.netsuite-mcp`，类型为 `streamableHttp`，URL 是所选 profile 的完整本机 MCP 地址。路径默认为 `~/.cline/data/settings/cline_mcp_settings.json`，可通过 `CLINE_MCP_SETTINGS_PATH` 指定其他 settings 文件。Cline 只有一个全局 NetSuite MCP 条目；每次明确生成都会选择并替换为当前 profile。端口刷新仅更新路径匹配的 profile URL，不会切换到另一个 profile，也不会创建缺失条目。清理只删除通过 loopback 所有权检查的精确 `netsuite-mcp` 键，保留其他条目（包括 `netsuite-mcp-*`）。

**Antigravity**（工作区级）使用 `.agents/mcp_config.json` 中 `mcpServers` 下的固定短键 `netsuite-mcp`，其中 `serverUrl` 指向所选连接的本机 MCP 地址。短名可避免 Antigravity 将 `mcp_<server>_<tool>` 拼出超过 64 字符。生成和端口刷新会把本扩展托管的旧 `netsuite-mcp-<workspaceId>` 条目迁移为该短键，并更新 profile 路径匹配的现有受管条目。Antigravity 不读取项目 `.mcp.json`。生成和清理会保留其他服务器，文件已被 Git 跟踪时会提示原因并保留原文件。

`environment.json` 只能保存非机密配置和扩展派生的文件元数据，可由管理员随项目共享给其他用户。`allocatedPorts` 会传递已验证工作区使用过的端口，帮助其他用户初始化新工作区时避让。若文件包含 private key、Client Secret、Certificate ID、JWT、token、认证头或其他未知字段，扩展会拒绝加载它。

若该文件不存在、为空或仅包含空白字符，打开命令会重新初始化完整的草稿模板。对于只缺少扩展维护字段的合法 JSON，扩展会安全补全并提示"已补全"，同时保留已有 accountId、环境和 Client ID。JSON 损坏、字段类型错误或包含未知字段时不会覆盖文件，需先手动修复。

新增环境会追加到 `environments`：sandbox 使用 `sb1` 起始并按最大编号递增，production 已存在时不重复添加。新写入不含 `schemaVersion`；历史 1、2、3 文件仍可读取，并会在下次保存时移除该字段。

`toolsMode` 只接受 `suiteapps` 或 `all`。`all` 使用 `/services/mcp/v1/all`，并保留 `SuiteApps` 供切回时使用；`suiteapps` 按数组顺序聚合 `/services/mcp/v1/suiteapp/<applicationId>`。多个端点的同名工具保留列表中最先出现的定义。添加或切换端点前会执行 `initialize`、`notifications/initialized` 和 `tools/list` 健康检查；任何目标失败都会阻止保存。历史配置缺少这两个字段时兼容为默认值。

## 断开连接与重新授权

- **关闭 VS Code**：只停止本机代理并取消未完成的授权。不删除已保存的 Token，也不把已验证档案降为 `registered`。再次打开时，距过期超过 5 分钟的 Token 直接续连，不重新登录、不向 NetSuite 换新 Token。已过期或不足 5 分钟则静默刷新一次；失败才清除凭据，且不弹浏览器。
- **断开连接**：在已连接状态下，从下拉框选择 **断开连接**。扩展会删除本机凭据库中的 Token、停止本机代理，并将 profile 状态回退为 `registered`。关闭窗口不等于断开。已生成的 MCP 配置不会被自动清理，用户可在后续重新启动连接。
- **重新授权**：在已连接状态下，从下拉框选择 **重新授权**。扩展会打开浏览器完成新一轮 OAuth 授权；在新的授权完成之前，旧的 token 仍然有效，不会提前清除。
- 扩展不会自动撤销 NetSuite 远端 Integration 或其已授予的访问权限。
- **清理 MCP 配置**操作会弹出多选下拉框。VS Code、Claude Code 和 Codex 会扫描对应配置并删除由本扩展托管的 `netsuite-mcp-*` 条目；Cline 只删除通过 loopback 所有权检查的精确 `netsuite-mcp` 键；Antigravity 会删除通过所有权检查的短键 `netsuite-mcp` 以及旧的 `netsuite-mcp-*` 托管条目。其他配置均保留。
- 若复制项目到另一个 Windows 用户/设备，必须使用该设备的浏览器重新授权。

## 故障处理

| 症状 | 处理方式 |
| --- | --- |
| 浏览器授权失败或回调超时 | 核对 Public Client、Redirect URI（必须与模板完全一致）、Authorization Code Grant、AI Connector Service scope 与 OAuth 2.0 feature。 |
| MCP 初始化失败 | 确认 SuiteApp 已安装、使用 MCP `2025-06-18`、Role 为非 Administrator 且具有 MCP Server Connection / OAuth 2.0 Access Tokens / REST Web Services 所需权限，并仅在 sandbox 运行 Phase 0。 |
| MCP 健康检查成功，但 Agent 未显示任何工具 | 确认目标 NetSuite 账号已安装并启用 Oracle NetSuite 发布的 **MCP Standard Tools** SuiteApp。仅具备 AI Connector Service scope 可以完成 OAuth 和 MCP 握手；若该 SuiteApp 未安装或未生效，`tools/list` 仍可能成功返回空列表。安装或更新后，重新授权，并重启本地代理与 Agent 的 MCP 会话。 |
| 本地端口冲突 | 扩展会自动分配新的回调端口并更新 `environment.json`，同时同步刷新已生成的 MCP 配置（`.vscode/mcp.json`、`.mcp.json`、`.codex/config.toml` 及 profile 路径匹配的 Cline 和 Antigravity 条目）中的 URL。由于 NetSuite 对 loopback Redirect URI 不校验端口（RFC 8252），无需在 Integration 中更新 Redirect URI。仅在多次自动分配均失败时，需关闭占用高位端口的程序后重试。 |
| 本机代理提示需要授权 | 点击状态栏，从下拉框选择 **启动连接** 或 **重新授权**。扩展会用系统默认浏览器打开授权页。若该浏览器已登录 NetSuite，可能直接沿用当前账号和角色。 |
| Agent 未连接 | 检查 VS Code 是否打开该工作区、profile 是否已验证，以及对应 Agent 的 MCP 配置是否存在且有效。Cline 使用 `CLINE_MCP_SETTINGS_PATH` 指向的 settings 文件，或默认的 `~/.cline/data/settings/cline_mcp_settings.json`。 |

日志位于 `/.netsuite-mcp/logs/`，仅保存脱敏事件、状态码和 MCP 方法名，最多保留 7 天或 10 MB。

## 从 v0.2.x 升级

v0.3.0 移除了 read/write profile 区分。升级后，已有的 `environment.json`（schema v2）会自动迁移到当前格式：

- 每个 environment 的 read 和 write profile 合并为一个（优先保留已验证的，其次保留有 clientId 的）。
- `access` 字段被移除。
- MCP 配置中的旧命名 `netsuite-mcp-<accountId>-<access>` 不再被自动清理，请手动执行 **清理 MCP 配置** 后重新生成。

## 本地开发与打包

```powershell
npm install
npm run typecheck
npm run lint
npm test
npm run package
```

最后一条命令会生成可通过 VS Code 安装的 `.vsix` 文件。真实 NetSuite 验证只允许最小权限 sandbox，且只执行浏览器授权、`initialize` 和 `tools/list`；不要把 production 当作测试环境。
