## v0.4.2 (2026-12-31)

### 数据安全保护补遗（PR #6 第二轮审查边界）

- **二次软删不再覆盖已有回收站副本**：会话已在回收站（或磁盘已有回收站副本），而原路径后来被重建了不同内容时，再次调用 `/delete` 原会在 `existingIndex >= 0` 分支执行 `rm(trashPath)` 把旧副本（`first copy`）删掉换成新内容（`new copy`）。现在 `/delete` 在 `withMutationLock` 内、`archiveSession` 与任何移动之前统一检查：
  - **原目录与回收站副本同时存在**：直接返回 **409 `trash-path-conflict`**，双方文件、回收站条目、归档状态均保持不变（同时覆盖 `location` 与旧版 `locate` 定位路径）。
  - **仅有已登记的回收站副本、原目录不存在**：返回幂等 **200 `{ ok: true }`**，不改文件、不改条目、不重复归档（即便回收站已满也幂等成功）。
  - 移动分支移除全部 `rm(trashPath)` 调用；仅当回收站无同名目录时才直接 `rename` 移入。
- 冲突判定路径对已有条目统一使用 `entry.originalPath`（与 `/restore` 查看的同一路径一致），即使原目录内暂时没有可列出的会话日志文件也不会误判为“原位置为空”而走幂等分支。
- 新增参数化回归测试 4 个（2 场景 × `0.4` `location` / `0.2` `locate` 两条路径）及 1 个未列出文件目录冲突测试，复现审查者的 4 步序列及满员状态下的幂等重删；Vitest 总数升至 43。

## v0.4.1 (2026-12-31)

### 数据安全保护（对应 PR #6 审查意见）

- **回收站满员拒绝软删，不再静默淘汰旧记录**：空回收站连续软删第 11 条（或批量删除超出剩余空位）时，`/delete` 在 `archiveSession` 与任何文件移动之前返回 **409 `trash-full`**（互斥锁内原子检查与写入，并发删除也不会超容量）。彻底删除溢出的循环已移除，回收站中已有条目绝不会被新删除挤掉。客户端批量删除遇 `trash-full` 即停止后续请求并如实汇报失败项（选择数超出剩余空位时确认框也会预先提示），`trashHint` 文案同步改为“满员后拒绝新删除、不自动清除旧记录”。同时防止未登记同名回收站目录被 `rm` 覆盖（409 `trash-path-conflict`）。
- **恢复冲突返回 409 保留双方文件**：当回收站持有副本且 `entry.originalPath` 已存在目录时，`/restore` 默认返回 **409 `restore-conflict`**，不改双方文件、不删回收站条目、不改变归档状态。只有调用方显式传 `resolution: 'keep-trash'`（用回收站副本覆盖原位置）或 `'keep-existing'`（丢弃回收站副本保留原位置）才执行覆盖/丢弃。客户端遇 409 冲突弹出明确选择确认框，取消则双方保持原样。
- **冲突态下彻底删除不误伤原目录**：修复原路径同时存在另一份目录时 `/purge` 会连同 `originalPath` 一起删除的隐患——冲突态下 `/purge` 只丢弃回收站副本，并取消归档、保留原目录，方便用户选择“保留原位置文件”。
- **最低兼容版本与下限**：`engines.dsh` 明确为 `>=0.2.0-rc.2 <0.5.0-0`（保留 `0.2.0-rc.2` 兼容路径：无快照 `location` 时回退 `locate`、无 `unarchiveSession`/`deleteSession` 时回退 domain 写入/目录清理，均有测试覆盖）。
- **回归测试**：新增 `tests/trash-safety.test.ts`（8 个路由级测试），直接驱动 `setup()` 注册的真实路由处理器与真实临时目录，覆盖 0.4 与 0.2 两类宿主模型：连续软删 11 条、批量超出容量不淘汰同批已删项、并发容量边界、恢复冲突 409 保留双方、显式 `resolution`、冲突态 purge 保留原目录、正常软删/恢复/彻底删除流程以及 0.2 回退路径。

## v0.4.0 (2026-12-30)

### 兼容与适配（DSH 0.4.0-rc.2）

