# 写一个第一方插件

[English](README.md) · 简体中文

在 `plugins/<id>/` 放一个 npm 包，后端启动时就能发现它。下面的 `study-cards` 用 Python 提供两个工具，列出当前账户的卡片、保存有版本的 Markdown 卡片。它还登记了一个供 Agent 回合使用的用途。试用读写只需本地服务。

```text
plugins/study-cards/
├── package.json
├── locale/en.json
└── server/skiplec_plugin_study_cards.py
```

目录名是插件 ID。用小写字母开头，单词由小写字母和数字组成，用连字符连接，最长 64 个字符。Python 模块名全局唯一，以 `skiplec_plugin_` 开头。插件用 `skiplec.client.entry` 声明浏览器入口，用 `skiplec.server.module` 声明服务端工具，至少给出一项。浏览器入口是 `plugins/<id>/client.tsx`，按 Cordis 插件加载；`vibe-study` 和 `cheatsheet` 只有浏览器入口，`example` 两者都有。

## 声明入口和权限

`package.json` 中的 `permissions` 列出工具及其内部调用用到的 [Operation scope](../sdk/operations.json)。`defaultEnabled` 默认为 `true`。每个包都写明 `license`；写 `SEE LICENSE IN LICENSE` 时，在 `package.json` 旁放一份根目录 `LICENSE` 的副本。

```json
{
  "name": "@skiplec/plugin-study-cards",
  "version": "1.0.0",
  "license": "SEE LICENSE IN LICENSE",
  "engines": { "skiplec": "^0.1" },
  "skiplec": {
    "manifestVersion": 1,
    "server": { "module": "skiplec_plugin_study_cards" },
    "permissions": ["plugin_documents:read", "plugin_documents:write"]
  }
}
```

`locale/en.json` 必填。可按相同格式增加 `locale/zh.json` 等文件，`description` 和 `details` 可省略。

```json
{"title": "Study cards"}
```

## 提供工具和贡献

把下面代码保存到 `server/skiplec_plugin_study_cards.py`。模块导出 `server`，由宿主连接。插件通过 [Python SDK](../sdk/README.zh-CN.md#第一方插件) 调用内核。

```python
from mcp.server.mcpserver import Context, MCPServer
from mcp.types import ToolAnnotations
from skiplec_sdk.contributions import Contributions, DocumentType, Purpose
from skiplec_sdk.plugin import client, contribute, operation_meta

server = MCPServer("study-cards")


@server.tool(
    annotations=ToolAnnotations(read_only_hint=True, idempotent_hint=True),
    meta=operation_meta("plugin_documents:read"),
)
def list_cards(ctx: Context) -> dict:
    """List my study cards."""
    return client(ctx).call("plugin_document.list", {"collection": "cards"})


@server.tool(
    annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False),
    meta=operation_meta("plugin_documents:write", "head"),
)
def save_card(ctx: Context, key: str, markdown: str, base_version: int = 0) -> dict:
    """Create a card or replace the version I read."""
    return client(ctx).call("plugin_document.put", {
        "collection": "cards", "key": key, "title": key,
        "markdown": markdown, "links": [], "base_version": base_version,
    })


contribute(server, Contributions(
    documents=[DocumentType(collection="cards")],
    purposes=[Purpose(id="study_cards_review", usage_label={"en": "Card review"},
                      needs="tools", tools=["list_cards"])],
))
```

- 每个公开工具用 `operation_meta(scope, undo)` 声明调用权限和撤销方式。读工具用默认的 `none`，写工具按实际写入选择 [撤销方式](../backend/app/kernel/README.zh-CN.md#operation)。`head` 表示可恢复旧版。新建传 `0`，更新传读取到的 `version`，冲突后重新读取。
- 宿主把 `read_only_hint=True` 的公开工具登记为 `read`，只签发只读令牌，写入和调模型都会被拒绝。其余公开工具默认按 `write` 登记，设置 `destructive_hint=True` 时按 `destructive` 登记。重复执行效果相同时设 `idempotent_hint=True`。
- 要让插件发起复习回合，在 `permissions` 中加 `agents:run` 和 `agents:read`，从写工具中调用 [`agent.start`](../backend/app/plugin_host/README.zh-CN.md#模型与会话)，`purpose` 填 `study_cards_review`。单次模型请求需要 `models:invoke`。
- `contribute` 发布 `skiplec://contributions`。事件处理、文档验收、Recipe 步骤、`on_finish` 和 Task 指定的执行工具只供宿主调用。Task 以自己声明的名称对外提供后台任务。

## 加一个前端面板

在 `package.json` 中用 `"client": { "entry": "client.tsx" }` 声明浏览器入口；同时提供服务端工具时与 `server.module` 并列。入口导出 `name`、`inject: ['slots']` 和 `apply`，用 `registerWorkbenchPanel` 注册工作台面板，用 `lazyComponent` 懒加载面板组件，用 `registerMessages` 注册插件界面文案。

面板通过 `ctx.skiplec`（[浏览器插件客户端](../sdk/README.zh-CN.md#浏览器插件)）调用插件的服务端工具和文档。调模型、写文档和开启 Agent 回合都放在服务端工具里，网关把用量记在插件名下。完整示例是 `plugins/example`：`client.tsx` 注册面板，`ExamplePanel.tsx` 显示题目和回答，`messages.ts` 保存界面文案。

## 在本地试用

在仓库根目录运行下列命令。示例使用支持 `--json` 的 curl。默认端口为 8088，改过 `SKIPLEC_PORT` 时同步替换地址。使用[开发叠加](../deploy/README.zh-CN.md#普通启动与开发叠加之间切换)时，修改挂载的插件后重启 `backend`、`worker-default` 和 `worker-video`。

```bash
docker compose -f deploy/docker-compose.local.yml up -d --build
api=http://localhost:8088/api/operations
curl -fsS --json '{}' "$api/plugin.list"
curl -fsS --json '{"key":"first","markdown":"# Recall"}' "$api/study-cards.save_card"
curl -fsS --json '{}' "$api/study-cards.list_cards"
```

在 `plugins` 数组中找到 `study-cards`，确认 `status` 为 `ready` 且 `enabled` 为 `true`。首次保存后，列表中会有 `key` 为 `first` 的卡片。再次保存同一张卡片时在请求中补上当前 `base_version`。工具名带插件 ID 前缀，用途 ID 原样登记。

向 `plugin.set_enabled` 发送 `{"plugin_id":"study-cards","enabled":false}` 即可停用，改为 `true` 再启用。停用只影响当前账户，停止相关回合与任务。用户仍可用 [`plugin_document.*`](../backend/app/kernel/README.zh-CN.md#插件文档) 读取和导出卡片。

启动异常先查 `plugin.list` 的 `error`。`failed` 需修正包并重启，`offline` 由宿主重试激活。单个工具报错返回 `plugin_error`。投递失败可查 `last_event_error`，用 `plugin.retry_events` 传 `{"plugin_id":"study-cards"}` 重试。

[宿主契约](../backend/app/plugin_host/README.zh-CN.md#贡献与处理工具)列出模型与会话、后台任务和事件的参数。可运行的 [sample-kit](../backend/tests/plugin_host/plugins/sample-kit/server/skiplec_plugin_sample_kit.py) 展示了全部贡献，仅用于测试。
