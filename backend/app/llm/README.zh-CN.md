# LLM

[English](README.md) · 简体中文

Endpoint 配置、Agent Provider 注册表、Profile、按用途默认 Profile、用途注册表、统一模型目录（`GET /api/settings/model-catalog`）、`GPTHandler` 门面和 `/api/config`、`/api/settings/agent-providers`、`/api/settings/profiles`、`/api/settings/model-defaults` 路由。模型调用经 [gateway](../gateway/README.zh-CN.md) 的授权 Endpoint、协议适配器与外部 Agent 来源；来源字符串由 `model_source.py` 解析，所有模型选择器读取 `model_catalog.py` 生成的同一份目录，聊天、note generation 与 paper reader 通过 handler 取得服务并传入 `CallAttribution`，用量记录在网关内完成。

## 文件

| 文件 | 职责 |
| --- | --- |
| `base_service.py` | `BaseGPTService` 公共接口（`generate_response`、`generate_response_stream`、消息格式化、图片编码；请求可传 `timeout` 截止）与 `reasoning_effort_for` |
| `gpt_handler.py` | `gpt_handler`（`GPTHandler`）：`get_endpoint_config`、`get_service_for_user`、`get_service_for_config`、`list_models`、`test_connection`、`generate_response*`，服务与探测都委托 [gateway](../gateway/README.zh-CN.md)；取服务与生成的方法要求传入 `attribution`（`CallAttribution`）。翻译由 `recipe_runner.complete` 在 `pi` 路径调用 `gpt_handler.generate_response`，带 `translation` 用途与任务号 |
| `endpoint_config_service.py` | `EndpointRuntimeConfig`、`SYSTEM_ENDPOINT`、账户 Endpoint 读写、输出上限校验。`allowed_endpoints` 返回账户列表，`canonical_endpoint_id` 归一化别名，`resolve_endpoint_for_dispatch` 校验派发选择，`get_endpoint_config` 解析调用目标 |
| `agent_provider_registry.py` | Agent Provider 注册表：`AgentProvider`（带 `unavailable_code`、握手声明的 `capabilities` 与用户设置；`description` 仅自定义 ACP 取目录值）、`CatalogModel`（带 `endpoint_id`、`thinking_options`、`hidden`、`added`）与 `ProviderOption`；内置 `pi`、daemon 目录中的外部 Provider 与用户设置（`enabled`、`hidden_models`、`additional_models`）；`list_agent_providers`、`get_agent_provider`、`update_provider_settings`（从 `additional_models` 移除且不在 daemon 目录的模型同时从 `hidden_models` 去掉）、`agent_unsupported_reason` 与 `require_agent_model`（自部署版下这些检查覆盖 Provider 是否启用、可用，模型是否可见，以及能力是否匹配） |
| `agent_provider_routes.py` | `/api/settings/agent-providers` 路由：列出 Provider 与保存单个 Provider 的设置 |
| `profile_store.py` | Profile、Provider 设置与用途默认的存储边界（SQLAlchemy 或 Data API）：`list_profiles`（按 `name`、`profile_id` 排序）、`get_profile`、`insert_profile`、`update_profile`、`delete_profile`（同一事务先把引用它的 `purpose_defaults.profile_id` 置空再删除）、`list_provider_settings`、`save_provider_settings`、`list_purpose_defaults`、`save_purpose_default`、`seed_purpose_default`（冲突时不覆盖） |
| `profile_service.py` | Profile 生命周期：`create_profile`、`update_profile`、`delete_profile`、`ensure_profile`；校验 Provider 存在、可用且启用，`pi` 的 Endpoint 与可见模型，外部 Provider 的模型、Mode 与 Thinking 选项及各字段长度（名称 120、Provider 64、Endpoint 64、模型 256、Mode 与 Thinking 128、系统提示 50000）；`ProfileNotFoundError`、`ProfileValidationError` |
| `profile_routes.py` | `/api/settings/profiles` 路由：`GET` 列表、`POST` 新建、`PUT /{profile_id}` 更新、`DELETE /{profile_id}` 删除 |
| `purpose_registry.py` | [用途与 Profile](#用途与-profile) 的 `PurposeDefinition` 和注册表。`register_purpose` 登记，`get_purpose`、`list_purposes` 查询，`unregister_purpose` 移除单项，`remove_plugin` 按插件撤销 |
| `model_source.py` | 来源字符串与 `(provider_id, endpoint_id)` 的唯一转换处：一次选择等于 `(provider_id, endpoint_id, model)`，与 `agent_profiles` 的三个字段一致；`pi` 来源的 `source` 是 Endpoint id，外部 Agent 来源是 `agent:<provider_id>`；`AGENT_SOURCE_PREFIX`、`PI_PROVIDER_ID`、`join_source(provider_id, endpoint_id)`、`split_source(source)`、`agent_source(provider_id)` 与 `agent_provider_id(source)`（只认 `agent:` 前缀，空值和非 `agent:` 字符串返回 `None`） |
| `model_catalog.py` | 服务端统一模型目录：`Block`（`code`、`reason`）、`CatalogEntry`（`id`、`label`、`thinking_options`、`blocked`）、`CatalogSource`（`source`、`provider_id`、`endpoint_id`、`label`、`kind`、`is_default`、`usable`、`code`、`reason`、`models`、`driver`）、`ModelCatalog.find` / `check(purpose_id, source, model)` 与 `load_model_catalog`。来源顺序为默认 Endpoint、其余 Endpoint、外部 Agent Provider（注册表顺序）；停用的来源仍列出并标记 `endpoint_disabled` 或 `provider_disabled`，启用但没有 Key 的非默认 Endpoint 标记 `endpoint_key_missing`，外部 Provider 不可用时沿用注册表的 `unavailable_code` / `unavailable_reason`。`models` 只含 `hidden=false` 的模型；`check` 对缺失来源和目录外模型返回 `source_missing` / `model_unavailable`，其余兼容规则集中在 `_purpose_block`（外部 Agent 用 `agent_unsupported_reason(provider, Capability(needs))`，按 `needs` 映射 `tools_unsupported` / `vision_unsupported` / `capability_unsupported`；Endpoint 模型检查 `purpose_allowed_models` 的 `model_restricted` 和 `needs="vision"` 的 `vision_unsupported`），`_blocked_purposes` 为当前账户可见的每个用途记录不能用的用途和原因 |
| `model_catalog_routes.py` | `GET /api/settings/model-catalog` 路由，需登录，返回当前账户的 `{"sources": [...]}`；每项字段与上表 `CatalogSource` 一致，模型带 `id`、`label`、`thinking_options`（`id`、`label`）与 `blocked`（用途 → `{code, reason}`） |
| `model_efforts.py` | 思考强度：`EFFORT_ORDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max")`（由弱到强）、`normalize_model`（小写、去掉最后一个 `/` 之前的部分、`.` 与 `:` 换成 `-`）与 `supported_efforts(model)`；查 `model_efforts.json` 时先精确匹配，再去掉日期后缀（`-[0-9]{8}$`）匹配，未知模型返回空元组；空字符串表示默认，请求中不发送 `reasoning_effort` |
| `model_efforts.json` | 模型思考强度表，键为归一化模型名，值为 `EFFORT_ORDER` 的子集；由 `scripts/update_model_efforts.py` 从 OpenRouter 模型列表生成（跳过带 `:` 的变体和 `~` 别名，带日期的模型同时登记无日期基名，同名取最新 `created`） |
| `model_defaults_service.py` | 按用途默认 Profile：读写 `purpose_defaults` 的 `profile_id`（空值表示自动选择），解析为 `ResolvedModelDefault`（含 `thinking`）；`pi` Profile 校验 Endpoint 存在且启用、模型在 Endpoint 模型列表与用途模型限制内；自部署版外部 Profile 校验 Provider 存在、启用、可用、模型可见且握手能力满足用途 `needs`，解析结果的 `endpoint_id` 为 `agent:<provider_id>`；用途没有保存可用的默认时沿 `fallback_purpose` 解析被跟随的用途并沿用它的失效说明；失效原因有 `provider_unsupported`、`provider_unavailable`、`endpoint_missing`、`endpoint_disabled`、`model_unavailable`，设置读取返回候选模型与 `InvalidatedModelDefault`，派发保持用户选择并用 `AgentProviderError` 或 `DispatchSelectionError` 说明下一步；自动选择只从 Endpoint 取模型；读写用途默认前把旧翻译设置幂等迁入 `ensure_profile` 并记录已检查（`translation` 行存在后不再读旧设置） |
| `model_defaults_schemas.py` | `/api/settings/model-defaults` 请求与响应模型：`ProfileDefaultUpdateRequest`（`profile_id`）、`DirectDefaultUpdateRequest`（`endpoint_id`、`model`、可选 `thinking`）；响应带 `profile_id`、`profile_name`、`endpoint_id`、`model`、`thinking`、`source` 与 `invalidated`，`source` 与失效 `reason`（`provider_unsupported` / `provider_unavailable` / `endpoint_missing` / `endpoint_disabled` / `model_unavailable`）为固定枚举；`provider_unsupported` 表示 Provider 不支持该用途所需能力，`provider_unavailable` 表示 Provider 停用、不可用或目录未加载 |
| `model_defaults_routes.py` | `GET /api/settings/model-defaults`、`PUT /api/settings/model-defaults/{purpose}` |
| `daemon_client.py` | 宿主机 Skiplec daemon 的 HTTP 客户端（协议 2）：握手返回 `provider_catalog`（2 秒超时，缺少目录时返回 `provider_catalog_missing`）、凭据文件读取、`run`/`stream`/`cancel`/`status`（完成的 run 带 `result`）、每个请求用新连接、NDJSON 事件解析、取消监听、超时与错误码映射（`provider_quota_exhausted`、`provider_permission_denied`、`capability_unsupported`、`provider_auth_error`、`provider_rate_limited`、`provider_unavailable` 等映射为 `AgentProviderError`）；`SKIPLEC_DAEMON_URL` 默认 `http://host.docker.internal:17890`，`SKIPLEC_DAEMON_CREDENTIAL_FILE` 默认 `/run/skiplec-daemon/daemon-credential`，`SKIPLEC_DAEMON_RUN_TIMEOUT_SEC` 默认 600 |
| `usage.py` | `Usage.from_provider` 与 `Usage.from_agent` 统一模型和 Agent 返回的输入、输出与缓存读写 token，按 `pricing` 计算 `cost_usd`。`Usage` 可相加，`total_tokens` 包含缓存用量 |
| `task_calls.py` | `list_task_calls` 从 `usage_events` 查询当前用户各任务实际调用成功的模型与 Endpoint（SQLAlchemy 或 Data API），每组汇总 `estimated` 与已报告 token 之和 `tokens`（全部未报告时为 `null`） |
| `config_routes.py` | `/api/config` 路由。读写数据库、解析 DNS 或请求上游模型目录的路由使用普通 `def`，由 FastAPI 在线程池中执行。目录无响应时，同一进程的其他请求照常返回 |
| `pricing.py` | `model_prices.json`（每 1M token 美元价：input / output / cache read / cache write）的查询 `model_price` 与计价 `usage_cost`；价表之外的模型没有价格，网关在平台 Endpoint 上拒绝它 |
| `translation.py` | 论文翻译使用的 `translate_step` 和 `translation_call`，负责提示词、分段、公式保护、译文校验与异常映射。`source_hash_for_text` 返回原文的 SHA-256 |
| `translation_errors.py` | 翻译异常层次：`TranslationError(RuntimeError)`，`RejectedReplyError(TranslationError)` 表示回复不可用作译文，`EmptyTranslationError(RejectedReplyError)` 表示待重译的论文块没有原文；`formula_guard.FormulaError` 继承 `RejectedReplyError` |
| `formula_guard.py` | 翻译共用的公式占位与校验：`find_formulas` 按前端 `protectMath` 与阅读态规则定位公式（共用样例 `tests/llm/note_formulas.json`）；`$…$` 内顶层含中文时，两侧内沿都不是空白且不是金额就按公式保护，两侧内沿有空白的算正文；含 LaTeX 结构的内容不算金额，不带结构的中文内容含中文标点、以数字开头或后接字母数字时是文字，以中文标点开头且不含 LaTeX 结构的内容也是文字，去掉首尾空白后为数字（可含 `.`、`,` 与 `k`/`m`/`b` 量级字母）或大写变量名（可带前导下划线，随后两个大写字母开头、至少 3 个字符）后接标点的内容，在两侧内沿都非空白且结尾 `$` 位于文末、表格单元格末尾，或其后为空白、右括号、标点、`|$` 时是公式，其余情况是文字。`protect` 把公式换成 `⟦F1⟧`… 占位符。`restore` 校验每个占位符恰好一次且留在能渲染公式的位置；去掉占位符后的回复里，代码与网址外的字面 `$`（含已转义的；`$` 后隔空格跟数字或 `$.5` 的金额写法不计）多于原文公式外的字面 `$` 时失败，否则把回复里的字面 `$` 全部转义，再检查转义后的文本没有新增 `\(`、`\[` 或裸环境公式，并把占位符原样换回公式，最终公式与原文逐字一致；不满足时抛消息为 `Translation did not keep the formulas intact` 的 `FormulaError`，具体原因（占位符与计数）记 warning 日志 |
| `url_security.py` | `validate_provider_base_url` / `validate_provider_models_url`：拒绝可被用作 SSRF 代理的 URL |

## 接入

### Endpoint 列表与默认值

- 自部署版（`APP_MODE=local`）的每个账户都能在 Settings → Models（设置 → 模型）管理自己的完整列表。列表来自 `llm_provider_configs` 中该账户 `deleted_at IS NULL` 的行，`provider_id` 是 Endpoint ID。没有 `openrouter` 行时补入 `SYSTEM_ENDPOINT`，初值为 OpenRouter、`openai_chat`、`https://openrouter.ai/api/v1`、`openrouter/auto`、空模型列表和空 Key。每行保存完整配置，环境变量只在[升级迁移](../persistence/README.zh-CN.md)时参与初始化。
- OpenRouter 是唯一的系统 Endpoint（`is_system=true`），名称和协议固定，始终保留。Key、Base URL、模型、启停、排序和默认选择都可调整。前端 `ENDPOINT_PRESETS` 只预填创建表单。每个实例独立保存协议 `driver`，取值为 `openai_chat`（Chat Completions）或 `openai_responses`（Responses API）。
- 默认 Endpoint 为 `is_active=true` 的行，缺省为 OpenRouter。在设置中停用默认 Endpoint 时须同时选定接替者。升级前所有 Endpoint 都已停用的账户，默认为停用的 OpenRouter：未指定 Endpoint 的模型调用返回 `endpoint_disabled`，语音转写、论文解析和其他 Endpoint 照常可用，启用它或另选默认即可恢复。其余 Endpoint 的 `enabled` 独立于默认选择。先按 `sort_order` 升序列出有序号的行，其余保留原有相对顺序。
- 删除或停用默认 Endpoint 时，同一请求用 `successor` 指定另一个 Endpoint。服务端在同一事务里启用接替者并将它设为默认。原 Endpoint 上的 Profile、用途默认和已有任务保留对原 ID 的引用。
- **Key 与地址** 通过 `_enforce_key_binding` 校验。有已存 Key 时，只有 Base URL 同源（协议、主机、有效端口一致）才能省略 `api_key` 沿用它。更换来源或清空地址要同时提交新 Key 或空串清除，校验和写入在同一事务中完成。自部署版要求填写 Base URL，允许 HTTP、回环与内网地址。可选的 Models URL 必须与 Base URL 同源。
- **连接测试**：不传 `model` 时只读取模型目录，不发送生成请求；目录成功时说明连接可用并提示可选模型实测，目录读不到时提示选择模型实测。传 `model` 时向该模型发送一次生成探测，由网关记录用量（用途 `connection_test`）；Responses API 直接探测所选模型，Chat Completions 在目录检查后探测所选模型，目录读不到时继续探测。鉴权失败（401/403）返回鉴权错误。

### 配置接口

以下路由以 `/api/config` 为前缀。

| 路由 | 行为 |
| --- | --- |
| `GET /endpoints` | 返回 `active_endpoint_id` 和 `endpoints`，含 ID、显示名、协议、地址、默认模型、模型列表、状态和输出上限。Key 只返回 `api_key_configured` 与 `api_key_hint`（至少 8 个字符时提示末 4 位）。 |
| `POST /endpoints` | 按 ID 新建或更新。`is_active=true` 同时设为默认。ID 在废纸篓里或要把停用的 Endpoint 设为默认时返回 409，地址或 Key 绑定校验失败返回 400 |
| `PUT /endpoints/order` | `endpoint_ids` 中的 ID 按提交顺序排在最前，其余顺序保持。重复 ID 返回 400，未知 ID 返回 404 |
| `POST /endpoints/{id}/activate` | 设为默认。停用时返回 409 |
| `POST /endpoints/{id}/enabled` | 请求体含 `enabled`，停用默认时还要提供 `successor`，缺少时返回 409 |
| `DELETE /endpoints/{id}` | 删除默认时用查询参数 `successor`，缺少时返回 409。删除 OpenRouter 返回 400，未知 ID 返回 404。软删除写入 `deleted_at` 和 `is_active=false`，重复删除废纸篓中的 ID 同样返回 `deleted`、`active_endpoint_id`。恢复和彻底删除见[废纸篓](../notes/README.zh-CN.md#废纸篓) |
| `GET /endpoints/{id}/models` | 获取模型目录。 |
| `POST /endpoints/{id}/test` | 不传 `model` 时只读模型目录，免费；可选的 `model` 须在已选模型内，传了就向它发送一次探测，由网关按 `connection_test` 记录用量。目录读不到且未传 `model` 时返回连接失败和选择模型实测的提示，鉴权失败（401/403）返回鉴权错误。返回 `success`、`message`、`latency_ms` 和 `model` |
| `GET /task-calls` | 接受 1–10 个同名查询参数 `task_id`。返回 `calls`，按任务、模型、实际 Endpoint 汇总当前用户成功调用，组内任一次用量为估算时 `estimated=true`；`tokens` 为组内已报告的 input、output、cache 读写 token 之和，全部未报告的组为 `null` |
| `GET /announcement` | 公开公告 |

### 模型目录与思考强度

- **目录接口** `GET /api/settings/model-catalog`（需登录）返回当前账户的 `{"sources": [...]}`。每个 source 含 `source`、`provider_id`、`endpoint_id`、`label`、`kind`（`endpoint` / `agent`）、`is_default`、`usable`、`code`、`reason`、`driver` 与 `models`；每个 model 含 `id`、`label`、`thinking_options`（`[{id, label}]`）与 `blocked`（只列不能用的用途，每项 `{code, reason}`）。来源顺序为默认 Endpoint、其余 Endpoint（现有顺序）、外部 Agent Provider（注册表顺序）。停用的来源仍列出并置 `usable=false`（`code` 为 `endpoint_disabled` 或 `provider_disabled`），供解释已保存的选择；选择器不列出它们。启用但没有 Key 的非默认 Endpoint 为 `endpoint_key_missing`，外部 Provider 不可用时 `code` 与 `reason` 沿用注册表的 `unavailable_code` / `unavailable_reason`。`models` 只含 `hidden=false` 的模型。
- **来源与身份** 一次选择等于 `(provider_id, endpoint_id, model)`，与 `agent_profiles` 的三个字段一致，另可带 `thinking`。`source` 是 `(provider_id, endpoint_id)` 的唯一字符串写法：`pi` Provider 的 `provider_id="pi"`、`endpoint_id` 是 Endpoint id、`source` 就是该 Endpoint id；外部 Agent 的 `provider_id` 是 Provider id、`endpoint_id` 为空、`source="agent:<provider_id>"`。请求、任务与会话里的 `provider` 字段都保存 `source`，`model_source.py` 是唯一转换处。拿到模型名却没有来源时按来源未知处理，请用户重选。
- **兼容规则** 集中在 `model_catalog.py`：`ModelCatalog.check(purpose_id, source, model)` 复用 `_purpose_block` / `_blocked_purposes` 的同一判定，缺失来源返回 `source_missing`，目录外模型返回 `model_unavailable`。`load_model_catalog` 从 `list_purposes()` 过滤掉该账户停用的插件用途，`_blocked_purposes` 遍历剩余用途，`blocked` 只列不能用的用途，`code` 取 `tools_unsupported`、`vision_unsupported`、`capability_unsupported` 或 `model_restricted`。外部 Agent 来源按 `agent_unsupported_reason(provider, Capability(definition.needs))` 判断能力；Endpoint 来源先检查 `purpose_allowed_models`（非管理员且 `platform_note_models=True` 时限定为线上 `platform_model_ids()` 或自部署版 `USER_NOTE_GENERATION_MODELS`），再检查 `needs="vision"` 时模型是否接受图片（`vision_unsupported`）。
- **用途与来源** 目录包含当前账户可用的用途（含 `defaultable=False` 的 `slide_parsing`、`lecture_parsing`）：

| 用途 | `needs` | 平台笔记模型限制 | 默认 | Endpoint 来源 | 外部 Agent 来源 |
| --- | --- | --- | --- | --- | --- |
| `chat` | `tools` | 无 | 可设默认 | 全部可见模型 | 阻断 `tools_unsupported` |
| `note_generation` | `chat` | 非管理员限笔记生成模型列表 | 可设默认 | 列表外 `model_restricted` | 文本模型可用 |
| `translation` | `chat` | 无 | 可设默认 | 全部可见模型 | 文本模型可用 |
| `knowledge_suggestion` | `chat` | 非管理员限笔记生成模型列表 | 可设默认，`fallback_purpose="note_generation"` | 列表外 `model_restricted` | 文本模型可用 |
| `vibe_study` | `tools` | 无 | 可设默认 | 全部可见模型 | 阻断 `tools_unsupported` |
| `cheatsheet` | `chat` | 非管理员限笔记生成模型列表 | 可设默认 | 列表外 `model_restricted` | 文本模型可用 |
| `slide_parsing`、`lecture_parsing` | `vision` | 无 | 不可设默认 | 不看图模型 `vision_unsupported` | 握手未声明 `images` 时 `vision_unsupported` |

- **思考强度** 表保存在 `model_efforts.json`，由 `scripts/update_model_efforts.py` 从 OpenRouter 模型列表生成（命令 `uv run --with 'httpx[http2]' python scripts/update_model_efforts.py`，`--source` 可读取本地 JSON）。`model_efforts.py` 的 `EFFORT_ORDER` 是 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`（由弱到强），`supported_efforts(model)` 返回该模型支持的子集，未知模型返回空元组；空字符串表示默认，请求中不发送 `reasoning_effort`。目录里 Endpoint 模型的 `thinking_options` 来自 `supported_efforts(model)`，外部 Agent 模型用握手目录中模型自己或 Provider 的 `thinking_options`。
- **知识点建议用哪个模型** `learning/suggestion_tasks.py` 的 `_scan_model` 按顺序取值：用户为 `knowledge_suggestion` 保存过默认 Profile 时用该用途默认；否则跟随写出这篇笔记的来源和模型，`document_parsing/helpers.py` 的 `saved_writer_selections` 把该笔记的 `NOTE_GENERATION` 与 `NOTE_ENRICHMENT` 任务按创建时间从新到旧排列，跳过 `failed` 与 `cancelled` 的任务，取第一条给出模型和来源的任务：`NOTE_GENERATION` 任务依次取 `outline_review.chapter_model` / `chapter_provider`（外部 Agent 只写提纲时由这个 Endpoint 写章）、`chapter_selection`、`note_selection`，`NOTE_ENRICHMENT` 任务取 `workflow`；分步重新生成只在重跑笔记步骤时写入 `note_selection`，只重跑资料解析的任务没有写稿记录，继续看更早的写稿任务；没有可用写稿任务时用 `knowledge_suggestion` 默认（`fallback_purpose="note_generation"`，即跟随笔记生成默认），模型为空时回落 `USER_NOTE_GENERATION_MODELS[0]`。选出的来源和模型经 `resolve_endpoint_for_dispatch` 与 `validate_user_model_access(..., "note_generation", ...)` 校验并派发。

### 派发与调用

- **生成派发** 由 `resolve_endpoint_for_dispatch` 校验。自部署版省略 Endpoint 时将派发当时的默认 ID 写入任务，执行和重试沿用这个 ID。显式选择的 Endpoint 必须存在、属于当前账户且启用，指定模型时还要在该 Endpoint 的 `model_ids` 中。`model=None` 时只检查 Endpoint。`needs` 指定这一步需要的能力（默认 `Capability.CHAT`）；外部 Agent 来源走 `require_agent_model` 并按 `agent_unsupported_reason` 检查 Provider 启用、可用、模型可见与所需能力（`CHAT` 始终支持，`VISION` 看握手 `capabilities.images`，`TOOLS` 拒绝），返回规范化的 `agent:<provider_id>`；不支持的能力返回带原因和下一步的 `AgentProviderError`。
- **派发错误** 由 `DispatchSelectionError` 统一返回 HTTP 422，`detail` 含 `code`、英文 `message`、规范化的 `endpoint_id` 与请求的 `model`。Endpoint 不存在、在废纸篓中或账户不可见时为 `endpoint_missing`，停用时为 `endpoint_disabled`，模型未选时为 `model_unavailable`。废纸篓和停用状态分别提示恢复或启用，也可以改选其他 Endpoint。检查只读取已保存的配置，上游目录变化由首次实际调用反馈。
- **来源字符串与失败保持** 来源由 `model_source.py` 判定：`agent:<provider_id>` 是外部 Agent 来源，其他非空字符串是 Endpoint id，空值走默认 Endpoint。网关 `get_endpoint_config` 对外部来源返回 `driver="agent_daemon"` 的配置，`PreparedChat.complete/stream` 交给 [gateway](../gateway/README.zh-CN.md) 的 `agent_provider.py`。Provider 停用、不可用、模型不可见或能力不足时保持用户选择，返回 `AgentProviderError` 的明确原因与下一步（启用 Provider、启动 daemon、改选 Profile 或 Pi 模型、重试），不切换到其他 Provider 或 Endpoint。
- **外部 Agent 的重试** 由 `AgentProviderError.resend_is_safe` 判定，依据是否送达和错误码。连接没建立、daemon 并发已满（`concurrency_limit`）或对方明确限流（`rate_limited`、`provider_rate_limited`）时，请求没有执行，调用方自动重试。请求已送达而结果未知时（返回途中断开、流没有 `result` 就结束、超时、`provider_error`），调用停下并说明原因，由用户点重试。断开和等待 daemon 超时的错误带 `run_id`，用户重试时网关先凭它取回原来那次的结果，daemon 在内存里保留结果 1 小时；取不到时重新运行。
- **调用授权** 网关经 `get_endpoint_config` 按账户和指定 ID 重新解析 Endpoint。自部署版遇到已删除、已停用或配置不全的目标时明确报错，修复该连接或重新选择后可重试。
- **Effort** Chat、Vibe Study 讲解与分支通过 `TurnPlan.effort` 传递所选思考强度。未指定时，讲解与分支按 `minimal_reasoning_effort` 取供应商与模型的默认档位。复述批改使用 `reasoning_effort_for(model, "low")`。`learning/model_call.py` 先使用 `purpose_registry` 声明的 `reasoning_effort`（如 `knowledge_suggestion` 固定 `"low"`），否则用 `reasoning_effort_for(model, "low")`，上游因该参数返回 400 时去掉它重试一次。[Runner](../kernel/README.zh-CN.md#recipe-与-goal) 的 `recipe_runner.complete` 在内置路径上只为 `claude*` 模型发送非空 `reasoning_effort`。`shared.agents_bridge` 用同一函数设置 Node agent 的 `effort`，其余模型为 `off`。流式 `[USAGE]` 含 `prompt_tokens`、`completion_tokens`、`call_id`、本次积分 `amount`，以及上游返回时的 `cached_tokens`；外部 Agent 的流式 `[USAGE]` 优先使用 Provider 报告的 `total_tokens`，否则取 `input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens` 中已报告项之和。总数和四项都未知时省略 `total_tokens`。只报告总数时，单篇正文步骤使用该总数，`usage_events` 的四项 token 均为 SQL NULL，金额为 0。
- **服务构造** `get_service_for_user` 与 `get_service_for_config` 返回 [gateway](../gateway/README.zh-CN.md) 的 `GatewayChatService`。网关校验连接地址、协议与能力，凭据来自授权的 Endpoint 配置。

### 用途与 Profile

- **用途注册表**：每个可绑定默认 Profile 的用途在 `purpose_registry` 注册一个 `PurposeDefinition`：`purpose_id` 匹配 `^[a-z][a-z0-9_]{0,31}$`；`platform_note_models=True` 表示非管理员只能使用笔记生成模型列表（自部署版的 `USER_NOTE_GENERATION_MODELS`）；`needs` 声明该用途需要的能力（`chat` / `vision` / `tools`，默认 `chat`）；`fallback_purpose` 指定没有保存默认时跟随的用途，`reasoning_effort` 是该用途随请求发送的推理强度，`defaultable=False` 的用途出现在统一模型目录但不在设置页列默认。`purpose_registry` 自身注册 `chat`（`needs="tools"`）、`note_generation`、`translation`、`knowledge_suggestion`（从笔记建议知识点，`platform_note_models=True`、`fallback_purpose="note_generation"`、`reasoning_effort="low"`）、`slide_parsing`、`lecture_parsing`（`needs="vision"`、`defaultable=False`）、`cheatsheet`（`platform_note_models=True`）与 `vibe_study`（`needs="tools"`），API 和 worker 因此看到同一份目录。相同定义重复注册是幂等的，同 id 不同定义抛 `ValueError`；`unregister_purpose` 在用途不存在时也成功。跟随的用途所存 Profile 失效时，设置页与派发沿用同一失效原因。
- **插件用途**。宿主把 `Purpose.id` 登记为 `purpose_id`。`PurposeDefinition.plugin` 保存归属，`usage_label` 提供按语言区分的用量名称，`system_prompt`、`tools` 和 `on_finish` 分别提供回合默认提示、Operation 名称和完成后的处理工具。内置用途的插件 ID 为空串。停用后模型目录与默认设置按账户隐藏这些插件用途。
- **插件模型选择**。[purpose_model](../learning/model_call.py) 在 `model.invoke` 和 `agent.start` 派发前解析模型与来源。省略模型时读取用途默认，默认模型为空时取 `USER_NOTE_GENERATION_MODELS` 的第一项。`defaultable=False` 要求显式指定模型。显式 `provider` 优先于默认来源。派发时检查 `needs`，线上版或 `platform_note_models=True` 时另查笔记模型权限。会话还会检查外部来源的工具能力。
- **按用途默认 Profile**（前缀 `/api/settings`，需登录）：`GET /model-defaults` 返回 `{"defaults": {<purpose>: {...}}}`，包含当前账户可设默认的各用途的 `profile_id`、`profile_name`、`endpoint_id`、`model`、`thinking`、`source`（`saved` / `fallback`）与 `invalidated`（`null` 或 `{profile_id, profile_name, endpoint_id, model, reason}`，`reason` 为 `provider_unsupported` / `provider_unavailable` / `endpoint_missing` / `endpoint_disabled` / `model_unavailable`）。`purpose_defaults` 每行保存一个 `profile_id` 或 SQL NULL（自动选择）。自部署版接受 `pi` 与外部 Provider 的 Profile：`pi` Profile 校验 Endpoint 存在且启用、模型在 Endpoint 模型列表与用途模型限制内；外部 Provider Profile 校验 Provider 存在、启用、可用、模型可见，且握手能力满足用途 `needs`，解析结果的 `endpoint_id` 为 `agent:<provider_id>`、`source=saved`。校验失败时设置读取给出 `invalidated` 原因，`knowledge_suggestion` 等带 `fallback_purpose` 的用途在自身没有可用保存值或保存值失效时解析被跟随的用途，并沿用它的失效说明；派发保持用户选择并由 `AgentProviderError` 或 `DispatchSelectionError` 返回对应状态码（Provider 不可用 503，其余来源、能力或模型失效 422）与下一步说明。自动选择按顺序先取启用的默认 Endpoint，再取其余已启用且有 Key 的 Endpoint，使用其中第一个满足用途模型限制的模型；没有可用模型时返回空字符串的 `endpoint_id` 与 `model`，不会自动选择外部来源。`PUT /model-defaults/{purpose}` 的请求二选一：`{profile_id: str|null}`（null 回到自动选择；外部 Profile 按同样规则校验），或 `{endpoint_id, model, thinking?}`（功能内「设为默认」，`endpoint_id` 接受来源字符串，服务端用 `ensure_profile(source, model, thinking)` 取得对应 Profile，`thinking` 为空表示模型默认）。未知用途 404，请求或校验失败 422；成功返回与 `GET` 相同的完整响应。自部署版保存的 Profile 在 Endpoint 恢复启用、Provider 恢复可用或模型恢复可见后继续生效；删除 Profile 在同一事务把引用它的用途置回自动选择。首次读取全部默认、解析 `translation` 或保存任何用途默认时，把旧翻译 JSON 中的 Endpoint 与模型经 `ensure_profile` 幂等迁入 `translation` 默认，缺失时以 `profile_id=NULL` 记录已检查，之后不再读旧设置。
- **Agent Provider 注册表**（前缀 `/api/settings`，需登录）：`GET /agent-providers` 返回 `{"providers": [...]}`，每项含 `provider_id`、`label`、`description`、`extends`（`pi` / `claude` / `codex` / `antigravity` / `acp`）、`enabled`、`available`、`unavailable_reason`、`unavailable_code`、`models`（每项含 `id`、`label`、`endpoint_id`、`thinking_options`、`hidden`、`added`）、`modes`、`thinking_options` 与 `capabilities`（`images`、`structured_output` 为 `native` 或 `prompted`、`streaming`）。`description` 只在自定义 ACP 带 daemon 目录写入的说明时非空；`pi` 与内置外部 Provider 为空串，内置说明由前端按 `provider_id` 翻译。列表顺序是 `pi`、内置外部 Provider（`claude`、`codex`、`antigravity`）、自定义 ACP Provider（按 id 排序）。自部署版 `pi` 的模型来自所有已启用且对用户可用的 Endpoint 的模型列表，`endpoint_id` 标明模型所在 Endpoint，模型名即标签，不设 Mode 与 Thinking；`pi` 的隐藏与追加模型通过 Endpoint 设置中的模型列表调整。外部 Provider 的模型、Mode、Thinking 与能力目录只有一个来源：daemon 握手中的 `provider_catalog`；内置外部 Provider 始终列出，自定义 ACP Provider 只在目录解析成功时列出。daemon 不可达、超时或返回非法目录时，三个内置外部 Provider 保留在列表中、`available=false`，`unavailable_code` 为 `provider_unavailable` / `timeout` / `invalid_catalog` 等 daemon 错误码（其余如 `unauthorized`、`provider_catalog_missing`、`protocol_version_mismatch` 与其他 daemon 错误码原样透传），`unavailable_reason` 保留英文原文，模型只保留用户追加的条目，Mode 与 Thinking 为空，能力为 `images=false`、`structured_output="prompted"`、`streaming=false`；目录缺少某个内置 Provider 时该 Provider 不可用且 `unavailable_code=not_reported`；可用时 `unavailable_code` 为空串。用户设置保存在 `agent_provider_settings`：`enabled` 默认 true，`hidden_models` 把目录模型或追加模型标为 `hidden=true`，`additional_models` 为尚未出现的模型追加条目（标签为模型 id、`added=true`、带 Provider 级 Thinking 选项）；隐藏模型仍在列表中，但不能用于新建或更新 Profile。`PUT /agent-providers/{provider_id}` 请求 `{enabled?, hidden_models?, additional_models?}`，省略的字段保持原值，三个都省略时只返回当前 Provider；列表字段每项为去空白后的非空字符串、最多 256 字符、去重后最多 200 条；未知 `provider_id` 404，校验失败 422，`pi` 422（模型由 Endpoint 设置管理）；成功返回更新后的单个 Provider。从 `additional_models` 移除模型时，若该模型不在 daemon 目录（daemon 离线时按本次移除的 id 判断），同时从 `hidden_models` 去掉，再次追加时可见。
- **Profile**（前缀 `/api/settings`，需登录）：`GET /profiles` 返回 `{"profiles": [{profile_id, name, provider_id, endpoint_id, model, mode, thinking, system_prompt}]}`，按 `name`、`profile_id` 排序。`POST /profiles` 用去掉 `profile_id` 的同一组字段创建 Profile（`profile_id` 为 32 位十六进制 uuid，`name`、`provider_id`、`model` 必填，其余默认空串），返回单个 Profile；`PUT /profiles/{profile_id}` 以同样字段整体更新并返回单个 Profile，未知 id 404；`DELETE /profiles/{profile_id}` 成功 204 且引用它的用途回到自动选择，未知 id 404；校验失败 422。`profile_service` 要求 Provider 存在、可用且启用，名称去空白后非空且最多 120 字符，Provider id 最多 64，模型最多 256，Mode 与 Thinking 最多 128，系统提示最多 50000。`pi` 的 `endpoint_id` 经 `canonical_endpoint_id` 规范化且最多 64，模型必须在该 Provider 的模型列表中、`endpoint_id` 一致且 `hidden=false`；外部 Provider 的 `endpoint_id` 必须为空，模型必须可见，`mode` 与 `thinking` 非空时必须出现在目录选项内（目录未给选项时不限制）。`ensure_profile(clerk_user_id, source, model, thinking="")` 按 `source` 经 `split_source` 解析 Provider 与 Endpoint，支持 `pi` 与外部 Provider：`pi` 的 Endpoint 经 `canonical_endpoint_id` 规范化并校验 `thinking` 在 `supported_efforts(model)` 内，外部 Provider 的 Endpoint 为空；名称为“Provider 前缀 + 模型 + thinking 后缀”（`pi` 无前缀，外部 Provider 用 `<label> · `，`thinking` 非空时追加 ` · <thinking>`），截断到 120 字符；在 `profile:<clerk_user_id>` 命名锁内复用或新建 `mode`、`system_prompt` 为空且 `(provider_id, endpoint_id, model, thinking)` 相同的 Profile。用途默认可引用通过校验的 `pi` 与外部 Provider Profile。
- **外部 Agent 来源**。自部署版的外部 Agent 来源字符串为 `agent:<provider_id>`（如 `agent:claude`、`agent:codex`、`agent:antigravity` 或自定义 ACP 的 `agent:<id>`），由网关 `agent_daemon` 协议适配器使用宿主机登录；支持功能和选择入口见[外部 Agent 来源](#外部-agent-来源)。
- **扩展点**：新增模型来源协议时在 [gateway](../gateway/README.zh-CN.md) 增加协议适配器，补充来源解析、配置解析、URL 校验、能力标注与测试；新增外部 Agent Provider 时在 daemon 的 `src/providers/catalog.ts` 发布带 `status` 与 `capabilities` 的目录描述符，并在 `gateway/agent_provider.py` / `daemon_client` 补充协议、图片、结构化输出、流式、取消与失败测试；新增可按用途设默认的功能时，在 `purpose_registry.py` 调用 `register_purpose` 注册用途并声明 `needs`，统一模型目录与模型选择器随即列出该用途，`defaultable=False` 的用途只出现在目录阻断信息里，不列在设置页默认。
- **翻译步骤**。论文翻译用 `translate_step` 声明按块展开的 `translate` 步骤，每块由 `translation_call` 构造一个 [`SharedCall`](../kernel/README.zh-CN.md#逐个结果加锁的-sharedcall)。Runner 负责模型调用、结果复用和失败共享。步骤设 `temperature=0.1`、`max_tokens=None`、`attempts=1`。上游可能对失败的调用收费，每个片段只尝试一次，失败的块由用户点击重试。
  - `translation_messages` 使用 bilingual_book_maker 的提示词与 Markdown 规则（MIT，见[第三方声明](../../THIRD_PARTY_NOTICES.md)），追加保留公式占位符的要求。`zh-CN` 和 `en` 分别填入 `Simplified Chinese` 和 `English`，其余语言原样填入。原文用 `<text>…</text>` 包裹，内部同名标签转义。`_read_reply` 去掉包裹回复的一对标签或单独出现在首尾的起止标签，再还原转义。
  - `work(ask)` 先用 `formula_guard.protect` 保护公式。空文本按拒收处理，去掉占位符后没有字母的块直接返回原文。其余文本按 12 000 字符在段句边界切分，保持占位符完整。各片段依次经 `ask` 翻译，以空行连接后由 `ProtectedText.restore` 校验并还原公式。
  - Runner 拒收空回复、截断和拒答。翻译步骤还拒收剥掉标签后为空、短片段回复过长（原文至多 40 字符，回复超过 `100 + 3 × 原文长度` 字符）及公式校验失败的结果。响应里没有消息时，翻译也按空回复拒收，同批其他块继续。任一片段被拒，整块失败。论文生成按块返回 `failures`，单块重译由 `translation_errors` 将拒收转成 `RejectedReplyError`。
  - 上游 HTTP 200 的 `error` 字段存在且不为 `null`（包括 `{}`）时，网关抛出 `UpstreamError`，翻译接口返回 502 与 `Upstream returned an error`。`translation_errors` 透传调用原有的 HTTP、Endpoint 和模型定价异常，其余 `CallFailed` 转为 `TranslationError`。计费拦截与存储错误由应用处理。

### 外部 Agent 来源

自部署版的外部 Agent 来源字符串为 `agent:<provider_id>`，Endpoint 继续使用自己的 id；裸 `claude`、`codex` 是普通 Endpoint id。来源由 `model_source.py` 解析，网关 `get_endpoint_config` 对外部来源返回 `driver="agent_daemon"` 的配置，`PreparedChat.complete/stream` 交给 [gateway](../gateway/README.zh-CN.md) 的 `agent_provider.py`。外部 Provider 可在注册表、Profile、用途默认和任务请求的 `provider` 字段中选择；外部 Profile 的 `provider_id` 是外部 Provider id、`endpoint_id` 为空。

能力由 daemon 握手的 `capabilities` 声明：`images` 决定 `VISION`，`structured_output` 为 `native`（Claude Code、Codex）或 `prompted`（ACP），`streaming` 决定是否支持流式返回。外部 Provider 每次只运行一个一次性 run，不执行 Skiplec 的工具循环，`Capability.TOOLS` 一律拒绝。失败时保持用户选择，返回 `AgentProviderError` 的具体原因和下一步（启用 Provider、修复登录、启动 daemon、改选 Profile 或 Pi 模型、重试），不切换到其他来源。

#### 功能 × Provider 支持情况

| 功能 | 需要的能力 | Claude Code | Codex | Antigravity（Google 登录） | Antigravity（LLM 网关） | 自定义 ACP | 用户在哪里选来源 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 单篇笔记（`single` 模式、`/generate-note`、`/generate-html-note`、`/generate-note-stream` 与 `-v2`） | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | 请求 `provider` + `model`（`agent:<id>`）或 `note_generation` 默认 Profile |
| 分章大纲（提纲生成） | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | `/generate-note-stream` 的 `provider`/`model`（外部来源还须 `chapter_model`，可选 `chapter_provider`）或 `note_generation` 默认 Profile |
| 分章写作（写章） | 工具循环（TOOLS） | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | `chapter_provider`/`chapter_model` 或 `note_generation` 默认 Profile；写章由内置 `pi` 执行 |
| 单步生成：大纲 | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | 重新生成请求的 `provider`/`model` 或 `note_generation` 默认 Profile |
| 单步生成：写章/修块 | 工具循环（TOOLS） | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | 重新生成请求的 `provider`/`model` 或 `note_generation` 默认 Profile；由内置 `pi` 执行 |
| 单步生成：课件/录屏解析 | 看图（VISION） | 支持 | 支持 | 支持（握手声明 `images`） | 不支持：需要看图（LLM 网关模式不转发图片） | 握手声明 `images` 时支持 | 课件/录音解析表单的 `provider`/`model`；重新生成沿用解析任务的来源 |
| 补充录音 | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | `/notes/{task_folder}/enrich` 的 `provider`/`model` 或 `note_generation` 默认 Profile |
| 质量检查（`artifact.score` 的 `note.final`） | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | 评分请求的 `provider`/`model`（`note_generation` 模型权限） |
| 图片说明与重试（课件/录屏配图、`retry-images`） | 看图（VISION） | 支持 | 支持 | 支持（握手声明 `images`） | 不支持：需要看图（LLM 网关模式不转发图片） | 握手声明 `images` 时支持 | `retry-images` 的 `provider`/`model`；笔记生成内的图片描述沿用该次笔记来源与 `note_generation` 默认 Profile |
| 课件解析 | 看图（VISION） | 支持 | 支持 | 支持（握手声明 `images`） | 不支持：需要看图（LLM 网关模式不转发图片） | 握手声明 `images` 时支持 | 上传表单的 `provider`/`model`（`slide_parsing` 模型权限） |
| 录屏截图解析 | 看图（VISION） | 支持 | 支持 | 支持（握手声明 `images`） | 不支持：需要看图（LLM 网关模式不转发图片） | 握手声明 `images` 时支持 | 上传或重试表单的 `provider`/`model`（`lecture_parsing` 模型权限）；纯转写重试不调用该模型 |
| 速查表 | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | 生成请求的 `provider`/`model` 或 `cheatsheet` 默认 Profile |
| 小测生成与判分 | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | `note_generation` 默认 Profile（请求没有 `provider` 字段） |
| 查找关系 | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | `note_generation` 默认 Profile（请求没有 `provider` 字段） |
| 知识点讲解（生成与重新生成解释） | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | `note_generation` 默认 Profile（请求没有 `provider` 字段） |
| 知识点建议（笔记扫描抽取） | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | `knowledge_suggestion` 默认 Profile；没保存默认时跟随写出这篇笔记的来源和模型（见[模型目录与思考强度](#模型目录与思考强度)），没有可用写稿任务时跟随 `note_generation` 默认 Profile（请求没有 `provider` 字段） |
| Vibe Study 讲解、深学、追问与复述批改 | 用途要求工具循环（TOOLS） | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | `vibe_study` 默认 Profile 或面板选择的 Endpoint 模型。提交回合时按 `TOOLS` 拒绝外部来源并提示原因。 |
| Chat（含标题生成） | 工具循环（TOOLS） | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | 不支持：需要工具循环 | `/api/conversations/{id}/turns` 的 `provider`/`model` 或 `chat` 默认 Profile；外部来源在派发按 `TOOLS` 拒绝 |
| 论文翻译 | 文本（CHAT） | 支持 | 支持 | 支持 | 支持 | 支持 | `paper.translate_blocks` 的 `provider`/`model`（外部来源传 `provider=agent:<id>`）或 `translation` 默认 Profile |
| 录音转写 | 固定服务（STT） | 不支持：固定服务 | 不支持：固定服务 | 不支持：固定服务 | 不支持：固定服务 | 不支持：固定服务 | 自部署版在「设置 → 模型 → 录音转写」选择 Endpoint 与模型；不经 Agent 来源 |
| 论文解析（MinerU） | 固定服务（DOCUMENT_PARSE） | 不支持：固定服务 | 不支持：固定服务 | 不支持：固定服务 | 不支持：固定服务 | 不支持：固定服务 | `MINERU_API_BASE_URL` 与 `MINERU_API_TOKEN` 或用户保存的 token；不经 Agent 来源 |
| 模型目录与连接测试 | 文本（CHAT，仅 Endpoint） | 不支持：仅 Endpoint 配置 | 不支持：仅 Endpoint 配置 | 不支持：仅 Endpoint 配置 | 不支持：仅 Endpoint 配置 | 不支持：仅 Endpoint 配置 | Endpoint 设置（`/api/config/endpoints`）；外部 Provider 的模型来自握手目录 |

验证范围：Claude Code（Haiku 5.5）、Codex（GPT 6 Luna）与 opencode 自定义 ACP 真实跑通文本、结构化输出和图片；Antigravity 的文本与结构化输出经 SoC 网关验证，Google 账号登录路径未验证。其余组合由 `tests/gateway/test_agent_provider.py`、`tests/gateway/test_agent_usage.py`、`tests/llm/test_agent_providers.py`、`tests/llm/test_agent_sources.py` 与 `tests/llm/test_model_defaults.py` 覆盖。

#### 调用与失败

- 分章生成使用外部来源生成提纲时，请求还须传章节 Endpoint 的 `chapter_model`（可选 `chapter_provider`），写章经 `Capability.TOOLS` 校验后由内置 `pi` 工具循环生成。`/generate-note` 与 `single` 模式直接使用外部来源。
- [课后丰富](../note_generation/enrichment/README.zh-CN.md#流水线)的对齐、各章与补充节使用同一个来源和模型；Runner 把 `effort` 与可选输出 schema 交给网关，由 `agent_daemon` 协议传给 daemon。
- 协议 2 的握手返回 `provider_catalog`（每项含 `status` 与 `capabilities`），目录缺失返回 `provider_catalog_missing`。`POST /v1/runs` 携带 `protocol_version`、`run_id`、`provider`、`model`、`prompt`、`system_prompt`、`output_schema`、`effort`、`timeout_sec`、`max_turns`、`client`，可带 `images`（最多 20 张，png/jpeg/webp/gif 的 base64）与 `stream=true`。`complete` 把消息转为 `system_prompt` 与单个 `prompt`；`stream` 把 NDJSON 的 `text` 增量透传为统一 `text` 事件并累计已发增量，收到 `result` 后以最终正文（`structured_output` 的 JSON，否则 `text`）收尾：`preview=True` 时已有增量且去首尾空白后不同时发出 `final` 事件，相同时不重复；`preview=False`（默认）时不转发增量，只发出一个等于最终正文的 `text` 事件；随后发出 `usage`（若有）与 `done`。有效截止取 `min(现在 + max(调用方 timeout, SKIPLEC_DAEMON_RUN_TIMEOUT_SEC), deadline)`，每次启动 daemon 运行前剩余时间 `<= 0` 时直接抛 `timeout` 且不启动 daemon 运行，否则作为 `timeout_sec`；取消合并调用方 `cancel_event` 与任务停止状态，经 `DELETE /v1/runs/{run_id}` 送达；`concurrency_limit` 在截止时间内按 1→5 秒退避重试，等到截止仍无空位时抛出 `concurrency_limit`。
- 外部 Agent 用量写 `usage_events`：`provider` 为 Agent id，`endpoint` 为 `agent:<provider_id>`，Provider 未报告的 token 为 SQL NULL（与报告的 0 区分），金额为 0，不写 `token_transactions`，不估算；`usage-summary` 对未知 token 汇总为 NULL，前端显示 `—`。
- 网关的协议适配、错误码映射、取消与并发规则见 [gateway](../gateway/README.zh-CN.md) 与 [agent-connector](../../../agent-connector/README.zh-CN.md)。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/llm
```