- **解除 0.4 安装门禁拦截**：`engines.dsh` 从 `>=0.2.0-rc.1 <0.4.0-0` 调整为 `>=0.2.0-rc.1 <0.5.0-0`（0.4 的 `evaluatePluginCompatibility` 优先按 `engines.dsh` 判定并在不满足时拒绝装载整行，导致宿主路由 404、客户端 bundle 不入 `__DSH_BOOT__`）；`@deepseek-ai/dsh-*` peer 范围追加 `^0.4.0-rc.1`，`react` / `react-dom` peer 兼容 React 19（`^18.2.0 || ^19.0.0`）。
- **客户端 `inject` 与预取边**：去掉不再使用的 `connection` 依赖，直接使用基于 `ctx.workspaces`、`uiWorkspace` 与自有宿主路由的 `createCompatApi`；`dsh.client.inject` 补齐 `@deepseek-ai/dsh-client-ui-workspace`、`dsh-client-ui-session`、`dsh-client-ui-sidebar`。
- **类型导入对齐 0.4 包结构**：`WorkspaceId` / `WorkspaceView` / `IWorkspaces` 改从 `@deepseek-ai/dsh-api-workspace-controller/client` 导入，`SessionId` 从 `@deepseek-ai/dsh-session/types` 导入；`SessionListState` / `SessionSummary` 取自 `dsh-api-session-controller/client`，不再通过 `Context['sessions']`（避免与宿主 `sessions` 服务类型合并冲突）；显式引入 `dsh-client-ui-session/client` 的类型合并以恢复 `sessionId`、`useSessions`、`useWorkspaces` 与 `SnapshotSelectorHook` 的精确推导（补 `dsh-client-store` devDependency）。

### 变更

- **归档与取消归档走官方接口**：`workspaceRegistry.archiveSession` 后直接依赖官方持久化与 follow 广播，移除原先直接写 `storageDomain.get('workspace')` 并篡改私有 `registry.state` 的补丁逻辑；`unarchive` 优先调用 `workspaceRegistry.unarchiveSession`（保留无该方法时的 domain 回退）。`archiveSession` 因后台任务等活动拒绝时返回 409 `session-live`。
- **彻底删除接入 `workspaceRegistry.deleteSession`**：先调用官方删除（停止并释放会话、拿写锁预留 `reserveDeletion`、清理 workspace/archive/pin 引用并广播 `workspace/session-deleted`），再清理回收站目录与原路径残留（无 live agent 占用时）；已移入回收站导致存储侧未知会话（`WorkspaceUnknownSessionError`）按已删除继续清理；父会话仍在的子代理会话返回 409 `session-has-live-parent`。超出 10 条上限的回收站溢出项同步做 best-effort 注册表清理。
- **工件定位改用公开 `SessionPersistenceSnapshot.location`**：优先取快照 `location.path` 推导会话目录，回退到后端运行时 `locate`；未物化的空白会话不再报 500 `no-artifact-location`，直接归档并记录回收站条目。
- **压缩阈值适配 0.4**：`agentPresets.resolve` 在 0.4 只返回 `{ id, broken? }`（无 `path`/`trust`），移除读写预设组合文件的路径逻辑；未配置阈值时 `GET` 依次回退到运行中引擎 `live`、`agentPresets.readDocument` YAML 中的 `thresholdRatio`、默认 `0.9`；核心持久化仍由本插件 storage domain + `pre-step` 强制 + 在线引擎替换冻结 `config` 完成。客户端默认占位值改为 `0.9`，压缩说明文案同步更新为 0.4 触发公式与摘要检查点语义。

### 修复

- **新聊天中继续（fork）错误提示**：0.4 的切分不可用错误码为 `session/fork-unavailable`，现同时匹配 `session/fork-unavailable` 与 `fork-unavailable`，并单独提示 `session/migration-required`（需先打开源会话完成格式迁移）。
- **恢复后列表与本地缓存同步**：恢复会话后从本地 `removed` 记录移除该 id（设置页）并立即更新抽屉的 `archivedSet`，同时刷新 `sessions.refresh()`。

### 构建与测试

