# NetSuite MCP 本机代理契约

## 场景：Windows VS Code 中的 NetSuite MCP 身份与代理

### 1. Scope / Trigger

- 触发：任何改动 `environment.json`、OAuth PKCE、loopback 代理或 Copilot/Claude Code/Codex MCP 配置的功能。
- 原因：这些模块跨越 UI、文件系统、浏览器 OAuth HTTP 和多个 Agent 客户端配置格式；错误会泄露授权材料、覆盖用户配置或把 token 发到错误主机。

### 2. Signatures

```ts
EnvironmentStore.createDraftProfile(accountId, environmentType)
type SuiteAppCandidateSource = "preset" | "workspace" | "machine"
interface SuiteAppCandidate { id: string; isDefault: boolean; inSuiteApps: boolean; sources: SuiteAppCandidateSource[] }
interface SuiteAppCandidateList { toolsMode: ToolsMode; candidates: SuiteAppCandidate[] }
interface AllToolsPreviewResult { accountId: string; totalCount: number; currentToolsMode: ToolsMode; customTools: DiscoveredMcpTool[]; standardTools: DiscoveredMcpTool[] }
OAuthClient.getAccessToken(profile, endpoints): Promise<string>
OAuthClient.authorize(profile, endpoints, redirectUri, openBrowser): Promise<AccessTokenWithMetadata>
OAuthClient.completeAuthorizationCallback(callbackUrl): Promise<AuthorizationCallbackResult>
McpProxy.start(port): Promise<number>
McpProxy.getAuthorizationCallbackUrl(): string | undefined
McpConfigWriter.install(targets, workspaceId, url): Promise<ManagedMcpServer>
ProfileManager.authorizeAndVerify(profileId, openBrowser): Promise<ProfileVerificationResult>
ProfileManager.connectOrSwitch(profileId, openBrowser): Promise<ProfileVerificationResult>
ProfileManager.isConnected(profileId): boolean
ProfileManager.getActiveProfileId(): string | undefined
interface ActiveProfileState { activeProfileId?: string; disconnected?: boolean }
interface ActiveProfileStore { get(): Promise<ActiveProfileState>; update(state): Promise<void> }
McpConfigWriter.refreshExisting(workspaceId, url, profileIds?): Promise<void>
suggestedAccountIdPrefix(accountId): string
ProfileManager.prepareAuthorizationCallback(): Promise<string>
EnvironmentStore.ensureConfigurationTemplate(): Promise<"initialized" | "completed" | "unchanged">
EnvironmentStore.addEnvironmentTemplate(environmentType): Promise<AddEnvironmentResult>
EnvironmentStore.addAllocatedPort(port): Promise<void>
EnvironmentStore.mergeAllocatedPorts(ports): Promise<void>
EnvironmentStore.getToolsConfig(): Promise<ToolsConfig>
EnvironmentStore.getKnownSuiteApps(): Promise<string[]>
EnvironmentStore.setToolsModeAll(): Promise<ToolsConfig>
EnvironmentStore.addSuiteApps(ids): Promise<{ config: ToolsConfig; added: string[] }>
EnvironmentStore.removeSuiteApps(ids): Promise<{ config: ToolsConfig; removed: string[] }>
EnvironmentStore.resetToolsConfig(): Promise<ToolsConfig>
PortManager.synchronizeAllocatedPorts(): Promise<void>
PortManager.getOrAllocate(): Promise<number>
PortManager.recordSuccessfulConnection(): Promise<void>
AllocatedPortRegistry.getAllocatedPorts(): Promise<readonly number[]>
AllocatedPortRegistry.addAllocatedPort(port): Promise<void>
SuiteAppHistoryRegistry.getKnownSuiteApps(): Promise<readonly string[]>
SuiteAppHistoryRegistry.addSuiteApps(ids): Promise<void>
HealthCheckService.verify(profile, endpoints): Promise<HealthCheckResult>
HealthCheckService.verifyTargets(profile, endpoints, targets): Promise<HealthCheckTargetResult[]>
HealthCheckService.listTargetTools(profile, endpoints, target): Promise<DiscoveredMcpTool[]>
ProfileManager.listSuiteAppCandidates(): Promise<SuiteAppCandidateList>
ProfileManager.previewAllTools(profileId): Promise<AllToolsPreviewResult>
McpProxy.invalidateToolsConfig(profileId?): void
McpAggregator.handle(route, method, body, sessionId?): Promise<AggregateResult>
```

