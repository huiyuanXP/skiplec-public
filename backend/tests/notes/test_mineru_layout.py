import json
import re
from pathlib import Path

from app.notes.export_routes import _extract_mineru_layout


def test_extract_mineru_layout_normalizes_page_blocks():
    payload = {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [576, 782],
                "para_blocks": [
                    {
                        "bbox": [33, 61, 455, 71],
                        "type": "text",
                        "index": 2,
                        "lines": [
                            {
                                "spans": [
                                    {
                                        "type": "text",
                                        "content": "Received 14 January 2024",
                                    }
                                ]
                            }
                        ],
                    }
                    ,
                    {
                        "bbox": [66, 69, 508, 208],
                        "type": "image",
                        "index": 3,
                        "blocks": [
                            {
                                "type": "image_body",
                                "lines": [
                                    {
                                        "spans": [
                                            {
                                                "type": "image",
                                                "image_path": "https://cdn.example.com/figure.jpg",
                                            }
                                        ]
                                    }
                                ],
                            }
                        ],
                    },
                    {
                        "bbox": [36, 84, 537, 265],
                        "type": "table",
                        "index": 4,
                        "blocks": [
                            {
                                "type": "table_body",
                                "lines": [
                                    {
                                        "spans": [
                                            {
                                                "type": "table",
                                                "html": "<table><tr><td>A</td></tr></table>",
                                            }
                                        ]
                                    }
                                ],
                            }
                        ],
                    },
                ],
            }
        ]
    }

    layout = _extract_mineru_layout(payload, "mineru.json")

    assert layout["source_file"] == "mineru.json"
    assert layout["pages"][0]["width"] == 576
    assert layout["pages"][0]["height"] == 782
    assert layout["pages"][0]["blocks"][0] == {
        "id": "p0-b2",
        "pageIndex": 0,
        "type": "text",
        "bbox": [33.0, 61.0, 455.0, 71.0],
        "text": "Received 14 January 2024",
        "isTranslatableText": True,
    }
    assert layout["pages"][0]["blocks"][1]["isTranslatableText"] is False
    assert layout["pages"][0]["blocks"][1]["imagePath"] == "https://cdn.example.com/figure.jpg"
    assert layout["pages"][0]["blocks"][2]["isTranslatableText"] is False
    assert layout["pages"][0]["blocks"][2]["html"] == "<table><tr><td>A</td></tr></table>"


def test_extract_mineru_layout_marks_reference_lists_not_translatable():
    references = " ".join(f"[{index}] Author {index}. 2024. Paper title." for index in range(1, 80))
    payload = {
        "pdf_info": [
            {
                "page_idx": 4,
                "page_size": [576, 782],
                "para_blocks": [
                    {
                        "bbox": [33, 61, 455, 700],
                        "type": "list",
                        "index": 7,
                        "lines": [{"spans": [{"type": "text", "content": references}]}],
                    }
                ],
            }
        ]
    }

    layout = _extract_mineru_layout(payload)

    assert layout["pages"][0]["blocks"][0]["text"].startswith("[1] Author 1")
    assert layout["pages"][0]["blocks"][0]["isTranslatableText"] is False


def test_extract_mineru_layout_keeps_oversized_body_blocks_translatable():
    long_body = " ".join("This is a long paragraph for translation." for _ in range(700))
    assert len(long_body) > 20000
    payload = {
        "pdf_info": [
            {
                "page_idx": 2,
                "page_size": [576, 782],
                "para_blocks": [
                    {
                        "bbox": [33, 61, 455, 700],
                        "type": "text",
                        "index": 9,
                        "lines": [{"spans": [{"type": "text", "content": long_body}]}],
                    }
                ],
            }
        ]
    }

    layout = _extract_mineru_layout(payload)

    assert layout["pages"][0]["blocks"][0]["id"] == "p2-b9"
    assert layout["pages"][0]["blocks"][0]["isTranslatableText"] is True


