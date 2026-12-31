# Multi-armed bandit citation acceptance fixture

English · [简体中文](README.zh-CN.md)

The authored lecture descriptions and generated notes in this directory ship under the [repository license](../../../../../LICENSE).

- `slides.json` is the parsed description of the authored 14-page multi-armed bandit lecture; its order and page numbers verify note citations.
- `deepseek-zh.md` is the Chinese note generated chapter by chapter by deepseek-v4.1-flash from this lecture.
- `qwen-en.md` is the English note generated chapter by chapter by qwen3.8:27b from the same lecture.

Both notes keep 12 citation markers each. The [note acceptance test](../../test_note_validator.py) reads the fixed text directly, checks citations against the source, then shuffles the citation order or moves all citations to the end, verifying that both errors are detected.