命令 ID 固定为 `netsuiteMcp.*`。

### 3. Contracts

- `/.netsuite-mcp/environment.json` 只能保存 workspaceId、`127.0.0.1` 端口、`allocatedPorts`、顶层 `toolsMode` / `SuiteApps` / `knownSuiteApps`、accountId、环境标签与 profile 元数据，不写 schemaVersion。`toolsMode` 为 `suiteapps` 或 `all`；`SuiteApps` 和 `knownSuiteApps` 是规范化、无重复且保序的 applicationId 数组。输入解析负责去重，持久化数组含重复项时拒绝加载。缺失时默认 `suiteapps`、`["com.netsuite.mcpstandardtools"]` 与 `[]`。
- v0.5.0 后台独占活跃指针、手动断开标记、配置监听、OAuth 和 Agent 写入。首次附着仅导入缺失的非机密旧状态。只连接显式指定的档案，无历史回退。路由须为当前已验证档案且绑定与配置一致。
- 切换连接优先从独立 DPAPI 凭据恢复并静默刷新，再执行零数据 MCP 健康检查；上游 401 时至多静默刷新并重试一次，凭据不存在或授权明确失效才打开浏览器授权。成功后切换活跃指针并清除旧 profile 的内存 token，不删除旧凭据，也不降级旧 profile 状态。
- 手动断开只清本机活跃指针、内存 session 并停止代理，保留所有 DPAPI 凭据和 `verified` 状态；断开标记阻止重启自动恢复，用户下次启动连接时可免浏览器恢复。
- 成功切换后仅刷新已存在且通过 Git 未跟踪、非符号链接和 loopback 所有权检查的托管 MCP 配置。workspaceId 命名项按 workspace 更新；Cline 与 Antigravity 固定名项目仅在其 URL profile id 属于当前 workspace 环境列表时更新。缺失配置不自动创建，刷新失败不回滚连接。
- accountId、environmentType 与 Public Client ID 由状态栏看板向导采集；状态栏和命令面板命令 `netsuiteMcp.configureProfile` 打开环境管理。看板末尾保留“高级：打开 environment.json”入口。profile id、状态、listener port 与 workspaceId 均由扩展维护。
- Account ID 的基础部分由字母或数字组成。规范化时去除首尾空白、转小写并将下划线转为连字符，仅接受 `<base>` 或 `<base>-sb<正整数>`，编号首位为 1–9。新增向导预填 `<base>-sb`，提交前需补上编号或去掉后缀。
- 新增环境前规范化并校验 Account ID、检查重复项与单 production 规则，按 accountId 键和值一致的形式原子保存。加载时校验格式并保留已有合法拼写。`YOUR_NETSUITE_ACCOUNT_ID`、`YOUR_PRODUCTION_ACCOUNT_ID`、`YOUR_NETSUITE_ACCOUNT_ID-sb1` 等历史占位模板可继续加载，唯一未填写占位模板可自动替换。空 Client ID 保存为草稿，已填写 Client ID 状态为 `registered`。
- 编辑保留 profile UUID 与创建时间；只改 environmentType 保留连接验证状态。accountId/clientId 变更须先成功删除 DPAPI 凭据，再降级状态并原子保存；UI 在已验证或活动会话的凭据会失效时必须先取得用户确认。删除环境先清凭据和代理路由，再移除配置。
- 外部磁盘改动导致 profile 被删除、失去 verified 状态或 account/client 快照变化时，必须使对应活动会话失效。损坏配置保持原样，只有用户选择备份并重置后才可替换；重置前须验证备份字节。
- 当前文件可以不带 schemaVersion；历史版本 1、2、3 可读取并在下一次保存时移除版本字段。其他值抛出 `invalid-environment-schema` 并保持原文件不变。
- 顶层、listener、environment 与 profile 都使用字段白名单校验；任何未知字段（特别是 `privateKey`、Certificate ID、Client Secret、authorization code、PKCE verifier、state、JWT、token 或认证头）都会导致整个文件被拒绝加载。
- Windows DPAPI CurrentUser 整包加密后原子替换，按规范工作区、workspaceId、档案、账号和 Client ID 隔离。密文只存于用户目录。禁止明文降级、日志记录凭据、授权 URL 或回调参数。
- Redirect URI 只允许从持久化 listener port 派生为 `http://127.0.0.1:<port>/oauth/callback`；其值必须与 NetSuite Public Client Integration 完全一致。获取 Redirect URI 不会启动 proxy。
- 首次分配 listener port 时，扩展从高位端口随机选择可绑定且未登记的候选；候选必须排除环境文件 `allocatedPorts` 和当前用户的后台端口清单。打开配置时环境清单合并进机器级清单；健康检查成功后才将 listener port 去重加入两份清单。
- 旧 netsuiteMcp.allocatedPorts 和 knownSuiteApps 仅从用户设置导入，后台用户目录维护后续历史。
- `netsuiteMcp.knownSuiteApps` 是迁移来源，后台用户目录仅保存本机 SuiteApp 历史。候选读取按内置标准 SuiteApp、当前工作区 `SuiteApps`/`knownSuiteApps`、本机设置的顺序在内存中合并去重；本机历史绝不自动写回工作区文件。只有当前工作区实际添加（目标健康检查成功）、移除或重置过的非默认 ID 可写入两份历史。机器级历史写失败不得回滚已保存的工作区配置。
- `environment.json.knownSuiteApps` 是可选兼容的顶层白名单 `string[]`，缺失时补成 `[]`；元素须规范化且唯一。添加、移除和重置时保留既有历史并按当前工作区 ID 保序去重写盘。
- 同步顺序固定为：用户级清单 → `environment.json.allocatedPorts`（排除尚未成功验证的当前 listener port）→ 用户级清单。这样新工作区的共享文件会携带已知的成功端口，且失败的当前配置不会提前被登记。
- 对缺少 `allocatedPorts` 的既有 schema v2 文件，加载时按空数组处理，并在下一次安全保存时补齐；数组元素必须为 1024–65535 的整数且去重。
- 上游 token 与 MCP URL 只能由规范化 accountId 构造，不能接受任意 host/path。
- `/services/mcp/v1/all` 仅由 `toolsMode: "all"` 选择；SuiteApps 模式只由校验后的 applicationId 构造 `/services/mcp/v1/suiteapp/<applicationId>`。用户输入不接受 URL、斜杠、路径穿越、查询串或片段。
- 多 SuiteApp 代理使用本地虚拟 session 映射各上游 session；`tools/list` 按目标顺序聚合、分页和清洗，重名时保留先出现的工具。非 401 的单目标故障可降级；全目标失败时报错。401 立即失效当前 access token 并透传，绝不重放。
- 健康检查的单个 `tools/list` 阶段按 `nextCursor` 翻页，最多 20 页并拒绝重复 cursor；任一页 401 立即失效 token 且不重放。维持 `token`、`initialize`、`notifications/initialized`、`tools/list` 四阶段脱敏日志，不记录工具信息、cursor、响应正文、sessionId 或 token。
- `/all` 预览使用现有 `scope=mcp` 会话，只读调用 `/services/mcp/v1/all` 并完整分页；工具按 `ns_` 前缀分组为标准或自定义，名称去重，描述折成单行并截断。两种模式均从已连接一级菜单进入，点击或回车复制原始工具名后关闭列表，失败提示重试。查看、复制或取消不改环境文件、不使代理工具路由缓存失效；仅在 SuiteApps 模式明确选择首项「切换为全部 tools」才走全量工具切换健康检查。
- SuiteApps 模式的空列表阻止新建连接。运行中清空 `SuiteApps` 后保留已有连接，`tools/list` 返回空数组，`tools/call` 返回 `-32602` JSON-RPC 错误。配置变更会使工具路由缓存失效，并保留客户端虚拟 session 供多目标增量懒握手或单目标平滑切换。
- 看板添加/切换/初始化前对全部目标运行零数据健康检查，全部成功后才保存；移除不访问上游。UI 提示用户刷新或重连 MCP。
- MCP 配置中的本机 URL 格式为 `http://127.0.0.1:<port>/<profileId>/mcp`，不包含凭据。
- Codex 受管配置只能写入当前工作区的 `/.codex/config.toml`，表名为 `[mcp_servers.netsuite-mcp-<workspaceId>]`，仅包含本机 `url`。绝不读取、创建、更新或清理用户级 `~/.codex/config.toml`；项目级配置已被 Git 跟踪时必须拒绝改写。
- Cline 是明确的用户级配置例外：写入 `CLINE_MCP_SETTINGS_PATH` 指定的文件，默认路径为 `~/.cline/data/settings/cline_mcp_settings.json`，只管理 `mcpServers.netsuite-mcp`，字段为 `{ type: "streamableHttp", url }`。生成配置时替换完整 URL；切换时仅当现有 URL 的 profile id 属于当前工作区环境列表才替换为新连接 URL，不创建缺失项或覆盖其他工作区配置。清理时只有 loopback 归属检查通过才删除精确的 `netsuite-mcp` 项，并保留 `netsuite-mcp-*` 兄弟项。此全局行为不改变 Codex 仅限工作区配置的边界。
- 关闭客户端仅退订。disconnect 清 pending、缓存和监听，stop 同时退出。下次显式连接复用凭据，提前五分钟按需刷新。临时故障保留凭据，invalid_grant 需登录，轮换落盘失败保留内存并提示。
- 健康检查必须依次记录 `token`、`initialize`、`notifications/initialized` 与 `tools/list` 的 started/succeeded/failed 事件。允许字段仅为脱敏 profile ID、目标 applicationId、phase、MCP method、durationMs 与 HTTP status；HTTP body、session ID、token、JWT、认证头、Client ID、Certificate ID、私钥均禁止记录。添加或切换工具范围前，对全部目标严格执行零数据检查；任一目标失败则原子配置不变。连接启动时多目标检查可保留部分成功结果。

