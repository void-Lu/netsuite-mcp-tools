# NetSuite MCP Tools

用于 Windows 本机 VS Code 的内部扩展：它通过 NetSuite OAuth 2.0 **Authorization Code + PKCE** 在系统默认浏览器中授权，在本机提供 Streamable HTTP MCP 代理，并为 VS Code Copilot、Claude Code、Codex CLI、Cline 与 Antigravity 生成无凭据的本地 MCP 配置。

当前版本：**v0.5.1**。版本变更详见 `CHANGELOG.md`。

> 这不是 M2M 或 mTLS 客户端证书代理。扩展使用 NetSuite Public Client Integration；授权码、PKCE verifier 与 state 仅在独立后台内存中存在。OAuth token 由 Windows DPAPI 持久化，不写入项目文件或日志。

## Windows 后台与 CLI

在本机安装 Node.js 22 或 24（默认位置 `%ProgramFiles%\nodejs\node.exe`）并保留 Windows PowerShell 5.1。先停止旧代理，再用 `npm install -g ./netsuite-mcp-tools-0.5.1.tgz` 安装配套内部包，使用默认前缀 `%APPDATA%\npm`。构建内部包可执行 `npm run compile` 和 `npm pack`。插件仅从上述固定位置启动后台，请使用受信任的本地单文件夹。旧版 SecretStorage 不导出，首次连接需重新授权。升级或回退前执行 `stop`。

在工作区运行以下命令，或追加 `--workspace "C:\项目目录"`。无需打开 VS Code。CLI 使用 profiles 输出的档案 ID，启动或切换前核实目标账号及环境。

以下命令按需单独执行。create 的 --type 可选 sandbox 或 production，可省略 --client-id。只填公开 Client ID，切勿传入密钥或 token。将 redirect-uri 输出精确登记后再用 authorize 重新授权并连接。update 可修改 --account、--type 或 --client-id，默认只预览，追加 --yes 应用；更换账号或 Client ID 会清除凭据并断开该档案。add、remove 和 install 需要当前连接。install 更新无凭据配置，clean 清理受管条目，--client 支持 copilot、claude、codex、cline、antigravity 或 all（全部）。

```powershell
netsuite-mcp create --account 1234567_SB1 --type sandbox --client-id PUBLIC_ID
netsuite-mcp redirect-uri
netsuite-mcp profiles
netsuite-mcp update --profile <ID> --client-id NEW_PUBLIC_ID
netsuite-mcp update --profile <ID> --client-id NEW_PUBLIC_ID --yes
netsuite-mcp authorize --profile <ID>
netsuite-mcp tools
netsuite-mcp candidates
netsuite-mcp add --profile <ID> --apps com.example.one,com.example.two
netsuite-mcp remove --profile <ID> --apps com.example.two
netsuite-mcp install --profile <ID> --client copilot
netsuite-mcp clean --client copilot
netsuite-mcp start --profile <ID>
netsuite-mcp status
netsuite-mcp switch --profile <ID>
netsuite-mcp preview --profile <ID>
netsuite-mcp disconnect
netsuite-mcp stop
```

删除档案及凭据用 netsuite-mcp delete --profile ID --yes。仅在 environment.json 损坏时运行 netsuite-mcp backup-reset --yes 备份并重置。

查询不会登录。重复启动同一档案复用连接。切换目标验证成功后更新已有受管 URL，请让 Agent 重连。`preview` 只读，`all` 启用全部工具，`reset` 恢复默认工具，均需指定当前档案。后台以当前 Windows 用户和工作区区分，配置与 DPAPI 密文保存在 `%LOCALAPPDATA%\NetSuiteMcp`。手动断开保留凭据并关闭 HTTP，stop 同时退出后台。注销、重启或崩溃后需显式启动。网络故障保留凭据，明确撤销后请重新登录，密文更新失败时当前会话仍可用，重启需登录。

只向 Agent 提供 `http://127.0.0.1:<port>/<profileId>/mcp`。本地 HTTP 没有额外身份认证，同机进程可能调用它。浏览器 Origin 仅接受相同端口的 HTTP 127.0.0.1 或 localhost，允许无 Origin 的本地客户端。回调 `http://127.0.0.1:<port>/oauth/callback` 须精确登记，Oracle 账号兼容性待授权实测。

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
- 不生成或保存证书、私钥、Client Secret；授权码、PKCE verifier 与 state 只在内存中短暂使用，access/refresh token 仅进入 Windows DPAPI。
- 授权材料、认证头和 HTTP 正文不落盘、不写日志。
- 同一 Windows 用户下的恶意进程理论上可发现 loopback 端口，因此必须使用 NetSuite 最小权限 Role，且不要在不可信共享帐户上运行。

