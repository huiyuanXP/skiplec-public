# 浏览器 smoke

[English](README.md) · 简体中文

`e2e/` 保存 Playwright 浏览器冒烟测试。从仓库根目录运行，Playwright 使用已安装的 Chrome 或配套的 Chromium。

## 网络隔离

Chromium 在所在主机的任何网卡增减地址时，会用 `net::ERR_NETWORK_CHANGED` 取消进行中的请求；本机每次创建或删除 Docker 网络、容器都会触发。自带 Vite 或静态服务的 smoke 第一行导入 `isolated-network.mjs`：在装有 Docker 的 Linux 上，它把同一条命令放进只有回环网卡的容器里重新运行，并返回其退出码。用法、参数和输出路径与直接运行相同：主目录、临时目录和 checkout 按原路径挂载，字体与本机一致。本机缺少与 `Dockerfile.browser` 哈希对应的镜像标签时，脚本会构建 Chromium 测试镜像（Node 与 Chromium 系统库，约 1 分钟）。

- `SMOKE_NETWORK=host`：直接在本机运行，例如需要可见的浏览器窗口时。PDF 冒烟用 `PDF_SMOKE_BASE_URL` 指向既有服务时默认如此，浏览器按本机地址访问它；设置该变量时其他冒烟照常隔离。
- `SMOKE_NETWORK=container:<名称>`：共用某个容器的网络，用来检查它提供的页面；`scripts/smoke-frontend-image.sh` 这样检查最终镜像。
- GitHub Actions、macOS 和没有 Docker 的机器直接运行。`folder-reorder-smoke.mjs` 和 `smoke-test.mjs` 连接正在运行的应用，也直接运行。

## 工作台冒烟测试

工作台日常回归直接运行 `pnpm run test:workbench-smoke`。首次准备 Chromium 和录屏工具时运行 `pnpm exec playwright install --only-shell chromium`。

