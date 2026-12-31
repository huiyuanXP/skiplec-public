# agents/chat

English · [简体中文](README.zh-CN.md)

[Vibe Study](../vibeStudy/README.md) uses the pi agent here in the browser to run explanations and branches. Turns in the Chat panel run on the [server](../../../backend/app/chat/README.md#chat-routes); see [ChatInterface](../../components/README.md#chatinterface) for subscribing, stopping and resuming.

## Files and calls

- `runPiChatAgent(request, onChunk, signal, options)` in `runChatAgent.ts` uses the agent, tool registry, step mapping and context budget from [agents/core](../../../agents/README.md). `request` carries the question, model, endpoint and current document scope; `runVibeAgent.ts` supplies the system prompt, tool names, purpose, plugin and a limit of 12 model calls. A single tool result is capped at 20,000 characters, and the total context is capped at 360,000 characters.
- `prompt.ts` supplies the reading position, document tool use and citation rules the Vibe prompt needs. `chatToolNames(scope)` enables documents, page images and page text for papers; notes also have video frames and transcripts.
- `documentTools.ts` uses `createOperationTool` and the [Operation client](../../services/api/operations.ts) to call the [document reading tools](../../../backend/app/chat/README.md#document-reading). When a document is truncated it gives the `next_offset` continuation hint; images enter the model as image content blocks, and steps keep only the image count.
- `streamProxyWhenReady` in `proxyStream.ts` calls the model through `/chat/pi`, and `retryWhileDatabaseResumes` retries while the database resumes. `outputPurpose` picks the explain or branch limit from [outputLimits.ts](../outputLimits.ts), and the reasoning strategy is `minimal`. The gateway records usage under `vibe_study` and `vibe-study`.
- `subscribeAgentSteps` passes text and steps to `onChunk`; the final event carries the text, stop reason and usage. The abort signal triggers `agent.abort()`. Proxy status codes map to `ApiError`, and exceeding the model-call limit is marked by `TURN_LIMIT_MESSAGE`.

## Verification

Run `scripts/heavy.sh npx vitest run frontend/agents frontend/components/VibeStudy`. The tests cover real pi tool calls, document binding, images, streaming steps, errors, truncation, usage, cancellation and database resumption.