### 4. Validation & Error Matrix

| 条件 | 必须行为 |
| --- | --- |
| Account ID 为裸 `-sb`、`-sb0`、其他非法后缀或包含 URL 等非法字符 | 向导和端点构造拒绝该值，提示示例 `1234567` 和 `1234567-sb1`。加载 `environment.json` 时抛出 `invalid-environment-schema`，提示同时修正账号键和值并保留原文件。 |
| profile 缺 Client ID | 抛出 `profile-not-registered`，不打开浏览器或发送 token 请求。 |
| Redirect URI 非受控 loopback 形状 | 抛出 `invalid-redirect-uri`，不打开浏览器或发送 token 请求。 |
| callback state 缺失、未知、重复或已过期 | 返回 400，不影响当前有效等待，不发送新的 token 请求。 |
| VS Code 点击「授权中」并选择「取消本次授权」 | 后台在串行队列外校验独立的授权请求 ID，结束对应等待，保留原连接和凭据；过期取消无效。关闭浏览器无回调时仍可手动取消，10 分钟超时兜底。 |
| 浏览器启动中取消、等待期间静默刷新、写入中取消 | 取消立即结束授权等待。写入前保留已轮换的凭据；写入前在档案锁内取快照，仅回滚本轮写入且会话代次仍有效的凭据。 |
| 重新授权后健康检查返回 401 | 同一会话代次下，若 access token 与 refresh token 均属于本次写入，过期时间被置零后仍须回滚原凭据、缓存和未保存标记。保留后续轮换或删除的结果。 |
| token 端点拒绝 | 返回脱敏 `token-request-rejected`，不记录响应体。 |
| 本地 MCP route 未启用 | 仅返回 503；不得访问 NetSuite。 |
| MCP 文件已被 Git 跟踪、损坏或同名非受管条目 | 拒绝写入，不修改任一配置文件。 |
| 生成、刷新或清理 Codex 配置 | 只操作当前工作区 `/.codex/config.toml`；不得访问用户级 `~/.codex/config.toml`。 |
| 上游 401 | 原样返回本次响应，不得重放。同时把内存和 DPAPI 中的 access token `expiresAt` 置为过期，保留 refresh token。 |
| `toolsMode` 或 `SuiteApps` 无效、applicationId 包含 URL/路径字符或数组重复 | 抛出 `invalid-environment-schema`，不修改原文件；UI 输入拒绝非法 applicationId。 |
| `knownSuiteApps` 类型错误、元素非法/未规范化或重复 | 抛出 `invalid-environment-schema`，保持原文件字节不变；旧版本缺字段按 `[]` 兼容。 |
| Account ID 为占位符、格式无效、重复或会创建第二个 production 环境 | 抛出对应校验错误，不写入文件。 |
| 修改已验证 profile 的 Account ID 或 Client ID | 必须先提示用户确认凭据清理；取消或 DPAPI 删除失败时保留 metadata。 |
| 损坏文件的备份字节校验失败 | 不重置、不覆盖原文件。 |
| `tools/list` cursor 重复或 20 页后仍有下一页 | `tools/list` 阶段失败，抛出 `mcp-health-pagination-limit`；日志不含 cursor。 |
| `/all` 预览查看、复制或取消 | 不调用 `tools/call`，不改 `environment.json`，不触发代理路由缓存失效。 |
| 添加或切换目标健康检查失败 | 明确提示目标 applicationId 和 HTTP 状态，配置字节不变，代理不更新。 |
| 多目标部分不可用但有目标成功 | `tools/list` 仅返回可用目标工具并记录脱敏目标/状态；全部失败则返回错误。 |
| 多 SuiteApp 工具同名 | 保留 SuiteApps 顺序中第一个定义，不改写名称；记录冲突工具和目标，不记录响应正文或认证材料。 |
| SuiteApps 为空 | 保持代理连接；`tools/list` 返回 `[]`，`tools/call` 返回 JSON-RPC `-32602`。 |
| 后台停止、授权取消或 10 分钟超时 | 清除 pending state/verifier。后台停止清内存，授权失败保留仍有效的原连接；不删除 DPAPI，不修改远端对象，不降级 verified。 |
| environment.json 出现未知字段或保存私钥/token | 抛出 `invalid-environment-schema`，拒绝加载且不发出网络请求。 |
| environment.json 的 schemaVersion 不是 1、2、3，或其类型错误 | 抛出 `invalid-environment-schema`，不加载、不修改原文件。 |
| environment.json JSON 损坏或字段类型错误 | 抛出 `invalid-environment-json` / `invalid-environment-schema`，不覆盖、不删除原文件。 |
| 模板 accountId 尚未替换 | 在写入文件或发出网络请求前校验失败。 |
| 健康检查任一阶段收到非 2xx | 记录该阶段的失败事件及 HTTP 状态，重新抛出既有脱敏错误；不记录响应正文。 |

