# agents/chat

[English](README.md) · 简体中文

[Vibe Study](../vibeStudy/README.zh-CN.md) 在浏览器里使用这里的 pi Agent 运行讲解和分支。Chat 面板的回合由[服务端](../../../backend/app/chat/README.zh-CN.md#聊天路由)执行，订阅、停止与恢复见 [ChatInterface](../../components/README.zh-CN.md#chatinterface)。

## 文件与调用

- `runChatAgent.ts` 的 `runPiChatAgent(request, onChunk, signal, options)` 使用 [agents/core](../../../agents/README.zh-CN.md) 的 Agent、工具注册表、步骤映射和上下文预算。`request` 携带提问、模型、Endpoint 与当前文档范围，`runVibeAgent.ts` 提供系统提示、工具名、用途、插件和 12 次模型调用上限。单次工具结果上限 20,000 字符，总上下文上限 360,000 字符。
- `prompt.ts` 提供 Vibe 提示所需的阅读位置、文档工具使用与引用规则。`chatToolNames(scope)` 为论文启用文档、页图和页文字，笔记另有视频帧与转写。
- `documentTools.ts` 用 `createOperationTool` 和 [Operation 客户端](../../services/api/operations.ts) 调用[文档读取工具](../../../backend/app/chat/README.zh-CN.md#文档读取)。文档截断时提供 `next_offset` 续读提示，图像通过 image 内容块进入模型，步骤只保留图像数量。
- `proxyStream.ts` 的 `streamProxyWhenReady` 经 `/chat/pi` 调用模型，数据库恢复期间由 `retryWhileDatabaseResumes` 重试。`outputPurpose` 按 [outputLimits.ts](../outputLimits.ts) 选择讲解或分支上限，推理策略为 `minimal`。网关按 `vibe_study` 与 `vibe-study` 记录用量。
- `subscribeAgentSteps` 将文本与步骤交给 `onChunk`，最终事件带正文、结束原因与用量。取消信号触发 `agent.abort()`。代理状态码映射为 `ApiError`，模型调用次数超限由 `TURN_LIMIT_MESSAGE` 标识。

## 验证

运行 `scripts/heavy.sh npx vitest run frontend/agents frontend/components/VibeStudy`。测试覆盖真实 pi 工具调用、文档绑定、图像、流式步骤、错误、截断、用量、取消与数据库恢复。