## 状态栏交互

扩展在状态栏左侧显示连接状态。**点击状态栏按钮**是所有操作的主入口，无需通过 Ctrl+Shift+P 搜索命令。

| 状态 | 文案 | 点击行为 |
| --- | --- | --- |
| 未连接（无真实环境） | `NetSuite MCP：未连接` | 新增环境配置优先，按向导输入账号、环境类型与可选 Client ID |
| 未连接（已有环境） | `NetSuite MCP：未连接` | 启动连接、新增/管理环境、复制 Redirect URI、清理配置、高级打开 JSON |
| 已连接 | `NetSuite MCP：已连接` | 弹出操作下拉框 |
| 需要修复 | `NetSuite MCP：需要修复` | 代理失败可重试；损坏的 environment.json 可手动修复或备份后重置 |

已连接时状态栏悬浮提示显示当前 Account ID。多环境工作区可在状态栏菜单选择「切换环境」，优先恢复 DPAPI 中的授权并静默刷新；重开插件时显示后台的当前连接。环境管理和连接选择列表以 `connected` 标记当前连接，其他已授权环境仍显示 `verified`。

Windows DPAPI 持久化加密 OAuth 凭据。断开连接只停止当前代理并保留所有环境凭据；之后可直接免浏览器恢复。修改 Account ID / Client ID 或删除环境时仍会清除对应凭据。新增环境会依据当前连接或已有环境预填 `<base>-sb`。填沙盒账号时请补上正整数编号（如 `1234567-sb1`），填生产账号时请去掉 `-sb`（如 `1234567`）。也可粘贴 `1234567_SB2` 这类沙盒账号写法。

状态栏看板负责新增、编辑和删除环境配置。它会自动规范化 Account ID、保持环境键和值一致，并在录入 Client ID 时显示精确 Redirect URI。每个工作区最多一个 production 环境；已有 production 时请在管理菜单中编辑。`environment.json` 可随项目共享，日常配置不需要手动编辑；看板末尾保留高级打开入口。

已连接看板在 **断开连接** 下方依次提供 **预览当前账号 /all 可用 tools**、**添加 custom tools**、**移除 tools**（仅 SuiteApps 模式） 和 **初始化 tools 列表**。添加 custom tools 提供候选 SuiteApps 多选、手动输入和全部 tools；候选来源包括内置标准工具、当前项目历史和本机历史。预览按自定义工具与标准工具分组，点击或按回车复制纯工具名并关闭列表，Esc 退出。仅 SuiteApps 模式可从预览顶部切换为全部 tools。新添加的 SuiteApp 会在目标检查成功后记入项目共享 `knownSuiteApps` 和本机候选历史。每次更新后，请在 Agent 客户端刷新或重连 MCP 以重新发现工具。

## 安装 VSIX

1. 从发布物取得 `netsuite-mcp-tools-<version>.vsix`。
2. 在 VS Code 执行 **Extensions: Install from VSIX…**，选择该文件。
3. 重新打开一个 Windows 本地文件夹工作区。
4. 点击状态栏的 `NetSuite MCP：未连接` 按钮。

## 首次配置

1. 点击状态栏并选择 **新增环境配置**。按向导输入 Account ID、确认推断的环境类型，并录入或暂时留空 Public Client ID。环境元数据会自动写入 `/.netsuite-mcp/environment.json`。
2. 从 Client ID 输入框复制 Redirect URI，将它填入 NetSuite Integration。环境文件只保存公开的 Account ID、环境类型与 Public Client ID；token、私钥和 Secret 不会写入其中。工具列表通过状态栏看板管理。
3. 在 NetSuite 创建专用 Integration，并配置：
   - 勾选 **Public Client** 与 **Authorization Code Grant**；
   - 将状态栏看板显示并复制的 Redirect URI 原样填入 Redirect URI；
   - 启用 **NetSuite AI Connector Service** scope；
   - 使用非 Administrator 的最小权限 Role。该 Role 必须有 **MCP Server Connection**、**OAuth 2.0 Access Tokens**，并在使用 MCP Standard Tools SuiteApp 时具有 **REST Web Services** 权限。
