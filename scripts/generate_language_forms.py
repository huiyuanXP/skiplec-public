#!/usr/bin/env python3
"""Generate the glyph language tables from the Unicode 15.1 Unihan archive."""

import argparse
from pathlib import Path
from zipfile import ZipFile

OUTPUT = Path(__file__).resolve().parents[1] / "frontend/lib/contentLanguageForms.ts"
HEADER = """// Unicode 15.1 Unihan, Unicode-3.0 (see THIRD_PARTY_NOTICES.md).
// https://www.unicode.org/Public/15.1.0/ucd/Unihan.zip
// BMP code point order. Japanese forms are excluded to keep shared characters neutral.
// Traditional: kFrequency and kSimplifiedVariant present, kTraditionalVariant and kGB0 absent.
// Exclude kJoyoKanji and JIS X 0208 level 1 (kJis0 < 4800).
// Simplified: kGB0 present, kUnihanCore2020 excludes T, a kTraditionalVariant has kFrequency.
// Exclude kJoyoKanji, kJinmeiyoKanji and all kJis0.
"""


def generate(source: Path) -> str:
    fields: dict[str, dict[str, str]] = {}
    with ZipFile(source) as archive:
        for name in ("DictionaryLikeData", "OtherMappings", "Variants"):
            with archive.open(f"Unihan_{name}.txt") as lines:
                for line in lines:
                    if line.startswith(b"U+"):
                        code, key, value = line.decode().rstrip().split("\t", 2)
                        fields.setdefault(code, {})[key] = value

    traditional = []
    simplified = []
    for code, info in sorted(fields.items()):
        point = int(code[2:], 16)
        if point > 0xFFFF or "kJoyoKanji" in info:
            continue
        if (
            "kFrequency" in info
            and "kSimplifiedVariant" in info
            and "kTraditionalVariant" not in info
            and "kGB0" not in info
            and int(info.get("kJis0", "4800")) >= 4800
        ):
            traditional.append(chr(point))
        if (
            "kGB0" in info
            and "T" not in info.get("kUnihanCore2020", "")
            and "kJinmeiyoKanji" not in info
            and "kJis0" not in info
            and any("kFrequency" in fields.get(v, {}) for v in info.get("kTraditionalVariant", "").split())
        ):
            simplified.append(chr(point))

    return (
        HEADER
        + f"export const TRADITIONAL_ONLY =\n  /[{''.join(traditional)}]/\n"
        + f"export const SIMPLIFIED_ONLY =\n  /[{''.join(simplified)}]/\n"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, metavar="Unihan.zip")
    OUTPUT.write_text(generate(parser.parse_args().archive), encoding="utf-8")