### 5. Good / Base / Bad Cases

- Good：仅显式启动指定档案才绑定 loopback 并恢复或授权，后台启动不自动恢复历史档案。配置 writer 先验证两份 JSONC，再写入各自受管条目。
- Good：选择 Codex 后，配置 writer 只在当前工作区 `/.codex/config.toml` 新增或更新受管 TOML 表，保留其他 TOML 表和用户级配置。
- Base：客户端重开只订阅后台，后台停止后须显式启动。
- Good：用户通过状态栏看板新增环境并填写 Public Client ID，扩展显示精确 Redirect URI、校验 callback state、验证 MCP 并将 profile 标记为 verified；Token 仅存于 Windows DPAPI。
- Good：`initialize` 返回 401 时，日志明确显示 `phase=initialize`、`mcpMethod=initialize`、`httpStatus=401`，而不出现 session 或 Bearer 内容。
- Good：首次配置从 49152–65535 中选择一个不在共享/机器级清单且可绑定的端口；只写入 `listener.port` 以供管理员登记 Redirect URI。
- Base：共享 `environment.json` 含有管理员登记的 `allocatedPorts` 时，扩展将其合并至当前 Windows 用户的机器级清单；用户未成功测试的当前 listener port 不会被加入排除清单。
- Bad：为“方便”把私钥写入 `.mcp.json`、接受用户输入的上游 URL、或以工具名称判断写权限；这些都违反安全边界。

