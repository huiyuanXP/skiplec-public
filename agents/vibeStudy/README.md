# Vibe Study explanations and branches

English · [简体中文](README.zh-CN.md)

[Server-side turns](../../backend/app/agent_sessions/README.md) read the note, call the model and save the result. The browser uses the same parser to display a draft as the text streams in.

| File | Responsibility |
| --- | --- |
| `cli.ts` | Handles server requests to build prompts or convert model replies into results ready to save. |
| `prompt.ts` | Combines document guidance with explanation, rewrite and branch prompts. Escapes closing tags in notes and previous replies. |
| `language.ts` | Extracts prose with [`prose.ts`](../core/prose.ts) to identify the language of the note or question. Branches follow the question's language when clear and otherwise prompt the model to use the note. |
| `format.ts` | Defines `VibeDiagram` and `VibeExplanationBody`, parses explanations and branches, and trims answers and diagrams to storage limits. |
| `conceptMap.ts` | Parses boxes and arrows, aligns terms with steps, lays out the diagram and generates SVG and a text description. |
| `diagramRules.ts` | Checks shapes, connections and layout in the final SVG for concept map tests and live acceptance checks. |

## CLI contract

`node agents/vibeStudy/cli.ts` reads one UTF-8 JSON object from stdin and writes one JSON object to stdout. Input or execution errors return `{"error":"…"}` with exit code 1. Each request below includes `op` and exits with code 0.

| `op` | Other input fields | Output |
| --- | --- | --- |
| `explain_prompt` | `guidance: string`, `note: ExplainNote` | `{system, message}` |
| `rewrite_prompt` | `previous: string`, `steps: integer`, `note: ExplainNote` | `{message}` |
| `branch_prompt` | `guidance: string`, `note_text: string`, `request: BranchRequest` | `{system, message}` |
| `explanation` | `text: string`, `truncated: boolean`, `model: string` | `{body: VibeExplanationBody}`, `{too_many_steps: integer}` or `{failure}` |
| `branch` | `text: string`, `truncated: boolean` | `{body: {answer, diagram, output_truncated?}}` or `{failure}` |

- [`system_guidance(scope)`](../../backend/app/chat/turn_prompt.py) supplies `guidance`. `ExplainNote` contains `text`, `complete` and `next_offset` (an integer or null). For a partially read note, the prompt includes the offset to resume from.
- `BranchRequest` contains `term`, `anchor` and `thread` (an ordered list of `{anchor, answer}` pairs). `question`, `source` and `reference` are optional strings that also accept null.
- For explanations longer than 7 steps, the parser returns the step count and the server requests one rewrite using the original note and previous reply. On truncation, explanations keep the completed summary and closed steps, and branches keep the answer so far. Usable partial results carry `output_truncated: true` and the diagram may be null.
- When the summary or answer is unusable, `failure` is `truncated` for truncated output and `format` otherwise.

## Verification

Run these commands from the repository root. The sample explanation keeps the first step and flags the result as truncated.

```bash
printf '%s' '{"op":"explanation","text":"<summary>摘要</summary><step>第一步</step><step>第二","truncated":true,"model":"demo"}' | node agents/vibeStudy/cli.ts
NODE_OPTIONS=--no-experimental-webstorage scripts/heavy.sh npx vitest --run agents/vibeStudy contentLanguage.test.ts
```