| 单独运行 | 主要操作 | 回归判据 |
| --- | --- | --- |
| `pnpm run test:workbench-smoke knowledge` | 划词添加并记录来源，悬停、点击、390px 触屏与 Alt+K 打开弹层，查看两行定义、错题和 Vibe Study 分支，详细解释、编辑定义、掌握度与撤销、跳转知识点 | 悬停保留焦点，Esc 后能从原处输入，保存完成后才跳转。连点解释、生成中重开、刷新后查看共发一次 POST。掌握度 100% 且复习到期时仅对照词高亮，`/knowledge?point=<id>` 详情显示到期提醒。解释和详情页重置遇到 503 时显示原因，重试成功。重置后两词均高亮，卡片菜单只给出“标记为已掌握”这一项掌握度操作。标记后仅对照词高亮，撤销后两词均高亮。 |
| `pnpm run test:workbench-smoke chat` | 改写与词级差异、插入和折叠、双标签页写回 | 拒绝改写时正文与版本保持原值。原段变动会阻止过期建议。旧页遇到 409 后重载、重试并刷新，新插入的内容和另一页的修改同时保留。 |
| `pnpm run test:workbench-smoke chat-scope` | 选择两篇笔记与一门课程、移除标签、编辑会话指令、附加图片、发送并刷新 | 键盘选择与移除后显示三个标签。`POST /api/chat/attachments` 上传图片，`POST /api/conversations/{id}/turns` 的 `resource_scope`、`custom_instruction` 与会话 `create` 一致，`user_message` 带问题和附件元数据。刷新后保留标签、附件和四项来源。 |
| `pnpm run test:workbench-smoke chat-document` | 在当前文档上传长文本附件并发送 | 核对上传全文和回合的 `document_scope`（`kind: "html_note"`、`task_id`、`file_name`）、问题与附件。`read_current_document` 从运行中更新为完成，随后显示 `get_page_text`。刷新后保留两个步骤、附件、来源截断标记与整体提示。 |
| `pnpm run test:workbench-smoke chat-resume` | 生成中刷新、切换笔记、双标签页同步、断网恢复、停止和失联重试 | 刷新与切回时显示已生成文字，两个标签页同步问题、部分回答和完整回答。离线请求失败后按 `after` 续读。停止与失联都显示原因、部分回答和 Retry，重试只替换对应回答。每个 `turn_id` 只启动一次。 |
| `pnpm run test:workbench-smoke chat-default-model` | 挂起模型目录和默认模型请求、模拟默认模型读取失败并重试、从旧会话新建 Chat、两轮之间修改用户指令 | 模型目录挂起时按 Enter 不发送并提示默认模型仍在加载，目录到达后发送已保存的模型及其 Endpoint。默认模型加载中或读取失败时保留输入并提示原因，加载完成或点击 Retry 后可发送。旧会话沿用原模型与来源，New Chat 恢复默认模型，两轮请求均省略 `custom_instruction`。 |
| `pnpm run test:workbench-smoke model-picker` | 模型选择器：两个 Endpoint 提供同名模型，搜索后键盘选第二个来源并发送；另一标签页在 Endpoint 设置移除该来源的模型 | 搜索后两个来源各列一个模型，按 ArrowDown、Enter 选中第二个来源，发送请求的 `model` 与 `provider` 分别是对应模型和第二个 Endpoint；另一标签页保存后，第一个标签页的选择器把所选模型标为 `Model unavailable`，说明中带来源与模型，并只保留另一个来源的同名模型。 |
| `pnpm run test:workbench-smoke chat-early-input` | 笔记列表与论文列表返回前就在 Chat 输入并加附件、刷新、从设置页返回、列表返回 500 后重试 | 列表返回前按 Enter 不发送，提示笔记或论文仍在加载，文字、附件和光标位置保留；列表到达后正文打开、输入框保持焦点，发送归到打开的笔记。刷新后恢复原会话并接着发送；从设置页返回后的输入归到打开的笔记；列表 500 时 Chat 显示 alert 与 Retry，重试后恢复并发送。论文发送的 `create.note_id` 是 `paper/<taskId>`。 |
| `pnpm run test:workbench-smoke add-to-chat` | 右侧停在 Vibe Study 时拖选正文并从选区工具栏“Add to Chat”，切换到 Vibe 再切回 Chat，Chat 在左栏、与 Vibe Study 上下分栏时各添加一次，仅鼠标拖选不点按钮，390×844 窄屏重新打开页面后添加 | 添加后 Chat 可见（窄屏为 Chat 抽屉），“Context added” 显示所选文字，焦点在 `#chat-input`，直接键入落在输入框；切换后 Vibe Study 的标签与内容、Chat 的引用与草稿保持；左栏与分栏布局不变；仅拖选出现确认弹窗且已附引用不变。 |
| `pnpm run test:workbench-smoke database-resume` | 数据库恢复期间的保存、Chat、分享页与取消生成：接口先返回 503 `Database is resuming` 与 `Retry-After` | 编辑器键盘输入后连续两次 503，`PUT` 共 3 次且三次请求体相同，`note.writes` 1 条且状态 200，正文含新文字，期间无保存失败提示，最终显示已保存；等待恢复期间继续输入并立即刷新，最新正文以同一版本号写入，刷新后仍在；保存先收到 503、重试请求被接口扣住时继续输入并刷新，旧请求与关页请求依次写入（`note.writes` 两次 200），关页请求带在途请求的版本和正文 sha256，重新加载后显示最新文字；Chat 按 `Retry-After` 等待，两次重试与首次提交的路径和请求体一致，只启动一个回合，固定回复只出现一次且无 `Proxy error`；分享页等待期间保持 `/shared/share-smoke`，随后显示正文且请求共 3 次；Chat 提交遇到 503 时点击 `Stop generating`，停止核对请求返回 404，界面显示 `Stopped` 且发送按钮恢复，等过 `Retry-After` 后提交保持 1 次、没有启动回合；点击 `Retry` 后共 3 次提交（第 2 次仍 503）、三次路径与请求体一致，回合只启动一次并显示第二个答案，问题在界面上只多出一条。 |
| `pnpm run test:workbench-smoke outline` | 上传十页 PDF、刷新恢复待审任务、拆分合并和删除、拖动、键盘排序与取消；模型回退切分提示、改标题、重试失败保留标题、重试成功提示消失；关闭审阅后笔记页提示与中文 Endpoint 停用提示 | 上传字节完整。松手前在目标行命中标题输入框，行号、标题和页数随整行移动，相邻行让位；Alt+↑/↓ 移动并播报位置。快速松手后检查顺序、`slide_keys` 和 `skipped_keys`。422 后保留编辑，修订后双击只成功提交一次，刷新后标题与正文顺序一致。提示说明按页数与原因，重试失败后标题仍在、重试成功后新大纲替换且提示消失；笔记页与中文报错显示对应文案，截图记录各状态。 |
| `pnpm run test:workbench-smoke passage` | Vibe Study“回到原文”段落高亮：真实键鼠验证正文点击与正文输入各自清除高亮，Vibe Study 输入保留高亮 | “回到原文”后 `note-search-*` 高亮覆盖锚点原文；点击正文（锚点之外）或向正文键入后高亮消失（仅剩学习分支下划线）；在“Ask about this note”输入框键入后高亮保留。 |
| `pnpm run test:workbench-smoke highlight` | 笔记高亮：阅读态鼠标选词与调色板、刷新保持、弹层改色；编辑态键盘选词与调色板、在已有高亮前插入文字后重新对准并通过批量 anchors 写回新起点与上下文；编辑态含行内 KaTeX 的段落从普通文本跨入 bold 做键盘选区并高亮；重叠新色替换旧色；编辑态选区橡皮擦部分选中高亮词擦除；阅读态选区橡皮擦与弹层擦除；跨段落选区引文含渲染换行，内部再标另一色拆分后不双重绘制；刷新确认持久化 | 阅读态选中 `alpha` 用绿色高亮并刷新保持，弹层改为紫色；编辑态选中 `beta` 用黄色高亮，在段首键入 `Prefix ` 后黄色范围仍精确覆盖 `beta` 并经 `PATCH .../highlights/anchors` 写回新 `start`、`prefix` 与 `suffix`；选中 `beta` 的一部分并按橡皮擦删除黄色高亮，紫色高亮保留；阅读态选中 `alpha` 按橡皮擦删除紫色高亮；再次创建蓝色高亮后选中 `alpha` 用绿色覆盖，断言 POST 响应 `replaced_ids` 含旧蓝色、仅绿色绘制并持久化（截图 `highlight-overlap-replaced`）；随后从弹层删除绿色（截图 `highlight-reading-popover-deleted`）；跨两段选中并用黄色高亮，再在内部用蓝色覆盖，断言引文长度含渲染换行、旧黄色拆成左右两段且与蓝色绘制范围不相交，刷新后仍一致（截图 `highlight-cross-paragraph-split`、`highlight-cross-paragraph-split-refreshed`）；编辑态在含行内 KaTeX 的段落用真实鼠标定位、键盘 Shift+ArrowRight 从普通文本跨入 bold 并高亮，断言服务器 quote 等于规范化后的 `window.getSelection().toString()`（截图 `highlight-editing-cross-bold`）；高亮与擦除不改写笔记 Markdown。 |
| `pnpm run test:workbench-smoke highlight --record` | 阅读态和编辑态撤销笔记高亮，截图名以 `highlight-undo-` 开头。 | 阅读态点击提示条 Undo 撤销新增，关闭改色弹层后按 Ctrl/Cmd+Z 恢复原色，覆盖后按同一快捷键恢复原高亮。两种模式下，橡皮擦一次拖过两处只发送一次 `POST /highlights/delete`，`ids` 包含两条记录，一次撤销同时恢复两处，阅读态刷新后仍一致。编辑器聚焦时 Ctrl/Cmd+Z 只撤销输入的词，提示条 Undo 只撤销高亮。另一标签页在原处重画成蓝色，或在弹层把绿色改为蓝色再改回绿色，原页按 Ctrl/Cmd+Z 都会显示 `Newer highlight changes kept`，保留最后选定的颜色，刷新后仍一致。撤销请求返回 503 时保留高亮，点击 Retry 后用同一凭据恢复。 |
| `pnpm run test:workbench-smoke split` | Shift+点击拆分右侧槽、拖动与键盘调整分栏比例、刷新恢复、把 Chat 拖到 Notes 下半部后刷新 | 拆分后 Vibe Study 与 Chat 同屏，分隔条的 `aria-valuenow` 从 50 变为拖动值并在刷新后保持。方向键改变比例并回到原值，Home、End 落到两端，Enter 回到 50。Chat 落在 Notes 下方，左槽出现分隔条，右槽只剩 Vibe Study；再次刷新后 Chat 仍在 Notes 下方。 |
| `pnpm run test:workbench-smoke plugins` | 可选 Vibe Study 插件默认在右侧、旧布局与 `panel=vibe` 链接打开、停用插件与核心面板 | Vibe Study 默认显示且旧布局/链接照常打开；localStorage `skiplec.plugins.disabled` 含 `vibe-study` 时右侧显示 Chat、Vibe Study 图标消失、Notes/MindMap/Chat 核心面板照常工作；清除停用后 Vibe Study 恢复。 |
| `pnpm run test:workbench-smoke vibe-run` | Vibe Study 在非第一篇笔记上讲解，生成中切到论文页再从应用栏回来、点开另一篇笔记正文里的分支再切回（含后退、前进与重新进入页面）、离开期间完成；回合与事件流由测试里的假服务端提供 | 应用栏返回打开离开前的笔记，仍显示步骤、草稿与 Stop，服务端仍只有这一次讲解回合；另一篇笔记的分支只在那篇笔记里打开，切回后 URL 不带 `node`；离开期间完成后回来直接显示讲解与图，服务端保存的讲解摘要与图标题和回复一致；复述输入框往返后保留草稿与焦点状态。 |
| `pnpm run test:workbench-smoke vibe-pending` | Vibe Study 等待中的请求与快速往返：读知识点树期间切换模型；笔记树返回 503 时提问，再离开并返回；读笔记树期间点讲解图后离开；论文页脚本加载完成前返回笔记，再点一次“笔记”；讲解生成中删除笔记 | 深学使用点击时的模型；读取失败时显示问题与 `Reload to send this question.`，返回后自动发送；提问与点图各只发出一次回合，回答各保存一张卡片；往返后面板可见且 URL 含 `panel=vibe`；删除笔记时该笔记的活动回合被停止。 |
| `pnpm run test:workbench-smoke vibe-return` | Vibe Study 面板往返与刷新恢复、收起右栏后的往返与刷新、离开笔记打开论文页、两个标签页同时为同一空知识点建首卡 | 从论文页返回三次与整页刷新后右栏 Vibe Study 可见且地址含 `panel=vibe`；论文页脚本挂起时返回并放行后同样成立；收起右栏后往返与刷新保持收起且地址没有 `panel`。点“论文”后论文页脚本加载期间地址一直是 `/paper-reader`，放行后论文页显示。两标签页深学同一空知识点时共用一个回合，服务端只保存一个根节点和一份回答，两页在回复前后都显示同一张卡片，刷新重开仍如此。 |
| `pnpm run test:workbench-smoke vibe-resume` | Vibe Study 服务端回合在途中刷新、关页期间完成、第二标签页接上并停止、失败后刷新重试、分支与追问生成中刷新、复述检查中刷新、复述保存失败刷新后再次提交 | 讲解中刷新仍显示草稿、步骤与 Stop，且只创建一个回合；关页期间回合继续完成，重新打开显示讲解与图；第二标签页显示同一草稿，点 Stop 后两页都回到起始状态且只停止一次；失败原因刷新后仍在，再次提交创建新回合并保存讲解；分支与追问各创建回合，刷新后卡片接上草稿，完成后学习树保存回答；复述检查中刷新仍显示原文字并锁定输入与 `Checking...`，完成后显示判定与反馈；保存失败刷新后显示 `Save failed`，再次提交复用同一回合保存结果并记录回答。 |
| `pnpm run test:workbench-smoke library` | 笔记库整行拖动排序、切换手动排序与撤销、拖进文件夹、右键与“…”菜单一致、菜单斜移到子文件夹、Ctrl/Shift 多选、触屏长按拖动、保存失败回退；用 Chromium 触屏仿真验证长按 | 手动拖动保存新 `task_ids`；按名称排序拖动切到手动并显示 `Switched to manual order` 与 Undo，Undo 恢复名称排序；右键与“…”菜单条目相同；指针斜向进入 `Move to folder` 子菜单时保持展开并可选择；Ctrl 选中 1 条、Shift 扩展到 3 条，Esc 退出多选；拖动 Gamma 到 Reading 发出移动请求并显示在文件夹内；400ms 长按后的拖动更新顺序并显示拖影；保存返回 500 时顺序回退、排序方式不变、侧栏显示原因，下一次拖动成功保存。 |
| `pnpm run test:workbench-smoke panels` | 笔记与论文工作台面板：拖图标换边、拖标题到另一面板下半叠放、拖动分界线与双击复位、把分界拖到过窄收起后展开、重置与通知 Undo、刷新恢复、论文布局与笔记布局分开保存 | Chat 图标从左换到右栏并显示；把 Chat 标题拖到 Vibe Study 下半部后右栏上下分屏，分隔条 50%，拖动后占比增大，双击回到 50%；右栏拖窄后收起，展开恢复两个面板与 50%；重置回默认且通知 Undo 恢复分屏；刷新后仍为分屏；论文页的 Files 移到右栏写入 `skiplec.paper-reader.layout`，不改 `skiplec.workbench.layout`，返回笔记页仍是保存的分屏。 |
| `pnpm run test:workbench-smoke reading-status` | 笔记目录展开显示章节进度与小测状态，点小测在章末展开并收起；悬停笔记行显示学习卡片；阅读进度条悬停变粗且不挡点击；统一搜索“本篇”命中后打开查找条并跳到下一处；论文页同样查找 | 目录摘要显示 `Read 1/3 chapters`、`Quizzes 1/3`，三章小测状态分别为 `Score 2/3`、`Done 1/3`、`Not done` 与章节读数；点击小测关闭目录并展开题目，收起后无残留；悬停卡片显示进度环、得分与上次阅读；进度条静止 2px、悬停增粗且 `pointer-events:none`，工具栏按钮仍可点击；统一搜索列出本篇命中，查找条从 `1 of n` 到 `2 of n`；论文页同样从搜索打开 `Find in paper` 并前进。 |
| `pnpm run test:workbench-smoke course-notes` | 打开课程时显示本课笔记：在 `/courses` 按课程名链接定位课程行并点 `Open notes`、在侧栏切换课程、Empty 空状态与新建笔记对话框、应用栏往返与整页刷新、后退前进、直接打开带 `panel=map` 的他课笔记、上次笔记被删除或移走后回落到第一篇、生成中的卡片与两个标签页的课程隔离、零笔记时卡片切课与笔记列表失败恢复；录制空状态暗色与 390px 窄屏截图 | 无记录打开 Math 时正文标题、侧栏课程按钮和地址 `note=` 对应侧栏 DOM 第一行笔记；切到 Physics 打开其第一篇，切回 Math 回到刚才那篇；从论文页返回、整页刷新和从 `/courses` 打开 Physics 都回到各自上次看的笔记；Empty 显示空状态与 `Upload materials` 且地址没有 `note=`，刷新后仍为空，新建笔记对话框可关闭，后退回到切换前的笔记与课程；Math 与 Physics 间切换后连续后退、前进依次回到原来的笔记与课程；带 `note=` 与 `panel=map` 打开 Physics 笔记时侧栏切到 Physics 且地图面板可见，刷新后不变；上次笔记被删除或移到 Physics 后进入 Math 打开侧栏第一篇；生成卡片打开后切 Physics 显示其笔记而侧栏仍列着卡片，点卡片显示卡片，切 Empty 显示空状态；第二标签页切到 Math 后第一标签页的笔记、课程与地址保持不变；零笔记时打开卡片切到 Empty 与 Math 都显示对应课程的空状态；恢复笔记后笔记列表返回 500 时打开笔记显示失败原因与 `Retry` 且没有上传按钮，恢复后点 `Retry` 打开该笔记 |
| `pnpm run test:workbench-smoke history` | 版本历史：编辑器键入保存生成快照，更多操作打开列表与 diff，关闭后重新打开并恢复；恢复后正文、笔记列表与统一搜索结果更新 | 保存后出现 `Edit` 快照；diff 标出待移除的当前文字；Esc 关闭 diff 返回列表；恢复后编辑器回到旧正文、版本递增、笔记列表刷新，搜索不再命中已移除的文字。 |
| `pnpm run test:workbench-smoke relations` | 知识点关系：笔记地图“查找关系”、进行中刷新接着看进度、接受与拒绝、成环建议、地图连线、任务失败后重试、建议列表重读失败、课程地图全部接受、知识点关系对话框删除与撤销 | 打开对话框不建任务。查找任务排队时显示等待提示，取消后显示已取消，再次查找可正常完成。成环建议的接受按钮禁用。接受后地图读取失败时，旧地图与对话框保留，Retry 后连线出现。刷新后接受的连线仍在，同一对点的两条连线路径不同，拒绝的建议在再次查找后也不出现。默认高度的 MindMap 面板里图区至少占一半。关闭对话框焦点回到“查找关系”。建议列表重读失败时旧列表保留并标明可能过期，决定按钮全部禁用，Retry 后恢复。决定请求带建议版本。删除关系后连线消失、服务端状态同步减少，对话框内撤销后关系与连线回来。编辑先修移除关系时，首次写入完成后中断响应，自动重发相同请求一次，对话框显示移除结果，撤销后关系与连线恢复。 |
| `pnpm run test:workbench-smoke toolbar-settings` | 工具栏设置页：浮动条“…”首项进入阅读与工具栏分区；顶部、浮动两列开关与键盘/鼠标排序；保存后已打开的笔记与论文面板立即更新；清除本地缓存刷新后从服务端读回；恢复默认；录制亮色、暗色与窄屏截图 | 浮动条菜单含 `Customize toolbar…` 并跳到 `/setting?section=reading#toolbars`；先激活笔记 Highlight 与论文标题行的“点一段翻译”，再关闭顶部 Highlight 与 Translate 后两面板立即移除对应工具、回到无工具选中的普通状态且点击/拖选不产生写入；键盘与鼠标排序写入 PUT 并显示新顺序；清除 `skiplec.toolbar.preferences:*` 后刷新仍显示保存的未勾选状态与新顺序；全文翻译行标出位置固定且整行拖动不会移动它；320px 下动作名完整显示、“Position fixed”在第二行；窄屏关闭全部浮动动作后选中靠右单词，再从另一标签页恢复默认，选区保留且 More 按钮仍在视口内；恢复默认后实时面板与刷新结果恢复默认；录制时保存设置页亮色、暗色与 390px 窄屏截图。 |
| `pnpm run test:workbench-smoke settings-collapse` | 在 Models 页签通过描述文字和键盘折叠模块，切到 Account 再返回，刷新后直达 MinerU，查找折叠内容并切换到 390px 窄屏 | 六个标题分别控制自己的正文。新建 Profile 保持展开；折叠后提示未保存，Endpoint 折叠时 Tab 跳过正文；切页签保留草稿，Transcription 的草稿在展开后仍在；刷新首帧保留 Endpoint、Profiles 与 Transcription 的折叠。直达标题获得焦点，在 Endpoint 加载后仍可见。查找展开正文，减少动态效果时箭头无过渡，全开和全收时页面与滚动区均无横向溢出。 |
| `pnpm run test:workbench-smoke quiz` | 章末小测：从目录小测状态打开第一/二章小测、光标越过章末、编辑后立即开始小测、Vibe Study 激活时用鼠标点击单选与输入框并展开或收起例题、Highlight 激活时从题卡输入框拖到正文不写高亮、全键盘作答与显示答案、原文定位、自动保存后重读题组、高亮工具从正文拖到卡片、导出 Markdown、暗色、阅读态与窄屏从目录打开小测 | 目录显示两章各自的小测状态；点击小测后关闭目录并在章末展开题目，出题请求发出前编辑内容已保存；Vibe Study 激活时题卡的单选、输入框与 Worked example 保持原生鼠标行为，从题卡拖到正文不产生高亮；焦点移到题目与判定，完成度由 20% 变为 60%；自动保存后卡片标明题目基于旧版本并保留作答结果；高亮引文、跨卡片选区与导出的 Markdown 只含笔记内容；阅读态与 390px 宽度从目录打开小测，已答结果仍在且无横向溢出。 |
| `pnpm run test:workbench-smoke toolbar` | 平铺顶部工具组与模式状态：笔记无 Select 按钮，点 Knowledge 后拖选文字打开知识点对话框并预填词条，取消后 Esc 清空工具 | 笔记工具组 `Note tools` 初始没有按下的工具（含 Highlight 为 false），点 Knowledge 后 Knowledge `aria-pressed=true`、Highlight 为 false，拖选产生词条对话框并回填所选文字；Esc 后没有按下的工具。 |
| `pnpm run test:workbench-smoke note-download` | 正文加载中下载 HTML 和 Markdown、正文接口连续返回 500 后重试、下载空笔记、存量 HTML 笔记加载中下载。等待 PDF 清单和文件时取消再导出、清单 503 后重试、PDF 损坏 | 正文返回前按钮显示 `Downloading…`，没有下载事件。放行后 HTML 内嵌数据和 ZIP 中的 Markdown 均含完整正文，对话框关闭。失败时提示原因并保留对话框，恢复后原地重试成功。空笔记导出正文为空字符串。HTML 笔记等正文返回并渲染后导出，脚本生成的公式还原为 `$…$`。取消后焦点回到下载按钮，再导出的 HTML 内嵌 PDF 与源文件逐字节相同。清单 503 时正文可读、PDF 图标说明重试入口，笔记页与下载弹窗均可重试。损坏提示包含篇名和文件名。 |
| `pnpm run test:workbench-smoke note-tools` | 笔记面板的每个工具：Select 只出浮动条；Highlight 选色拖选、面板外松手、拖选途中 Esc、橡皮擦；浮动条在工具激活时只执行被点的动作；Knowledge 拖选词条并提交；Vibe Study 框选块、拖面板滚动条、Esc 与空框、独立公式、提示显示时直接单击与框选、超长引文；阅读态框选与提示显示时的单击与框选、拖宽表格滚动条、框到面板外；手机视口触屏轻点选块。该场景使用显示滚动条的 Chromium | 刷新后从 GET 读回高亮（擦除后为空）并绘制，知识点 POST 内容正确且刷新后术语高亮；框选三块的草稿引文是三块完整文字，空框、公式与拖滚动条保持原草稿和已输入的问题，公式提示在切换工具后消失、出现时正文位置不动、显示中单击与框选引用指针下的块（编辑态与阅读态），框到面板外只引用可见的块，触屏轻点后抽屉保持打开，超长引文提示只引用 2000 个字符；工具操作阶段 `PUT .../note` 为 0 次且正文与初始字符串相同（该阶段结束前等待超过自动保存防抖）；最后在 Esc 与工具使用后直接打字，文字落在原光标处。 |
| `pnpm run test:workbench-smoke note-tool-edges-edit` | 编辑态文字类工具拖动的范围：橡皮擦从左侧空白起拖、拖出面板右缘与下缘、跨两处高亮、滚动后横拖、表格行空白到空白、段落拖到列表项、宽表格横向滚动后拖过一格；双击选词、三击末段。Highlight 下在链接或图片内拖动、拖动中按 Esc、直接单击，链接与图片由本地桩提供 | 逐例核对 `POST /highlights/delete` 的 `ids` 和 GET 读回的剩余高亮；松手前 `note-tool-selection` 覆盖的行就是实际处理的行；三击的引文是整行；擦除时正文 `PUT` 为 0 次。链接与图片内拖动不打开标签页和预览，Highlight 引文是拖过的链接文字；按 Esc 后无引文；单击链接只放光标，单击图片打开 1 个预览 |
| `pnpm run test:workbench-smoke note-tool-edges-read` | 与 `note-tool-edges-edit` 同样的用例在阅读态各一遍；该场景使用 `VITE_ENABLE_NOTE_EDIT=false` 的阅读态服务器 | 断言同编辑态；单击链接新增 1 个标签页 |
| `pnpm run test:workbench-smoke note-tables-read` | 阅读态跨行表格与宽表格：HTML 表格里左侧跨行、右侧跨行、跨列和从上方段落拖入四种手势用 Highlight 各跑一次，Eraser 跑左侧跨行；左侧跨行格的文字滚到面板上方后再横拖它覆盖的下一行；点某段改色使全组变色、删除时清空全组；拖动途中 Esc 取消；Knowledge 横拖第 2 行只含该行词条；旧格式无 `group_id` 高亮照常绘制；14 列 Markdown 宽表格在框内滚动，段落宽度与无表时相同，滚轮与 Tab+ArrowRight 键盘滚动，滚到中间后横拖相邻两格、从左侧空白拖到中间格、从左侧空白拖到右侧空白（框会自动滚到底），390×844 窄屏重复滚动和横拖。截图写到 `NOTE_TABLES_SHOTS`，默认不写 | 每种手势松手前 `note-tool-selection` 与请求 `quote`/`more` 各段逐字一致，刷新后全部段画出；多段共用 `group_id`、单段为 `null`，分组改色发送一次 PATCH，删除时 `ids` 只含点击的那段。橡皮擦一次拖动发送一次 `POST /highlights/delete`，`ids` 恰好包含划到的高亮；Esc 后松手没有请求也没有绘制，工具 `aria-pressed=true`；宽表格笔记容器 `scrollWidth<=clientWidth`，滚轮与键盘只滚框，拖到中间格时框不滚动且只取可见格，空白到空白以松手瞬间的绘制与请求一致 |
| `pnpm run test:workbench-smoke note-tables-edit` | 编辑态宽表格：14 列 Markdown 表格在 `.note-table-scroll` 内滚动，正文段落宽度与无宽表格时相同，点到末列后在格内输入使该格保持框内可见；滚到中间后横拖相邻两格、从左侧空白拖到中间格、从左侧空白拖到右侧空白（框会自动滚到底），都核对刷新绘制；390×844 窄屏重复滚动和横拖。截图写到 `NOTE_TABLES_SHOTS`，默认不写 | 笔记滚动容器 `scrollWidth<=clientWidth`、表格框 `scrollWidth>clientWidth`；滚轮横向滚动后框 `scrollLeft>0`、笔记容器仍为 0；末列输入后文字落在末格且该格可见；横拖的绘制与请求逐字一致；刷新后持久；窄屏同样成立 |
| `pnpm run test:workbench-smoke note-overlay-scrollbars` | 浮层滚动条（macOS 默认样式）：Vibe Study 激活并有草稿时，拖动编辑态长公式笔记面板的横向与纵向滚动条、阅读态代码块的横向滚动条。该场景在 Linux/其他平台用开启 overlay scrollbar 的 Chromium，macOS 用 `macos-scrollbars-chromium.sh` 以进程参数打开浮层滚动条；拖动前先唤出滚动条：Linux 用滚轮滚动 40px 后立即按下，macOS 用脚本滚动 5px，再把指针移到滚动条上停 3 秒后按下，覆盖浮层滚动条承接按下且不改变草稿 | 滚动条不占宽度，拖动后内容滚动（编辑态横向滚动由长公式产生），草稿引文和已输入的问题保持原样 |
| `pnpm run test:workbench-smoke paper-layout` | 在第一篇的预取和配图裁剪都等待 PDF 响应时切到第二篇，再分别在整份请求与 Range 请求刚发出、首次读取前切换；论文与笔记共用拖放步骤，PDF 移到右栏、与 Chat 分屏、调整比例与宽度、收起展开、刷新、Alt+Shift+T 移到顶部、重置，390×844 切换抽屉面板；翻译菜单提供继续翻译，标题行 Translate 可切回普通状态，块点击、高亮与加入 Chat 走新标题行 | 每次切换后第二篇首屏画布可见，第一篇仍在等待响应的 PDF 请求全部取消，页面与 worker 没有未处理的报错。两页各自恢复分屏顺序、比例与宽度，操作期间另一页的布局字符串不变。论文 PDF 移动和调宽后仍在第 3 页，页内偏移变化 ≤ 页高 5%，Chat 草稿保留，引用和块跳转、高亮、加入 Chat 正常。1440 / 1024px 下正文分别至少 560 / 320px 且无横向溢出。手机抽屉一次只显示一个面板，选论文打开 PDF，关闭后可读正文。设置 `PAPER_LAYOUT_SCREENSHOT_DIR` 可额外保存两页默认、拖动、分屏、调宽、刷新及窄屏截图。 |
| `pnpm run test:workbench-smoke paper` | 论文阅读器用真实鼠标、键盘与触屏仿真验证标题行与工具条操作：默认点块翻译、标签悬停与移入、慢响应与重复点击、重译按钮的悬停/聚焦/失败/触屏显示、失败重试、半句高亮、翻译菜单里的隐藏与显示译文、停止后继续翻译（含 320px 标题行）、隐藏译文时的高亮与擦除、拖选批注与跨段高亮并存、图片组与表格组动作；翻译菜单读取模型状态与全/续译进度；跨段高亮后刷新，表格单元格与公式段落高亮，换一份解析结果，上传 MinerU JSON | 点击提示条 Undo 或在保存防抖结束前按 Ctrl/Cmd+Z 撤销新增高亮。橡皮擦拖过两条高亮只保存一次，一次撤销恢复两个原 ID。块笔记聚焦时快捷键只撤回输入，提示条撤销高亮后笔记保留。另一标签页将同一段黄色高亮重画成绿色，原页按 Ctrl/Cmd+Z 后显示 `Newer highlight changes kept`，保留绿色高亮。撤销返回 503 时高亮仍在，点击 Retry 后撤销成功，刷新后高亮和笔记与保存结果一致。响应挂起时段落已有转圈且只发一次请求；拖选不含标签文字也不发请求；高亮只覆盖所选半句并在隐藏译文后保持；隐藏译文时高亮和擦除只动原文；拖选批注保留自己的引文，更长的拖选打开空白批注框；320px 标题行每个按钮都能点中；继续翻译菜单项只请求缺失块；译完后翻译菜单只有一个隐藏翻译且没有全文翻译；复制图片写入 PNG，导出 CSV 含表格内容；高亮按解析块 id 与原文字符偏移保存，跨段高亮刷新后文字相同、位置误差在 1px 内；解析结果改动处的批注在 Notes 里标“Position lost”、页面不绘制、可删除，其余高亮照常；选择 JSON 后对话框说明会新建论文且标注不带过去；工作区接近 2 MB 时新划高亮显示 “This paper's notes and highlights are over the size limit…” 提示，不显示 “Highlight added” 也不发送 PUT。 |
| `pnpm run test:workbench-smoke paper-unsaved` | 论文批注持续保存失败时，用户画高亮、擦除、切换论文并取消刷新，服务恢复后自动保存。场景还覆盖别处先保存、读取挂起时画高亮和中文提示。 | 切回后仍是编辑后的样子，提示条列出未保存的论文；刷新前出现 `beforeunload` 对话框，存好后刷新没有对话框；恢复后两篇的批注都已保存。503 恢复与 409 合并都沿用原撤销组，合并时以另一页保存的版本为撤销起点。409 合并后，另一标签页保存的批注与当前页新增的高亮都保留，页面始终未显示保存失败提示条；读取完成前高亮立即显示，完成后与原有批注一起保存。 |
| `pnpm run test:workbench-smoke image-preview` | 图片点击放大与底部工具条：笔记键盘打开、核对注册表动作顺序、剪贴板拒绝提示、授权后复制为 PNG、Esc 关闭焦点回到原图、解释图片在 Chat 引用；论文点击打开、加入看板写入正确 `blockId`、下载命名、下载失败提示、点击遮罩关闭并回焦原图；390×844 通过 Open panels 打开共享抽屉，检查 Notes 的批注图、Figures、放大批注三个入口的 Esc 分层关闭与遮罩关闭；HTML 笔记正文正常图、初始化前 404、滚动后懒加载 404、换地址恢复、跨失败图选区复制保留段落/列表/表格分隔且不含提示文字；Markdown 笔记在阅读模式（独立 Vite server）用 Ctrl+C 与 Copy 按钮、在编辑器用 Ctrl+C 跨失败图复制 | 笔记与论文共用 `ImagePreviewDialog`，笔记工具条无加入看板、论文无问 Vibe；剪贴板被拒提示权限错误，授权后读到 `image/png`；加入看板的 PUT 工作区含 `p1-fig1`；下载文件为 `Figure 1 Transformer architecture.svg`，再次下载失败显示提示；Esc 与遮罩关闭后 `document.activeElement` 都是原图；窄屏第一次 Esc 只关预览并回焦原图、抽屉保留，第二次 Esc 才关抽屉，三个入口的遮罩关闭都保留抽屉并回焦原图；HTML 失败图片显示 `Failed to load image` 并移除按钮语义，恢复后清除提示且可打开预览。Markdown 笔记阅读模式与编辑器的复制结果保留前后段落、失败图的地址与 alt，提示文字只在页面显示。 |
| `pnpm run test:workbench-smoke copy-images` | 在编辑器全选复制长笔记，跨失败图拖选后用工具条 Copy、粘贴到末尾并撤销，再跨图引用到 Chat，最后全选剪切并粘贴。阅读态全选复制正文，再分别拖选两项列表和两行表格复制 | Markdown 按顺序保留首尾图、列表图、屏外图、加载中和失败图的地址、说明和标题，以及公式与 Mermaid 源码。无语言代码块的围栏信息为空。编辑器全选复制保留页码引用和首图摘要，工具条只复制选区内的图，复制和确认后的 Chat 引用都含该图摘要。剪切与复制结果一致，剪切保存空正文，两次粘贴都保存相对图片地址。阅读态局部复制保留列表标记、表格分隔和换行。 |
| `pnpm run test:workbench-smoke video` | 点击视频引用与帧截图时间胶囊打开 Video 面板、跳转播放、刷新恢复 `t=`、暗色主题与 PDF+Video 左槽上下分屏 | 点击引用后 Video 面板显示，`video.currentTime` 到达引用时间，URL 的 `t` 记录位置；刷新后重新打开并定位，帧截图胶囊跳到对应秒，保存布局不改写。场景的重新加载与打开复用 smoke 的 `reload`/`open` helper；视频经 302 跳转到本地模拟对象地址，撤销旧签名后返回 403，seek 触发重新签发 302 并恢复，连续第二轮过期也能以新的 retry nonce 恢复播放；全部签名被撤销后返回持续 403 并显示播放错误提示。切到暗色后 `html.dark` 生效。有 PDF 后刷新保留 Video 布局，先点 PDF 图标再 Shift+点击 Video，二者在左槽上下排列并有分隔条。 |
| `pnpm run test:workbench-smoke layout` | 五篇笔记（有 PDF、无 PDF、一篇含两份 PDF、一篇的旧文件被替换）在左侧 30/70 分屏和右侧往返切换，无 PDF 时刷新；`panel=vibe`、`pdf=&p=` 新链接打开后换面板并刷新；在已处理的 `panel=vibe` 条目延迟刷新响应，分别滚动到 Results、从 Vibe 点击右栏 PDF 图标，再停止一次刷新并点击导图节点；保存的右栏为 PDF 时，重新打开同一篇笔记的 `panel=vibe` 链接并在应用启动前刷新，再在等待下一次刷新响应时点击另一篇笔记；同一篇笔记有 4 页和 6 页两份 PDF 时依次点第 3 页和第 1 页引用并刷新；旧 PDF 持续 404、新清单用别名指向另一 hash 时点引用出现原因后点 Retry | 滚动时保留已保存的 PDF，切换时保存新选的 PDF，两次刷新后右栏均显示 PDF。停止刷新后选中的节点高亮，地址写入 `node=p1`。新链接在应用启动前刷新，右栏仍打开 Vibe Study。等待刷新时切换笔记，旧页面地址先变为另一篇笔记，刷新后若回到原笔记，右栏仍显示 PDF，保存的布局也保留 PDF。有 PDF 时保存分屏、占比、尺寸与收起；无 PDF 时同位置下一个面板补位、PDF 图标禁用、列表保持同一节点、localStorage 保存布局不变；刷新后仍如此，切回有 PDF 的笔记布局与占比恢复；右侧同样成立。PDF 单独占右侧时，点 Vibe Study 的 Deep dive 标签、刷新后仍不改保存布局，调整图标顺序保持当前显示的补位面板；点补位面板内容后浏览器后退/前进回到有 PDF 的笔记仍恢复原保存布局。用 Ctrl/Cmd+K 直接切到另一篇有 PDF 的笔记仍显示 PDF，切到无 PDF 的笔记显示补位面板，连续后退、前进每篇仍显示各自应有的面板；保存布局始终不变。场景的打开与刷新复用 smoke 的 `open`/`reload` helper。录屏设置 `--record` 时保存 `layout-pdf-left-split`、`layout-no-pdf-list`、`layout-pdf-restored` 三张截图。每种新链接首次打开都生效，刷新后保留用户换过的面板。切到另一份 PDF 第 1 页后地址、`history.state.usr.noteReadingPosition` 与 sessionStorage 都记录新 hash 和第 1 页，刷新后显示 `1 / 6`；旧文件持续 404 时 Retry 后读到新清单并按别名打开替换文件，停在引用页 `3 / 6`。 |
| `pnpm run test:workbench-smoke long-note` | 脚本生成的 1000 段、约 14 万字符笔记：打开、滚动、末尾追加文字、自动保存、刷新 | 滚动后首段上移；`PUT` 返回 200 并显示 Saved；保存内容保留首尾段落；刷新后全部段落逐一相等。耗时输出为一行 `Long note metrics` JSON。 |
| `pnpm run test:workbench-smoke literal-dollar` | 编辑器保存字面美元符：打开含转义 `$`、货币与公式的笔记，在末段键入 `$5 到 $10` 并保存、刷新后再输入一字；新段落输入 `$x^2$` 变为公式，Backspace 展开源码用方向键把 2 改成 3 并保存、刷新 | 打开与刷新后标题和段落显示 `$HOME`、`$PATH`（无反斜杠），4 个公式节点（1 个独立多行公式）；键入后该段与段内公式节点数正确；除末段 `\$5 到 \$10` 外保存内容与原文逐字相同（表格按规范化写法初始化）；输入 `$x^2$` 生成公式节点并保存为 `$x^2$`；展开编辑后保存为 `$x^3$`（无反斜杠），刷新后仍是公式。键入 `误差 $\approx$5 个` 后 `\approx` 是公式，保存、刷新、再编辑保存后仍写作 `$\approx$5`。步骤 1、2、4、6、7 后各截图一张，写到 smoke 录屏截图目录或 `LITERAL_DOLLAR_SCREENSHOT_DIR`。 |
| `pnpm run test:workbench-smoke click-typing` | 点击文本或公式末段后立即按键。延迟 `selectionchange` 时覆盖回车、输入、退格、加粗、粘贴与失焦后重入，主线程阻塞 100 ms 时覆盖回车与输入 | 编辑只发生在点击处，各段内容符合预期，自动保存仅发一次 `PUT`，Markdown 逐字匹配。 |
| `pnpm run test:workbench-smoke editor-selection` | 拖选、Shift 扩选、多击、格式、表格与代码块编辑、点选公式和 Mermaid 图、长笔记重入与边缘拖选、Chromium 中文组字 | 可见选区与编辑器一致，替换和加粗可撤销、重做与保存。选中公式后，回车在公式后分段，打字插在公式后，退格或 Delete 删除公式。单击或双击预览选中整图，输入在图下另起一段，在图上方的段末按行尾键后打字仍写在该段，删图可撤销。源码开关保留焦点，展开后可编辑，解析失败时可拖选代码。重入保持滚动位置，拖到下缘继续扩选，组字只上屏一次。 |
| `pnpm run test:workbench-smoke selection-input` | 跨标题、列表、表格与段落拖选，点选行内和独立公式，剪切粘贴、Chromium 组字与保存刷新 | 替换和删除保留列表与表格结构，一次撤销恢复原文。输入落在选中公式之后，删除作用于整条公式，刷新后正文与保存的 Markdown 一致。 |
| `pnpm run test:workbench-smoke mermaid-editing` | Shift 点击、拖选、方向键跨图、边界删除、剪切粘贴、输入 Mermaid 围栏、编辑源码与保存刷新 | 选区覆盖整图时显示描边，输入和删除以整图为单位，撤销与粘贴恢复完整源码。输入围栏后源码框自动聚焦，支持撤销与重做。保存的 Markdown 逐字匹配，刷新后图已渲染，源码收起。 |
| `pnpm run test:workbench-smoke fonts` | Open Chinese, Japanese, Korean and Traditional Chinese notes in both the editor and reader, Chat, Vibe Study, papers and legacy HTML. Check recent and highlighted quick switcher titles. Check a mixed-language question in Chat, a cross-paragraph quote popup from a note, and the mixed definition excerpt in the knowledge list in light and dark themes. Open a version diff and an external agent proposal in both interface languages, then switch the interface to English. CDP `CSS.getPlatformFontsForNode` reads rendered text, including the browser shadow trees of textareas, and reports all mismatches together. `FONTS_SHOTS` names a directory for the screenshots of the three new checks. | Simplified Chinese and interface labels (including quiz and translation controls) use bundled Noto Sans SC. Serif headings and math use Noto Serif SC. Loaded weights cover bold text. Japanese, Korean and Traditional Chinese text and short titles use the corresponding system faces. Japanese quotes retain their face in Chat. A multi-line question keeps its line breaks. In the quote popup and the knowledge list definition excerpt, Chinese paragraphs use Noto Sans SC and Japanese paragraphs use the Japanese system face. A Chinese sentence whose Japanese quote was edited uses Noto Sans SC throughout the version diff. Proposal lines are monospaced and keep the face of their language. Chinese paragraphs, inserted Chat answers and paper block notes use Noto Sans SC inside Japanese content. `lang` follows content and interface language. First-open WOFF2 bytes stay within budget, with zero `extra` slices or Google Fonts requests. |

