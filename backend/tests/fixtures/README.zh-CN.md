# 解析、引用与验收样本

[English](README.md) · 简体中文

本目录的脚本、自编内容及其生成物随项目按[仓库许可证](../../../LICENSE)分发。

## 自制讲义和录音

仓库中的四页讲义和配音视频由开发历史中 `de8ef2538` 版本的 `generate.py` 生成，供解析测试、README 截图和浏览器验收共用。当前脚本保留相同的讲义文字、绘图指令和讲稿。下表记录当前重做方法。从仓库根目录执行以下命令，在临时目录重做 PDF、MP4、VTT 和 JPEG。中间帧和音频保存在容器内。

```bash
docker build --target test -f deploy/Dockerfile.backend -t skiplec-fixtures .
out="$(mktemp -d)"
cp backend/tests/fixtures/{generate.py,sample-video-5s.webm} "$out/"
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -e PYTHONPATH=/app/backend -v "$out:/fixtures" --entrypoint python \
  skiplec-fixtures /fixtures/generate.py
```

重做时按内容比对。PDF 的对象结构、页面渲染器和视频编码会影响文件摘要。用 `app.shared.pdf.open_pdf` 对照两份讲义的逐页文字和 612×792 点页面图，再核对视频中的翻页时间、旁白与字幕。替换已提交样本时同步检查截图和测试。


| 文件 | 来源与用途 |
| --- | --- |
| `generate.py` | 自写的屋顶太阳能板试验讲义、英文讲稿和生成代码。 |
| `sample-slides.pdf` | 用 pikepdf 写入文字和图形，Pillow 绘制插图。四页讲义含可选文字、两幅插图、计数表和概率公式。图像保留原始像素，文件大小超过 PDF.js 发起分段请求所需的两个 64 KiB 块。 |
| `sample-lecture.mp4` | 用 `app.shared.pdf` 经 PDFium 渲染讲义，FFmpeg 将四页各显示 45 秒，用内置 Flite 合成逐句英文旁白，输出 H.264 视频和 AAC 音轨。文件小于 300 KB，直接存入 Git。 |
| `sample-lecture.vtt` | 同一讲稿按配音时间生成的 71 条字幕。总时长 180 秒，最后一条从第 177.352 秒开始。 |
| `sample-video-5s.webm` | 独立的工作台播放样本，用 FFmpeg 测试色条和正弦音合成，320×180、15 fps、VP8/Opus。可用 `testsrc` 和 `sine` 两个输入生成同规格的 5 秒样本，文件需大于首段 65,536 字节。 |
| `sample-video-frame-00-02.jpg` | 用 FFmpeg 从上述 WebM 的第 2 秒提取的 320×180 帧，用于点击截图跳转。 |

## 加密 PDF

`pdf/password.pdf` 供 `test_password_required` 验证从路径和字节读取时都能识别密码保护。它由[测试 PDF 工厂](../pdf_factory.py)生成两张空白页，再用 pikepdf 保存为带打开密码的 PDF。密码仅用于该样本。使用上面的镜像和临时目录，从仓库根目录运行以下命令重做。加密时会生成随机数据，每次重做的摘要不同。

```bash
docker run --rm --network none -i --user "$(id -u):$(id -g)" \
  -v "$PWD/backend:/app/backend:ro" -v "$out:/out" --entrypoint python skiplec-fixtures -B - <<'PY'
from io import BytesIO
import pikepdf
from tests.pdf_factory import make_pdf

with pikepdf.open(BytesIO(make_pdf(2))) as pdf:
    pdf.save("/out/password.pdf", encryption=pikepdf.Encryption(user="fixture", owner="fixture-owner"),
             object_stream_mode=pikepdf.ObjectStreamMode.generate)
PY
```

## 文本与结构化数据

- `citation-navigation-note.md` 是手写的 Markdown 笔记。引用标记用固定测试标识 `be1eb014` 指向第 2 页，供后端、前端和浏览器共用。
- `synthetic_mineru_references.json` 是自编的 MinerU 双栏版面，作者和文献题目均为虚构。第 6 页从 Limitations 进入 References，第 7 页接续文献，直到 A Appendix 恢复翻译。页码、页内块编号和坐标用于检验迁移和版面校验。
- `acceptance/paper.json` 是自编的三页英文太阳能板试验报告和十段手写中文译文，采用论文版面与译文的存储结构。图表、引用和参考文献均为示例。修改译文对应的原文时，同步更新 `source_text` 和其 UTF-8 字节的 SHA-256 值 `source_hash`。
- `acceptance/frames.json` 由 qwen3.8:27b 对另一段自制的 90 秒多臂老虎机教学视频生成，输入为第 0、30、60 秒的帧。测试直接使用这三段固定描述。课件描述验收使用[独立的 14 页样本](../note_generation/fixtures/acceptance/README.zh-CN.md)。

## 笔记生成快照

[笔记生成样本](../note_generation/fixtures/)同样按仓库许可证分发。

- `enrichment_49aa8494.json` 保存版本 `49aa8494` 在[补充笔记测试](../note_generation/test_enrichment.py)的手写 Markov 笔记、模拟字幕和固定模型回复上生成的检查点及最终 Markdown。测试重放各文件的原始字节，确认可以复用已完成的章节。
- `prompts_without_topic/` 下的 `generate_chapter.txt`、`generate_html_note.txt`、`generate_note.txt`、`outline.txt`、`outline_agent.txt` 和 `text_note.txt` 是本项目提示词的渲染结果。[固定输入](../note_generation/topic_prompt_inputs.py)使用自编的图搜索示例。每份文件由该模块的 `render(name)` 生成，`name` 为去除扩展名的文件名，[主题测试](../note_generation/test_note_topic.py)逐字比较结果。
