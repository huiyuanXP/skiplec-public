# 前端

[English](README.md) · 简体中文

Vite + React 单页应用。`frontend/` 提供入口、provider 组合、路由、全局样式，以及 `types/`、`utils/`、`hooks/`、`lib/`、`contexts/`、`offline/` 等跨功能模块。路由页面见 [pages](pages/README.zh-CN.md)，共享组件见 [components](components/README.zh-CN.md)，后端访问见 [services](services/README.zh-CN.md)，Chat 与 Vibe Study 共用[服务端回合](../backend/app/agent_sessions/README.zh-CN.md)，讲解与分支草稿解析见 [agents/vibeStudy](../agents/vibeStudy/README.zh-CN.md)，HTML 笔记页见 [pages/HtmlNotes](pages/HtmlNotes/README.zh-CN.md)。界面规范见 [Design.md](../Design.zh-CN.md)，视觉 token 位于 `frontend/styles/tokens.css`（Veil tokens，新 UI 复用现有 dropdown/dialog 模式）。

## 文件

| 文件 | 职责 |
| --- | --- |
| `index.tsx` | 读取 `index.html` 设置的 `data-share-entry`（`/shared/` 路由及登录重定向目标，大小写不敏感）决定是否初始化 PostHog/Sentry（`VITE_AUTH_MODE=local` 时两者都不初始化），调用 `platform/boot.tsx` 启动 Cordis 并挂载根槽位。 |
| `App.tsx` | 根槽位入口组件：provider 嵌套（含用途、命令与设置分区目录 Provider）、`Routes` 映射 `routeCatalog` 注册的路由、`RequireAuth`/`RequireAdmin`、`AppLayout`（含[外部 Agent 提案条幅](components/README.zh-CN.md)）、Sentry 错误边界、`PostHogRouteGate` 在离开分享路由后初始化 PostHog，页面浏览（`$current_url` 经 `redactShareTokensInUrl` 清理）。路由与 `React.lazy` 分包定义在 `platform/routes.tsx`。 |
| `i18n.ts` | i18next 初始化，语言包从 `public/locales/{en,zh}` 经 HTTP 加载。 |
| `index.css`、`styles/tokens.css`、`styles/onboarding.css` | Tailwind 入口、Veil tokens、driver.js 引导样式。 |
| `styles/fontStacks.css`、`styles/fontFaces.css`、`styles/chineseFontFaces.css` | 字体列表的唯一来源（按 `lang` 切换中日韩字形，HTML 导出原样内联）；随应用打包的 `@font-face`，由应用入口单独引入，中文字体单独放在 `chineseFontFaces.css`。 |
| `pdfjs-dist.d.ts`、`vite-env.d.ts` | ambient 类型声明。 |
| `test/setup.ts` | vitest 全局 setup（jsdom）。 |
| `test/slotHarness.tsx` | 组件测试用的同步 Cordis 槽位宿主：加载核心与可选前端插件（显式传入 `disabledPlugins` 时以该列表为准，否则按清单 `defaultEnabled` 跳过默认关闭的插件）、挂载根槽位并注入 `renderSlot` 与目录 hooks；`settleLazyContent` 等待 lazy 槽位组件加载并渲染完；`buttonQueries.ts` 提供大页面用的按钮查询（先按标签或文本初筛，再校验命中按钮的可访问名称与可见性）；`workbenchFixture.ts` 提供布局/URL 元数据夹具。 |
| `public/` | 静态资源与 i18n 语言包。 |

### 路由

`App.tsx` 的 provider 顺序为 `NotificationProvider` → `AuthProvider` → `TokenProvider` → `CacheProvider` → `EndpointConfigProvider` → `ModelCatalogProvider` → `ModelDefaultsProvider` → `PurposeCatalogProvider` → `CommandCatalogProvider` → `SettingsCatalogProvider` → `Router`，存在 PostHog client 时最外层再套 `PostHogProvider`。`settingsSections.tsx` 在「模型」分组外包裹 `ProfilesProvider`，Agent Provider 与 Profile 数据来自该 context。页面组件在 `platform/routes.tsx` 由核心 `routesPlugin` 注册进 `routeCatalog`，均经 `React.lazy` 按路由加载：`AppLayout` 提供 `WorkspaceExitProvider`，桌面在顶部渲染 `AppBar`、移动端在内容下方渲染底部标签栏，内部 `Suspense` 让应用栏在页面 chunk 加载期间保持可见；`Routes` 外层的 `Suspense` 用 `SkipLecLoader` 覆盖无布局的路由。

| 路径 | 页面 | 守卫 |
| --- | --- | --- |
| `/` | 自部署版重定向到 `/html-notes` | 无 |
| `/login`、`/sign-up` | `Login`（`/sign-up` 传 `initialMode="signup"`）；本地认证模式直接进入 `redirect` 指定的站内地址，缺省 `/html-notes` | 无 |
| `/shares` | 重定向 `/setting?section=shares` | 登录 |
| `/shared/:shareId` | `SharedNotePage` | 无 |
| `/html-notes`、`/courses`、`/paper-reader`、`/setting`（默认 `models`，`/setting?section=<分组>` 打开分组，`/setting?section=<分组>#<设置项>` 临时展开并定位设置项）、`/resource-management`、`/tokens` | `HtmlNotes`、`CoursesPage`、`PaperReader`、`SettingsPage`、`ResourceManagement`、`LocalUsagePage`，包裹 `AppLayout` | `RequireAuth` |
| `/notes/:taskFolder/regenerate` | `NoteRegeneratePage`，包裹 `AppLayout` | `RequireAuth` |
| `/knowledge`、`/review` | `KnowledgePage`、`ReviewPage`，包裹 `AppLayout` | `RequireAuth` |
| `/courses/:courseId`、`/courses/:courseId/lessons/:taskId` | `CourseLessonsPage`、`LessonDetailPage`，包裹 `AppLayout` | `RequireAuth` |
| `/courses/graph`、`/courses/:courseId/map` | `GlobalGraphPage`、`CourseMapPage`，包裹 `AppLayout` | `RequireAuth` |
| `/api-config` | `ApiConfig`，包裹 `AppLayout` | `RequireAdmin` |
| `/admin` | `AdminDashboard`（自带管理员页头），包裹 `AppLayout` | `RequireAdmin` |
| `*` | 重定向 `/` | 无 |

`RequireAuth` 与 `RequireAdmin` 在加载或 `needsSetup` 时显示 loader，无用户时跳转 `/login?redirect=<原路径、查询和 hash>`；`RequireAdmin` 让非管理员跳转 `/`。`DisplayNameDialog` 处理首次登录的 display name。

### platform/

插件宿主与槽位注册表：

