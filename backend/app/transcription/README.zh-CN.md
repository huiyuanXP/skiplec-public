# Transcription

[English](README.md) · 简体中文

录音与上传音频转写，路由挂载在 `/api/stt`。自部署版用用户在 Settings → Models → Transcription（设置 → 模型 → 录音转写）选择的 Endpoint、模型与语言（`settings_service.py` 存取 `transcription_settings` 表）。录音任务在派发时快照自部署版选择（`TranscriptionSelection`：Endpoint、模型、语言、切片长度、并行数，不含 Key），随任务参数持久保存并在执行时按快照解析连接；旧任务和直接上传接口读当前设置。转写经 [gateway](../gateway/README.zh-CN.md) 的 `transcribe_audio` 调用并由 `resolve_stt_endpoint` 判定能否转写。用量记录由网关完成：调用方传 `attribution`（独立接口用途 `transcription`，录音解析用途 `recording_parse` 并带 task id）。

## 文件

| 文件 | 职责 |
| --- | --- |
| `routes.py` | `POST /api/stt/transcribe`；`GET/PUT /api/stt/settings` 读取与保存自部署版转写设置；`POST /api/stt/settings/test` 用草稿或已保存选择发送内置短音频 |
| `stt_service.py` | `require_transcription(clerk_user_id)` 经 `resolve_stt_endpoint` 检查就绪并返回自部署版选择的 `TranscriptionSelection`（未就绪抛 409）；`current_transcription_selection` 读取当前选择。唯一入口 `transcribe_audio(audio_path, clerk_user_id, *, attribution, saved=None, should_stop=None, selection=None)`：自部署版把快照传给 `transcribe_with_endpoint`，返回 `Transcript`（路由与录音管线使用），传入账户 id（`clerk_user_id`）供网关授权 |
| `chunks.py` | `split_audio`、`transcribe_chunks`、`clear_saved_chunks` 与 `AudioChunk` / `ChunkTranscript` / `Transcript` / `SpeechSegment` / `SavedChunks` / `ChunkTooLargeError`：切块、并行调用与块结果的保存复用。每块成功后立即保存到笔记任务目录的 `.artifacts/transcript_chunks/`，整段字幕保存后清理；身份含录音内容、所替换的已保存字幕、provider、模型、语言、切块参数与块位置（`index`、`start`、`end`，子块另含 `part`），任一项变化就重新调用。上游以 413 或内容过大拒绝时，10 秒及以上的块用 `split_audio` 对半切为 `part` 为 `0`、`1`（再切追加一位）的子块并逐个复用或调用，结果按子块起点合回父块；子块只有全文时生成覆盖子块的一段。`ChunkTranscript.coarse_seconds` 保存只含全文的最长跨度（子块本身只有全文时取其时长），合并时取子块最大值，随分块存档写入；旧存档缺少该键时按 0 读取，旧哈希仍可校验。分段起止时间须为 0 至 360000 秒内的有限数（含边界），保存前拒绝无效结果，重试时重新转写无效块。首次付费调用前逐块读取已存结果，每块读取前检查取消信号，取消或读取失败时停止；并发失败优先抛出保存错误 `StorageWriteError`，否则抛出首个错误，其余错误按块编号记录警告。一块最终失败或任务取消时，尚未开始的块不再调用，在途请求完成后保存，正在等待重试的块停止重试；在途请求补齐全部结果时仍返回结果 |
| `endpoint_stt_service.py` | `transcribe_with_endpoint(audio_path, clerk_user_id, *, attribution, saved=None, should_stop=None, selection=None)`：有快照时按快照的 Endpoint ID 与模型经 `resolve_stt_endpoint` 取得当前连接（在连接停用或删除时失败并给出原因），没有快照时读取用户设置；`test_connection` 用同一选择发送内置短音频（11.088 秒，服务未报时长时按此记量，上游用量优先）并记录测得的时间戳能力；ffmpeg 按快照或设置的切片长度（默认 60 s）切成 16 kHz 单声道 MP3，并行数取设置值，空时私有地址 1、公网地址 3；成功的分片经 `chunks.py` 保存并复用，段时间戳加上分片起点，输出每段一个 cue 的 WebVTT，合并块和父块结果中的 `coarse_seconds` 一起参与只含全文时的跳转精度。按服务能力逐级降请求写法：Mistral（`mistral.ai` 主机或 `voxtral` 模型）先带 `timestamp_granularities=segment` 与语言，再只带分段，最后只带语言；其他服务先用 `response_format=verbose_json`，被拒后改用 `json`。每块请求带 300 s 超时并传入该块的秒数；408/409/429/5xx 最多 8 次（遵守 `Retry-After`），连不上最多 4 次，超时最多 3 次，401/402/403/404 与额度用完立即失败；`describe_failure` 生成面向用户的失败文案，除 401/402/403/404、429、超时与连不上外使用不含上游原文的固定句子；失败的 `call_id` 与状态码由网关写入日志。日志记录各分片 `call_id` |
| `settings_service.py` | `read_settings` / `save_settings` / `record_timestamps` 存取每个账户一行的 `TranscriptionSettings`。保存时在行锁内校验版本，连接或模型变化时清空已测时间戳能力。连接测试只写 `timestamps`，保持用户保存的版本 `updated_at` 不变。`TranscriptionSelection` 只快照和序列化派发时的 Endpoint、模型、语言、切片长度与并行数 |

