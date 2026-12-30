"""Transcript loading: every format reaches the writer as timed segments."""

import json

from app.note_generation.chaptered.transcript import (
    format_transcript,
    load_transcript_segments,
    parse_transcript,
)

VTT_WITH_HOURS = """WEBVTT

1
00:00:01.000 --> 00:00:04.000
Welcome to lecture eight.

2
01:40:00.000 --> 01:40:05.000
Past the hundred minute mark.
"""

# Voxtral chunked output: every chunk joined with blank lines inside one cue.
VTT_JOINED_CHUNKS = """WEBVTT

1
00:00:00.000 --> 23:59:59.999
chunk one text
chunk two text
chunk three text
"""

SRT = """1
00:00:01,000 --> 00:00:02,500
First line.

2
01:00:00,000 --> 01:00:03,000
An hour in.
"""


def test_vtt_keeps_every_cue_and_hour_offsets():
    segments = parse_transcript(VTT_WITH_HOURS)
    assert [(s.start, s.text) for s in segments] == [
        (1, "Welcome to lecture eight."),
        (6000, "Past the hundred minute mark."),
    ]


def test_vtt_multiline_cue_keeps_all_text():
    (segment,) = parse_transcript(VTT_JOINED_CHUNKS)
    assert segment.text == "chunk one text chunk two text chunk three text"


def test_srt_is_parsed_with_timestamps():
    segments = parse_transcript(SRT)
    assert [(s.start, s.end, s.text) for s in segments] == [(1, 2.5, "First line."), (3600, 3603, "An hour in.")]


def test_whisper_json_keeps_segment_text_only():
    raw = json.dumps(
        {
            "text": "ignored full text",
            "segments": [
                {"id": 0, "start": 0.0, "end": 2.5, "text": " Hello", "tokens": [1, 2, 3], "avg_logprob": -0.2},
                {"id": 1, "start": 6000.0, "end": 6003.0, "text": " later", "tokens": [4]},
            ],
        }
    )
    segments = parse_transcript(raw)
    assert [(s.start, s.end, s.text) for s in segments] == [(0, 2.5, "Hello"), (6000, 6003, "later")]


def test_plain_text_becomes_untimed_lines():
    segments = parse_transcript("first paragraph\n\nsecond paragraph\n")
    assert [s.text for s in segments] == ["first paragraph", "second paragraph"]
    assert format_transcript(segments) == "first paragraph\nsecond paragraph"


def test_repetition_hallucination_collapses_into_one_segment():
    segments = [{"start": 10.0 + i, "end": 11.0 + i, "text": " Thank you." if i % 2 else "thank you"} for i in range(30)]
    raw = json.dumps({"segments": [{"start": 0, "end": 10, "text": "Real content."}, *segments]})

    result = parse_transcript(raw)

    assert [(s.start, s.end, s.text) for s in result] == [(0, 10, "Real content."), (10, 40, "thank you")]


def test_phrase_looping_inside_one_segment_collapses():
    (segment,) = parse_transcript(json.dumps({"segments": [{"start": 0, "end": 5, "text": "so the cache " * 12}]}))
    assert segment.text == "so the cache"


def test_format_uses_mm_ss_and_h_mm_ss_past_one_hour():
    assert format_transcript(parse_transcript(VTT_WITH_HOURS)) == (
        "00:01 - Welcome to lecture eight.\n1:40:00 - Past the hundred minute mark."
    )


def test_load_reads_task_folder_and_feeds_single_writer(tmp_path):
    from app.note_generation.generate_note import read_transcription_file

    (tmp_path / "transcription.txt").write_text(
        json.dumps({"segments": [{"start": 65, "end": 70, "text": " Cache lines.", "tokens": list(range(50))}]}),
        encoding="utf-8",
    )

    assert [s.text for s in load_transcript_segments(str(tmp_path))] == ["Cache lines."]
    assert read_transcription_file(str(tmp_path)) == "01:05 - Cache lines."


def test_load_returns_empty_without_transcript(tmp_path):
    assert load_transcript_segments(str(tmp_path)) == []


def test_repeats_far_apart_in_time_are_kept():
    raw = json.dumps({"segments": [{"start": 0, "end": 2, "text": "Any questions?"}, {"start": 3600, "end": 3602, "text": "Any questions?"}]})
    assert [s.start for s in parse_transcript(raw)] == [0, 3600]


def test_voxtral_paragraphs_in_one_cue_keep_all_text():
    paragraphs = [" ".join(f"p{i}w{j}" for j in range(80)) for i in range(3)]
    vtt = "WEBVTT\n\n1\n00:00:00.000 --> 23:59:59.999\n" + "\n\n".join(paragraphs) + "\n"

    text = " ".join(s.text for s in parse_transcript(vtt))

    assert all(p.strip() in text for p in paragraphs)


def test_long_single_segment_parses_quickly():
    import time

    words = [f"word{i}" for i in range(20000)]
    started = time.monotonic()
    (segment,) = parse_transcript("WEBVTT\n\n00:00:00.000 --> 02:00:00.000\n" + " ".join(words) + "\n")
    assert time.monotonic() - started < 2
    assert segment.text.split() == words
