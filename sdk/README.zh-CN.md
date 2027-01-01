# sdk

[English](README.md) · 简体中文

TypeScript 和 Python 客户端共用[内核 Operation 注册表](../backend/app/kernel/README.zh-CN.md#operation)的契约。两端都用 `call(name, input)` 调用，按名称推断输入和返回类型。外部客户端通过 `POST /api/operations/{name}` 使用当前会话身份。个人令牌和 Run 令牌用于 [Skiplec MCP server](../backend/app/mcp_server/README.zh-CN.md) 的 `/api/mcp` 入口。

[TypeScript 客户端](ts/client/LICENSE)和 [Python 客户端](python/LICENSE)随包附带[项目许可证](../LICENSE)（`LicenseRef-MITNC-1.1-CommonsClause`）。`ui-slots` 和 `ui-renderer` 沿用 DeepSeek Harness 的 [MIT 许可证](ts/LICENSE)。

## 重新生成

在仓库根目录安装好 Node 依赖并启动 Docker 后，运行 `pnpm sdk:generate`。[生成脚本](../scripts/generate-sdk.sh) 在 `backend-test` 容器中从内核静态注册表导出契约并生成 Python 代码，再用 vite-node 从同一契约生成 TypeScript 代码。输入采用校验 schema，带默认值的字段可以省略。输出采用序列化 schema，包含服务端返回的默认值。

| 目录或文件 | 生成内容 | 手写内容 |
| --- | --- | --- |
| `sdk/operations.json` | Operation 目录、输入 schema 与两端共用的类型定义 | 声明维护在后端各领域模块，导出逻辑在 [export_sdk.py](../backend/scripts/export_sdk.py) |
| `sdk/ts/client/src/` | `operations.gen.ts` 提供类型与后台任务集合，`definitions.gen.ts` 提供名称、说明和工具参数 schema | `client.ts` 负责请求和错误处理，`index.ts` 统一导出。仓库内别名为 `@skiplec/client` |
| `sdk/ts/plugin/` | — | `@skiplec/plugin` 提供首屏引用的注册函数、类型与 `ctx.skiplec` 声明；`@skiplec/plugin/components` 提供懒加载面板引用的共享组件；`client.ts` 提供按插件区分的浏览器客户端。仓库内别名为 `@skiplec/plugin` |
| `sdk/python/skiplec_sdk/` | `operations_gen.py` 提供 TypedDict、后台任务集合与 `call` 重载 | `client.py` 负责请求和错误处理，`__init__.py` 导出 `OperationClient` 和 `OperationError`。`contributions.py`、`plugin.py` 提供插件声明和调用辅助函数 |

改动声明或生成器后重新生成，将表中四份生成文件的改动一起提交。[测试地图](../docs/testing.zh-CN.md#ci-阶梯)说明 CI 如何检查生成物。

## 调用示例

在仓库根目录运行以下示例，查询[本地模式](../docs/local-mode.zh-CN.md)下当前账户的知识点总数。示例使用默认地址 `http://localhost:8088`。调用方提供 HTTP transport，负责服务地址、认证和超时。

### TypeScript

Node.js 22.18+ 可直接加载仓库里的 TypeScript 源码。客户端把 `/operations/{name}` 和请求选项交给 transport，调用方补上 `/api` 并返回原始 `Response`。需要中止时给 `call` 传第三个参数 `{ signal }`。

```bash
node --input-type=module <<'JS'
import { createOperationClient } from './sdk/ts/client/src/index.ts'

const client = createOperationClient((path, init) => fetch(`http://localhost:8088/api${path}`, init))
const result = await client.call('knowledge.list', { limit: 1 })
console.log(result.total)
JS
```

### Python

Python 3.12+ 使用同步 `httpx.Client`。客户端默认在 `base_url` 后加 `/api`，可用 `OperationClient(http, api_root="/custom")` 指定其他前缀。

```bash
PYTHONPATH=sdk/python uv run --no-project --python 3.12 --with 'httpx>=0.27' python - <<'PYTHON'
import httpx
from skiplec_sdk import OperationClient

with httpx.Client(base_url="http://localhost:8088") as http:
    result = OperationClient(http).call("knowledge.list", {"limit": 1})
    print(result["total"])
PYTHON
```

## 第一方插件

[最小插件](../plugins/README.zh-CN.md)展示了如何在 MCP 工具内用 `client(ctx).call(name, input)` 调用同一份 Python 客户端。宿主提供进程内 transport 和当前调用的插件令牌。[plugin.py](python/skiplec_sdk/plugin.py) 的 `operation_meta(scope, undo)` 生成工具元数据，`contribute(server, contributions)` 发布[贡献声明](python/skiplec_sdk/contributions.py)。内核调用失败时抛出 `PluginOperationError`，它同时属于 `OperationError` 和 MCP `ToolError`。

插件的公开工具和任务在进程启动时登记。静态生成的类型与后台任务集合只覆盖 `operations.json`。动态任务显式调用 `job.start`，传入带插件前缀的 `operation` 和 `input`，见[宿主契约](../backend/app/plugin_host/README.zh-CN.md#后台任务)。

## 浏览器插件

浏览器插件是插件的 `plugins/<id>/client.tsx` 入口。两个入口把随首屏加载的内容与面板按需加载的内容分开：

- `@skiplec/plugin` 进入首屏，只含首屏需要的注册函数与类型。
- `@skiplec/plugin/components` 放懒加载面板引用的共享组件，随面板分包一起加载。

每个可选前端插件在各自隔离的 Cordis 上下文中加载，并获得自己的 `ctx.skiplec` 客户端（[pluginHost.ts](../frontend/platform/pluginHost.ts)）。写文档、调模型和开 Agent 会话在插件的服务端工具里执行，前端用 `call` 触发，用量因此记在插件名下。

| 成员 | 用法 |
| --- | --- |
| `id` | 插件 ID |
| `call(tool, input?, options?)` | 调用 `/operations/<id>.<tool>` 服务端工具；`options.signal` 中止请求 |
| `startJob(task, input?)` | 经 `job.start` 启动插件的后台任务 |
| `documents` | 对插件文档执行 `list`、`get`、`history`、`export` 和 `delete` |
| `agent` | 对插件的 Agent 回合执行 `get`、`cancel` 和 `follow`；`follow` 轮询到回合结束，把每批新事件交给 `onEvents` |
| `operations` | 以当前登录用户的权限调用内核 Operation |

`registerMessages(ctx, messages)` 把插件自带文案按 `{ en: {...}, zh: {...} }` 加入界面使用的默认命名空间。撤下插件时移除它加的键；内核已有的同名键以内核文案为准。

操作失败抛出 `OperationError`，中止的调用或 `follow` 抛出 `AbortError`。

下面这段插件 ID 为 `example` 的 `client.tsx` 注册一个面板，在面板里调用 `example.suggest_questions`：

```tsx
import type { Context } from '@deepseek-ai/cordis'
import { ListChecks } from 'lucide-react'
import { registerWorkbenchPanel, type PluginClient, type WorkbenchPanelOwner } from '@skiplec/plugin'

export const inject = ['slots']

function QuestionsPanel({ note, skiplec }: WorkbenchPanelOwner & { skiplec: PluginClient }) {
  const suggest = () =>
    skiplec.call('suggest_questions', {
      note_id: note.taskId,
      note_title: note.title,
      note_file: note.resourceScope?.file_name,
    })
  return <button type="button" onClick={() => void suggest()}>Suggest questions</button>
}

export function apply(ctx: Context): void {
  registerWorkbenchPanel(ctx, {
    id: 'example-questions', labelKey: 'Example', icon: ListChecks, defaultSlot: 'right', order: 1,
    component: QuestionsPanel as never,
    inject: () => ({ skiplec: ctx.skiplec }),
  })
}
```

## 后台任务与错误

对生成列表内 `mode=job` 的 Operation，两个客户端都会把调用转换成 `job.start`，请求体为 `{"operation": name, "input": input}`。例如调用 `note.enrich` 后立即得到 `JobHandle`（`job_id`、`status`）。用 `job_id` 调用 `job.get` 查询进度和结果，或调用 `job.cancel` 取消。

客户端收到 HTTP 错误响应后抛出 `OperationError`。transport 自身抛出的异常原样传递，包括网络超时和浏览器 [authFetch](../frontend/services/README.zh-CN.md) 抛出的 `ApiError`。

| 字段 | 含义 |
| --- | --- |
| `operation` | 调用时的名称，后台任务也保留原名 |
| `code`、`status` | 服务端错误码与 HTTP 状态码 |
| `detail`、`details` | 原始说明（字符串或结构化内容）与可选的附加信息，例如输入校验的字段错误 |
| TypeScript `retryAfter`、Python `retry_after` | 可选的重试提示字符串，取响应体 `retry_after` 或响应头 `Retry-After` |

常见错误有 `invalid_input`（400 或 422）、`forbidden`（403）、`unknown_operation` 或 `not_found`（404）、`conflict`（409）与 `unavailable`（503）。响应缺少标准错误结构时，客户端将 502、503、504 归为 `unavailable`，其余归为 `failed`。完整的 HTTP 契约见[内核文档](../backend/app/kernel/README.zh-CN.md#http-调用)。

## sdk/ts 槽位与渲染

SDK 已把 DeepSeek Harness（`deepseek-ai/deepseek-harness`，MIT）的两套客户端基础搬入：

- `sdk/ts/ui-slots/` ← 上游 `packages/client/ui-slots`（0.3.0-rc.4）：槽位类型与纯核心注册（single/list/keyed/chain/hoc，root/session 作用域）。
- `sdk/ts/ui-renderer/` ← 上游 `packages/client/ui-renderer`（0.3.0-rc.4）：React 槽位渲染。

两份源码取自 commit `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`（2026-12-18 克隆的 `master`）。每个目录保留上游 `LICENSE` 与 `SOURCE.md`（来源链接、commit 与本地适配）；`sdk/ts/LICENSE` 是上游根 LICENSE。前端通过 `vite.config.ts` 与 `tsconfig.json` 的别名 `@deepseek-ai/dsh-client-ui-slots/client`、`@deepseek-ai/dsh-client-ui-renderer` 引用源码，不发布 npm 包。

本地适配：

- `@deepseek-ai/dsh-client-store` 的类型契约复制为 `sdk/ts/ui-slots/src/client/store-contract.ts`；ui-slots 只引用其类型。
- ui-renderer 对 `@deepseek-ai/dsh-package-manifest` 与 `@deepseek-ai/dsh-client-modules/client` 的类型引用收敛到 `src/client/styles/module-types.ts`；`src/client/index.ts` 在 Cordis `Context` 上声明最小 `modules` 服务。
- 未复制上游测试与构建配置。`@deepseek-ai/cordis` 4.2.1 与 `use-sync-external-store` 1.6.0 固定在仓库根 `package.json`。