测试启动本机 Vite，打开实际的 `/html-notes` 页面。每个场景有独立的浏览器上下文和内存数据。Playwright 拦截 HTTP 请求，提供固定的模型流、上传、任务和版本化笔记响应。测试使用合成数据，可在 Docker 服务关闭时运行。

### 场景怎样等待

机器忙时，页面更新会晚于脚本的下一行。新增或修改场景时，每次读取都等一个明确的页面状态；工具在 `workbench-wait.mjs`。

- 动作之后出现的新状态用自动重试断言：`await expect(locator, '说明').toHaveText(…)`；请求记录、存储、选区等用 `await expect.poll(() => 读取(), '说明').toEqual(…)`。说明写清是哪一步，失败日志靠它定位。
- 收到响应只表示数据到了，页面更新在它之后，仍按上一条等待。`waitForResponse` 在触发动作之前注册。
- 统计或拦住刷新后的页面请求时，先 `await page.reload({ waitUntil: 'commit' })` 再开始记录：新文档提交之前，旧页面仍会发出请求，随后被刷新取消。
- `page.route` 加 `{ times: 1 }` 时，地址写成 glob 或正则：`await page.route('**/frontend/index.tsx*', …)`。写成函数时 Playwright 会拦下页面的全部请求，处理完那一个就撤掉拦截并自动放行其余在途请求，运行器再放行时报 `Route is already handled!`。`--built` 的入口和页面脚本地址保留源码路径（如 `/assets/frontend/pages/PaperReader/index.ts-<hash>.js`），同一条规则两种方式都命中。
- `page.mouse` 按坐标操作，用 `stableBox(locator)` 取停稳后的位置；切换工具后先等按钮 `aria-pressed="true"` 再拖动。
- 结果取决于耗时的过程（自动滚动、动画、播放进度）固定到确定的状态再判断，例如把滚动量设成具体值。
- 页面内计时器的先后，用页面内更晚的计时器来等：`page.evaluate(() => new Promise((done) => setTimeout(done, 50)))`。
- 固定时长的 `waitForTimeout` 只用于证明“这段时间里什么都没发生”，之后用 `assert` 读一次最终值。
- 动作只执行一次。重复动作或重跑场景才能通过，说明页面或产品有竞态，要查清原因。