### 6. Tests Required

- environment store：不同 accountId 与 profile 的 Client ID 不会相互覆盖；新写入不含 schemaVersion，历史 1/2/3 在保存时移除；追加 sandbox、跳过重复 production 时保留现有配置。
- Custom Tools：新旧 environment 配置兼容、applicationId 校验、目标健康检查失败原样保护、all/multi/empty 路由、原子添加/移除/重置、分页、先声明优先重名、部分降级、tools/call 定向及 401 不重放均有覆盖。
- OAuth：authorization URL 使用独立 `scope=mcp`、S256 PKCE 与 22–1024 字符 state；callback 只接受一次，Public Client token 请求不得包含 Client Secret 或 Authorization header；refresh token 在完整响应解析后整包替换，并写入 DPAPI。关闭不删除该凭据。
- proxy：禁用 route 返回 503 且不触发上游；callback 仅接受精确 GET loopback path；上游 401 只能失效 token，不能重放请求。
- config writer：保留未知 server；同名非受管条目和 Git 已跟踪文件不产生部分写入。
- config writer：默认构造的 Codex 路径为 `<workspaceRoot>/.codex/config.toml`；生成、刷新和清理不会读取或改写用户级 `~/.codex/config.toml`。
- profile manager：verified 且有可恢复会话才自动启动；无可恢复会话不监听。OAuth 连接先打开浏览器授权，再运行零数据健康检查。
- port manager：首次候选同时排除环境与用户级清单；用户级成功端口同步回环境文件；未验证的当前 listener port 不会因同步而被登记。
- Account ID：覆盖 `<base>`、`<base>-sb1`、`<base>_SB2`，以及新增和编辑向导、文件加载和补全对裸 `-sb`、`-sb0`、`-rp`、`-foo` 的拒绝。覆盖历史占位模板加载和替换。
- environment flows：覆盖占位环境过滤、缺少 environment.json 提示、分隔线选择忽略、以及修改已验证凭据前的确认。
- environment store/profile manager：首次或空白模板无 OAuth credential；v1 迁移只保留 Client ID 并删除旧证书元数据；JSON 中 `privateKey`、Certificate ID、token 等未知字段、字段类型错误和损坏 JSON 被拒绝且原文件不变；从 JSON 填入 Client ID 的 draft 可以授权并验证。
- health check：四个阶段都覆盖开始/成功事件；任一 MCP/token 失败事件必须断言正确 phase 和 HTTP 状态，且序列化日志中不存在 token、Client ID、session ID 或响应正文。
- 真实验证：仅最小权限 sandbox，运行浏览器授权、`initialize`、`tools/list`；不得读取业务数据或访问 production。