def test_extract_mineru_layout_exposes_mineru_equation_spans():
    payload = {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [576, 782],
                "para_blocks": [
                    {
                        "bbox": [33, 61, 455, 120],
                        "type": "text",
                        "index": 2,
                        "lines": [
                            {
                                "spans": [
                                    {"type": "text", "content": "We employ agent "},
                                    {"type": "inline_equation", "content": "A _ { \\mathrm { t h i n k } }"},
                                    {"type": "text", "content": " for reasoning."},
                                ]
                            },
                            {
                                "spans": [
                                    {
                                        "type": "interline_equation",
                                        "content": "(\\mathcal {R}, a _ {T}) = A _ {\\text { think }} (q, \\mathcal {D})\\tag{1}",
                                    }
                                ]
                            },
                        ],
                    }
                ],
            }
        ]
    }

    layout = _extract_mineru_layout(payload)

    block = layout["pages"][0]["blocks"][0]
    assert block["mathSpans"] == [
        {"type": "inline_equation", "text": "A _ { \\mathrm { t h i n k } }"},
        {
            "type": "interline_equation",
            "text": "(\\mathcal {R}, a _ {T}) = A _ {\\text { think }} (q, \\mathcal {D})\\tag{1}",
        },
    ]


def test_extract_mineru_layout_adds_markdown_with_equation_delimiters():
    payload = {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [576, 782],
                "para_blocks": [
                    {
                        "bbox": [33, 61, 455, 120],
                        "type": "text",
                        "index": 2,
                        "lines": [
                            {
                                "spans": [
                                    {"type": "text", "content": "We employ agent "},
                                    {"type": "inline_equation", "content": "  A _ { \\mathrm { t h i n k } }  "},
                                    {"type": "text", "content": " for reasoning."},
                                ]
                            },
                            {
                                "spans": [
                                    {
                                        "type": "interline_equation",
                                        "content": " (\\mathcal {R}) = A (q)\\tag{1} ",
                                    }
                                ]
                            },
                        ],
                    }
                ],
            }
        ]
    }

    block = _extract_mineru_layout(payload)["pages"][0]["blocks"][0]

    assert block["text"] == "We employ agent A _ { \\mathrm { t h i n k } } for reasoning. (\\mathcal {R}) = A (q)\\tag{1}"
    assert block["markdown"] == (
        "We employ agent $A _ { \\mathrm { t h i n k } }$ for reasoning. "
        "$$(\\mathcal {R}) = A (q)\\tag{1}$$"
    )
    assert _strip_markdown_math_delimiters(block["markdown"]) == block["text"]


def test_extract_mineru_layout_escapes_dollar_sign_in_markdown_text():
    payload = _layout_payload([_text_block("text", "The fee is $5 per item.")])

    block = _extract_mineru_layout(payload)["pages"][0]["blocks"][0]

    assert block["text"] == "The fee is $5 per item."
    assert block["markdown"] == "The fee is \\$5 per item."


def test_extract_mineru_layout_omits_markdown_when_equal_to_text():
    payload = _layout_payload([_text_block("text", "Plain body text.")])

    block = _extract_mineru_layout(payload)["pages"][0]["blocks"][0]

    assert block["text"] == "Plain body text."
    assert "markdown" not in block


def _strip_markdown_math_delimiters(markdown: str) -> str:
    return re.sub(
        r"\$\$(.+?)\$\$|\$(.+?)\$",
        lambda match: match.group(1) if match.group(1) is not None else match.group(2),
        markdown,
    )


def _layout_payload(*pages: list[dict]) -> dict:
    return {
        "pdf_info": [
            {
                "page_idx": page_index,
                "page_size": [576, 782],
                "para_blocks": [
                    {
                        "bbox": [33, 61 + offset * 30, 455, 71 + offset * 30],
                        "index": offset,
                        **block,
                    }
                    for offset, block in enumerate(blocks)
                ],
            }
            for page_index, blocks in enumerate(pages)
        ]
    }


def _text_block(block_type: str, content: str, **extra) -> dict:
    return {
        "type": block_type,
        "lines": [{"spans": [{"type": "text", "content": content}]}],
        **extra,
    }


def _translatable_flags(layout: dict) -> list[tuple[str, bool]]:
    return [
        (block["text"], block["isTranslatableText"])
        for page in layout["pages"]
        for block in page["blocks"]
    ]


def test_extract_mineru_layout_skips_numbered_references_until_appendix():
    payload = _layout_payload(
        [
            _text_block("title", "Introduction"),
            _text_block("text", "Transformer models learn useful representations."),
            _text_block("title", "References"),
            _text_block("list", "[1] A. Author. Attention is all you need. 2017."),
            _text_block("list", "[2] B. Writer. Scaling laws for language models. 2020."),
        ],
        [
            _text_block("title", "Appendix"),
            _text_block("text", "The appendix describes implementation details."),
        ],
    )

    flags = _translatable_flags(_extract_mineru_layout(payload))

    assert flags == [
        ("Introduction", True),
        ("Transformer models learn useful representations.", True),
        ("References", False),
        ("[1] A. Author. Attention is all you need. 2017.", False),
        ("[2] B. Writer. Scaling laws for language models. 2020.", False),
        ("Appendix", True),
        ("The appendix describes implementation details.", True),
    ]