4. 在状态栏的 **管理环境配置** 中补填 Client ID，或点击 **启动连接** 时按提示就地填写。扩展会启动仅限 `127.0.0.1` 的临时回调、打开系统浏览器完成授权，再执行 MCP `initialize` 与 `tools/list` 健康检查；成功后会把档案标记为已验证并登记回调端口。
5. 验证后，点击状态栏按钮，从下拉框选择 **生成 Agent 配置**。弹出多选下拉框，选择需要配置的 Agent（VS Code Copilot、Claude Code、Codex CLI、Cline、Antigravity，允许多选），确认后写入对应的配置文件。

## 权限模型

每个工作区可维护多个 sandbox 环境和至多一个 production 环境。实际的读写权限完全由 NetSuite Role 控制，本地不再区分 read/write profile；只要 Role 具有相应权限，同一连接既可读取也可写入，权限边界保持在 NetSuite 服务端。

## 生成的 MCP 配置

生成的配置仅包含 `http://127.0.0.1:<port>/<profile-id>/mcp`，没有 Client ID、Client Secret、授权码、PKCE verifier、JWT 或 access token。

**VS Code Copilot**（工作区级）：配置写入 `.vscode/mcp.json`，server 名称为 `netsuite-mcp-<workspaceId>`。

**Claude Code**（工作区级）：配置写入 `.mcp.json`，server 名称为 `netsuite-mcp-<workspaceId>`。

**Codex CLI**（工作区级）：配置写入 `.codex/config.toml` 的 `[mcp_servers.netsuite-mcp-<workspaceId>]` 表，仅包含 `url` 字段，不会读取或修改用户级 `~/.codex/config.toml`。与其他 Agent 一样，生成时仅新增或更新当前工作区的受托管条目；需要移除历史受托管条目时，请使用 **清理 MCP 配置** 操作。

**Cline**（用户级）：配置写入 `mcpServers.netsuite-mcp`，类型为 `streamableHttp`，URL 是所选 profile 的完整本机 MCP 地址。路径默认为 `~/.cline/data/settings/cline_mcp_settings.json`，可通过 `CLINE_MCP_SETTINGS_PATH` 指定其他 settings 文件。Cline 只有一个全局 NetSuite MCP 条目；每次明确生成都会选择并替换为当前 profile。切换环境时，只有现有 URL 的 profile ID 属于当前工作区时才刷新到新连接；不会创建缺失条目，也不会覆盖指向其他工作区的配置。清理只删除通过 loopback 所有权检查的精确 `netsuite-mcp` 键，保留其他条目（包括 `netsuite-mcp-*`）。

**Antigravity**（工作区级）使用 `.agents/mcp_config.json` 中 `mcpServers` 下的固定短键 `netsuite-mcp`，其中 `serverUrl` 指向所选连接的本机 MCP 地址。短名可避免 Antigravity 将 `mcp_<server>_<tool>` 拼出超过 64 字符。生成会把本扩展托管的旧 `netsuite-mcp-<workspaceId>` 条目迁移为该短键；切换环境或端口时，只刷新已存在且 URL profile ID 属于当前工作区环境列表的受管项。不会创建缺失条目或改写其他工作区配置。Antigravity 不读取项目 `.mcp.json`。生成和清理会保留其他服务器，文件已被 Git 跟踪时会提示原因并保留原文件。

`environment.json` 只能保存非机密配置和扩展派生的文件元数据，可由管理员随项目共享给其他用户。`allocatedPorts` 会传递已验证工作区使用过的端口，帮助其他用户初始化新工作区时避让。若文件包含 private key、Client Secret、Certificate ID、JWT、token、认证头或其他未知字段，扩展会拒绝加载它。

首次新增环境时，看板会创建并写入 `environment.json`；文件尚不存在时使用高级入口会提示配置文件路径。对于只缺少扩展维护字段的合法 JSON，扩展会安全补全并提示"已补全"，同时保留已有 accountId、环境和 Client ID。JSON 损坏、字段类型错误、包含未知字段或 Account ID 格式无效时，状态栏会进入「需要修复」，原文件保留。新增、编辑和加载共用账号格式校验。若原文件使用裸 `-sb`、`-sb0` 或其他不支持的后缀，请在「需要修复」中打开文件，同时修正 `environments` 的账号键和对应的 `accountId` 值。