### 7. Wrong vs Correct

#### Wrong

```ts
await writeFile(".mcp.json", JSON.stringify({ token, privateKey, url }));
const endpoint = userSuppliedUrl;
```

#### Correct

```ts
const endpoint = buildNetSuiteEndpoints(normalizeAccountId(accountId));
await configWriter.install(["vscode"], workspaceId, localLoopbackUrl);
```

原因：Public Client 不需要或接受本机私钥/Client Secret；Agent 配置只引用本机 endpoint，且 OAuth token 只会发送给由 accountId 构造的 NetSuite 域名。

#### Wrong

```ts
const configPath = join(homedir(), ".codex", "config.toml");
```

#### Correct

```ts
const configPath = join(workspaceRoot, ".codex", "config.toml");
```

原因：NetSuite MCP endpoint 只对当前项目有效。项目级 Codex 配置与工作区 URL、清理和 Git 保护边界一致，不会污染或删除用户在其他项目中的全局 MCP 配置。

#### Wrong

```ts
await this.forward(route, request, response, query, body, true);
```

#### Correct

```ts
if (upstreamResponse.statusCode === 401) {
  this.oauthClient.invalidateAccessToken(route.profile.id);
}
upstreamResponse.pipe(response);
```

原因：MCP 工具调用可能有写入副作用；401 后只能让下一次独立请求走安全的内存刷新路径，绝不能重放当前请求。

#### Wrong

```ts
const clientId = await vscode.window.showInputBox({ prompt: "输入 Client ID" });
await writeFile(environmentFile, JSON.stringify({ clientId, privateKey }));
```

#### Correct

```ts
const created = await manager.createEnvironment({ accountId, environmentType, clientId });
await refreshStatus();
await manager.authorizeAndVerify(created.profile.id, openBrowser);
```

