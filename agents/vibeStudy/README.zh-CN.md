# Vibe Study 讲解与分支

[English](README.md) · 简体中文

[服务端回合](../../backend/app/agent_sessions/README.zh-CN.md)读取笔记、调用模型并保存结果。浏览器用同一份解析器把流式正文显示为草稿。

| 文件 | 职责 |
| --- | --- |
| `cli.ts` | 接收服务端请求，生成提示词或把模型回复转换为可保存的结果。 |
| `prompt.ts` | 组合文档指引与讲解、重写、分支提示词，转义笔记和前次回复里的结束标签。 |
| `language.ts` | 通过 [`prose.ts`](../core/prose.ts) 提取正文，判断笔记或提问的语言。分支优先跟随提问，语言不明时提示模型参考笔记。 |
| `format.ts` | 定义 `VibeDiagram` 和 `VibeExplanationBody`，解析讲解与分支，按存储限制裁剪答案和图。 |
| `conceptMap.ts` | 解析方框与箭头，按步骤对齐术语，排版并生成 SVG 和文字描述。 |
| `diagramRules.ts` | 检查成品 SVG 的形状、连线与布局，供概念图测试和实机验收使用。 |

## CLI 契约

`node agents/vibeStudy/cli.ts` 从 stdin 读取一个 UTF-8 JSON 对象，向 stdout 写一个 JSON 对象。输入或调用出错时返回 `{"error":"…"}`，退出码为 1。下表每项的请求均含 `op`，退出码为 0。

| `op` | 其他输入字段 | 输出 |
| --- | --- | --- |
| `explain_prompt` | `guidance: string`、`note: ExplainNote` | `{system, message}` |
| `rewrite_prompt` | `previous: string`、`steps: integer`、`note: ExplainNote` | `{message}` |
| `branch_prompt` | `guidance: string`、`note_text: string`、`request: BranchRequest` | `{system, message}` |
| `explanation` | `text: string`、`truncated: boolean`、`model: string` | `{body: VibeExplanationBody}`、`{too_many_steps: integer}` 或 `{failure}` |
| `branch` | `text: string`、`truncated: boolean` | `{body: {answer, diagram, output_truncated?}}` 或 `{failure}` |

- `guidance` 由 [`system_guidance(scope)`](../../backend/app/chat/turn_prompt.py) 提供。`ExplainNote` 包含 `text`、`complete` 和 `next_offset`（整数或 null）。笔记未读完时，提示词包含续读位置。
- `BranchRequest` 包含 `term`、`anchor` 和 `thread`（按顺序排列的 `{anchor, answer}`）。`question`、`source`、`reference` 均为可选字符串，可传 null。
- 讲解超过 7 步时返回实际步数，服务端用原笔记和前次回复请求一次重写。截断时保留已完成的摘要和已闭合步骤，分支保留已生成的答案。可用的截断结果带 `output_truncated: true`，图可为 null。
- 缺少可用摘要或答案时，`failure` 在截断时为 `truncated`，其余情况为 `format`。

## 验证

在仓库根目录运行以下命令。示例讲解会保留第一步，并标记截断。

```bash
printf '%s' '{"op":"explanation","text":"<summary>摘要</summary><step>第一步</step><step>第二","truncated":true,"model":"demo"}' | node agents/vibeStudy/cli.ts
NODE_OPTIONS=--no-experimental-webstorage scripts/heavy.sh npx vitest --run agents/vibeStudy contentLanguage.test.ts
```
