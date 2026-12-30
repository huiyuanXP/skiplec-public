# Third-party notices for the source repository and builds

Third-party works retain their own terms. The web build serves
`/THIRD_PARTY_LICENSES.txt` with the licenses and notices of bundled packages,
PDF resources and this repository-wide supplement. Each offline HTML file
has its own package list in the “Embedded asset licenses” comment. This
supplement also covers components used only in other parts of the project.
See [backend notices](backend/THIRD_PARTY_NOTICES.md) for installed components,
license locations and source links.

## Backend PDF components

[Reading and repair](backend/THIRD_PARTY_NOTICES.md#pdf-reading-and-repair)
use pypdfium2 (Apache-2.0 or BSD-3-Clause), PDFium (BSD-3-Clause),
pikepdf (MPL-2.0), qpdf (Apache-2.0) and lxml (BSD-3-Clause).
[Paper Reader export](backend/THIRD_PARTY_NOTICES.md#paper-reader-export-and-system-fonts)
uses WeasyPrint (BSD-3-Clause), Pyphen (MPL-1.1), Pango (LGPL),
HarfBuzz (MIT and file-specific terms), WenQuanYi Micro Hei (Apache-2.0)
and Liberation Fonts (OFL-1.1). Bundled libraries, XML resources and
hyphenation dictionaries retain their own terms.

## Code and resources

- KaTeX `katex@0.16.47` (web, offline and Paper Reader inline CSS) and
  `katex@0.16.27` (agent runtime and linked stylesheet) use MIT for code.
  Paper Reader HTML includes the MIT text from `katex/LICENSE` and references
  font files by URL. The fonts have separate terms below.
- MathJax `mathjax-full@3.2.2` uses Apache-2.0. The web app uses TeX input and
  SVG output. Paper Reader embeds formula paths in SVG images for PDF rendering.
  See `mathjax-full/LICENSE`.
- PDF.js `pdfjs-dist@4.10.38`, including its worker and web/pdf_viewer
  viewer components, uses Apache-2.0. `frontend/components/SidebarPdfViewer/pdfViewer.css`
  adapts the viewer styles from the same package.
  Adobe CMaps (Copyright 1990-2009 Adobe Systems Incorporated) carry BSD-style
  terms in `pdfjs-dist/cmaps/LICENSE`. Standard fonts carry the PDFium Authors'
  BSD terms in `standard_fonts/LICENSE_FOXIT` and the Liberation OFL-1.1
  in `standard_fonts/LICENSE_LIBERATION`. Both builds include all three files.
- Lucide `lucide-react@0.441.0` uses ISC, copyright (c) Lucide Contributors
  2022. Its Feather portions are MIT, copyright (c) Cole Bemis 2013-2022.
  See `lucide-react/LICENSE` and the Feather permission notice below.
- The DeepSeek Harness packages `@deepseek-ai/dsh-client-ui-renderer` and
  `@deepseek-ai/dsh-client-ui-slots` are both 0.3.0-rc.4, copyright (c) 2026
  DeepSeek. See [renderer MIT license](sdk/ts/ui-renderer/LICENSE) and
  [slots MIT license](sdk/ts/ui-slots/LICENSE).
- The paged whiteboard, retelling and selection-based branches in
  `frontend/agents/vibeStudy/prompt.ts` draw on the interaction design of
  [Vibe Learning](https://github.com/chimestone/vibe-learning/tree/d5a950c4c8fc8ee196e20ab36d2faf559d064bb7)
  (MIT, copyright (c) 2026 Tasihi89). Skiplec implements its own prompt text,
  tagged response format and diagram layout.
- The connector adapts schema normalization from Paseo v0.21.3 (Apache-2.0).
  See [connector notices](agent-connector/THIRD_PARTY_NOTICES.md) and
  [Paseo license](agent-connector/LICENSE-PASEO).
- For dual-licensed libraries we use JSZip 3.10.1 under MIT and DOMPurify
  3.4.17 under Apache-2.0. The bundled license files describe both choices.

## MIT licenses from upstream repositories

The License section of the [fastdom 1.0.12 package README](https://unpkg.com/fastdom@1.0.12/README.md)
matches the [upstream README](https://github.com/wilsonpage/fastdom/blob/20e3e201c9bf4d875ad5fa8e9d99c6c61c2142d5/README.md).

```text
(The MIT License)

Copyright (c) 2016 Wilson Page <wilsonpage@me.com>

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the 'Software'), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

[rehype-katex 7.0.1](https://github.com/remarkjs/remark-math/blob/88a9497e1ede93b958237c85edbf5651faeca7af/license) and
[remark-math 6.0.0](https://github.com/remarkjs/remark-math/blob/d5d0660b150810a535bbb07eac6cc96a4510aa24/license)
share this license at their respective release commits.

```text
(The MIT License)

Copyright (c) 2017 Junyoung Choi <fluke8259@gmail.com>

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
```

[@radix-ui/react-compose-refs 1.1.2](https://github.com/radix-ui/primitives/blob/fcef0668a5c827e5a4baac405474d75680f9a4eb/LICENSE)

```text
MIT License

Copyright (c) 2022 WorkOS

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
```

## Feather MIT license

```text
Copyright (c) 2013-2022 Cole Bemis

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
```

## KaTeX fonts

Both KaTeX versions above distribute fonts under OFL-1.1 (full text below).
Source for the attribution and reserved names is the OpenType `name` table,
records 0 and 13, in `katex/dist/fonts/KaTeX_*.ttf`.

```text
Copyright (c) 2009-2010, Design Science, Inc. (<www.mathjax.org>)
Copyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>),
with Reserved Font Names KaTeX_AMS, KaTeX_Caligraphic, KaTeX_Fraktur,
KaTeX_Main, KaTeX_Math, KaTeX_SansSerif, KaTeX_Script, KaTeX_Size1,
KaTeX_Size2, KaTeX_Size3, KaTeX_Size4 and KaTeX_Typewriter.
```

## Inter

- Used for: Latin body and interface text
- Shipped in: application and marketing site
- Package: `@fontsource-variable/inter@6.0.1`
- Copyright: Copyright 2020 The Inter Project Authors (https://github.com/rsms/inter)
- License: OFL-1.1

## Crimson Pro

- Used for: Latin serif headings
- Shipped in: application and marketing site
- Package: `@fontsource-variable/crimson-pro@6.0.1`
- Copyright: Copyright 2018 The Crimson Pro Project Authors (https://github.com/Fonthausen/CrimsonPro)
- License: OFL-1.1

## Noto Sans SC

- Used for: Simplified Chinese body and interface text
- Shipped in: application and marketing site
- Package: `@fontsource-variable/noto-sans-sc@6.0.0`
- Copyright: Copyright 2014-2021 Adobe (http://www.adobe.com/), with Reserved Font Name 'Source'
- License: OFL-1.1

## Noto Serif SC

- Used for: Simplified Chinese serif headings
- Shipped in: application and marketing site
- Package: `@fontsource-variable/noto-serif-sc@6.0.0`
- Copyright: Copyright 2012 Google Inc. All Rights Reserved.
- License: OFL-1.1

## Unicode Han Database

- Used for: script detection in `frontend/lib/contentLanguageForms.ts`
- Source: [Unihan 15.1](https://www.unicode.org/Public/15.1.0/ucd/Unihan.zip)
- License: [Unicode-3.0](https://www.unicode.org/license.txt)

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2026 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```

## SIL Open Font License, Version 1.1

```text
-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```
