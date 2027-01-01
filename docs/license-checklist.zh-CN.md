# 发布许可检查清单

[English](license-checklist.md) · 简体中文

每次改动锁定文件或资源后，都要审查确切的发布树和两个构建产物。**满足**表示所列证据和声明覆盖了所指用途。**需处理**表示需要取得证据、替换该项，或把它从发布中移除。自部署版只提供源码和构建说明。用户通过 `deploy/Dockerfile.backend`、`deploy/Dockerfile.frontend` 和 `deploy/docker-compose.local.yml` 从上游获取软件包和镜像。分发预构建镜像前，盘点镜像中随附的每一层、每个版本、每个二进制文件和构建选项。保留声明，提供对应的源码和构建脚本，并在需要时提供重新链接材料。按 [backend 清单](../backend/THIRD_PARTY_NOTICES.md#locally-built-images) 逐一审查每个镜像。

下文使用的位置有 [root](../THIRD_PARTY_NOTICES.md)、[backend](../backend/THIRD_PARTY_NOTICES.md)、**web**（`dist/THIRD_PARTY_LICENSES.txt`）、**offline**（HTML 中的许可注释）和 **project**（仓库的 LICENSE）。提交 ID 指开发历史中的提交。

## 软件与数据

| 组件 | 许可证 | 随附位置 | 状态 | 证据与发布检查 |
| --- | --- | --- | --- | --- |
| 渲染后的 npm 模块 | MIT、ISC、BSD、Apache-2.0、0BSD 及各包特定条款 | web、offline | 满足 | Rollup 渲染的模块、包元数据和许可证文件。比对版本，并审查只在包主页上标注的条目。 |
| @panzoom/panzoom 4.6.2 | MIT | web、offline | 满足 | 构建从包中读取 `@panzoom/panzoom/MIT-License.txt`。 |
| fastdom 1.0.12、rehype-katex 7.0.1、remark-math 6.0.0、@radix-ui/react-compose-refs 1.1.2 | MIT | root、web、offline | 满足 | [上游文本与致谢](../THIRD_PARTY_NOTICES.md#mit-licenses-from-upstream-repositories)补充了包元数据。离线模板包含全部四个声明，并打包了前三个的代码。把 fastdom README 和另外三个仓库的许可证与各自锁定的版本逐一核对。 |
| JSZip 3.10.1、DOMPurify 3.5.2、khroma 2.1.0 | MIT、Apache-2.0、MIT | root、打包时生成的清单 | 满足 | 分别为 LICENSE.markdown、LICENSE、小写 license 文件。前两个是双许可。 |
| PostHog JS 1.400.0、pako 1.0.11 | Apache-2.0 AND MIT、MIT AND Zlib | web | 满足 | 保留 PostHog 和 Mixpanel 的致谢，以及 pako/lib/zlib/README 与包许可证。 |
| PDF.js 4.10.38、worker、web/pdf_viewer 组件和改编后的 pdfViewer.css | Apache-2.0 | root、web、offline | 满足 | pdfjs-dist/LICENSE 覆盖同一包中的 worker 和 web/pdf_viewer 查看器组件，worker 版本已锁定。frontend/components/SidebarPdfViewer/pdfViewer.css 改编了该包中的查看器样式。 |
| Adobe CMaps、Foxit、Liberation | Adobe BSD 风格、PDFium BSD、OFL-1.1 | web、offline | 满足 | 见 pdfjs-dist/cmaps/LICENSE 以及 standard_fonts/LICENSE_FOXIT 和 LICENSE_LIBERATION。 |
| KaTeX 0.16.47 和 0.16.27 | 代码 MIT、字体 OFL-1.1 | root、web、offline、agent 安装包、论文 HTML | 满足 | 根锁文件和 agents 锁文件、字体名称 ID 0 和 13，以及包 LICENSE。保留 OFL 保留字体名称。论文 HTML 内联 0.16.47 的 CSS 和 MIT 文本，引用相对的 `fonts/KaTeX_*` URL，并链接 [0.16.27 CSS](https://cdn.jsdelivr.net/npm/katex@0.16.27/dist/katex.min.css)。论文导出器不嵌入 KaTeX 字体文件。 |
| MathJax 3.2.2 | Apache-2.0 | root、web、论文 PDF 渲染输入 | 满足 | 见 `mathjax-full/LICENSE`。PDF 渲染器接收公式 SVG 的 data URL，其中包含本地字形路径以及来源和许可注释。添加 CHTML WOFF 文件前先检查字体授权。 |
| Inter、Crimson Pro 6.0.1 和 Noto Sans SC、Noto Serif SC 6.0.0 | OFL-1.1 | root、web | 满足 | 根锁文件和四个 @fontsource-variable LICENSE 文件。 |
| Lucide React 0.441.0 和 Feather | ISC 和 MIT | root、web、offline | 满足 | lucide-react/LICENSE 署名 Cole Bemis 和 Lucide Contributors。 |
| Unihan 15.1 | Unicode-3.0 | root、web、offline | 满足 | contentLanguageForms.ts 和生成脚本标明了数据版本。 |
| DeepSeek Harness UI renderer 和 slots 0.3.0-rc.4 | MIT | sdk/ts/ui-renderer 和 sdk/ts/ui-slots 的 LICENSE 文件、web | 满足 | 两处 SOURCE.md 记录和 sdk/README.md 都标明上游提交 9e7a095 与所做的改编。 |
| Vibe Learning 交互设计 | MIT | root | 满足 | 对照上游 d5a950c 的 answer-spec.md 和 topic-spec.md 与 agents/vibeStudy/prompt.ts。保留原文措辞和带标签的图示格式。 |
| Paseo v0.21.3 schema 移植 | Apache-2.0 | agent-connector/THIRD_PARTY_NOTICES.md 和 LICENSE-PASEO | 满足 | 署名位于 normalizeCodexOutputSchema 旁边。 |
| bilingual_book_maker 翻译提示词 | MIT | backend | 满足 | 提交 d5bc8e8，标明了复制的提示词和本地改动。 |
| LiteLLM 价格表 | MIT | backend | 满足 | model_prices.json 注明了来源。scripts/update_model_prices.py 负责转换。每次刷新时更新获取日期。 |
| 维基百科摘录 | CC BY-SA 4.0 | backend、界面中的条目链接 | 满足 | KnowledgeTermPopover.tsx 链接了来源。保留署名和改编说明。 |
| Claude Agent SDK 0.3.326 和平台二进制文件 | Anthropic 商业条款 | connector 用户安装 | 满足 | connector 锁文件和 SDK README。打包二进制文件前检查单独的再分发权利。 |
| pypdfium2 5.16.1 和 PDFium 161.0.8216.0 | 绑定 Apache-2.0 或 BSD-3-Clause，文档和示例 CC-BY-4.0，引擎和组件条款 BSD-3-Clause | backend、wheel | 满足 | 同时保留 `licenses/LICENSES/` 和 `licenses/BUILD_LICENSES/`，包括 `pdfium.txt`、`SHARED/` 和相对路径的 include 文件。 |
| pikepdf 10.20.0 | MPL-2.0 及随附数据条款 | backend、wheel | 满足 | [源码与声明](../backend/THIRD_PARTY_NOTICES.md#pdf-reading-and-repair)。保留完整的 third-party 目录，包括 veraPDF 署名、转换历史和 CC-BY-4.0 文本。为受覆盖的文件提供对应源码及任何改动。 |
| qpdf 12.4.4 | Apache-2.0 | pikepdf wheel | 满足 | 运行时库版本和 `third-party-licenses/qpdf.txt`。保留两份 JPEG 声明和 IJG 致谢。 |
| lxml 6.2.1 | BSD-3-Clause 及组件条款 | pikepdf 依赖 | 需处理 | 分发镜像前，核实 `RNG2Schtrn.xsl` 和 `XSD2Schtrn.xsl` 的授权，或移除后重新测试。按 LGPL-2.1 提供 libiconv 源码和重新链接材料。 |
| WeasyPrint 70.0 | BSD-3-Clause | backend、wheel | 满足 | 用于 Paper Reader 的 PDF 导出。保留 `weasyprint-70.0.dist-info/licenses/LICENSE`。 |
| Pyphen 0.19.0 | 选用 MPL-1.1 | WeasyPrint 依赖 | 满足 | [发布源码和许可证位置](../backend/THIRD_PARTY_NOTICES.md#paper-reader-export-and-system-fonts)。保留三重许可声明和 MPL 文本。 |
| Pyphen 词典 | GPL、LGPL、LPPL、BSD、Creative Commons 及其他授权 | Pyphen wheel | 需处理 | 再分发这 51 本词典前，对照上游核实每个词典的头部和 README，尤其是 bg_BG、sk_SK、eo、id_ID、mr_IN、nl_NL、ru_RU、sa_IN，以及 lij_IT 的许可引用。提供可编辑的源码和转换说明。 |
| Pango 1.56.3-1 和 HarfBuzz 10.2.0-1+deb13u1 | LGPL-2.0-or-later 和 LGPL-2.1-or-later，MIT 及文件特定条款 | backend、系统安装 | 满足 | 两个 Pango 包和两个 HarfBuzz 包的 Debian copyright 文件。随再分发的镜像保留源码和库替换支持。 |
| WenQuanYi Micro Hei 0.2.0-beta-4 和 Liberation Fonts 1:2.1.5-3 | 选用 Apache-2.0，OFL-1.1 | backend、系统安装 | 满足 | 保留字体包声明和保留字体名称。另行检查 Debian 打包文件。 |
| FFmpeg、psycopg2、系统库 | GPL、带适用例外的 LGPL | backend、本地安装 | 满足 | Dockerfile、ffmpeg -L 和 wheel LICENSE。随再分发的二进制文件提供对应代码和构建材料。 |
| certifi、meteorjson、orjson、tqdm | MPL-2.0 及适用的 MIT | backend、wheel | 满足 | 发布源码链接和 dist-info 许可证。与安装的确切版本逐一对应。 |
| semantic-version 2.10.0、jsonschema 4.26.0 | BSD-2-Clause、MIT | backend、wheel | 满足 | 保留插件版本检查和 schema 校验所用的 [wheel 许可声明](../backend/THIRD_PARTY_NOTICES.md#python-libraries-and-native-code)。 |
| Pillow、FreeType、JPEG、NumPy、SciPy | MIT-CMU、FTL、IJG、BSD 及组件条款 | backend、wheel | 满足 | 许可证文件和本地库清单。保留致谢和运行时例外。 |
| PostgreSQL、Redis、SeaweedFS、nginx、Node 和 Python | PostgreSQL、Redis 可选许可、Apache-2.0、BSD、MIT、PSF | 上游安装 | 满足 | Compose 和 Dockerfile 中的引用。在镜像站存放镜像前，审查实际使用的 Redis 模块、版本和条款。 |

## 纳入版本管理的图片与截图

按仓库根目录核对每个路径。同时审查可见的课程内容与界面归属。

| 文件 | 许可 | 随附位置 | 状态 | 证据与发布检查 |
| --- | --- | --- | --- | --- |
| `backend/app/transcription/assets/connection_test.mp3` | 公有领域 | 不适用 | 满足 | 0a8ad0d7f，whisper.cpp `samples/jfk.wav` 的 MP3：1961 年肯尼迪就职演说节选，属美国联邦政府作品（17 U.S.C. 105）。 |
| `frontend/public/favicon.svg` | 项目 | 项目 | 满足 | 429862955 与 818cddd2a，与 sl 字标 SVG 一致。Georgia 是字体引用。 |
| `frontend/public/images/landing/note-en-dark.webp` | 项目 | 项目 | 满足 | `e2e/readme-screenshots.mjs` 截取原创英文笔记与 `sample-slides.pdf` 第 2 页，账号为虚构。 |
| `frontend/public/images/landing/note-en-light.webp` | 项目 | 项目 | 满足 | `e2e/readme-screenshots.mjs` 截取原创英文笔记与 `sample-slides.pdf` 第 2 页，账号为虚构。 |
| `frontend/public/images/landing/note-zh-dark.webp` | 项目 | 项目 | 满足 | `e2e/readme-screenshots.mjs` 截取原创中文笔记与 `sample-slides.pdf` 第 2 页，账号为虚构。 |
| `frontend/public/images/landing/note-zh-light.webp` | 项目 | 项目 | 满足 | `e2e/readme-screenshots.mjs` 截取原创中文笔记与 `sample-slides.pdf` 第 2 页，账号为虚构。 |

## 测试与样例素材

下列路径均以 `backend/tests/fixtures/` 为起点，另有标注的除外。来源与转换方式见 [fixture 记录](../backend/tests/fixtures/README.zh-CN.md)。

| 文件 | 许可 | 随附位置 | 状态 | 证据与发布检查 |
| --- | --- | --- | --- | --- |
| `README.md` | 项目 | 项目 | 满足 | 00cbe1028，原创来源说明与素材署名。 |
| `citation-navigation-note.md` | 项目 | 项目 | 满足 | 19e462ca3，合成的引用标记与冒烟文本。 |
| `generate.py` | 项目 | 项目 | 满足 | 原创太阳能板实验脚本、插图与 FFmpeg 命令。 |
| `backend/tests/pdf_factory.py` | 项目 | 项目 | 满足 | 原创 PDF 生成器，用于文本、图形、页面尺寸与旋转。 |
| `pdf/password.pdf` | 项目 | 项目 | 满足 | 由 `make_pdf(2)` 生成的两页空白页，以 pikepdf 加密保存，用于需要密码的测试。重建步骤见 fixture README。 |
| `sample-slides.pdf` | 项目 | 项目 | 满足 | 由 slides() 根据原创文本与绘图生成的四页。 |
| `sample-lecture.mp4` | 项目 | 项目 | 满足 | lecture() 组合渲染后的页面与 Flite 合成的语音。 |
| `sample-lecture.vtt` | 项目 | 项目 | 满足 | 来自同一原创脚本的带时间码字幕条目。 |
| `sample-video-5s.webm` | 项目 | 项目 | 满足 | afc3391ce，按 README 由 FFmpeg 生成的 VP8/Opus 测试图样。 |
| `sample-video-frame-00-02.jpg` | 项目 | 项目 | 满足 | generate.py 提取两秒处的彩条帧。 |
| `synthetic_mineru_references.json` | 项目 | fixture README | 满足 | 原创双栏排版，位于第 6–7 页，作者与标题均为虚构，参考文献跨越分页并含附录。 |
| `acceptance/paper.json` | 项目样例 | fixture README | 满足 | 原创三页示例，含虚构的测量值、参考文献与翻译块。 |
| `acceptance/frames.json` | 项目样例 | fixture README | 满足 | 00cbe1028，对原创多臂老虎机课程三帧的生成描述。 |
| `backend/tests/note_generation/fixtures/acceptance/slides.json` | 项目样例 | 相邻 README | 满足 | 记录在验收 README 中的原创多臂老虎机幻灯片。 |
| `backend/tests/note_generation/fixtures/acceptance/deepseek-zh.md` | 项目样例 | 相邻 README | 满足 | 按 README 用 DeepSeek 基于这些幻灯片生成。 |
| `backend/tests/note_generation/fixtures/acceptance/qwen-en.md` | 项目样例 | 相邻 README | 满足 | 按 README 用 Qwen 基于这些幻灯片生成。 |