def test_extract_mineru_layout_skips_author_year_references_and_resumes_at_same_level_heading():
    payload = _layout_payload(
        [
            _text_block("title", "Results"),
            _text_block("text", "Accuracy improves with scale."),
            _text_block("title", "Bibliography"),
            _text_block("text", "Vaswani, A. et al. (2017). Attention is all you need. NeurIPS."),
            _text_block("sub_title", "Selected Venues"),
            _text_block("text", "Devlin, J. (2018). BERT. NAACL."),
            _text_block("title", "7 Conclusion"),
            _text_block("text", "We summarize the findings."),
        ]
    )

    flags = _translatable_flags(_extract_mineru_layout(payload))

    assert flags == [
        ("Results", True),
        ("Accuracy improves with scale.", True),
        ("Bibliography", False),
        ("Vaswani, A. et al. (2017). Attention is all you need. NeurIPS.", False),
        ("Selected Venues", False),
        ("Devlin, J. (2018). BERT. NAACL.", False),
        ("7 Conclusion", True),
        ("We summarize the findings.", True),
    ]


def test_extract_mineru_layout_skips_acknowledgments_until_appendix():
    payload = _layout_payload(
        [
            _text_block("title", "Acknowledgments"),
            _text_block("text", "We thank the anonymous reviewers for their feedback."),
            _text_block("title", "Appendix A: Proofs"),
            _text_block("text", "All proofs follow by induction."),
        ]
    )

    assert _translatable_flags(_extract_mineru_layout(payload)) == [
        ("Acknowledgments", False),
        ("We thank the anonymous reviewers for their feedback.", False),
        ("Appendix A: Proofs", True),
        ("All proofs follow by induction.", True),
    ]


def test_extract_mineru_layout_resumes_at_letter_prefixed_appendix():
    payload = _layout_payload(
        [
            _text_block("title", "REFERENCES"),
            _text_block("text", "Smith, J. (2020). A cited paper. Conference."),
            _text_block("title", "A APPENDIX"),
            _text_block("text", "The appendix contains additional experiments."),
        ]
    )

    assert _translatable_flags(_extract_mineru_layout(payload)) == [
        ("REFERENCES", False),
        ("Smith, J. (2020). A cited paper. Conference.", False),
        ("A APPENDIX", True),
        ("The appendix contains additional experiments.", True),
    ]


def test_extract_mineru_layout_skips_chinese_reference_heading():
    payload = _layout_payload(
        [
            _text_block("title", "5 参考文献"),
            _text_block("text", "[1] 张三. 深度学习研究. 2021."),
            _text_block("title", "6 结论"),
            _text_block("text", "本文提出了新的方法。"),
        ]
    )

    assert _translatable_flags(_extract_mineru_layout(payload)) == [
        ("5 参考文献", False),
        ("[1] 张三. 深度学习研究. 2021.", False),
        ("6 结论", True),
        ("本文提出了新的方法。", True),
    ]


def test_extract_mineru_layout_skips_link_formula_and_number_only_blocks():
    payload = _layout_payload(
        [
            _text_block("text", "https://example.org/paper.pdf"),
            _text_block("text", "doi: 10.1145/3292500.3330701"),
            _text_block("text", "corresponding.author@example.edu"),
            _text_block("text", "E = mc^2"),
            _text_block("interline_equation", r"\frac{a}{b} = \sum_i x_i"),
            _text_block("text", "(3.2)"),
            _text_block("text", "Figure 2: Overview of the pipeline."),
        ]
    )

    assert _translatable_flags(_extract_mineru_layout(payload)) == [
        ("https://example.org/paper.pdf", False),
        ("doi: 10.1145/3292500.3330701", False),
        ("corresponding.author@example.edu", False),
        ("E = mc^2", False),
        (r"\frac{a}{b} = \sum_i x_i", False),
        ("(3.2)", False),
        ("Figure 2: Overview of the pipeline.", True),
    ]


def test_extract_mineru_layout_keeps_body_sentences_starting_with_reference_words():
    payload = _layout_payload(
        [
            _text_block("text", "References to prior work motivate this study."),
            _text_block("text", "Appendix experiments are summarized separately."),
        ]
    )

    assert _translatable_flags(_extract_mineru_layout(payload)) == [
        ("References to prior work motivate this study.", True),
        ("Appendix experiments are summarized separately.", True),
    ]


