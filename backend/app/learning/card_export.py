"""Export knowledge points as a UTF-8 CSV that `parse_cards` can import back verbatim."""

from __future__ import annotations

import csv
import io
from collections.abc import Iterable, Mapping

from app.learning.models import KnowledgePoint

HEADER = "#separator:Comma\n#html:false\n#columns:front,back,tags,kind,course,course_id\n"


def export_cards(points: Iterable[KnowledgePoint], course_names: Mapping[str, str]) -> str:
    """Render points sorted by term key; every field is quoted so any content round-trips."""
    buffer = io.StringIO()
    writer = csv.writer(buffer, quoting=csv.QUOTE_ALL, lineterminator="\n")
    for point in sorted(points, key=lambda item: item.term_key):
        if point.course_id is not None and point.course_id in course_names:
            course = course_names[point.course_id]
            course_id = point.course_id
        else:
            course = ""
            course_id = ""
        writer.writerow([point.term, point.definition, point.tags, point.kind.value, course, course_id])
    return HEADER + buffer.getvalue()