### 录屏与排错

- `pnpm run test:workbench-smoke --record` 保存全部场景的 WebM 和关键截图，也可用 `pnpm run test:workbench-smoke outline --record` 只录大纲。看 `before-drag.png`、`dragging.png` 和 `dropped.png` 比对拖动前、中、后。Chat 的第二个标签页单独录制。
- 场景步骤抛错时，脚本尝试为每个打开页面保存 `failure-<n>.png`，开启 trace 的运行（默认方式和 `--record`）另存 `trace.zip`，并打印 `Workbench artifacts` 指向的 `coverage/workbench-smoke/<场景>-<随机后缀>` 目录。把该目录代入 `pnpm exec playwright show-trace <目录>/trace.zip`，回看失败前的操作、页面快照和网络请求。
- `--built` 用一次 Vite 构建启动编辑态和阅读态两台静态服务器（同一份资源，阅读页在内嵌入口脚本前关闭笔记编辑），不录屏、不开 trace。某个场景失败时先照常打印失败并保存 `failure-<n>.png`，再在同一场景上立刻重跑一遍并开启录屏和 trace，把 WebM、检查点截图和 `trace.zip` 存进同一个 `Workbench artifacts` 目录。诊断重跑无论通过还是失败都保留 `trace.zip`，失败时页面截图为 `diagnosis-<n>.png`；诊断重跑打印 `Workbench diagnosis run of <场景>: passed|failed`，失败时附上原因，场景仍计为失败并以非零状态退出。同时给出 `--record` 时首轮就录屏。`--record` 与 `--built` 顺序不限。
- `pnpm run test:workbench-smoke --group 2/3` 只跑三组里的第 2 组。
- 默认挑选空闲端口；隔离工作区并行运行时可用 `WORKBENCH_SMOKE_VITE_PORT=<port>` 固定 Vite 端口。`--built` 的两台静态服务器监听 127.0.0.1，端口由系统挑选。
- 每个场景最长 15 分钟，超时按失败处理并写明 `Still running after 15 minutes`。
- 每个场景独立报告结果。单项失败后继续执行其余场景，最终以非零状态退出。脚本收到 `unhandledRejection` 时立即打印错误并将退出码设为 1。场景执行期间收到的拒绝计入该场景，关闭浏览器期间收到的拒绝也会使整次运行失败。下次带覆盖率的 Vitest 运行会刷新本机 `coverage/` 目录。