def test_extract_mineru_layout_marks_hard_and_soft_skip_kinds():
    payload = _layout_payload(
        [
            _text_block("text", ""),
            _text_block("image", "Figure body"),
            _text_block("ref_text", "[1] A reference block."),
            _text_block("text", "https://example.org/paper.pdf"),
            _text_block("text", "E = mc^2"),
            _text_block("text", "(3.2)"),
            _text_block("text", "Body text."),
        ]
    )

    blocks = _extract_mineru_layout(payload)["pages"][0]["blocks"]
    decisions = [
        (block.get("translationSkipReason"), block.get("translationSkipKind"), block["isTranslatableText"])
        for block in blocks
    ]

    assert decisions == [
        ("empty_text", "hard", False),
        ("image_block", "hard", False),
        ("reference_block", "hard", False),
        ("link_or_contact", "soft", False),
        ("formula", "soft", False),
        ("numbering", "soft", False),
        (None, None, True),
    ]


def test_extract_mineru_layout_accepts_only_exact_reference_headings():
    for heading in (
        "References",
        "References and Notes",
        "References Cited",
        "Bibliography",
        "Acknowledgments",
        "Acknowledgements",
        "Acknowledgment",
        "6 参考文献",
    ):
        payload = _layout_payload(
            [
                _text_block("title", heading),
                _text_block("text", "Reference entry."),
                _text_block("title", "Conclusion"),
                _text_block("text", "Body after references."),
            ]
        )
        assert _translatable_flags(_extract_mineru_layout(payload)) == [
            (heading, False),
            ("Reference entry.", False),
            ("Conclusion", True),
            ("Body after references.", True),
        ]


def test_extract_mineru_layout_keeps_heading_like_body_titles_translatable():
    for heading in (
        "Reference",
        "Reference Frames in Physics",
        "References to prior work",
        "Acknowledgments of limitations",
        "Related Work and References",
    ):
        payload = _layout_payload([_text_block("title", heading, text_level=1)])
        assert _translatable_flags(_extract_mineru_layout(payload)) == [(heading, True)]


def test_extract_mineru_layout_keeps_numbered_reference_entries_inside_skipped_section():
    payload = _layout_payload(
        [
            _text_block("title", "References"),
            _text_block("text", "1 Smith J, Title of paper arXiv 2020"),
            _text_block("text", "2 Jones K Another Paper NeurIPS 2019"),
            _text_block("title", "Limitations"),
            _text_block("text", "Limitation paragraph."),
        ]
    )

    assert _translatable_flags(_extract_mineru_layout(payload)) == [
        ("References", False),
        ("1 Smith J, Title of paper arXiv 2020", False),
        ("2 Jones K Another Paper NeurIPS 2019", False),
        ("Limitations", True),
        ("Limitation paragraph.", True),
    ]


def test_extract_mineru_layout_resumes_on_explicit_text_level_heading():
    payload = _layout_payload(
        [
            _text_block("title", "References"),
            _text_block("text", "Smith 2020. foo."),
            _text_block("text", "B Proofs", text_level=1),
            _text_block("text", "proof text."),
        ]
    )

    assert _translatable_flags(_extract_mineru_layout(payload)) == [
        ("References", False),
        ("Smith 2020. foo.", False),
        ("B Proofs", True),
        ("proof text.", True),
    ]


def test_extract_mineru_layout_across_pages_skips_references_and_resumes_appendix():
    fixture = Path(__file__).resolve().parents[1] / "fixtures" / "synthetic_mineru_references.json"
    layout = _extract_mineru_layout(json.loads(fixture.read_text(encoding="utf-8")), "layout.json")
    blocks = [block for page in layout["pages"] for block in page["blocks"]]
    texts = [block["text"] for block in blocks]
    limitations_index = texts.index("Limitations")
    references_index = texts.index("References")
    appendix_index = texts.index("A Appendix")

    assert blocks[references_index]["id"] == "p5-b2"
    assert blocks[appendix_index - 1]["id"] == "p6-b7"
    assert blocks[appendix_index]["id"] == "p6-b8"
    assert blocks[limitations_index]["isTranslatableText"] is True
    assert blocks[references_index]["isTranslatableText"] is False
    assert all(not block["isTranslatableText"] for block in blocks[references_index + 1 : appendix_index])
    assert blocks[appendix_index]["isTranslatableText"] is True
    assert blocks[appendix_index + 1]["isTranslatableText"] is True
