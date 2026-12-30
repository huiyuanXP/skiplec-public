"""Lecture name from the task's recording file."""

from app.note_generation.generate_note import get_lecture_name


def test_lecture_name_comes_from_an_audio_recording(tmp_path):
    (tmp_path / "ab1234c5.pdf").write_bytes(b"%PDF")
    (tmp_path / "EX1001 L2 Sample Processes.m4a").write_bytes(b"audio")
    assert get_lecture_name(str(tmp_path)) == "EX1001 L2 Sample Processes"


def test_video_wins_over_its_converted_audio(tmp_path):
    (tmp_path / "Lecture 7.mp4").write_bytes(b"video")
    (tmp_path / "Lecture 7.mp3").write_bytes(b"audio")
    assert get_lecture_name(str(tmp_path)) == "Lecture 7"


def test_folder_name_without_a_recording(tmp_path):
    assert get_lecture_name(str(tmp_path)) == tmp_path.name