新增环境会由看板按 Account ID 写入 `environments`，规范化后的账号键和值保持一致。每个工作区至多有一个 production 环境；已有 production 时请从「管理环境配置」编辑。新写入不含 `schemaVersion`；历史 1、2、3 文件仍可读取，并会在下次保存时移除该字段。

`toolsMode` 只接受 `suiteapps` 或 `all`。`all` 使用 `/services/mcp/v1/all`，并保留 `SuiteApps` 供切回时使用；`suiteapps` 按数组顺序聚合 `/services/mcp/v1/suiteapp/<applicationId>`。多个端点的同名工具保留列表中最先出现的定义。添加或切换端点前会执行 `initialize`、`notifications/initialized` 和 `tools/list` 健康检查；任何目标失败都会阻止保存。历史配置缺少这两个字段时兼容为默认值。

## 断开连接与重新授权

- **关闭 VS Code 或终端**：只结束当前客户端，后台连接和待完成的浏览器授权继续有效。
- **断开连接**：在已连接状态下，从下拉框选择 **断开连接**。扩展会停止当前本机代理并保留所有环境的 DPAPI 凭据与 `verified` 状态；断开后重启不会自动连接，下次启动时可免浏览器恢复。关闭窗口不等于断开。已生成的 MCP 配置不会被自动清理。
- **重新授权**：在已连接状态下，从下拉框选择 **重新授权**。扩展会打开浏览器完成新一轮 OAuth 授权；在新的授权完成之前，旧的 token 仍然有效，不会提前清除。
- 扩展不会自动撤销 NetSuite 远端 Integration 或其已授予的访问权限。
- **清理 MCP 配置**操作会弹出多选下拉框。VS Code、Claude Code 和 Codex 会扫描对应配置并删除由本扩展托管的 `netsuite-mcp-*` 条目；Cline 只删除通过 loopback 所有权检查的精确 `netsuite-mcp` 键；Antigravity 会删除通过所有权检查的短键 `netsuite-mcp` 以及旧的 `netsuite-mcp-*` 托管条目。其他配置均保留。
- 若复制项目到另一个 Windows 用户/设备，必须使用该设备的浏览器重新授权。

## 故障处理

| 症状 | 处理方式 |
| --- | --- |
| 浏览器授权失败或回调超时 | 核对 Public Client、Redirect URI（必须与看板显示的地址完全一致）、Authorization Code Grant、AI Connector Service scope 与 OAuth 2.0 feature。 |
| MCP 初始化失败 | 确认 SuiteApp 已安装、使用 MCP `2025-06-18`、Role 为非 Administrator 且具有 MCP Server Connection / OAuth 2.0 Access Tokens / REST Web Services 所需权限，并仅在 sandbox 运行 Phase 0。 |
| MCP 健康检查成功，但 Agent 未显示任何工具 | 确认目标 NetSuite 账号已安装并启用 Oracle NetSuite 发布的 **MCP Standard Tools** SuiteApp。仅具备 AI Connector Service scope 可以完成 OAuth 和 MCP 握手；若该 SuiteApp 未安装或未生效，`tools/list` 仍可能成功返回空列表。安装或更新后，重新授权，并重启本地代理与 Agent 的 MCP 会话。 |
| 本地端口冲突 | 保留固定端口，释放端口后重试。 |
| 本机代理提示需要授权 | 点击状态栏，从下拉框选择 **启动连接** 或 **重新授权**。扩展会用系统默认浏览器打开授权页。若该浏览器已登录 NetSuite，可能直接沿用当前账号和角色。 |
| Agent 未连接 | 检查该工作区后台是否运行、profile 是否已验证，以及对应 Agent 的 MCP 配置是否存在且有效。Cline 使用 `CLINE_MCP_SETTINGS_PATH` 指向的 settings 文件，或默认的 `~/.cline/data/settings/cline_mcp_settings.json`。 |
| environment.json 损坏或格式异常 | 状态栏显示「需要修复」时，可打开原文件手动修复；也可选择备份原文件并重置为干净配置。 |
| 需要恢复重置前的配置 | 在 `/.netsuite-mcp/` 查找重置时生成的 `environment.json.bak.<时间戳>`，并按团队流程恢复。 |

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