## 切片与字幕

- ffprobe 测量每片时长，累计得到下一片起点。Endpoint 引擎跳过短于 0.5 秒的尾片。探测失败时，仅跳过 ffmpeg 清单中短于 0.5 秒的尾片，其余报错。
- Endpoint 响应每段需要数值 `start`、`end`（接受数字字符串）和字符串 `text`。`end` 早于 `start` 时，两者按 `start` 渲染。任一段无效、缺少分段或分段文字全为空白时，用非空白的顶层 `text` 生成覆盖整片的一个 cue 并记录警告，并把该块时长计入 `coarse_seconds`（取最长块并四舍五入到秒）；合并子块保留的最长全文跨度也计入。空段列表、单独的空文字、空文字配合全空的合法分段表示静音。其余缺少可用分段和全文的响应报错。

## 接入

- `POST /transcribe`：multipart 音频，按 MIME 与扩展名校验（不支持返回 400），写入临时文件后调用 `stt_service.transcribe_audio(path, clerk_user_id, attribution=...)`（不传快照，按当前设置），返回转写 VTT；临时上传不传 `saved`，不保存块结果；依赖当前登录用户。
- `GET/PUT /settings`：返回 `{settings, issue}`。`settings` 为 `{endpoint_id, model, language, chunk_seconds, parallel, timestamps, updated_at}` 或 `null`。`PUT` 必须用 `base_updated_at` 回传读取的 `updated_at`（UTC ISO 字符串，保留微秒），读取时没有设置则传 `null`。版本过期时，五项设置与已存值相同则返回当前设置，否则返回 409。`issue` 来自 `resolve_stt_endpoint`，`code` 为 `not_configured`、`endpoint_missing`、`endpoint_disabled` 或 `key_missing`，为 `null` 表示能转写。`PUT` 校验连接存在、模型与长度、语言代码（小写，如 `en`、`zh-CN`）、切片长度 10–1800 秒与并行数 1–8，非法返回 422。
- `POST /settings/test`：用已保存或草稿选择发送内置短音频（网关调用带 11.088 秒，服务未报时长时用量按此记，上游自带用量优先），返回 `success`、`message`、`latency_ms`、`text` 与 `timestamps`（`segment`、`text` 或 `null`）。上游失败也返回 200、`success=false`，`message` 为 `describe_failure` 的文案且不含上游原文；草稿选择无法解析返回 422。
- Endpoint（自部署版）：保留段级时间戳（帧/幻灯片对齐依赖它）；没有设置时由 `resolve_stt_endpoint` 抛 `SttNotReadyError`（503，`reason=not_configured`），连接缺失或停用时映射 `endpoint_missing` / `endpoint_disabled`，公网地址缺 Key 为 `key_missing`，本机私有地址无需 Key。上传、合并上传、分步重新生成和 `recording.transcribe` 在需要转写且没有字幕时先检查设置并快照当前选择，未就绪返回 409（Operation 返回自身错误形状）且不创建任务；`/recording` 与 `/slides-and-recording` 把快照写入 `RecordingSpec.transcription` 与任务 `result.workflow.recording`，分步重新生成把快照写入该次 `note_generation` 任务的 `result.regenerate.transcription` 并由来源任务继承，`recording.transcribe` 写入该步任务的 `workflow.input.transcription`。执行时按快照中的 Endpoint ID 解析当前 Key、地址与启用状态，排队后修改设置不影响该次派发；重试任务重新取当前设置快照并写回任务，已有可复用整段字幕、有字幕文件或只选截图时不要求转写就绪。设置保存在 `transcription_settings`。
- `transcript.input.json` 在 `coarse_seconds` 非空时记录跳转精度。
- 分块结果的保存与续传：调用方传 `saved=SavedChunks(task_folder, audio_sha256, replaces)` 指向笔记任务目录、录音内容与本次替换的字幕。读取和付费调用直接执行；新字幕保存后，残留的旧块自动失效。每块成功后经 `UniversalFileHandler.write_checkpoint` 保存到任务的 `.artifacts/transcript_chunks/`，整段字幕保存成功后调用 `clear_saved_chunks(task_folder)` 清理。失败、任务取消或进程被杀后重试只调用没有结果的块，被杀时在途的块重新调用；复用的块没有新的 `usage_events`。取消时保留已存块，若在途请求补齐全部结果，仍保存整段字幕。转写写入不与笔记彻底删除互斥，删除后晚写的块结果由后续清扫移除。
- 转写结果经 `write_checkpoints` 以 `checkpoint_pair` 与 `transcript.input.json` 一起写入，复用只认与当前录音或字幕内容一致的一对（规则见 [document_parsing](../document_parsing/README.zh-CN.md#录音管线)）：读写故障使任务失败。字幕转换得到的 `transcription.txt` 产物血缘记 `source.subtitle`（存在字幕 head 时），其余转写记 `source.recording`。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/transcription
```