| 文件 | 职责 |
| --- | --- |
| `boot.tsx`、`showBootError.ts`、`components/AppErrorFallback.tsx` | `bootClient(target, options)`：启动 Cordis、提供最小 `modules` 服务与空 session 作用域、并行加载核心插件与 `startOptionalPlugins(ctx)` 的 `plugins/*/client.tsx` 可选插件，再调用 `ctx.uiRenderer.mount` 挂载根槽位；启动失败时 `showBootError` 渲染共享的 `AppErrorFallback` 错误页。 |
| `optionalPlugins.ts` | `startOptionalPlugins(ctx)` 按上次服务端结果缓存 `skiplec.plugins.enabled`、旧停用列表 `skiplec.plugins.disabled` 或清单 `defaultEnabled` 加载 `plugins/*/client.tsx`，账户登录后经 `plugin.list` 刷新。`pluginStore` 提供列表状态、已安装与未安装插件、上次列表错误和客户端加载错误。`refreshPlugins` 把旧停用列表经 `plugin.set_enabled` 迁移到服务端，全部成功后删除旧键，并丢弃前一账户或较早请求的列表响应。`setPluginEnabled` 等服务端返回后更新快照和缓存，再加载或撤下插件并调用其 `disabled` 钩子；同一插件的队列让快速切换最终只保留一份注册。 |
| `pluginHost.ts` | `loadPlugin(ctx, id, plugin)`：创建隔离的 Cordis 作用域，用 `createPluginClient(id, pluginTransport)` 提供 `ctx.skiplec`，以追加 `skiplec` 的 `inject` 注册插件并等待 `apply` 完成，返回 `dispose`；`pluginTransport` 经 `authFetch` 发送请求，把 `ApiError` 转成 SDK 能还原为 `OperationError` 的响应。 |
| `slots.ts` | 声明合并的 `SlotMap` 槽位类型与 owner props：`workbench.panel`（笔记页）、`paper.panel`（论文页）、`note.selectionAction`、`note.decoration`、`term.action`（笔记弹层与 [Knowledge/](pages/README.zh-CN.md#knowledge) 详情共用）、`note.toolbarAction`、`course.action`、`settings.section`、`settings.item`；`SLOT_DECLARATIONS` 由根槽位声明。组件只接收 owner props 与注册注入，不接触 `ctx`。 |
| `slots.ts` 的 `TermActionOwner` | [components/KnowledgePoint/](components/README.zh-CN.md#knowledgepoint) 提供术语、知识点 id、面板导航、可空的 `taskId` 和 `explain`。`explain.status` 为 `absent`、`ready`、`running` 或 `unavailable`，`open` 表示正文是否展开，`activate` 负责生成、切换显示或重试读取。 |
| `workbenchPanels.ts`、`corePanelIds.ts` | `registerWorkbenchPanel` 向 `workbench.panel` 注册笔记面板，`registerPaperPanel` 向 `paper.panel` 注册论文面板。组件与元数据一起注册，条目的 `options.meta` 保存默认位置、顺序、优先级、`keepAlive`、URL 命名空间、尺寸、最小分屏尺寸、收缩顺序与禁用判断。两页共用空目录 hook `useEmptyPanelCatalog`。 |
| `chunkDownloads.ts`、[`vite.chunks.ts`](../vite.chunks.ts) | 构建时收集动态导入的入口和依赖，运行时先并行下载再交给 Vite 预加载。面板重试时只重新请求下载失败的文件。 |
| `plugins/corePanels.tsx` | 注册笔记页核心面板 Notes、PDF、Video、MindMap、Chat。 |
| `plugins/paperPanels.tsx`、`panels/Paper*Panel.tsx` | 插件 `skiplec-paper-panels` 注册论文页的 Files、PDF、Figures、Notes、Chat，按需加载对应组件。 |
| `plugins/noteSlots.tsx`、`noteSlotComponents.tsx` | 注册正文 decorations、`term.action` 的主按钮 `ExplainAction`（`explain`，顺序 0）与笔记工具栏动作；内置选区动作由注册表渲染，`note.selectionAction` 槽位只承载第三方插件动作；组件独立在 `noteSlotComponents.tsx`。 |
| `plugins/catalogs.ts`、`catalog.ts` | 创建通用 `Catalog<T>` 的用途、命令、路由目录服务，并把目录源与槽位条目投影（面板、设置分区）提供为根槽位标准 hooks。`useWorkbenchPanels` 和 `usePaperPanels` 分别读取两页的面板目录。 |
| `purposes.ts`、`purposeContext.ts`、`PurposeCatalogProvider.tsx` | 用途目录与核心用途（核心注册 `chat`、`note_generation`、`translation`、`knowledge_suggestion`、`slide_parsing`、`lecture_parsing`；插件注册 `vibe_study`、`cheatsheet`）；设置页默认模型与 `UserModelSelector` 从用途目录读取可设默认的用途和模型来源。加新用途时先在后端 `purpose_registry.py` 或插件路由注册（声明 `needs`、`defaultable`、`fallback_purpose`、`reasoning_effort` 与平台模型限制），再在前端用 `registerPurpose` 声明 `id`、`labelKey`、`order`、`defaultable` 和 `modelSource`；统一模型目录、默认模型设置和选择器的用途检查随用途目录生效。 |
| `commands.tsx`、`commandContext.ts`、`CommandCatalogProvider.tsx` | 工作区导航与快速切换条目目录，核心条目含短标签、路径匹配与桌面栏位置（左侧主导航或右侧偏好区），`order` 是全应用唯一的排序来源；`AppBar` 与 `GlobalSearch` 从 Provider 读取。 |
| `catalog.ts`、`routeCatalog.ts`、`routes.tsx` | 通用 `Catalog<T>` 服务与整页路由定义（`CORE_ROUTES` 与 `routesPlugin`）；路由、命令、用途共用该目录实现。 |
| `settingsCatalog.ts`、`settingsContext.ts`、`SettingsCatalogProvider.tsx`、`plugins/settingsSections.tsx`、`settingsItems.tsx` | `settings.section` 和 `settings.item` 的 `options.meta` 分别保存分组和设置项元数据，根 hook 经 `entriesOfSlot` 读取有效目录。插件调用 `registerSettingsItem`，提供 `id`、`groupId`、`order`、`component` 以及标题和描述的翻译键 `labelKey`、`descriptionKey`。外层 `PageSection` 自动渲染标题栏，在多项分组中支持折叠。自带 `PageSection` 的内置项使用 `ownHeading: true`。分组按需加载，切换时已加载的条目保持挂载并隐藏以保留草稿。内置 `plugins` 分组始终注册自己的设置项；`settingsSections.tsx` 在 `pluginStore.uninstalled` 非空时用子 fiber 注册「已卸载插件留下的内容」的 `plugin-content` 项，列表清空时撤下该项。 |
| `modules.ts`、`register.ts` | 渲染器要求的最小模块服务、空 session scope 与列表槽位注册辅助。 |

`@deepseek-ai/cordis` 固定在 `package.json`；槽位核心与 React 渲染从 `sdk/ts/ui-slots`、`sdk/ts/ui-renderer` 使用（源码来源见 `sdk/README.md`）。

### types/

`index.ts` 是浏览器领域类型 barrel：`ChatMessage`/`ChatSessionSummary`/`ChatSession`（含 `attachments`、`sources`、`resourceScope`、`customInstruction`）、`Note`、`NoteFile`/`NoteFileType`/`NoteFileSource`、`NoteCreationOptions`、`GeneratingNote`/`GeneratingStage`/`StageStatus`/`FileUploadState` 等。`noteWriteback.ts` 定义 Chat 写回笔记的契约（`NoteWriteback`、`NoteEditResult`、`ReadingAnchor`）。API 专用请求/响应类型（`ChatSourceScope`、`ChatAttachment`、`UsedSource`、`ChatCustomInstructionResponse`、`EndpointConfig`、`AgentProvider`、`Profile`、`ModelDefaultEntry` 等）位于 `services/api/types.ts`。`remark-rehype.d.ts` 为缺少类型的包提供 ambient 声明。字段跨越 API 或 localStorage 时，同步更新 owning 类型与消费方。

### utils/

| 文件 | 职责 |
| --- | --- |
| `noteMath.ts` | 公式识别规则的唯一前端实现，载入笔记、编辑器输入与粘贴、保存转义都用它：`protectMath` 在代码外依次把 `$$…$$`（同一块内闭合，引用块续行的 `>` 不计入公式）、`\[…\]`（`\\[4pt]` 是矩阵换行）、`\(…\)` 与 `$…$`（可跨行，如 `$a +\nb$`，空行或新的列表项、标题、围栏处结束）、未加定界符的 `\begin{…}…\end{…}` 换成占位符，已识别的公式内容不再参与后续匹配；`readInlineFormula(inner, after)` 结合后文区分公式与金额、变量（`$\sim$10`、`$准确率$` 是公式，`$5 到 $10`、`$HOME和$PATH`、`$X_MAX` 是文字）；与后端 `formula_guard.py` 共用样例 `note_formulas.json`。 |
| `markdownConverter.ts` | 转换流程：`markdownToHtml(markdown)` 先经 `noteMath` 占位公式，再用带 `marked-cjk-friendly` 的 `marked` 转换（中文全角标点旁的 `**` 可闭合），随后把占位符还原为 `inlineMath` 节点并经 DOMPurify 清理；`\$` 载入为 `<span data-escaped-dollar>`、保存时原样写回；多行 `$$` 公式独占段落时写成 `$$` 围栏形式；后文会使公式读作文字时在公式内补 `{}`，相邻公式之间留一个空格。`htmlToMarkdown(html, { imageBaseUrl?, literalText? })` 导出 Markdown，`imageBaseUrl` 把绝对图片地址还原为相对路径；`literalText` 开启时把 `<p>` 每行行首会被读成列表、标题、引用、分隔线、Setext 下划线、代码围栏、四格缩进或表格分隔行的文字转义（如 `1\. 步骤`、单独一行的 `1\.`），文字节点里后接字母、`/`、`!` 或 `?` 的字面 `<` 写成 `\<` 保住任意位置的字面标签，链接与图片地址括号配平且没有空白时直接写出，其余用 `<…>` 包住，其中 `<`、`>`、`\` 和换行按 `marked` 载入时的编码写，字面 HTML 实体（如 `&amp;`）在重开时保留原文，含反引号的行内代码加长定界符并在首尾为反引号时补空格，`<br>` 写成两个空格加换行（标题内写 `<br>`，表格单元格内仍为 `\n` 并转成 `<br>`），代码、公式源文字与引用标注内部保持原样，关闭时输出默认结果，块翻译以默认输出为缓存键，整篇保存显式开启；`markdownToEditorBlocks(markdown, imageBaseUrl?)` 把笔记拆成顶层块，每块给出 Markdown 原文与编辑器 HTML，单个列表还给出各项原文。独立的顶层块合并清理，含图片或可能跨块的原始 HTML 的块单独清理；`sanitizeRichHtml` 提供统一清理（策略来自 `lib/richHtmlPolicy.ts`），`QuotedContextPopup`、`SharedNotePage`、Paper Reader 导出共用它。列表项的续行按当前标记宽度缩进，空行留空，块间默认留一个空行。普通段落后紧跟无序子列表或从 1 开始的有序子列表时，首项有内容才只换一行。相邻同类列表（顶层、引用内、列表项内）交替使用标记，空列表项写无尾随空格的标记，列表项内的分隔线写成 `***`。代码块内容含连续反引号时围栏加长到最长连续反引号数加一。有序列表沿用起始编号，任务列表保留 `[ ]` 和 `[x]`。列表项内的多行公式写成单行，图片保留标题。PDF citation span 与视频 citation span（`data-video-citation`）以原始 HTML 保留。 `htmlToMarkdown` 把 `<details data-chat-insert>`（Chat 写回的“来自聊天”块）输出为原始 `<details>` 行包住内部块的 Markdown。 |
| `noteSource.ts` | 每个编辑器持有一个 `createNoteWriter({ imageBaseUrl, toEditorHtml })` 实例。支持空闲回调时，载入后用 `prepare(source)` 预读。`markdown(html, source)` 以最近一次载入或保存的 Markdown 为源，只缓存本次选中版本的解析结果，按已解析链接和公式的块内容复用清理结果及只读元素。`noteMarkdown` 供单次调用。源文按顶层块经编辑器 schema 读入后由 `noteOutline` 生成配对键和自检键。源文和编辑器各自复用上次未变块的两个键。配对键相同的块逐字写回，尾随的链接定义和注释随前一块保留；顶层块的引用式链接由 `markdownToEditorBlocks` 解析，容器内部引用外部定义的块被编辑时整块重写，内容由出口自检保证。编辑过的块按级别 0 到 3 逐步放大重写：级别 0 只重写编辑块，其中列表、引用和表格在块内保留未改的列表项、引用内容和表格行；级别 1 整块重写编辑块；级别 2 连同前后相邻块整块重写并用空行隔开；级别 3 整篇重写。写入器先比较编辑器与源文的配对键，相同直接返回源文，否则依次把每级结果经 `finishMarkdown` 后重新读入，返回第一个自检键与编辑器一致的级别。两种键均以整篇重读为准。各块独立且拼接出的 HTML 与整篇解析结果相同时复用各块的键，其他情况整篇转换并通过编辑器 schema 求键。四级都不一致时按编辑块逐个单独重写后的自检键序列选择级别，并用 `console.warn` 记录出问题元素的标签名和级别（不含正文）。标签序列对应的重写区沿用源文块间空白，否则用空行；文件末尾空白始终沿用源文，`finishMarkdown` 统一还原整篇的美元符占位。 |
| `noteOutline.ts` | `outline(el)` 一次遍历生成两个键。配对键保留空白字符、行内格式边界和公式缩进。拆出列表项时，公式续行和源文同步去掉列表项缩进。两种键都忽略自动生成的标题 `id`/`data-toc-id`、编辑器补的空段落、转义美元符外壳和公式渲染子元素，按 `marked` 的规则编码 `href`（`%2B` 与 `+` 仍是不同地址）。自检键还允许正文连续空白折叠、行内格式边缘空白移位、段落/标题/单元格首尾空白与 `<br>` 清理、相邻公式间空白、代码块末尾一个换行和公式换行并为单空格，保留公式同一行内的连续空格。 |
| `literalDollars.ts` | 保存时只转义会被编辑器或阅读态识别成公式定界符的 `$`（`writeLiteralDollars` 同时对照 `noteMath` 与 remark-math 的识别结果），单独的 `$20,000` 保持原样。 |
| `textDiff.ts` | `diffWords(before, after)`：按词（中日文按字）的 LCS diff，返回合并后的 `equal`/`add`/`remove` 片段，供 `NoteEditDiffDialog` 显示段落改写建议。`diffNoteTextDetailed(before, after)` / `diffNoteText(before, after)`：先用 `diff-sequences` 做线性空间 Myers 行级 diff，仅对变更行块在词数不超过 2000 时做词级 diff，超过时整块按行显示；合计超过 20,000 行或行级编辑距离超过 5,000 时退化为整篇删除加新增并标记 `wholeNote`，供版本历史对比大笔记。 |
| `selectionUtils.ts` | `noteSelectionHtml` 还原图片和局部列表、表格、代码块的外层结构。`noteSelectionMarkdown` 在代码块内取选区原文，其余选区经 `selectionHtmlToMarkdownWithDescriptions` 生成 Markdown。`processSelectionWithImages` 生成 `QuotedContext`（`html`/`text`）。复制与引用共用 `getImageDescription`，按相对路径或当前笔记的 `ImageDescriptions.baseUrl` 匹配摘要并保留原图地址。 |

数学、图片、citation marker 的格式需与 Tiptap extensions 和 offline reader 保持一致。

### hooks/

| 文件 | 职责 |
| --- | --- |
| `useDatabaseWarmup.ts` | `useDatabaseWarmup(enabled)`：窗口 focus 且页面可见时调用 `apiService.warmDatabase()`，30 秒冷却，卸载时移除监听。 |
| `useFloatingPanel.ts` | `useFloatingPanel({ triggerRef, panelRef, isOpen, openUpward, align })`：把 portal 浮动面板固定在触发元素下方或上方，按 `align` 与它的左缘或右缘对齐（默认右缘），与触发元素间隔 4px、与视口边缘留 8px，放不下时翻转或平移回视口内，并在打开期间随滚动与尺寸变化更新。模型下拉、浮动条 More 菜单与账户菜单共用。 |
| `useMeasuredCollapse.ts` | `useMeasuredCollapse()`：用同一个 `ResizeObserver` 同时观察容器和隐藏的完整、图标与 overflow 试用行，任一尺寸变化时按容器内容宽度选择 `mode`（`full`、`icons`、`overflow`）；返回 `containerRef`、`fullMeasureRef`、`iconsMeasureRef`、`overflowMeasureRef`、`mode` 和 `overflowFits`（挂了 overflow 试用行的头部用它判断这一档是否仍放得下），`measuredCollapseMeasureClass` 单独导出供试用行使用；宽度为 0 时保持 `full`。笔记列表头、Chat/Vibe Study 头与论文阅读工具栏共用。 |
| `useReadingSource.ts` | `useReadingSource(taskId, read, refreshKey?)`：读取当前笔记或论文的一项来源（PDF 清单、视频清单、版面、图片说明），返回 `null`（读取中）、`{ data }` 或 `{ failure: { cause, retry } }`；切换后丢弃迟到的结果，重试期间保留上次结果。`sourceFailure(...)` 把多项失败合成一个原因和一次重试。 |
| `useOnboarding.ts` | `useOnboarding(disabled?)`：按需加载 driver.js 并启动首次引导。桌面步骤为欢迎、侧栏、新建笔记、笔记面板、Chat；移动端步骤为欢迎、笔记面板、侧栏、Chat。 |
| `useIsMobile.ts` | `useIsMobile(breakpoint = 1024)` 跟踪视口断点。 |
| `useNoteSuggestions.ts` | `useNoteSuggestions(taskId, version, refresh)`：同一账号与笔记的所有视图共用一个扫描。打开时以 `changed=false` 请求，最后一次自动保存版本变化 20 秒后以 `changed=true` 请求；首次响应前状态为 `unknown`，之后为 `idle`、`running` 或 `off`，错误放在 `failure`。`enable` 以 `changed=true` 加 `enable: true` 发送，`retry` 重发扫描，只有 `enable` 失败后才再次带上 `enable: true`，`refresh` 通知账号内所有笔记扫描。每 2 秒轮询任务，页面隐藏时暂停，最后一个视图卸载时停止，进度变化或任务结束时刷新。 |
| `useModelPicker.ts` | 从 `ModelCatalogContext` 生成 `ModelPicker`：按来源分组的 `groups`（来源名、默认 Endpoint 标记、自部署版计费 `api`/`login`、整组不可用原因与外部 Agent 可重试）、可搜索模型与逐模型阻断原因、当前选择不可用时的 `unavailableNotice`；默认读取失败或保存失败的原因、`retry` 与 `setDefault`（保存当前 `(source, model, thinking)`）。模型清单只来自服务端模型目录，外部 Agent 与同名模型各自成组。被 `UserModelSelector`、论文翻译菜单和 Vibe Study 输入区共用。 |
| `usePurposeModelSelection.ts` | 返回一个用途的 `{model, provider, thinking, select(model, provider, thinking?)}`：优先用 `select` 指定的临时选择，其次用服务端为该用途解析的默认模型与来源（`provider` 是来源字符串：Endpoint id 或 `agent:<provider_id>`，`thinking` 为空表示模型默认）。已保存的默认来源被删除或停用时用 `retainedInvalidatedDefault` 保留原组合，恢复后继续生效，也可手动改选。读取默认值期间或读取失败时，若没有临时选择，三项均为空。`select('', '')` 或 `resetKey` 变化（包括变为 `null` 或 `false`）清除临时选择，继续跟随用途默认。`useMissingDefaults()` 返回 `loading`、`failed` 或在已有默认和 Provider 外返回 `null`。 |
| `useHighlightUndo.ts` | 笔记与论文共用的高亮撤销：`track(change, quote, groupId)` 按操作顺序入栈，保存后显示带“撤销”按钮的单条提示，阅读时 Ctrl/Cmd+Z 从最近一次开始撤销；服务端保留了较新改动时说明原因，请求失败时保留该步供重试；焦点在输入框或可编辑区域时快捷键归正文编辑。 |
| `useReadingShortcuts.ts` | 阅读面注册表工具的裸字母快捷键：忽略修饰键、repeat、输入法与输入框/可编辑区域/dialog；仅当阅读态启用时声明并响应，再次按当前工具或按 `V` 回到普通选择状态（内部 `select`）。 |
| `useReadingSelection.ts` | 跟踪阅读区域内的原生文字选区（Markdown/HTML iframe/Vibe Study 限定 selector 的 body），返回视口坐标 `rect`、`text`、`range`、`surface`、`ownerDocument` 与关闭后还焦点的 `focusTarget`；按文档的 selectionchange/mouseup/keyup/scroll、窗口 resize 更新，`resetKey` 变化重新绑定，图片选区以 alt 文本参与。 |
| `useToolMode.ts` | 阅读工具模式状态：同一时间一个 `activeTool` 与 `setActiveTool`；`resetKey` 改变重置；传入偏好允许的顶部工具时，活动工具不在其中即回到普通选择状态（内部 `select`），面板临时能力变化不影响已激活工具；全局 Escape 在非输入框、非 `[contenteditable]`、无 dialog 且未被处理时回到 `select`。 |
| `useToolbarRoving.ts` | 工具条 roving tabindex：只有一个 `[data-toolbar-item]` 按钮在 Tab 顺序中，方向键/Home/End 在可见按钮间移动焦点，供 `PanelToolbar`、`ReadingSelectionToolbar`、`ReadingContextualGroup` 与 `ImagePreviewDialog` 共用。 |
| `useToolbarPreferences.ts` | 工具栏偏好的共享模块级 store，以当前用户为键：所有挂载实例订阅同一份快照，首次只发一次 `GET /settings/toolbar-preferences`；登录、登出、切号重置内存状态并清理待发队列，旧请求结果失效；带用户 id 的本地 v0 副本归当前用户时只上传一次（失败保留副本并进入保存失败可重试状态），旧无用户键直接删除；提供 `ready`、`saveState`（`idle`/`saving`/`failed`）与 `saveError`；编辑立即更新快照，PUT 串行并合并队列为最新一份，每一笔成功且账号仍有效的响应都写回本地缓存并同步全部实例（后续排队保存失败时其他标签页仍拿到已保存的那一笔，本页保留最新草稿与失败状态），失败保留界面改动并抛给调用方，`refresh()` 不覆盖未保存改动；监听当前用户键的 `storage` 事件同步其他标签页并作废在途 GET；GET 失败下次挂载或 `refresh()` 重试。 |
| `rowDragSensors.ts` | 所有可排序列表共用的整行起拖规则：鼠标移动 6px，触屏长按 400ms（容错 8px，长按前的滑动仍是原生滚动）；在输入框、按钮、开关和下拉上按下照常操作，带 `data-row-open` 或 `data-folder-open` 的主按钮可以起拖。 |
| `useSortableDrop.ts` | 纵向可排序列表的整行拖动与键盘排序规则（Endpoint 列表、工具栏设置、大纲编辑器、建议提问列表）：鼠标移动 6px 或触屏长按 400ms（容错 8px）起拖；输入框、按钮、开关和下拉保留各自操作，整行自身的主按钮用 `data-row-open` 标为可拖；`Alt+↑/↓` 移动一行并读出新位置；指针松手使用最后指针坐标，列表外松手返回空目标保留原序；供 `@dnd-kit` 的 `sensors`、`collisionDetection`、`onDragStart`、`onDragEnd`、`onPointerUpCapture`、`onKeyDown` 与无障碍说明共用。 |
| `useTrashUndo.ts` | `useTrashUndo(onRestored?)`：返回 `(kind, id, message, onRestoredOnce?)`，显示“已移到废纸篓”提示和 Undo 按钮。Undo 对多篇笔记经 `sendNoteBatch(ids, 'restore')` 分片恢复，其余类型逐个调用 `restoreTrashItem`，全部尝试完后执行一次 `onRestoredOnce` 或默认 `onRestored`；有实际恢复、部分恢复或结果不确定（`lib/outcomeIsUncertain`）时同步列表，确定被拒的单项失败保持原列表不动。失败提示经 `explainFailure` 显示恢复操作与原因（含下一步）。需要按被恢复项目处理的调用方在每次弹出提示时绑定自己的回调。笔记、论文、文件夹、课程、Chat 会话、知识点以及 AI 产物与来源材料的删除共用。同文件的 `restoreTrashItems(kind, ids)` 逐个恢复并返回成功数与首个错误，知识点关系对话框用它做对话框内撤销。 |

### contexts/

| 文件 | 职责 |
| --- | --- |
| `WorkspaceExitContext.tsx` | `WorkspaceExitProvider` 持有当前页面的离开处理器；`useWorkspaceNavigation()` 提供经保存拦截的 `navigate` 与 `leave`，`useRegisterWorkspaceExit(handler)` 由当前页面注册处理器。笔记工作台由 `HtmlNotes` 注册版本化保存，应用栏与页面内导航都经同一个 `leave`，保存成功后才离开。 |
| `AuthContext.tsx` | `AuthProvider`：`VITE_DEVELOPER_MODE=true` 或 `VITE_AUTH_MODE=local` 使用开发者/本地用户（本地模式用户名 `local_user`，role `admin`）。`useAuth()` 返回 `user`、`isLoading`、`isAdmin`、`needsSetup`、`submitDisplayName`、`updateDisplayName`、`logout`；`logout` 在开发者/本地模式为 `null`。本地模式（`VITE_AUTH_MODE=local`）启动时经 `me` 读回已保存的显示名，`updateDisplayName` 先调用 API 再更新界面；开发者模式只改内存。 |
| `ModelCatalogContext.tsx` | `ModelCatalogProvider` 在 `EndpointConfigProvider` 内为已登录用户请求 `GET /api/settings/model-catalog`，按用户名 key 重置；`sources` 是统一模型目录（Endpoint 与外部 Agent 来源及各自模型、用途阻断与思考强度选项），`status` 为 `loading`/`ready`/`failed`，`error` 保存最近一次失败，`refresh()` 重新读取。刷新失败时保留已就绪的目录并显示原因；同页保存模型设置或跨标签页变更经 `lib/modelConfigSync.ts` 触发刷新，窗口聚焦时最多每 10 秒刷新一次。`useModelCatalog()` 在 Provider 外抛出，`useOptionalModelCatalog()` 返回 `undefined`。 |
| `ModelDefaultsContext.tsx` | `ModelDefaultsProvider` 在 Endpoint 配置读取结束（`configStatus` 为 `ready` 或 `failed`）后为已登录用户请求 `GET /api/settings/model-defaults`，读取期间置 `defaults` 为 `null`，失败记录 `error`；上下文变化时经 `onModelConfigChange` 保留已有数据刷新，保存默认值后发布 `announceModelConfigChange()` 刷新本页目录与其他标签页。`useModelDefaults()` 返回 `defaults`、`loading`、`error`、`savingPurpose`、`refreshDefaults`、`saveDefault(purpose, source, model, thinking?)`（发送 `{endpoint_id: source, model, thinking}` 并用响应更新全部用途）、`saveProfileDefault(purpose, profileId)`（`profileId` 为 `null` 时回到自动选择）；`useOptionalModelDefaults()` 在 Provider 外返回 `undefined`。 |
| `EndpointConfigContext.tsx` | `useEndpointConfig()`：`endpointId`、`endpoints`、`activeEndpoint`、`configStatus`（服务器上的配置读到了吗：`loading` / `ready` / `failed`；配置接口返回即为 `ready`，首次加载中与读取失败时列表和 ID 均为空）、`modelsError`（配置读取失败原因）、`isLoading`（配置读取中）、`endpointStatus`（本会话每个 Endpoint 最近一次连接测试：`ok`/`error` 与延迟），以及 `setEndpoint`（激活 Endpoint 并发布配置变化）、`saveEndpoint`（保存或新建后更新列表并清除该 Endpoint 的测试结果）、`deleteEndpoint`（删除后重新加载列表，响应丢失时以成功回读的列表确认删除）、`testEndpoint(endpointId, model?)`、`setEndpointEnabled`、`reorderEndpoints`（先本地换序，请求失败时重新加载）、`loadEndpointModels`、`refreshEndpoints`。模型目录由 `ModelCatalogContext` 提供。删除或停用默认 Endpoint 时通过 `successor` 同时指定新默认并刷新列表。废纸篓恢复 Endpoint 后刷新同一列表。`lib/endpointState.ts` 提供 `isEndpointEnabled`、`EndpointTestStatus`、`endpointSignature` 与默认失效辅助函数；`invalidatedDefaultNotice` 优先用目录的 `modelBlock`/`explainBlock` 原因，目录未就绪或认为该选择可用时才回退到保存的错误码短语。`useOptionalEndpointConfig()` 在 Provider 外返回 `undefined`；持久化经 `apiService` 的 config API。 |
| `ProfilesContext.tsx` | `ProfilesProvider` 为设置页「模型」分组加载 `GET /api/settings/agent-providers` 与 `GET /api/settings/profiles`，任一失败显示错误并在 Endpoint 目录变化时重新加载；`useProfiles()` 返回按名称与 `profile_id` 排序的 `profiles`、`providers`、`loading`、`error`、`refresh`、`saveProfile(profileId, input)`（`profileId` 为 `null` 时新建，否则更新，保存后原地更新列表）、`deleteProfile(profileId)`、`updateProvider(providerId, update)`（保存单个 Agent Provider 设置）。 |
| `TokenContext.tsx` | `useToken()`：`balance`、`loading`、`error`、`refreshBalance`。自部署版从不计费，`balance` 恒为 `null` 且不请求接口。 |
| `CacheContext.tsx` | `useCache()`：笔记列表每次从服务端读取（内存持有），Markdown 与 `all_pages.json` 走 IndexedDB 缓存优先；`fetchNotesList`、`addNoteToCache`、`removeNoteFromCache`、`updateNoteInCache`、`fetchMarkdownContent`、`clearMarkdownCache`、`fetchAllPagesJson`。 |

Provider 外调用 `useAuth`/`useToken`/`useCache`/`useEndpointConfig`/`useProfiles`/`useModelCatalog`/`useModelDefaults` 会抛出错误；`useOptionalEndpointConfig`、`useOptionalModelCatalog` 与 `useOptionalModelDefaults` 在 Provider 外返回 `undefined`。

### lib/

| 文件 | 职责 |
| --- | --- |
| `accountSession.ts` | React 之外可订阅的当前用户名，`AuthProvider` 是唯一写入方；退出或切换账户时，Vibe Study runtime、知识点详情缓存与解释生成状态据此清空。 |
| `loginRedirect.ts` | 登录回跳地址的唯一拼接与校验处：`loginUrl(target, mode?)` 生成登录页地址，`parseLoginRedirect(value)` 只接受解析后与本站同源的地址，`DEFAULT_SIGNED_IN_PATH` 是缺省目标。 |
| `analytics.ts`、`posthog.ts`、`sentry.ts` | PostHog 事件（`identifyUser`、`trackEvent`、`trackChatMessageSent` 等）与 Sentry 初始化、用户上下文；`initPostHog` 在分享路由（含登录重定向目标）延后到离开分享路由后初始化，`before_send` 清理事件属性与 `$set` / `$set_once`，Sentry 的 `beforeSend` / `beforeSendTransaction` / `beforeBreadcrumb`、replay `beforeAddRecordingEvent` 与 `addEventProcessor` 清理事件、面包屑和回放中的 URL。 |
| `telemetryPrivacy.ts` | `redactShareTokensInUrl` 将 URL 中 `/shared/`（含 `%2F` / `%252F` 编码和大小写变体）后的 43 位 urlsafe 或 64 位 hex 令牌、`share_id=` 查询值替换为 `[token]`；`sanitizeTelemetryValue` 递归清理字符串、数组与普通对象，循环引用输出 `[Circular]`，供 PostHog、Sentry 和页面浏览事件共用。 |
| `shareEntry.test.ts` | 从根目录 `index.html` 执行分享入口检测脚本，覆盖大小写与编码重定向路径的遥测禁用及普通路由保留。 |
| `modelCatalog.ts` | 统一模型目录的查询与判定：`findSource`、`findModel`、`modelBlock`（返回 `source_unknown`、`source_missing`、来源停用、`model_unavailable` 或该用途的阻断原因）、`explainBlock`、`blockNotice`、`searchSources`（按来源 label/模型 id/模型 label 匹配多个词；不可用来源在每个词都匹配来源名时保留，让原因仍可搜索到）、`selectableSources`（隐藏停用来源）、`hasUsableModel` 与 `automaticChoice`（按目录顺序取第一个可用 Endpoint 中满足用途的模型，不自动选外部 Agent）。 |
| `modelConfigSync.ts` | 模型配置变更的同页与跨标签页通知：`announceModelConfigChange()` 通知当前页监听者并向 `BroadcastChannel` `skiplec-model-config` 发消息，`onModelConfigChange(listener)` 返回取消函数；Endpoint/Provider 设置与用途默认保存后调用，目录与默认值上下文据此刷新。 |
| `submissionId.ts` | `newSubmissionId()`：标识一次用户提交，服务端据此认出重试（知识点新建与卡片导入）；明文 HTTP 的自部署页面没有 `crypto.randomUUID` 时用时间戳加随机串。 |
| `outcomeIsUncertain.ts` | `outcomeIsUncertain(error)`：写请求无状态、408 或 5xx 时返回 true（可能已生效，调用方需重读）；4xx 拒绝表示未写入。废纸篓撤销与知识点关系共用。 |
| `pollTask.ts` | `pollTask`：经 `getTaskStatus` 跟随一个后台任务到结束（间隔 2 秒起按 1.2 倍增至 5 秒，连续 3 次 5xx/网络失败后抛出，4xx 立即抛出）；`completed` 返回任务状态，`failed`、`cancelled`、`timed_out` 抛 `TaskFailed`（只读 `status` 记录终态，`message` 取任务的 `error_message` 或调用方提供的兜底文案），信号中止抛 `AbortError`。速查表与关系查找共用。 |
| `errors.ts` | `captureError(err, context?)` 上报 Sentry，并经 `toMessage` 返回 `Error.message` 原文或通用错误消息。显示前用 `explainError(message, t)` 转换。 |
| `providerErrors.ts` | 对话、笔记生成和重新生成等界面用 `explainError(error, t, fallbackStep?)` 显示原因和下一步。原因自带的提示优先，其余情况可用 `fallbackStep` 指定提示键。错误通知传原始消息和可选提示键，由 `NotificationSystem` 在显示时统一转换。`explainFailure(action, error, t)` 在原因前加上操作名（`action` 为翻译键）。译文仅差句末标点或完全相同时只显示一次操作名，接上原因自带的提示或稍后重试的建议。翻译失败自带重试提示，详情用 `formatProviderError(message, t)` 只取原因。新增文案时，在 `public/locales/{en,zh}/translation.json` 补齐中英文。含变量或处理建议时，在 `errorRules` 加入 `rule(后端句式, 提示键?)`，变量写成 `{{model}}` 等占位符。未匹配的消息完整显示原文。 |
| `mineruBlockEvents.ts`、`mineruMath.ts`、`mineruTextMatcher.ts` | MinerU block hover/select 事件与 class、数学公式规范化、AI 笔记内容按文字匹配 block（论文正文的归属由来源行决定）。 |
| `mineruSourceBlocks.ts` | 论文正文的来源行对齐与块挂载：逐行扫描生成的 Markdown，每个页标记切换到该页的块序列，非空且非 `image`/`table` 的块只按整行与 `block.text` 逐字相等并保持先后顺序认领；对齐的行单独做公式预处理（有 `block.markdown` 用按 span 生成的公式形式，否则用本块 `mathSpans`），未对齐的行与自动论文名只做无块的公式预处理，没有块 ID；每个对齐块后加独立 HTML 注释和空行，避免相邻列表与引用合并；CRLF/CR 换行按 LF 输出，会吞掉后续块的未闭合围栏、行间公式或 `<pre>` 等开块写法转为字面文字；返回“输出行范围 → 块 ID”。`shiftMineruSourceLineRanges` 在图片、表格产物插入行后平移这些范围（保留注入内容）。rehype 插件在 `rehypeRaw` 前按 `position.start.line` 把根的子节点归入块：单个 `p`/`h1`/`h2`/`h3` 且不含 `raw` 节点时直接写 `dataMineruBlockId`，其余（多元素、列表、引用、公式块、含原始 HTML）包进 `div[data-mineru-block-run]`。 |
| `videoCitations.ts` | 视频引用模型与事件：`VideoReference`（`fileName`、`time`、`label`）、`parseVideoTime`/`formatVideoTime`（整数秒与 `MM:SS`/`H:MM:SS`）、`videoReferenceFromFrameSrc`/`isFrameImageSrc`/`frameImageSrc`（解析 `frames/frame_MM_SS.jpg` 的时间）、`videoReferenceFromCitationAttrs`（显式 `data-video-citation` 属性）、`dispatchVideoJump`/`parseVideoJumpEvent`（`window` 事件 `video-jump`）。 |
| `actions/types.ts`、`actions/registry.ts` | 阅读动作注册表：声明 `select`、`highlight`、`erase-highlight`、`translate-selection`、`full-text-translation`、`copy`、`ask-vibe`、`add-to-chat`、`save-knowledge`、`annotate`、`format` 与上下文/lightbox 动作的 id、名称、短名、图标、快捷键、`kind`、`surfaces`、按阅读器的 `placements`、`targets`、`isEnabled` 与 `run`，`translate-selection`、`full-text-translation`、`translate-table` 只放在论文页，含已保存翻译动作偏好的笔记按不适用动作跳过；`select` 保留为内部普通选择状态（快捷键与内部状态使用，`INTERNAL_ACTION_IDS` 让它不渲染在顶部工具条、更多工具菜单、设置页列表和预览中），与 `close-image` 为固定动作；顶部工具按钮没有外层分段底；`toolbarActionsFor` 按面板能力、偏好顺序与隐藏项筛选顶部/浮动动作，`contextualActionsFor`/`lightboxActionsFor` 按目标过滤上下文与图片预览动作，`DEFAULT_TOP_ACTIONS`/`DEFAULT_FLOATING_ACTIONS` 给出默认顺序。 |
| `settingsCollapse.ts` | 用 `skiplec.settings.collapsed:${encodeURIComponent(username)}` 作为 `localStorage` 键，按账户保存折叠的设置项 ID 数组。读取失败或记录损坏时默认展开，写入失败时保留当前页面的选择。 |
| `toolbarPreferences.ts`、`toolbarPreferencesVersion.ts` | 工具栏偏好文档（版本 1，`top`、`floating`、`hidden` 的 `ReadingActionId` 列表）、默认值、`migrateToolbarPreferences`（版本 0 同一形状文档升级到版本 1 并补齐新的顶部默认动作，未知、重复与不属于该面的项丢弃，内部固定顶部动作 `select` 缺失时插到最前并保持已有位置，界面不显示它；旧偏好含 `select` 时照常读取，保存出去的内容后端照常接受）、localStorage 使用用户级键 `skiplec.toolbar.preferences:<encoded userId>` 与服务端文档互转，旧无用户键 `skiplec.toolbar.preferences` 读取即删除；localStorage 不可用时保持内存默认值。在 `registry.ts` 声明的可配置动作会出现在设置页，已存过偏好的账号默认不勾选新增动作；要让它们也默认启用，提升 `TOOLBAR_PREFERENCES_VERSION` 并在 `migrateToolbarPreferences` 里补入该动作，保留用户已有的顺序与隐藏项。 |
| `toolbarEditor.ts` | 工具栏设置页的纯函数：由偏好生成顶部与浮动两列可编辑行（排除色板内部动作，固定动作锁定勾选，位置固定动作保留开关但标记为不可排序），`setToolbarRowChecked` 开关单个面的动作，`moveToolbarRow` 移动行，`serializeToolbarEditorState` 只写回已勾选行并保留色板、图片等非编辑区 `hidden` 项，`toolbarDocumentsEqual` 判断是否需要保存。 |
| `imageActions.ts`、`imageOrigins.ts` | 图片与文本动作的共用浏览器实现：`readImageBlob`（data:/blob:/同源与配置 API 源经 `authFetch`，外链图片 `credentials: 'omit'`）、`imageBlobToPng`、`copyImageSource`（PNG `ClipboardItem` 写入）、`downloadImageSource`（安全文件名并补 MIME 扩展名、对象 URL 下载并回收）、`imageActionErrorMessage`、`runImageSourceAction`（blob 失效时改用规范源地址重试）、`downloadTextFile`、`copyText`（通过 `navigator.clipboard.writeText` 写入纯文本）。`imageOrigins.ts` 提供 `isTrustedImageOrigin` 与 `isTrustedCrossOrigin`，供 `AuthImage`、`imageActions` 共用可信来源判断；图片预览与 Paper Reader 工具栏命令复用。 |
| `imagePreviewTrigger.ts` | 图片预览触发语义：`imagePreviewLabel`（带 defaultValue 兼容离线页）、`imagePreviewTriggerProps`（`role=button`、`tabIndex=0`、`aria-haspopup=dialog`、Enter/空格/点击打开）、`applyImagePreviewTrigger`（HTML 笔记 iframe 图片）、`removeImagePreviewTrigger`（失败图移除角色、键盘属性与打开回调，已挂的 keydown 监听在无回调时不拦截按键）与 `findPreviewImageInRoot`（重挂载后按 `data-auth-image-src`、`data-image-preview-source` 或 src 找回原图）；`hasImageFailed` 只把有地址且 `complete`、`naturalWidth=0` 的图判为失败，`showImageLoadFailure` 在图片后维护唯一的 `role=alert[data-image-load-failure]` 提示，`clearImageLoadFailure` 清除它；失败提示带 `user-select: none`，浏览器原生选区复制和引用会自动跳过提示文字、保留段落/列表/表格分隔；`imageReplacementAttributes` 让懒加载和跨域加载占位携带原图地址、alt、title、block id 与裁剪属性，`failedImageReplacementAttributes` 为失败占位追加失败标记。`cleanImageLoadFailures` 调用 `restoreReplacedImages` 将占位还原为 `<img>`、用 `data-auth-image-src` 恢复原图地址，再调用 `removeImageLoadFailures` 移除提示。复制、剪切与引用时清理选区副本，HTML 笔记导出时直接清理用于导出的独立文档。`textWithoutAlerts` 取笔记块自身的文字，跳过失败提示与 `data-note-overlay` 内容。 |
| `paperReaderTableCsv.ts` | `tableHtmlToCsv(html)`：用 `DOMParser` 读取表格行/单元格，合并空白并按 RFC 4180 转义逗号、引号与换行，供论文表格上下文动作导出 CSV。 |
| `paperReaderLensWorkspace.ts` | Lens 的 outline/artifact/board/highlight 构建、工作区规整与合并（`normalizePaperReaderLensWorkspace`、`mergePaperReaderLensWorkspaces`），以及读取/清除旧 localStorage 键的 `readLegacyPaperReaderLensWorkspace`（一次返回副本内容与绑定的上传时间，副本没有记录时记下传入的论文上传时间）/`clearLegacyPaperReaderLensWorkspace`。 |
| `paperReaderAnchor.ts` | 论文高亮与批注的位置：解析块 id + 块内原文或译文的 UTF-16 偏移 + 邻近文字。`paperBlockSourceText` 给出偏移所依据的块原文（与后端共用用例 `backend/tests/paper_reader/fixtures/annotation_source_text.json`），`createAnchorPoint`/`anchorPointMatches` 生成与核对端点，`isPaperAnchorLost` 判断位置失效，`isPaperAnchor` 校验形状。 |
| `paperReaderLensSync.ts` | `PaperReaderLensSession` 管理单篇论文工作区，加载前可编辑，防抖保存携带 `base_version` 和绑定的论文上传时间 `paper_created_at`。`editHighlights` 先按 `paperReaderLensWorkspace.ts` 中与服务端 `lens_schemas.py`、`lens_service.py` 一致的上限检查当前未保存的普通编辑和本次更新后的工作区，超限时抛出带 `kind`（`annotation` 为单条批注过大，`workspace` 为整份工作区超限）的 `PaperReaderLensLimitError`，本地工作区、步骤和计时器保持不变；通过后将每次高亮变更与普通编辑分步保存并返回独立的 `undo_group_id`。服务端以 422 或 413 拒绝带步骤的快照时清空步骤：本地最新内容与刚发送的不同就立即以不带凭据的普通保存发送最新内容，相同则停在 `error` 等待下一次编辑或重试；404、401、408、409、429、5xx 与网络失败保留每一步及其凭据。`undoHighlights` 等待保存完成后按凭据向服务端撤销，合并请求期间的新编辑。首次加载、409 和保存结果不明时按步骤与服务端合并，上传时间变化时清空旧步骤并切换到新论文。暂时失败后退避重试，状态为 `idle/saving/saved/error`。`migrateLegacyPaperReaderLensWorkspace` 为旧 localStorage 副本绑定上传时间，匹配时合并上传后清键，论文已替换时直接清键。 |
| `paperReaderLensStore.ts` | `paperReaderLensStore`：在页面之外按论文持有会话，有未保存编辑的会话在切走后保留到存好，`flush(taskId)` 返回该论文是否已全部存好；负责页面隐藏时保存、恢复联网时重试、未保存时的 `beforeunload` 提醒，换账户时清空。 |
| `paperReaderLensMerge.ts` | `mergeLensEdits(base, local, stored)`：工作区的三方合并，修改优先于删除，两边改过的文字都保留；`mergeLensText`、`sameLensValue`。 |
| `paperReaderAnnotationsExport.ts` | 把一篇或多篇论文的高亮、选区批注与块笔记生成 Markdown（`buildPaperAnnotationsMarkdown`）并下载。 |
| `paperReaderLibrary.ts` | Paper Reader 论文库的排序方式（`PAPER_SORT_MODES`、`DEFAULT_PAPER_SORT_MODE`）与手动顺序纯函数：`sortPapersInManualOrder`（按 sortOrder，缺省时最近优先）、`mergePaperOrder`（课程筛选下拖动只替换可见项在完整顺序里的位置）、`orderPaperDocuments`。 |
| `paperReaderFontSize.ts` | Paper Reader 阅读字号范围限制、步进与 localStorage 持久化（键 `paper-reader-font-size`，默认 `15px`，范围 `12px`–`24px`）。`savePaperReaderFontSize` 返回 `{ size, saved }`，`saved` 说明是否写入成功。 |
| `paperReaderTranslationVisibility.ts` | `translationVisibility(storageKey)`：显示/隐藏译文的选择；Paper Reader 用 localStorage 键 `paper-reader-translations-visible`，默认显示。 |
| `paperReaderTranslationSettings.ts`、`paperReaderTranslationRunner.ts`、`paperReaderTranslationRun.ts`、`paperReaderTranslationRunHost.ts`、`paperReaderTableTranslations.ts` | Paper Reader 翻译选项（表格与非翻译文本阈值，localStorage 键 `paper-reader-translation-settings`，并经 `/api/paper_reader/settings/translation-options` 持久化）、唯一的翻译调度器（`start` 全文、`translateBlocks` 点名的块、`retranslateBlock` 重译；快照的 `busyBlockIds` 驱动段落转圈、`blockFailures` 按块存 `TranslationFailure`、`error` 存 `TranslationFailure`（全文结束时汇总失败块数），渲染时经 `translationFailure.ts` 的 `localizeTranslationFailure` 转为当前界面语言；优先任务并发 3、后台任务并发 1、活动文本预算 2000 字符；`clearTranslations(documentId)` 清空某文档的队列与译文状态；页面离开事件后的无 HTTP 响应失败等待 3 秒再判定）、自部署版全文翻译运行记录（localStorage 键 `paper-reader-translation-run:<documentId>`，含来源、模型与失败段落；Web Lock 保证同一论文只由一个页面派发，任一页面停止时所有页面都停；其他页面点名翻译失败的段落也写进来，派发页面跳过）、各页面点名翻译队列的登记（localStorage 键 `paper-reader-translation-queue:<pageId>:<documentId>`，页面离开时删除；`stopAllPaperReaderTranslation` 结束运行并删除全部登记，页面发现自己的登记消失即停止）、在页面之外持有运行的主机（`holdPaperReaderTranslationRun` 订阅运行记录与 runner、同步失败列表、释放锁并在运行结束时删除记录，组件卸载只取消界面订阅与尚未开始的准备或等锁动作）、表格单元格翻译块。 |
| `translationFailure.ts`、`translationFailure.test.ts` | 论文翻译使用。`translationFailure(error, retry?)` 按拒绝回复、Endpoint、网络、余额及服务端错误等分类，存为 `TranslationFailure`（`key`、可选 `values` 和 `retry`）。`localizeTranslationFailure(failure, t)` 用 `formatProviderError` 转换后端详情，再按当前界面语言组合分类文案和重试提示。校验列表只保留长度上限或通用提示。`isRejectedReply` 识别空回复和 502 `translation_rejected`，`failsEveryBlock` 判断失败是否影响整批。 |
| `paperReaderExport.ts` | 生成 Markdown、HTML、PDF 导出文件（`createPaperReaderExportFiles`）、ZIP（`createPaperReaderExportArchive`）与下载。 |
| `fileDrop.ts` | 系统文件拖放：`isFileDrag`（只认带 `Files` 的拖动）、`useFileDropZone`（投放区状态与回调）、`refuseStrayFileDrop`（页面级拒收投放区之外的文件）。 |
| `noteFiles.ts`、`noteFilePreview.ts` | 新建笔记的文件模型（`createNoteFile`、`getActiveGenerationFiles` 等）与预览。 |
| `documentSections.ts` | `documentSections(markdown)`：取笔记或论文的章节标题纯文本（至少两个 H2 时取 H2，单个 H2 下有 H3 时取 H3，独立 H1 标题下仅有一个 H2 时保留该节，全 H1 时跳过首个标题），去掉明确的章节编号，保留“I 型错误”等术语，跳过摘要、参考文献等与含公式的标题，供 Chat 推荐问题和 Vibe Study 章节预告使用。 |
| `chapterHeadings.ts` | 阅读测量、草稿匹配、目录状态点和章末卡片按同一顺序给有效二级标题编号。有效标题含文字或行内内容，且位于引用、列表、表格、脚注和笔记浮层之外。 |
| `chapterProgress.ts` | 章节阅读状态的共享规则与文案：`MAX_CHAPTERS`（60）、`READ_DONE_AT`（0.9）、`chapterReadStatus`（未读 / 阅读中 / 已读）、`ChapterReadSource`、`ChapterProgress`（`HeadingRail` 与列表悬停卡片订阅的阅读进度来源），以及 `chapterReadLabel`、`completedReadChapters`、`readChaptersLabel`、`quizCountLabel`、`scoreLabel`、`quizComplete` 等共用格式化函数；与服务端 `learning/chapters.py`、`completion.py` 的同名常量一致。 |
| `pdfWorker.ts`、`pdfjsCompat.ts` | pdf.js worker URL，以及 `getDocument` 加载封装并原样导出 pdf.js 模块：加载途中销毁文档时直接取消网络请求并结束它的 worker，加载完成后由 PDF.js 销毁。两条路径都处理整份和 Range 请求取消时的异步错误，读取错误仍由加载任务报告。`vite.config.ts` 把 `pdfjs-dist` 别名到 `pdfjsCompat.ts`。 |
| `mermaid.ts` | `renderMermaidSvg(source, dark)` 首次使用时懒加载 mermaid，以 `securityLevel: 'strict'` 串行渲染并经 DOMPurify 清理 SVG；`isMermaidLanguage`。 |
| `tokenUsage.ts` | 余额预警阈值 `LOW_TOKEN_BALANCE`（100）与 `isLowTokenBalance`、账本类型到 i18n 键的 `TRANSACTION_TYPE_KEYS`/`transactionTypeLabel`、功能筛选的固定清单 `TRANSACTION_TYPES`、用量分组维度 `USAGE_DIMENSIONS` 与桶名称 `usageBucketLabel`、无模型桶的 `UNATTRIBUTED_MODEL`、`formatTokenAmount`（非零且小于 0.01 显示 `<0.01`）、`formatDayBucket`；`/tokens` 与 `AppBar` 共用。 |
| `richHtmlPolicy.ts` | 富 HTML 的唯一允许清单（MathML 标签/属性、文档标签、禁用标签）：`sanitizeRichHtml`（DOMPurify）与 `MarkdownRenderer` 的 rehype-sanitize schema 都由它派生。 |
| `headingAnchor.ts` | `findHeadingForAnchor`/`scrollToHeadingAnchor`：把笔记内 `#slug` 链接（目录、章节交叉引用）按 id 或归一化标题文本（只留字母数字，`-N` 选第 N 个重名标题）定位并滚动到标题。 |
| `noteOverlay.ts` | 画在笔记正文里、不属于笔记的内容（`data-note-overlay`）：章末容器的元素名与属性，章节键，以及跳过这些内容的查询与选区复制。 |
| `rehypeChapterEnds.ts` | 阅读态在净化之后给每章末尾放 `note-chapter-end` 容器，位置与 `TiptapEditor` 的 `ChapterEnds` 一致。 |
| `contentLanguage.ts` | 用户内容的语言判断：`contentLanguage(text)` 返回 `zh-CN`、`zh-TW`、`ja`、`ko` 或 `en`（无正文时返回 `undefined`），供内容区的 `lang` 与朗读语音使用；`prose` 去除标记、公式、代码、URL 与 TeX，`count` 统计正则命中数。 |
| `htmlNoteFonts.ts` | HTML 内容的字体适配，只改显示中的文档：`watchHtmlNoteFonts(iframe)` 为同源笔记文档注入打包字体、按内容语言标注 `lang` 并扩展其 `font-family` 列表；`withBundledInlineFonts(html)` 扩展 HTML 片段的内联字体列表。 |
| `utils.ts` | `cn()` class 合并。 |

### offline/

`vite.offline.ts` 把离线阅读器的 IIFE 脚本、样式与 pdf.js 资源内联到单个 HTML 模板。主应用在 `buildStart` 预构建模板，指定了 `rollupOptions.input` 的构建按需生成。虚拟模块 `virtual:offline-note-template` 导出模板 URL，`HtmlNotes/useNoteDownload.ts` 下载模板，单篇导出或 `batchExport.ts` 批量导出时将数据填入 `__SKIPLEC_OFFLINE_DATA__`，生成可通过 `file://` 打开的笔记。构建时 `services/api` 与 `lib/errors` 被别名到 `localServices.ts`，`pdfjs-dist` 别名到 `pdfjs.ts`。

| 文件 | 职责 |
| --- | --- |
| `entry.tsx` | 读取 `#offline-note-data`：`kind: 'index'` 调用 `renderOfflineIndex`，否则渲染 `OfflineReader`（笔记 + PDF 双栏、笔记/课件/全局搜索范围、`Ctrl/Cmd+K` 聚焦、引用页偏移跳转、Skiplec 品牌文字）；引用哈希经 `resolveCitationPdfEntry` 解析清单条目的 `hash` 与 `aliases`，旧哈希引用可跳转并预览当前 PDF。 |
| `index.ts` | `renderOfflineIndex`：批量导出的搜索首页（直接 DOM 渲染）；`extractPdfPageTexts`。 |
| `pdfStorage.ts` | 拖入 PDF 的保存：优先申请导出目录的读写权限并按 bundle 核对后写入磁盘（句柄存 IndexedDB `skiplec-offline-pdfs`），被拒绝时按标签页会话保存；`validateOfflinePdf` 校验页数。 |
| `help.ts`、`searchText.ts` | 使用说明文本（同时生成导出包的 `readme.md`）与搜索文本归一化。 |
| `types.ts`、`localServices.ts`、`pdfjs.ts`、`pdfWorker.ts`、`modules.d.ts`、`reader.css` | 数据类型（`OfflineNoteData`、`OfflineIndexData`，`OfflinePdf` 含可选 `aliases`）、构建别名替身、内嵌 CMap/字体的 pdf.js 封装、worker、样式。 |

## 接入

### 新增路由功能

1. 在 `pages/<Feature>/` 创建页面并从 `index.ts` 导出，在 `platform/routes.tsx` 以 `lazy(() => import(...))` 添加 `Core` 路由贡献（路径、guard、layout、render），或通过 `registerRoute(ctx, route)` 由插件贡献；按归属选择 `RequireAuth`（`auth`）、`RequireAdmin`（`admin`）或 `public`。
2. 后端调用在 `services/api/` 对应域模块增加类型化方法并在 `index.ts` 注册，见 [services](services/README.zh-CN.md)。
3. 可复用组件放 `components/`，hook 放 `hooks/`，跨页面状态放 `contexts/`。

### 编辑器扩展

新增 Tiptap extension 的规则见 [components](components/README.zh-CN.md#扩展组件)。

### 公共 seam

`App`、`bootClient`、`slotHarness` 渲染辅助、槽位目录 hooks、`useAuth`、`useEndpointConfig`、`useModelCatalog`、`useProfiles`、`useModelDefaults`、`useToken`、`useCache`、`apiService`、页面 `index.ts` 导出、`TiptapEditor`、`ChatInterface`、offline 入口。浏览器错误以 `ApiError`、功能错误面板或 Sentry fallback 呈现。

## 验证

在仓库根目录运行（`package.json` 位于根目录）：

```bash
pnpm run typecheck
pnpm run lint
pnpm exec vitest --run frontend/App.test.tsx frontend/contexts frontend/hooks frontend/lib frontend/utils frontend/offline
./scripts/ci.sh frontend   # eslint + typecheck + vitest + chat-model/pdf/offline-note smoke
```

offline 构建经 `vite.offline.ts`，共享阅读器行为需在 `file://` 导出中保持可用（`pnpm run test:offline-note-smoke`）。新建笔记、课后丰富和需要笔记模型的分步重新生成在模型确定后才可提交。生成卡片保留已保存的模型与来源，已删除或停用的来源需要手动改选后重试。`services/api/client.ts` 的 `ApiError.modelRejection` 记录派发被拒的原因。来源缺失或停用时提示显示来源名称，`model` 可为 `null`；模型从来源目录移除时提示同时显示模型与来源名称。卡片和分步页显示本地化原因并支持改选。`frontend/services/api/client.test.ts` 覆盖三种响应，`frontend/components/UserModelSelector.test.tsx` 覆盖目录分组、阻断原因与默认显示，`frontend/components/ThinkingSelector.test.tsx` 覆盖思考强度选项与无选项状态。
