# Release license checklist

English · [简体中文](license-checklist.zh-CN.md)

Review the exact release tree and both built outputs after each lock or asset change.
**Met** means the stated evidence and notice cover the indicated use.
**Action** means obtain evidence, replace the item or omit it from the release.
The self-hosted release ships source and build instructions only. Users fetch packages
and images from upstream through `deploy/Dockerfile.backend`,
`deploy/Dockerfile.frontend` and `deploy/docker-compose.local.yml`.
Before distributing a prebuilt image, inventory each shipped layer, version,
binary and build option. Retain notices, supply corresponding source and
build scripts, and provide relinking materials where required. Review each
image separately against the [backend inventory](../backend/THIRD_PARTY_NOTICES.md#locally-built-images).

Locations used below are [root](../THIRD_PARTY_NOTICES.md), [backend](../backend/THIRD_PARTY_NOTICES.md),
**web** (`dist/THIRD_PARTY_LICENSES.txt`), **offline** (the HTML license comment),
and **project** (the repository LICENSE). Commit IDs refer to the development history.

## Software and data

| Component | License | Supplied with | Status | Evidence and release check |
| --- | --- | --- | --- | --- |
| Rendered npm modules | MIT, ISC, BSD, Apache-2.0, 0BSD and package-specific terms | web, offline | Met | Rollup rendered modules, package metadata and license files. Compare versions and review any homepage-only entries. |
| @panzoom/panzoom 4.6.2 | MIT | web, offline | Met | The build reads `@panzoom/panzoom/MIT-License.txt` from the package. |
| fastdom 1.0.12, rehype-katex 7.0.1, remark-math 6.0.0, @radix-ui/react-compose-refs 1.1.2 | MIT | root, web, offline | Met | [Upstream texts and credits](../THIRD_PARTY_NOTICES.md#mit-licenses-from-upstream-repositories) supplement package metadata. The offline template includes all four notices and bundles code from the first three. Match the fastdom README and the other three repository licenses to each locked release. |
| JSZip 3.10.1, DOMPurify 3.5.2, khroma 2.1.0 | MIT, Apache-2.0, MIT | root, generated lists where bundled | Met | LICENSE.markdown, LICENSE, lowercase license respectively. First two are dual licensed. |
| PostHog JS 1.400.0, pako 1.0.11 | Apache-2.0 AND MIT, MIT AND Zlib | web | Met | Retain PostHog and Mixpanel credits and pako/lib/zlib/README with package licenses. |
| PDF.js 4.10.38, worker, web/pdf_viewer components and adapted pdfViewer.css | Apache-2.0 | root, web, offline | Met | pdfjs-dist/LICENSE covers the worker and the web/pdf_viewer viewer components in the same package; locked worker version. frontend/components/SidebarPdfViewer/pdfViewer.css adapts the viewer styles from that package. |
| Adobe CMaps, Foxit, Liberation | Adobe BSD-style, PDFium BSD, OFL-1.1 | web, offline | Met | pdfjs-dist/cmaps/LICENSE and standard_fonts/LICENSE_FOXIT and LICENSE_LIBERATION. |
| KaTeX 0.16.47 and 0.16.27 | MIT code, OFL-1.1 fonts | root, web, offline, agent install, paper HTML | Met | Root and agents locks, font name IDs 0 and 13 and package LICENSE. Preserve reserved names. Paper HTML inlines 0.16.47 CSS and MIT text, references relative `fonts/KaTeX_*` URLs and links [0.16.27 CSS](https://cdn.jsdelivr.net/npm/katex@0.16.27/dist/katex.min.css). The paper exporter embeds no KaTeX font files. |
| MathJax 3.2.2 | Apache-2.0 | root, web, paper PDF render input | Met | `mathjax-full/LICENSE`. The PDF renderer receives data URLs for formula SVGs with local glyph paths and source and license comments. Check font grants before adding CHTML WOFF files. |
| Inter, Crimson Pro 6.0.1 and Noto Sans SC, Noto Serif SC 6.0.0 | OFL-1.1 | root, web | Met | Root lock and four @fontsource-variable LICENSE files. |
| Lucide React 0.441.0 and Feather | ISC and MIT | root, web, offline | Met | lucide-react/LICENSE attributes Cole Bemis and Lucide Contributors. |
| Unihan 15.1 | Unicode-3.0 | root, web, offline | Met | contentLanguageForms.ts and generation script identify the data release. |
| DeepSeek Harness UI renderer and slots 0.3.0-rc.4 | MIT | sdk/ts/ui-renderer and sdk/ts/ui-slots LICENSE files, web | Met | Both SOURCE.md records and sdk/README.md identify upstream 9e7a095 and adaptations. |
| Vibe Learning interaction design | MIT | root | Met | Compare upstream d5a950c answer-spec.md and topic-spec.md to agents/vibeStudy/prompt.ts. Original wording and tagged diagram format. |
| Paseo v0.21.3 schema port | Apache-2.0 | agent-connector/THIRD_PARTY_NOTICES.md and LICENSE-PASEO | Met | Attribution next to normalizeCodexOutputSchema. |
| bilingual_book_maker translation prompts | MIT | backend | Met | Commit d5bc8e8, copied prompts and local change identified. |
| LiteLLM price table | MIT | backend | Met | model_prices.json names its source. scripts/update_model_prices.py converts it. Update the retrieval date with each refresh. |
| Wikipedia excerpts | CC BY-SA 4.0 | backend, article link in UI | Met | KnowledgeTermPopover.tsx links the source. Keep attribution and change notices for adaptations. |
| Claude Agent SDK 0.3.326 and platform binaries | Anthropic commercial terms | connector user install | Met | Connector lock and SDK README. Check separate redistribution rights before bundling binaries. |
| pypdfium2 5.16.1 and PDFium 161.0.8216.0 | Apache-2.0 or BSD-3-Clause bindings, CC-BY-4.0 docs and examples, BSD-3-Clause engine and component terms | backend, wheel | Met | Keep both `licenses/LICENSES/` and `licenses/BUILD_LICENSES/`, including `pdfium.txt`, `SHARED/` and relative includes. |
| pikepdf 10.20.0 | MPL-2.0 and bundled data terms | backend, wheel | Met | [Source and notices](../backend/THIRD_PARTY_NOTICES.md#pdf-reading-and-repair). Retain the complete third-party directory, including the veraPDF attribution, conversion history and CC-BY-4.0 text. Provide matching source for covered files with any changes. |
| qpdf 12.4.4 | Apache-2.0 | pikepdf wheel | Met | Runtime library version and `third-party-licenses/qpdf.txt`. Keep both JPEG notices and the IJG acknowledgment. |
| lxml 6.2.1 | BSD-3-Clause and component terms | pikepdf dependency | Action | Before distributing images, verify grants for `RNG2Schtrn.xsl` and `XSD2Schtrn.xsl` or remove and retest. Provide libiconv source and relinking materials under LGPL-2.1. |
| WeasyPrint 70.0 | BSD-3-Clause | backend, wheel | Met | Paper Reader PDF export. Keep `weasyprint-70.0.dist-info/licenses/LICENSE`. |
| Pyphen 0.19.0 | MPL-1.1 selected | WeasyPrint dependency | Met | [Release source and license locations](../backend/THIRD_PARTY_NOTICES.md#paper-reader-export-and-system-fonts). Retain the tri-license notice and MPL text. |
| Pyphen dictionaries | GPL, LGPL, LPPL, BSD, Creative Commons and other grants | Pyphen wheel | Action | Before redistributing the 51 dictionaries, verify headers and READMEs against upstream, especially bg_BG, sk_SK, eo, id_ID, mr_IN, nl_NL, ru_RU, sa_IN and the lij_IT license reference. Supply editable sources and conversion instructions. |
| Pango 1.56.3-1 and HarfBuzz 10.2.0-1+deb13u1 | LGPL-2.0-or-later and LGPL-2.1-or-later, MIT and file-specific terms | backend, system install | Met | Debian copyright files for both Pango and both HarfBuzz packages. Keep source and library replacement support with redistributed images. |
| WenQuanYi Micro Hei 0.2.0-beta-4 and Liberation Fonts 1:2.1.5-3 | Apache-2.0 selected, OFL-1.1 | backend, system install | Met | Retain font package notices and reserved names. Check Debian packaging files separately. |
| FFmpeg, psycopg2, system libraries | GPL, LGPL with applicable exceptions | backend, local install | Met | Dockerfile, ffmpeg -L and wheel LICENSE. Supply matching code and build materials with redistributed binaries. |
| certifi, meteorjson, orjson, tqdm | MPL-2.0 and applicable MIT | backend, wheels | Met | Release source links and dist-info licenses. Match exact installed releases. |
| semantic-version 2.10.0, jsonschema 4.26.0 | BSD-2-Clause, MIT | backend, wheels | Met | Retain the [wheel notices](../backend/THIRD_PARTY_NOTICES.md#python-libraries-and-native-code) for plugin version checks and schema validation. |
| Pillow, FreeType, JPEG, NumPy, SciPy | MIT-CMU, FTL, IJG, BSD and component terms | backend, wheels | Met | License files and native library inventory. Preserve acknowledgments and runtime exceptions. |
| PostgreSQL, Redis, SeaweedFS, nginx, Node and Python | PostgreSQL, Redis choices, Apache-2.0, BSD, MIT, PSF | upstream installs | Met | Compose and Dockerfile references. Review actual Redis modules, versions and terms before mirroring images. |

## Tracked artwork and screenshots

Check each path against the repository root. Review visible lesson content as well as UI ownership.

| File | License | Supplied with | Status | Evidence and release check |
| --- | --- | --- | --- | --- |
| `backend/app/transcription/assets/connection_test.mp3` | Public domain | n/a | Met | 0a8ad0d7f, MP3 of whisper.cpp `samples/jfk.wav`: excerpt of the 1961 Kennedy inaugural address, a US federal government work (17 U.S.C. 105). |
| `frontend/public/favicon.svg` | Project | project | Met | 429862955 and 818cddd2a, matching sl wordmark SVG. Georgia is a font reference. |
| `frontend/public/images/landing/note-en-dark.webp` | Project | project | Met | `e2e/readme-screenshots.mjs` captures an original English note and page 2 of `sample-slides.pdf` with a fictional account. |
| `frontend/public/images/landing/note-en-light.webp` | Project | project | Met | `e2e/readme-screenshots.mjs` captures an original English note and page 2 of `sample-slides.pdf` with a fictional account. |
| `frontend/public/images/landing/note-zh-dark.webp` | Project | project | Met | `e2e/readme-screenshots.mjs` captures an original Chinese note and page 2 of `sample-slides.pdf` with a fictional account. |
| `frontend/public/images/landing/note-zh-light.webp` | Project | project | Met | `e2e/readme-screenshots.mjs` captures an original Chinese note and page 2 of `sample-slides.pdf` with a fictional account. |

## Test and sample material

Paths below start at `backend/tests/fixtures/` unless marked otherwise.
See the [fixture record](../backend/tests/fixtures/README.md) for sources and transformations.

| File | License | Supplied with | Status | Evidence and release check |
| --- | --- | --- | --- | --- |
| `README.md` | Project | project | Met | 00cbe1028, original provenance notes and source credits. |
| `citation-navigation-note.md` | Project | project | Met | 19e462ca3, synthetic citation marker and smoke text. |
| `generate.py` | Project | project | Met | Original solar panel experiment script, illustrations and FFmpeg commands. |
| `backend/tests/pdf_factory.py` | Project | project | Met | Original PDF generator for text, shapes, page dimensions and rotations. |
| `pdf/password.pdf` | Project | project | Met | Two blank pages from `make_pdf(2)`, saved with pikepdf encryption for the password-required test. Rebuild instructions in the fixture README. |
| `sample-slides.pdf` | Project | project | Met | Four pages generated by slides() from original text and drawings. |
| `sample-lecture.mp4` | Project | project | Met | lecture() combines rendered pages and synthesized Flite speech. |
| `sample-lecture.vtt` | Project | project | Met | Timed cues from the same original script. |
| `sample-video-5s.webm` | Project | project | Met | afc3391ce, FFmpeg-generated VP8/Opus test pattern per README. |
| `sample-video-frame-00-02.jpg` | Project | project | Met | generate.py extracts the color bars frame at two seconds. |
| `synthetic_mineru_references.json` | Project | fixture README | Met | Original two-column layout on pages 6–7 with fictitious authors and titles, references spanning the page break and an appendix. |
| `acceptance/paper.json` | Project sample | fixture README | Met | Original three-page example with fictitious measurements, references and translated blocks. |
| `acceptance/frames.json` | Project sample | fixture README | Met | 00cbe1028, generated descriptions of three frames of an original bandit lesson. |
| `backend/tests/note_generation/fixtures/acceptance/slides.json` | Project sample | adjacent README | Met | Original bandit slides recorded in the acceptance README. |
| `backend/tests/note_generation/fixtures/acceptance/deepseek-zh.md` | Project sample | adjacent README | Met | Generated from those slides with DeepSeek per README. |
| `backend/tests/note_generation/fixtures/acceptance/qwen-en.md` | Project sample | adjacent README | Met | Generated from those slides with Qwen per README. |