## 复习、导入与进度冒烟

手动运行 `pnpm run test:review-smoke`（不接入 `scripts/ci.sh`）：启动独立 Vite，按需将端口固定为 `REVIEW_SMOKE_VITE_PORT`，用 Playwright 拦截 `/api` 接口驱动真实页面。覆盖：

- `/review` 检查“新卡”标签、两类剩余数与逐张更新的进度条，用真实键盘空格/Enter 显示答案、按 1–4 完成四张卡片评分，断言评分请求的 `review_id`、`point_id` 与 `grade`，检查结束页四档计数和“复习记录”中热力图的 365 行可访问表格及当天日期/次数。390px 窄屏下检查热力图中当天的格子默认可见、评分按钮排成两行两列、卡片适应页面宽度。
- `/knowledge` 从空库打开“导入 CSV”对话框，上传合成文件、预览计数/行状态/错误行、确认导入同一文件，断言预览与提交的 `commit` 标志。检查空库时隐藏的“复习到期卡片”入口在导入后出现，并核对列表中的掌握度环。
- `/courses/c1/lessons/t1` 手动标记章节完成，打开页头“重置阅读进度”对话框并确认，检查请求参数、章节阅读比例归零和手动完成标记清除。

截图默认写到 `coverage/review-smoke`，可用 `REVIEW_SMOKE_SCREENSHOT_DIR` 指定目录。脚本断言接口请求与页面可访问名称，供本地与交付证据留存。

