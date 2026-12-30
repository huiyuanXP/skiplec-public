import argparse
from html import escape
from pathlib import Path

import markdown


def create_html_template(content, title):
    """
    构建完整的 HTML 字符串，包含 CSS 样式和 MathJax 配置
    """
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>{escape(title)}</title>

    <script>
    MathJax = {{
      tex: {{
        inlineMath: [['$', '$'], ['\\\\(', '\\\\)']],
        displayMath: [['$$', '$$'], ['\\\\[', '\\\\]']],
        processEscapes: true
      }},
      svg: {{
        fontCache: 'global'
      }}
    }};
    </script>
    <script type="text/javascript" id="MathJax-script" async
      src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js">
    </script>

    <style>
        body {{
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji";
            line-height: 1.6;
            color: #24292e;
            background-color: #ffffff;
            max-width: 900px;
            margin: 0 auto;
            padding: 40px 20px;
        }}

        /* 标题样式 */
        h1, h2, h3, h4, h5, h6 {{
            margin-top: 24px;
            margin-bottom: 16px;
            font-weight: 600;
            line-height: 1.25;
            color: #1f2328;
        }}
        h1 {{ font-size: 2em; border-bottom: 1px solid #eaecef; padding-bottom: .3em; }}
        h2 {{ font-size: 1.5em; border-bottom: 1px solid #eaecef; padding-bottom: .3em; margin-top: 1.5em; }}
        h3 {{ font-size: 1.25em; margin-top: 1.5em; }}

        /* 链接样式 */
        a {{ color: #0969da; text-decoration: none; }}
        a:hover {{ text-decoration: underline; }}

        /* 图片样式 */
        img {{
            max-width: 100%;
            height: auto;
            display: block;
            margin: 20px 0;
            border-radius: 6px;
            box-shadow: 0 4px 10px rgba(0,0,0,0.1);
        }}

        /* 代码块样式 */
        pre {{
            padding: 16px;
            overflow: auto;
            font-size: 85%;
            line-height: 1.45;
            background-color: #f6f8fa;
            border-radius: 6px;
        }}
        code {{
            padding: .2em .4em;
            margin: 0;
            font-size: 85%;
            background-color: rgba(175,184,193,0.2);
            border-radius: 6px;
            font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
        }}
        pre code {{
            padding: 0;
            background-color: transparent;
        }}

        /* 引用块样式 */
        blockquote {{
            padding: 0 1em;
            color: #656d76;
            border-left: 0.25em solid #d0d7de;
            margin: 0 0 16px 0;
        }}

        /* 列表样式 */
        ul, ol {{ padding-left: 2em; margin-bottom: 16px; }}
        li {{ margin-top: 0.25em; }}
        li > p {{ margin-top: 16px; }}

        /* 表格样式 */
        table {{
            border-spacing: 0;
            border-collapse: collapse;
            display: block;
            width: max-content;
            max-width: 100%;
            overflow: auto;
            margin-bottom: 16px;
        }}
        table th, table td {{
            padding: 6px 13px;
            border: 1px solid #d0d7de;
        }}
        table tr {{ background-color: #ffffff; border-top: 1px solid #d0d7de; }}
        table tr:nth-child(2n) {{ background-color: #f6f8fa; }}

        /* 分割线 */
        hr {{
            height: 0.25em;
            padding: 0;
            margin: 24px 0;
            background-color: #d0d7de;
            border: 0;
        }}

        /* MathJax 容器边距 */
        mjx-container {{
            overflow-x: auto;
            overflow-y: hidden;
            margin: 10px 0 !important;
        }}
    </style>
</head>
<body>
    {content}
</body>
</html>
"""


def convert_md_to_html(source: Path, output: Path, title: str) -> None:
    if source.resolve() == output.resolve():
        raise ValueError("Choose a separate HTML output file")
    text = source.read_text(encoding="utf-8")  # local-ok: standalone script
    content = markdown.markdown(text, extensions=["toc", "fenced_code", "tables", "sane_lists"])
    output.write_text(create_html_template(content, title), encoding="utf-8")  # local-ok: standalone script


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Convert a Markdown note to HTML.")
    parser.add_argument("source", type=Path)
    parser.add_argument("-o", "--output", type=Path)
    parser.add_argument("--title")
    args = parser.parse_args()
    convert_md_to_html(args.source, args.output or args.source.with_suffix(".html"), args.title or args.source.stem)
