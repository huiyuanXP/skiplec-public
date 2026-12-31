# Media Processing

[English](README.md) · 简体中文

图片去重、视频抽帧、Markdown 转 HTML 和导出辅助。文件访问通过 `app.shared.path_helper`。

## 文件

| 文件 | 职责 |
| --- | --- |
| `frame_names.py` | 帧文件名契约 `frame_{MM}_{SS}.jpg`（MM 为 2–3 位，支持 ≥100 分钟）：`FRAME_PATTERN`、`FRAME_IMAGE_PATTERN`、笔记引用 `FRAME_REF_PATTERN`（`*frames-[mm:ss]`）、`frame_stem`、`frame_seconds`；`helpers.frame_splitter`、`staged_frames`、`generate_note` 共用 |
| `image_comparator.py` | `DEFAULT_SIMILARITY_THRESHOLD`（phash 距离阈值 5，各调用方共用）；`filter_similar_images` 返回 `DedupResult(keep, failures)`：按帧时间排序，逐张独立计算 phash，与上一张保留图比较；无法读取/解码的图片保留并记入 `failures`，本函数不删除文件；`is_image_file` 判断扩展名（`sidenote_handler` 使用） |
| `frame_extractor.py` | `staged_frames` 用 ffmpeg 扫描封面以外的全部音视频轨，按解码时间轴计时，跳过标记为丢弃的包。任一轨末包损坏时用 ffprobe 核对文件头时长，短缺超过 1%（至少 0.1 秒）时报错。由 ffmpeg 自动选择视频轨并单次解码，从第 0 秒起每 N 秒保存一张 `frame_MM_SS.jpg`，首尾用首帧和末帧补齐，帧先写入隐藏暂存目录，调用方发布。命令失败时写入脱敏后的诊断与退出码，录屏截断时同时记录可读秒数和预期秒数。失败抛 `RuntimeError` 并清理临时图片 |
| `md2html.py` | 独立脚本：`create_html_template`、`convert_md_to_html` |
| `export.py` | `ExportUtils.export(output_format, title, content)`：改写静态图片路径并按格式分派；已实现 `_to_pdf`，`html` / `word` / `image` 分支尚无对应实现 |

## 接入

- 调用方：[document_parsing](../document_parsing/README.zh-CN.md) 的录音与旁注流程使用 `staged_frames` 与 `filter_similar_images`；[截图管线](../document_parsing/README.zh-CN.md#录音管线)在 `with staged_frames(...)` 内逐个发布帧文件，退出时清理同级 `.skiplec-frames-*` 目录。`sidenote_handler.dedup_frames` 登记选中帧，`dedup_slides` 删除重复页。两者将哈希、删除或回传失败汇总到 `warnings`。
- 失败应返回可识别的领域错误并记录结构化上下文。
- 使用 `ExportUtils` 前确认目标格式的实现存在。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/media_processing
```