原因：授权码、PKCE verifier、state 仅在后台内存中存在，OAuth 凭据仅持久化为 Windows DPAPI 密文。

#### Wrong

```ts
logger.error("health_check_failed", { responseBody, authorization, sessionId });
```

#### Correct

```ts
logger.error("health_check_phase_failed", {
  profileId: redactIdentifier(profile.id),
  phase: "initialize",
  mcpMethod: "initialize",
  durationMs,
  httpStatus: 401
});
```

原因：阶段与状态码足以定位 401，而认证材料、会话 ID 或服务端响应可能含敏感信息，不能进入本机日志。

## 场景：Antigravity 工作区 MCP 项

### 1. 适用范围

Antigravity 消费当前工作区的 NetSuite MCP 连接。Windows VS Code 扩展负责 OAuth 和本机代理。

### 2. 调用入口

- 生成由 `McpConfigWriter.install(["antigravity"], workspaceId, url)` 处理。
- 刷新由 `McpConfigWriter.refreshExisting(workspaceId, url, profileIds?)` 处理；切换时仅更新现有、归属当前工作区 profile 列表的受管项。
- 清理由 `McpConfigWriter.removeAllManaged(["antigravity"])` 处理。

### 3. 配置契约

- 目标为工作区的 `.agents/mcp_config.json`，注册项为固定键 `mcpServers["netsuite-mcp"]`。
- 生成时设置 `serverUrl` 为所选连接的 `http://127.0.0.1:<port>/<profileId>/mcp`，并确保工作区 Git 忽略该文件。生成和刷新保留项内其他属性与相邻项。
- 切换或显式重新连接后的刷新只更新已存在、通过 Git / 符号链接 / loopback 所有权检查且 URL profile id 属于当前工作区 profile 集合的受管项；不会创建缺失项。清理仍按受管前缀和本机 MCP 路由识别待删除项。Antigravity 配置解析限定在当前工作区。

### 4. 验证与错误

| 条件 | 行为 |
| --- | --- |
| Antigravity 文件已被 Git 跟踪，包括 Windows 下路径大小写不同的索引项 | 显式操作报告 `mcp-config-tracked` 并保留原文件。自动刷新跳过。 |
| Antigravity 文件或其目录为链接 | 报告 `mcp-config-symlink`，自动刷新跳过。 |
| JSON 或 `mcpServers` 结构无效 | 显式操作报告 `invalid-mcp-config`，保留原文件。 |
| 生成遇到同名的外部 URL 或 stdio 项 | 报告 `mcp-name-conflict`，保留原项。 |
| 工作区的 Git 忽略规则未能排除配置文件 | 生成报告 `mcp-config-not-ignored`，保留 MCP 配置。 |

### 5. 行为示例

- 显式选择另一个已验证连接并生成，更新当前项的 `serverUrl`。
- 端口变化停用路由，显式重连后刷新已有 URL。缺失文件时直接返回。
- 清理保留其他服务和不符合受管条件的项。

### 6. 回归验证

`src/test/mcp-config-writer.test.ts` 覆盖文件生成、选择切换、兼容设置保存、匹配 profile 的刷新、清理及 Git 保护。运行时验收检查客户端发现配置、MCP 握手与工具列表。

### 7. 配置示例

错误示例使用其他客户端的字段。

```json
{ "mcpServers": { "netsuite-mcp-example": { "type": "http", "url": "http://127.0.0.1:51080/profile/mcp" } } }
```

正确示例使用 Antigravity 的 Streamable HTTP 字段。

```json
{ "mcpServers": { "netsuite-mcp-example": { "serverUrl": "http://127.0.0.1:51080/profile/mcp" } } }
```

## v0.5.0 控制协议

本机 Windows 单文件夹。当前用户专用管道拒绝网络登录，首实例互斥。每条请求校验协议 1 与工作区键。控制面只接收枚举动作及业务字段，不传凭据、回调、命令或文件路径。插件订阅快照，断线显示离线并重查。CLI 与后台由内部 npm 包提供，VSIX 仅从固定安装路径启动，无宿主内代理回退。已配置非零端口不可自动改写。HTTP Origin 仅允许相同端口的 HTTP localhost 或 127.0.0.1，允许无 Origin。