## 文件

| 文件 | 覆盖 |
| --- | --- |
| `workbench-chat-turns.mjs`、`workbench-chat-resume.mjs` | 共用内存会话、消息树、活动回合与 SSE 事件；会话保存模型、来源与思考强度。场景控制分段输出和终态，检查续读、停止、重试与跨标签页同步。 |
| `workbench-model-picker.mjs` | 模型选择器双来源搜索与键盘选择、发送来源核对、跨标签页模型停用同步 |
| `workbench-fixture.mjs` 模型目录 | 由默认 Endpoint 生成 `/api/settings/model-catalog`，`/api/settings/model-defaults` 每项带 `thinking`；`modelCatalogFor` 供多来源场景构造目录 |
| `workbench-wait.mjs` | 工作台场景共用的自动重试断言 `expect`、停稳后取坐标的 `stableBox`、按坐标或目标元素拖动的 `drag`、滚轮滚动后验证目标可见并点击的 `wheelAndClick`、用键盘展开章节目录的 `openOutline` 与按选中状态打开面板的 `showPanel`，用法见[场景怎样等待](#场景怎样等待) |
| `readme-screenshots.mjs` | 运行 `scripts/heavy.sh node e2e/readme-screenshots.mjs`，用自制的 `sample-slides.pdf` 和双语笔记重拍 README 的四张明暗主题 WebP 截图。 |
| `workbench-smoke.mjs`、`workbench-fixture.mjs` | 启动与清理 Vite、浏览器隔离、请求拦截、笔记版本、失败追踪和录屏；登记各场景脚本与 usage；默认模拟 `GET/PUT /api/settings/suggested-prompts` 与空的 `/api/progress/courses`，以及设置页的 `GET /api/paper_reader/settings/mineru`、`GET /api/paper_reader/settings/translation-options` 和 `GET /api/account/deletion` |
| `macos-scrollbars-chromium.sh` | macOS 冒烟包装脚本：按 `SMOKE_SCROLLBARS` 为 Chromium 进程加上 `-AppleShowScrollBars`，`note-overlay-scrollbars` 固定用浮层滚动条，`note-tools` 固定用常显滚动条，结果与系统设置和外接鼠标无关 |
| `workbench-image-preview.mjs` | 笔记与论文图片预览：键盘/鼠标打开、注册表工具条顺序、复制拒绝与 PNG 剪贴板、解释图片引用、加入看板 blockId、下载命名与失败提示、Esc/遮罩关闭焦点恢复；390×844 窄屏共享面板抽屉中 Notes 的批注图、Figures、放大批注首次 Esc 只关预览、第二次关抽屉与遮罩关闭；HTML 笔记加载时缺失图片与滚动后懒加载图片的加载失败提示、恢复与跨失败图选区复制；Markdown 笔记阅读模式与编辑器跨失败图复制 |
| `workbench-copy-images.mjs` | 长笔记全选复制、跨图拖选复制与引用、剪切粘贴后保存、阅读态复制 |
| `workbench-library.mjs` | 笔记库新界面：整行拖动排序、按名称排序时拖动切到手动与 Undo、右键与“…”菜单一致、菜单斜移到子文件夹、Ctrl/Shift 多选、拖进文件夹、Chromium 触屏 400ms 长按拖动、保存失败回退与重试 |
| `workbench-panels.mjs` | 工作台面板拖图标换边、拖标题叠放、分屏分隔条拖动与双击、过窄收起与展开、重置与 Undo、刷新恢复、笔记与论文布局分离保存 |
| `workbench-reading-status.mjs` | 目录展开的章节进度与小测状态、章末小测展开收起、笔记悬停学习卡片、阅读进度条悬停变粗且不拦截点击、统一搜索“本篇”打开查找条并下一处、论文页同样查找 |
| `paper-header-smoke.mjs` | 论文单行标题工具栏的真实应用宽度检查：在 1440、1280、1024、390 下截图，另检查 560px 内容宽度保持标题行单行不重叠；断言标题行按钮不越界且文字不裁切；偏好隐藏 `full-text-translation` 时翻译菜单在 1440 和 390 下不渲染全文命令；1024 下笔记页的标题行与 Sidebar、Chat、Vibe Study 头部共存且不截断，截图与日志写到 `TOOLBAR_EVIDENCE_DIR`（默认每次新建系统临时目录 `skiplec-toolbar-*`） |
| `toolbar-account-smoke.mjs`、`toolbar-account-clerk-mock.ts` | 工具栏偏好的真实应用账号隔离与保存重试：切换 Alice/Bob 的模拟会话；Alice 在设置页关闭顶部 Highlight，首个 PUT 返回 503 时保留未勾选并显示“更改尚未保存”，重试后保存到服务端，全新浏览器上下文登录 Alice 读回相同偏好并缓存；Bob 登录并加载自己的偏好；断言旧无用户 localStorage 键被删除且不向 Bob 上传，并在 Bob 隐藏 `close-image` 时打开真实图片预览验证关闭按钮仍显示、Tab/Shift+Tab 留在 dialog 内。截图与日志写到 `TOOLBAR_EVIDENCE_DIR`（默认每次新建系统临时目录 `skiplec-toolbar-*`） |
| `workbench-plugins.mjs` | 可选 Vibe Study 插件停用/恢复、旧布局与 `panel=vibe` 链接、核心面板继续可用 |
| `workbench-vibe-run.mjs` | Vibe Study 讲解在切换页面或笔记后继续生成、显示进度并保存，回合由 `workbench-vibe-turns.mjs` 的假服务端提供 |
| `workbench-database-resume.mjs` | 数据库恢复期间接口返回 503 `Database is resuming` 与 `Retry-After` 时的行为：笔记保存与 Chat 重试成功后恰好写入一次，等待期间刷新页面保留最新编辑，重试请求在途时继续输入并刷新，旧请求与关页请求依次写入后显示最新文字（模拟保存接口按 `in_flight_sha256` 规则接受），分享页等待期间留在原地址再显示正文，Chat 等待期间点击停止，停止核对返回 404 且不重发，重试同一回合只启动一次 |
| `workbench-vibe-pending.mjs` | Vibe Study 在读取完成前收到的请求保留并执行一次、快速往返后面板保持展开、删除笔记停止其活动回合 |
| `workbench-vibe-return.mjs` | Vibe Study 面板经论文页往返与刷新恢复、收起右栏后保持收起、离开笔记时阅读位置不把地址拉回，两个标签页同时建首卡共用同一个回合并只保存一张根卡片 |
| `workbench-course-notes.mjs` | 课程与笔记选择：夹具提供 Math（置顶、展开文件夹与普通笔记）、Physics、Empty 三门课及未分类笔记，`/courses` 与侧栏切换、空状态亮/暗/390px 窄屏、后退前进、地图链接、删除与移走上次笔记、恢复中的生成卡片、双标签页课程隔离、零笔记时卡片切课显示空状态及笔记列表加载失败时显示原因、点击 `Retry` 后打开目标笔记；截图按 `course-notes-*` 命名 |
| `workbench-vibe-turns.mjs` | `vibe-run`、`vibe-pending`、`vibe-return` 与 `vibe-resume` 共用的假 Vibe Study 服务端：保存回合、讲解、学习树与复述，按 `GET /api/vibe-study/turns`、事件流与笔记接口返回，可放行回复、失败、保存失败并记录停止请求 |
| `workbench-vibe-resume.mjs` | Vibe Study 服务端回合在刷新、关页、第二标签页停止、失败重试、分支追问以及复述检查与保存失败后接上 |
| `review-smoke.mjs` | 复习进度与真实键盘评分、年度热力图可访问表格、390px 窄屏布局、空库导入 CSV、导入后列表与课时进度操作。展开知识点核对完整定义、来源笔记和章节链接，后退收起，从详情进入 Vibe Study 并选中该词。手动运行 `pnpm run test:review-smoke`，不接入 `scripts/ci.sh`，截图写到 `REVIEW_SMOKE_SCREENSHOT_DIR` 或 `coverage/review-smoke` |
| `vibe-live-check.mjs` | 真实模型与真实课件的 Vibe Study 验收脚本（手动运行 `pnpm run test:vibe-live`，不接入 `scripts/ci.sh`）：`flow` 模式走上传 PDF、解析、生成笔记、讲解、深学、追问、复述并记录每步耗时/用量/语言/图解判定/保存图规则检查/`boxes`/`arrows`/几何检查/截图，任何一步失败仍写已完成步骤与错误并非零退出；`matrix` 模式按模型顺序、同一模型内按 `--parallel`（默认 3）并发多篇笔记重复讲解，遇到 429、瞬时上游错误或浏览器断开按递增退避重试（至多 3 次尝试），写 `matrix.json`/`matrix.md`（含 `Boxes` 列与 `terms_without_box`）与逐页图解截图；默认使用账户当前的默认 Endpoint，`--provider <id>` 可指定连接，`--note-model` 指定新建笔记模型，`--flow-language` 使用界面选项原文，`--note-language` 必填（flow 传 `zh`/`en`，matrix 为每篇传 `label=zh|en`）；用法见 [Vibe Study 真实模型验收](#vibe-study-真实模型验收) |
| `artifact-crud-smoke.mjs` | AI 产物浏览器验收（手动运行 `pnpm run test:artifact-crud-smoke`，不接入 `scripts/ci.sh`）：启动 5185 端口的 Vite，用 Playwright 拦截接口，覆盖速查表下载、删除与 Undo/Trash 恢复、讲解上一版切换、复述重新显示与论文单块重译，截图写到 `ARTIFACT_SCREENSHOT_DIR`；讲解与整份论文翻译的删除恢复流程由组件测试和后端路由测试覆盖 |
| `account-data-smoke.mjs` | 账号数据导出与删除浏览器验收（手动运行 `pnpm run test:account-data-smoke`，不接入 `scripts/ci.sh`）：启动 5378 端口的 Vite，拦截 `/api/auth/me`、导出任务、下载链接与删除接口，覆盖导出状态轮询与下载、删除确认的精确匹配与键盘操作、删除计划态的全局条幅与取消，截图写到 `ACCOUNT_SMOKE_SCREENSHOT_DIR`（默认每次新建系统临时目录 `account-smoke-*`） |
| `isolated-network.mjs`、`Dockerfile.browser` | 把 smoke 放进只有回环网卡的容器运行，见[网络隔离](#网络隔离) |
| `tooltip-smoke.mjs`、`vite-server.mjs` | 手动截图工具：各区域图标控件的悬停提示（两侧图标栏、笔记工具栏、侧栏、Chat、对话框、PDF 阅读器、收起侧栏的图标按钮、论文 PDF 图标与左栏展开按钮，另含键盘聚焦与暗色主题），断言提示第一行等于控件的可访问名称、顶边图标的提示框完整位于视口内，截图存 `coverage/tooltip-smoke`；`vite-server.mjs` 是两组冒烟共用的预热 Vite 服务器，支持传入测试用插件，`startBuiltServers` 为 `--built` 构建一次应用并启动编辑态与阅读态两台静态服务器，关闭时删除临时构建目录 |
| `workbench-knowledge.mjs`、`workbench-chat.mjs`、`workbench-chat-scope.mjs`、`workbench-chat-document.mjs`、`workbench-outline.mjs`、`workbench-passage.mjs`、`workbench-highlight.mjs`、`workbench-toolbar.mjs`、`workbench-note-tools.mjs`、`workbench-toolbar-settings.mjs`、`workbench-paper.mjs`、`workbench-paper-layout.mjs`、`workbench-paper-unsaved.mjs`、`workbench-paper-fixture.mjs`、`workbench-split.mjs`、`workbench-video.mjs`、`workbench-layout.mjs`、`workbench-history.mjs`、`workbench-relations.mjs`、`workbench-quiz.mjs`、`workbench-long-note.mjs`、`workbench-literal-dollar.mjs`、`workbench-note-tables.mjs` | 上表各场景的操作和断言；`workbench-relations.mjs` 的模拟接口有状态（任务、待确认建议、已接受与已拒绝关系）；`workbench-paper.mjs` 与 `workbench-paper-fixture.mjs` 提供论文接口模拟，可挂起或拒绝模型调用、批注读取与保存；`workbench-chat-scope.mjs` 覆盖 Chat sources 对话框、会话指令、附件上传与刷新恢复，`workbench-chat-document.mjs` 覆盖当前文档范围与长文本附件、截断提示及刷新恢复；`workbench-layout.mjs` 拦截笔记的清单/正文/PDF 与知识地图接口，逐项断言位置、占比、禁用图标、列表节点和保存布局；`workbench-highlight.mjs` 在编辑态与阅读态两个 Vite 入口间复用高亮 sidecar 的模拟接口（含批量 anchors 路由、`more` 多段共用 `group_id` 与同组改色/删除，`workbench-note-tools.mjs`、`workbench-note-tables.mjs` 共用），覆盖真实键鼠创建、刷新恢复、改色、插入后重定位与批量锚点写回、行内 KaTeX 后跨入 bold 的编辑态选区引文、重叠替换、跨段落换行拆分与两态橡皮擦/弹层擦除；`workbench-note-tables.mjs` 覆盖编辑态与阅读态的跨行表格与宽表格场景；各场景按需设置自己的接口响应（`video` 以 302 跳转本地对象服务并返回 403 测试过期恢复、Range 字节、帧截图与 PDF fixture；`history` 的搜索按当前服务端笔记正文返回匹配） |
| `chat-model-selector-smoke.html` / `.tsx` / `.mjs` | local-mode AuthProvider、EndpointConfigProvider、ModelCatalogProvider、ChatHeader、模型选择器；模型目录过滤、hit-testing、选择；stub Endpoint 配置与模型目录 HTTP |
| `pdf-viewer-smoke.html` / `.tsx` / `.mjs` | 真实 MarkdownRenderer + SidebarPdfViewer；citation metadata、`p.2` 跳页、zoom、同源 PDF.js module worker；再用脚本生成的 300 页 PDF 连做三轮“跳到末页后立刻放大”，末页保持在屏上且宽度变为 1.2 倍；另用脚本生成的 75 页 16:9 横版（960×540）PDF 在 360 px 窄面板里覆盖一屏多页：跳到末页后页码与禁用的下一页保持，连续上一页 74–71 与下一页 3–6 的页码和画布跟着走，在 p.73 连续放大 4 次时页码不变且画布至少一半高度可见，适宽后跳到 p.75 放大一次仍停在末页；再覆盖 20 页多行文字 PDF 的下一页/上一页与边界禁用、引用跳页、放大/缩小/适宽宽度比例、文字拖动选区且不滚动、选字后在空白处拖动平移并取消选区、Ctrl+滚轮缩放、`?startPage=7` 恢复位置，以及 404、非 PDF、连接中断三种加载失败原因与 Retry 恢复，和大于 1 MB 的 Range 分段 PDF 被 404 替换后跳到末页、Retry 停在末页；鼠标悬停画布后 PageDown / Alt+ArrowDown / PageUp 翻页；/Rotate 90 的 PDF 按画布文字像素位置拖选并核对选中文字；耗时输出为一行 `PDF metrics` JSON，失败时 trace 存到 `coverage/pdf-smoke/trace.zip` |
| `build-pdf-smoke.mjs` | 输出 final-image 浏览器 smoke 使用的 PDF fixture build（`scripts/smoke-frontend-image.sh` 调用） |
| `note-download-smoke.html` / `.tsx` | 下载 fixture 页，复用真实笔记导出与阅读组件 |
| `offline-note-smoke.mjs` | 构建 `vite.offline.ts` reader template，mock 双 PDF 下载，导出单文件 HTML，经 `file://` 打开；检查 PDF、公式、引用胶囊跳页/预览、响应式与 pane 调整 |
| `folder-reorder-smoke.mjs` | 运行中 local 栈上的文件夹整行拖拽排序：新建两个临时文件夹、按行拖动换序、刷新验证顺序持久化、从行菜单删除还原 |

共享 fixture：`backend/tests/fixtures/sample-slides.pdf`、`backend/tests/fixtures/citation-navigation-note.md`、`backend/tests/fixtures/sample-video-5s.webm`、`backend/tests/fixtures/sample-video-frame-00-02.jpg`（见[fixtures](../backend/tests/fixtures/README.zh-CN.md)）。

## 接入

```bash
pnpm run test:chat-model-smoke
pnpm run test:pdf-smoke
pnpm run test:offline-note-smoke
pnpm run test:workbench-smoke
pnpm run test:toolbar-account-smoke
pnpm run test:review-smoke
```

`./scripts/ci.sh frontend` 先并行运行 ESLint、类型检查和 Vitest，再依次运行 Chat 模型、PDF、离线导出、工作台和 `toolbar-account-smoke`（账号隔离与保存重试）。工作台场景按预计用时均分为最多 3 组并行，组内按登记顺序运行，每组是一条 `test:workbench-smoke --group i/n`，组数由 `scripts/heavy.sh` 的 `slot_parts` 按空闲内存决定，内存不足时为 1 组；新登记的场景按 `workbench-groups.mjs` 用时表的平均值参与分组。前面几个冒烟先建好依赖缓存，各组共用它。每条命令自行管理 Vite 和 Chromium 的生命周期；服务器都由 `e2e/vite-server.mjs` 启动，不监视文件；它在服务器启动前把依赖一次预构建完，同一次冒烟里的两台服务器共用这份缓存，`listen()` 后等入口预热完成才交给场景，首个场景的时限不含编译。`--built` 用同一模块的 `startBuiltServers` 构建一次应用，再用两台 `vite preview` 静态服务器提供编辑态和阅读态页面。失败诊断见[录屏与排错](#录屏与排错)。`pnpm run test:tooltip-smoke` 在更新提示截图时手动运行。

可选参数：

- PDF：`PDF_SMOKE_BASE_URL` / `PDF_SMOKE_PAGE_PATH` 指向既有服务/fixture 页面，`PDF_SMOKE_SCREENSHOT_PATH` 保存 4 页场景的最终截图，`PDF_SMOKE_FILE` 让大 PDF 场景改用本地竖版 PDF。
- 引擎：`SMOKE_BROWSER=webkit` 让 PDF 与工作台冒烟使用 WebKit，隔离容器随之换成 Playwright 官方镜像；依赖 Chromium 启动参数的工作台场景和需要剪贴板授权的 `copy-images`、`image-preview` 仍用 Chromium。
- Offline：`OFFLINE_NOTE_SCREENSHOT_DIR` 保存截图与 `offline-note.html`；reader/font/PDF resources 与 app 导出共用构建路径。

```bash
PDF_SMOKE_SCREENSHOT_PATH=/tmp/skiplec-pdf-smoke.png pnpm run test:pdf-smoke
OFFLINE_NOTE_SCREENSHOT_DIR=/tmp/skiplec-offline-smoke pnpm run test:offline-note-smoke
```

### 文件夹拖拽 smoke

`FOLDER_REORDER_BASE_URL=http://localhost:18088 pnpm run test:folder-reorder-smoke` 操作 `FOLDER_REORDER_BASE_URL`（或 `BASE_URL`）指定的隔离环境；它会写入文件夹和阅读进度，必须写明地址：新建两个临时文件夹、把第二个拖到第一个上方、刷新页面确认顺序持久化，再删除两个文件夹并核对侧边栏恢复原状。`FOLDER_REORDER_SCREENSHOT_PATH` 保存拖拽后的截图。它需要后端与数据库，因此不在 `ci.sh frontend` 内。

## Vibe Study 真实模型验收

`pnpm run test:vibe-live` 调用 `e2e/vibe-live-check.mjs`，手动对运行中的独立栈做真实模型验收，不接入 `scripts/ci.sh`。在设置中配置可用模型后，传 `--base-url` 指定应用地址（默认 `http://127.0.0.1:8088`）。它分两种模式：`--mode flow --pdf FILE --note-language en` 从界面走完“上传 PDF → 解析 → 生成笔记 → Vibe 讲解 → 深学 → 追问 → 复述”，逐步记录用时、用量、语言、错误、`diagram_rejected`/`reply`、`saved_diagram_error`、`boxes`/`arrows`、几何检查和截图，任何一步失败都写出已完成步骤与错误原因，抛出异常时另写 `flow-error.png` 并以非零退出；`--mode matrix --note sample=TASK_ID --note-language sample=zh` 选择已有笔记，可重复传入不同标签的笔记与语言，让多个模型对多篇笔记各跑多次讲解，输出成功率、用时、token、结束原因、每页图解截图与几何检查结果（JSON 和 Markdown 表）。本轮主测模型是 `deepseek-v4.1-flash`、`glm-5.3-flash`、`gpt-oss-120b`，`qwen3.8:27b` 单列运行和记录；脚本 `--models` 默认值仍是 `deepseek-v4.1-flash,glm-5.3-flash,qwen3.8:27b`，验收命令显式传入三个主测模型。模型在 `<diagram>` 里只给方框和箭头，代码排版成 SVG；`diagram_rejected` 是回复里图描述不合格的原因，保存下来的成品图在两处模式、深学和追问都再用 `diagramIssue(svg)` 检查并并入该步 `error`。`boxes` 与 `arrows` 从保存 svg 的 `<rect>` 和带 `marker-end` 的 `<path>` 计数，排除 `<defs>`、marker 与 clip path，`matrix.md` 增加 `Boxes` 列；`matrix.json` 另记 `terms_without_box`（步骤 `term` 不等于任一框标签的项，`<text>` 内的 `<tspan>` 合并成一个标签、比较前压缩空白，只记录不判失败）。两种模式都必须用 `--note-language` 给出笔记语言（仅 `zh`/`en`），语言检查独立于产品判定并读取含 `<tspan>` 的 SVG 文字与箭头形式的 `alt`；讲解、深学、追问的 `diagram_rejected` 与 `reply` 取自最后一个有正文的服务端回合。脚本读取 `settled.result.content`，缺少正文时拼接最后一次 `reset` 之后的正文增量。`stop_reason` 由末次回合状态、错误和 `output_truncated` 标记决定。深学和追问的回复图另截图 `04-deep-dive-diagram.png`、`05-follow-up-diagram.png` 并跑同一套几何检查。成功判定（3–7 步、结束原因 `stop`、保存讲解的模型与本次模型一致、输出语言与笔记语言一致、回复图解规则、保存成品图通过 `diagramIssue`、文字越界/重叠、方框部分重叠、圆点越界/重叠、圆点压字、箭头压字与空方框）在 `vibe-live-checks.mjs`，由 `vibe-live-checks.test.mjs` 覆盖。空方框指宽 ≥ 30 且高 ≥ 20 的可见 `<rect>` 内没有真正可见文字的中心，也没有圆点（pin）的中心；分页隐藏的文字与箭头不计入检查，被编号替换而 `visibility:hidden` 的原文字参与文字越界/重叠与箭头压字检查，不参与空方框与圆点压字检查。全部页截图后在最后一页把图容器临时限制到 280px 宽，等重新排版稳定后再跑同一套几何检查并截图（名称加 `-narrow.png`，flow 讲解为 `03-explain-narrow.png`），窄宽度几何问题并入该次 `error` 并记入 JSON 的 `narrow_geometry`。matrix 按模型顺序执行，同一模型的笔记线默认并发 3 篇（`--parallel`，默认 3），线内按次数顺序执行；遇到 429、限流、瞬时上游错误或浏览器/页面关闭时在脚本内按递增退避重试（至多 3 次尝试，保留 `retry_errors` 与 `attempts`），浏览器断连时重建浏览器。

## 验证

```bash
./scripts/ci.sh frontend
```