- 清理全部指向 Windows `C:/Users/...` 的 `link:` devDependencies，统一改为 npm 版本（`@deepseek-ai/*` 为 `0.4.0-rc.2`），补齐 `react-dom` 并将开发用 React 类型对齐到 19；`tsdown` 的 `neverBundle` 增补 `react/jsx-runtime`。
- 新增 `vitest.config.ts`（仅匹配 `tests/**/*.test.ts`），`check` 脚本串起 `typecheck`、`vitest`、`build` 与构建后 `node --test tests/engine-threshold.test.mjs`；新增 `parsePresetRatio`、0.4 注册表错误分类与 fork 错误码匹配的单测。

## v0.3.2 (2026-12-19)

### 修复

- **0.3 下「新聊天中继续」与「继续会话」报 `uiWorkspace is undefined`**：客户端插件未在 `inject` 中声明 `uiWorkspace`，`createCompatApi` 在 apply 时拿到的是 `undefined`，点击 fork 时抛 `can't access property "forkSession", uiWorkspace is undefined`。现在声明 `uiWorkspace` 依赖，并在每次调用时惰性解析服务（缺失时报明确的 `ui-workspace-unavailable`）。

### 新增

- **会话搜索**：设置页与抽屉顶部新增搜索框，按标题 / 路径 / 会话 ID 即时过滤（空格分词且全部命中、大小写不敏感）；命中分组自动展开、空分组隐藏，计数显示「匹配 n / 共 m」，Esc 清空。批量全选与批量删除只作用于可见会话，被过滤隐藏的选中项不会被删除
- **工作区内折叠**：工作区会话超过 5 条时默认显示前 5 条，点组头或「展开其余 N 条」展开；展开状态持久化（`dsh.session-expanded.v1`），搜索时强制全部展开。组头同时是拖拽手柄：按下后位移超过 4px 才进入排序，轻点则展开/折叠
- **窄屏布局**：≤720px 时会话行改单列、行动作收敛为「继续会话」+「更多」弹出菜单（固定定位，避免被滚动容器裁切）；对话顶部「对话管理 / 删除本对话」收成图标按钮，把空间让回官方的团队 / 智能体选择栏；桌面与横屏不变
- **去掉设置导航的重复图标**：`lib/client.js` 不再附带早前的 nav-bubble 本地补丁，导航图标回归 DSH 官方实现（此前会出现气泡与齿轮并存）
- 纯函数 `src/client/session-filter.ts`（搜索投影 + 折叠窗口）与 `tests/session-filter.test.ts`

### 兼容

- **适配 DSH 0.2.0 与 0.3.0-rc.1**：`package.json` 新增 `engines.dsh: >=0.2.0-rc.1 <0.4.0-0`（DSH 两侧都优先按 `engines.dsh` 判定，0.3 的安装门不再把本插件判为不兼容而要求逐版本豁免）；六个 `@deepseek-ai/dsh-*` peer 范围追加 `|| ^0.3.0-rc.1`；0.3 不再随宿主附带 `@deepseek-ai/dsh-scope`，该 peer 标为可选。
- 实测：同一份候选包在 DSH `0.2.0-rc.2` 与 `0.3.0-rc.1` 的隔离环境中安装（无需 `allow-version`）、Web 会话管理页加载、`/dsh-session-manager/trash` 均正常；`0.2.2-rc.5` 只确认版本范围满足，未单独运行。

### 修复

- **0.3 下压缩阈值不生效**：0.3 的 `dsh-compaction-basic` 用 `deepFreeze()` 冻结配置，原地写 `engine.config.thresholdRatio` 抛 TypeError 且被两处 catch 吞掉，阈值存进了存储但引擎仍按默认 0.8 跑。现在替换整个冻结的 config 对象（引擎的 `config` 属性是普通赋值），无法替换时安全返回 false；接口同时返回 `live` / `applied`。

## v0.2.2 (2026-08-20)

### 修复

