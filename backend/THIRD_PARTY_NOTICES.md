# Third-party notices

## bilingual_book_maker

The translation prompts in `backend/app/llm/translation.py` reproduce the
built-in prompt and Markdown rules from bilingual_book_maker; the final system
rule keeping formula placeholders unchanged is added by this project.

- Project: yihong0618/bilingual_book_maker
- Source: `base_translator.py` (`BUILTIN_PROMPT`) and `prompt_md.json`
- Commit: d5bc8e8fe1df5e6ae4135891ff4c11ca611d7e72
- License: MIT License (see below)
- Used in: `backend/app/llm/translation.py` (`translation_messages`)

## MIT License

Copyright (c) 2023 yihong

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## LiteLLM price table

`backend/app/llm/model_prices.json` keeps the chat and responses models of
LiteLLM's price table, converted to USD per million tokens by
`scripts/update_model_prices.py`.

- Project: BerriAI/litellm
- Source: `model_prices_and_context_window.json`, retrieved 2026-12-24
- License: MIT License

Copyright (c) 2023 Berri AI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Wikipedia

Knowledge suggestion definitions are the lead sentences of Wikipedia articles.
The interface shows the Wikipedia source name and links to the article.

- Source: https://www.wikipedia.org
- License: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)
- License text: https://creativecommons.org/licenses/by-sa/4.0/legalcode

## Locally built images

Users install these components from their respective upstreams when building
images locally. Anyone redistributing images must supply corresponding source,
changes, build scripts and relinking materials as required by each license.
Keep wheel `.dist-info` notices, native library licenses, Debian
`/usr/share/doc/<package>/copyright` files and referenced common licenses.
Versions below identify audited builds. Check the installed versions for
each image, including worker and processor variants.

### Runtime, media and database