- **macOS 打开日志目录**：在 macOS 使用系统 `open` 命令，不再错误调用 Linux 的 `xdg-open`；同时捕获文件管理器命令启动失败，避免未处理的 `ENOENT` 导致 DSH web 进程崩溃（[#10](https://github.com/dream12347/dsh-session-manager/issues/10)）

### 致谢

- 感谢 [cmj799](https://github.com/cmj799) 提交 Issue [#10](https://github.com/dream12347/dsh-session-manager/issues/10)，并提供清晰的错误日志、环境信息和修复建议

## v0.2.1 (2026-08-19)

### 修复

- **修复非默认 Agent 预设下保存压缩阈值报错**：通过 DSH 官方 `agentPresets` 服务解析预设的真实 composition 文件路径；系统预设不再尝试写入只读安装目录，用户预设仍正常持久化（[#9](https://github.com/dream12347/dsh-session-manager/issues/9)）

### 致谢

- 感谢 [Chen5173](https://github.com/Chen5173) 提交 Issue [#9](https://github.com/dream12347/dsh-session-manager/issues/9) 并提供详细的根因分析与复现信息

# 更新日志 (Changelog)

## v0.2.0 (2026-08-19)

### 修复

- **语言跟随 DSH 设置**：插件改用 DSH locale 服务判断当前语言并监听运行时切换，不再受浏览器语言或 `<html lang>` 影响；同时移除批量删除结果中的硬编码中文（[#5](https://github.com/dream12347/dsh-session-manager/issues/5)）

### 优化

- **官方按钮样式**：对话顶部按钮与 Session log 的尺寸、圆角和边框保持一致；设置页常规操作改用官方 `Button` 组件，并保留禁止换行与防收缩布局（[#6](https://github.com/dream12347/dsh-session-manager/issues/6)）
- **完整统计弹窗**：抽屉与设置页的统计信息统一改为屏幕中央弹窗，完整显示会话名、轮次、用户/助手消息、全部工具调用和活动窗口；支持关闭按钮、点击遮罩和 `Esc` 关闭，不再截断或依赖 tooltip（[#7](https://github.com/dream12347/dsh-session-manager/issues/7)）

## v0.1.9 (2026-08-18)

### 修复

- 串行化删除、恢复、彻底删除与压缩阈值保存操作，避免多个浏览器页面同时操作时使用旧状态互相覆盖
- 删除过程中移动文件或保存回收站记录失败时，自动恢复会话文件与归档状态，避免会话从列表消失但未进入回收站
- 保存回收站条目时保留已配置的上下文压缩阈值，避免其他会话操作意外清除该设置

## v0.1.8 (2026-08-18)

### 新增

- **对话管理抽屉「更多」菜单增加「删除」**：会话行三点菜单（统计 / 文件夹 / 新聊天中继续）新增红色「删除」项，运行中的会话禁用，与行内删除按钮一致（移入回收站）
- **会话管理面板支持批量删除**：每行前增加勾选框（运行中 / 当前会话禁用勾选），面板顶部出现「全选」与「批量删除」操作条，一次确认后逐个调用删除接口，汇总成功 / 失败数量，失败时列出失败会话标题；删除后刷新回收站与官方列表
- **工作区级全选**：会话管理面板中每个工作区（对话分类）标题旁新增勾选框，点击一次即选中该工作区下的全部可选会话（运行中 / 当前会话除外）；支持半选（indeterminate）状态，与「全选」按钮和每行勾选联动

### 优化

- 移除对话头部冗余的「回收站」按钮（「对话管理」按钮已能打开抽屉并定位回收站）

### 致谢

- 感谢 [DoggyHU](https://github.com/DoggyHU) 的贡献：批量删除、工作区级全选、更多菜单删除项与头部按钮清理（PR [#4](https://github.com/dream12347/dsh-session-manager/pull/4)）

## v0.1.7 (2026-08-18)

### 修复

- **子代理会话可删除**：放开子代理会话删除限制，非运行中的子代理会话（包括主会话已删除后遗留的「孤儿子代理」）均可删除；运行中的会话仍受保护不可删除
- **修复 `invalid-session-id` 报错**：官方会话 id 有三种形态（`session-<uuid>` / `session-<数字>` / 子代理纯 UUID），此前路由只接受第一种，导致子代理会话删除与打开文件夹失败，现已全部支持

## v0.1.6 (2026-08-16)

### 新增

- **未读 / 已读标记**（共享 `dsh.session-unread.v1` 格式）：会话行标题旁显示状态点——手动未读为蓝色、官方等待输入为琥珀、官方完成提醒为绿色、运行中为转圈；点击官方状态点就地标记已读（不跳转），点击蓝色点清除未读，打开会话自动已读；官方侧边栏对应会话行旁同步显示蓝色未读点
- **新聊天中继续**：每个会话一键 fork 子会话（官方 sessions.fork）并打开
- **抽屉「更多」菜单**：统计 / 文件夹 / 新聊天中继续收进悬浮菜单，行内更简洁
- **压缩阈值全局生效**：设置对所有 Agent 预设的会话统一生效（保存即时 + 持久化 + 重启自动应用）

### 修复

- 修复插件加载崩溃（ctx.effect 回调中的 TDZ 时序问题）

## v0.1.5 (2026-08-16)

### 新增

- **上下文压缩阈值**（通用设置）：设置对话上下文用到模型窗口（100 万 token）的多少比例时自动压缩（17%–90%）。每次压缩保留最近 16% 原文、其余折叠为摘要；保存后立即生效（含已打开的会话），并持久化到 Agent 预设，重启后依然有效；滑块两端与中间显示刻度（17% / 53% / 90%）

### 修复

- 会话管理面板行操作按钮（继续会话 / 暂停 / 统计 / 文件夹等）补齐边框样式
- 「删除」「彻底删除」按钮改为红色标识

### 变更

- 仓库与插件更名为 **dsh-session-manager**（原 dsh-delete-session），于 2026-08-16 改名，与插件当前定位（会话管理 + 工作区管理 + 压缩阈值）一致

## v0.1.4 (2026-08-16)

### 新增

- **工作区分组**：会话按工作区分组展示，组内按最后使用时间排序，可切换「最新在前 / 最旧在前」
- **拖拽调整工作区顺序**：拖动工作区标题即可排序——放到某个工作区上方/下方插入、拖到标题上交换位置、拖到列表末尾即移到最底部
- **工作区操作按钮**：悬停工作区标题显示「置于顶部 / 重命名 / 删除」；删除按官方定义：仅从工作区列表移除，文件夹与会话记录保留，其会话归入「未分组」，确认弹窗二次确认

### 变更

- 「未分类」更名为「未分组」，与 DSH 官方命名一致

## v0.1.3 (2026-08-15)

### 新增

- **统计**：每个会话可展开查看近期活动统计（轮次 / 用户消息 / 助手消息 / 工具调用 Top5 / 活动窗口）
- **继续会话**：一键打开会话并关闭面板，直接进入对话（运行中的会话禁用）
- **暂停**：停止正在运行会话的当前回合（仅运行中的会话显示该按钮）
- **文件夹**：在系统文件管理器中打开会话的日志目录
- **删除本对话**：对话顶部右侧新增红色删除按钮（Session log 左侧），一键删除当前对话
- **对话管理 / 回收站**：对话顶部新增两个入口，打开自绘右侧抽屉（会话列表 + 已归档 + 回收站），支持图钉固定常驻、点击外部自动收起
- **已归档会话支持恢复**：一键取消归档，回到会话列表
- 回收站条目显示删除时的会话名（不再显示会话 id 长串）
- 会话标题与路径悬停显示完整内容

### 变更

- 删除限制调整：仅禁止删除「正在思考」的会话；当前打开的会话（空闲）可以删除

## v0.1.2 (2026-08-15)

### 新增

- **回收站**：删除会话改为移入回收站（保留最近 10 条，超出后自动彻底清除最早一条），可在回收站中**恢复**或**彻底删除**
- 回收站条目显示删除时间，支持中英文

## v0.1.1 (2026-08-14)

- 修复：会话计数只显示活跃行数，不再显示包含归档/已删除会话的总数（如「2 个会话」代替「2 / 6 个会话」）
- 优化：删除成功/失败提示在 3.5 秒后自动消失

## v0.1.0 (2026-08-14)

- 初始发布：设置页新增独立的「会话管理」分栏
- 支持彻底删除会话（日志与记录一并清除），已归档会话在底部折叠区单独分组，均可删除
- 运行中 / 当前 / 子代理会话自动禁用删除，避免误删
- 已删除会话 id 记录在浏览器 localStorage，避免 live 会话删除后刷新「复活」
- 中英文界面自适应（跟随页面语言）