- Debian FFmpeg and ffprobe 7.1.6-0+deb13u1 are command-line programs built
  with GPL support (GPL-2.0-or-later). See `ffmpeg -L`, the Debian ffmpeg
  copyright file and [Debian sources](https://sources.debian.org/src/ffmpeg/).
  Images copying mwader/static-ffmpeg 7.0.2 use GPL-3.0-or-later builds.
  Include the corresponding codec libraries (including x264 and x265) and
  build configuration when supplying source.
- psycopg2-binary 2.9.9 is LGPL-3.0-or-later with an OpenSSL linking exception.
  See `psycopg2_binary-2.9.9.dist-info/LICENSE` and
  [source](https://pypi.org/project/psycopg2/2.9.9/#files). The bundled libpq,
  OpenSSL, Kerberos and libkeyutils have their own terms.
- Python uses PSF terms. Node.js (including nodejs-wheel) uses MIT and the
  component notices in the corresponding Node release's LICENSE. Retain those
  when copying the executable. Celery code is BSD-3-Clause and its rendered
  documentation is CC BY-SA 4.0.
- KaTeX 0.16.27 in the agent runtime uses MIT for code and OFL-1.1 for fonts.
  See the [font credits and license](../THIRD_PARTY_NOTICES.md#katex-fonts).

### Python libraries and native code

- [semantic-version 2.10.0](https://pypi.org/project/semantic-version/2.10.0/)
  uses BSD-2-Clause for plugin version checks. Keep
  `semantic_version-2.10.0.dist-info/LICENSE`.
  [jsonschema 4.26.0](https://pypi.org/project/jsonschema/4.26.0/) uses MIT
  for schema validation. Keep `jsonschema-4.26.0.dist-info/licenses/COPYING`.
- MPL-2.0 covers [certifi 2026.11.20](https://pypi.org/project/certifi/2026.11.20/#files)
  and parts of [orjson 3.13.0](https://pypi.org/project/orjson/3.13.0/#files),
  [meteorjson 3.13.0](https://pypi.org/project/meteorjson/3.13.0/#files) and
  [tqdm 4.70.2](https://pypi.org/project/tqdm/4.70.2/#files). The latter three
  also carry MIT terms (selected where MIT or Apache-2.0 is offered).
  The links lead to release files. Supply the matching source distributions
  with any changes to covered files and keep all `.dist-info/licenses/` texts.
- Pillow 13.0.0 uses MIT-CMU. See `pillow-13.0.0.dist-info/licenses/LICENSE`,
  its SBOM and the notices for the bundled image codecs and text libraries,
  including FriBidi (LGPL-2.1-or-later). Portions of this software are copyright
  © The FreeType Project (https://www.freetype.org/). All rights reserved.
- NumPy and SciPy use BSD terms. Their wheel licenses also cover OpenBLAS,
  LAPACK and GCC runtime libraries (GPL with GCC Runtime Library Exception
  3.1 where specified). Check libquadmath separately (LGPL-2.1-or-later).

### PDF reading and repair

- **pypdfium2-team/pypdfium2 5.16.1** provides Python bindings for PDF
  inspection, text extraction and page rendering. The binding code offers
  Apache-2.0 or BSD-3-Clause. Documentation and examples use CC-BY-4.0.
  Retain all of `pypdfium2-5.16.1.dist-info/licenses/LICENSES/`, including
  `Apache-2.0.txt`, `BSD-3-Clause.txt` and `CC-BY-4.0.txt`.
- **PDFium 161.0.8216.0**, Copyright 2014 The PDFium Authors, is the
  BSD-3-Clause parser and rasterizer bundled with pypdfium2. Keep the entire
  `pypdfium2-5.16.1.dist-info/licenses/BUILD_LICENSES/` tree, including
  `pdfium.txt`, `SHARED/` and all relative includes. FreeType, ICU,
  libjpeg-turbo, HarfBuzz, PNG and other bundled components have separate terms.
- **pikepdf/pikepdf 10.20.0** reads page metadata and repairs damaged
  PDFs in memory before PDFium reopens them. The [corresponding source](https://pypi.org/project/pikepdf/10.20.0/#files)
  is available under [MPL-2.0](https://www.mozilla.org/en-US/MPL/2.0/).
  When distributing binaries, tell recipients how to obtain the matching
  source including any changes to covered files. Retain
  `pikepdf-10.20.0.dist-info/licenses/LICENSE.txt` and the adjacent
  `third-party-licenses/` directory. Its `README.md` indexes the notices
  for the libraries and data, including Hayro and the Rust standard library
  (MIT selected), pdfminer.six (MIT), the sRGB ICC profile (Zlib) and the
  veraPDF Consortium's rules (CC-BY-4.0, converted from XML and regrouped
  as JSON by pikepdf).
- **qpdf/qpdf 12.4.4** rebuilds cross-reference tables through the libqpdf
  bundled with pikepdf. See `pikepdf-10.20.0.dist-info/licenses/third-party-licenses/qpdf.txt`
  (Apache-2.0) and the accompanying `libjpeg-turbo.txt` and
  `libjpeg-turbo-README.ijg.txt` for JPEG support in pikepdf. The following
  acknowledgment applies to pikepdf and Pillow.
  This software is based in part on the work of the Independent JPEG Group.
- **lxml/lxml 6.2.1** handles XML metadata in pikepdf. Copyright (c) 2004
  Infrae. All rights reserved. See `lxml-6.2.1.dist-info/licenses/LICENSE.txt`
  (BSD-3-Clause) and `LICENSES.txt` for libxml2, libxslt, libexslt, zlib,
  libiconv and Schematron resources. Supply libiconv source and materials
  for relinking the extension under [LGPL-2.1](https://spdx.org/licenses/LGPL-2.1-only.html).
  Verify redistribution rights for `RNG2Schtrn.xsl` and `XSD2Schtrn.xsl`
  in `lxml/isoschematron/resources/xsl/` before shipping this wheel.

### Paper Reader export and system fonts

- **Kozea/WeasyPrint 70.0** typesets Paper Reader HTML as PDF.
  Copyright (c) 2011-2021, Simon Sapin and contributors. All rights reserved.
  The BSD-3-Clause text is in `weasyprint-70.0.dist-info/licenses/LICENSE`.
- **Kozea/Pyphen 0.19.0** supplies hyphenation to WeasyPrint. We select
  [MPL-1.1](https://www.mozilla.org/en-US/MPL/1.1/) from GPL-2.0-or-later,
  LGPL-2.1-or-later or MPL-1.1. See `/usr/share/common-licenses/MPL-1.1`,
  `pyphen-0.19.0.dist-info/licenses/LICENSE` and the [release source](https://pypi.org/project/pyphen/0.19.0/#files).
  Dictionaries have separate terms including GPL, LGPL, LPPL, BSD and
  Creative Commons. Retain `pyphen/dictionaries/README_hyph_*.txt` and
  dictionary headers. Verify unclear grants and supply editable sources and
  conversion instructions before redistributing the data.
- **GNOME/Pango 1.56.3-1** provides dynamically linked text layout for
  WeasyPrint. Debian lists LGPL-2.0-or-later and LGPL-2.1-or-later for
  the main files. Retain `/usr/share/common-licenses/LGPL-2.1`,
  `/usr/share/doc/libpango-1.0-0/copyright` and
  `/usr/share/doc/libpangoft2-1.0-0/copyright`. Preserve the ability to
  replace the libraries.
- **HarfBuzz 10.2.0-1+deb13u1** provides shaping and font subsetting.
  See `/usr/share/doc/libharfbuzz0b/copyright` and
  `/usr/share/doc/libharfbuzz-subset0/copyright` for MIT and file-specific terms.
- **WenQuanYi Micro Hei (文泉驿微米黑) 0.2.0-beta-4** provides CJK fallback
  for PDFium and WeasyPrint. We select Apache-2.0 from Apache-2.0 or
  GPL-3.0-or-later with the font exception. Keep
  `/usr/share/common-licenses/Apache-2.0` and
  `/usr/share/doc/fonts-wqy-microhei/copyright`.
- **Liberation Fonts 1:2.1.5-3** provide Latin fallback for rendering and
  export. See `/usr/share/doc/fonts-liberation/copyright` for SIL OFL-1.1,
  the Google and Red Hat credits and reserved names Arimo, Tinos, Cousine
  and Liberation.
