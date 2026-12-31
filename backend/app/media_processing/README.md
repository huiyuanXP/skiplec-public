# Media Processing

English · [简体中文](README.zh-CN.md)

Image deduplication, video frame extraction, Markdown to HTML conversion and export helpers. File access goes through `app.shared.path_helper`.

## Files

| File | Responsibility |
| --- | --- |
| `frame_names.py` | Frame file name contract `frame_{MM}_{SS}.jpg` (MM is 2–3 digits, supporting ≥100 minutes): `FRAME_PATTERN`, `FRAME_IMAGE_PATTERN`, the note reference `FRAME_REF_PATTERN` (`*frames-[mm:ss]`), `frame_stem` and `frame_seconds`; shared by `helpers.frame_splitter`, `staged_frames` and `generate_note` |
| `image_comparator.py` | `DEFAULT_SIMILARITY_THRESHOLD` (phash distance threshold 5, shared by all callers); `filter_similar_images` returns `DedupResult(keep, failures)`: sorts by frame time, hashes each image independently and compares it with the last kept image; images that cannot be read or decoded are kept and recorded in `failures`, and this function deletes no files; `is_image_file` checks extensions (used by `sidenote_handler`) |
| `frame_extractor.py` | `staged_frames` uses ffmpeg to scan every audio and video track except cover art, times them on the decode timeline and skips packets flagged as discard. When the last packet of any track is damaged, it checks the header duration with ffprobe and raises an error when the shortfall exceeds 1% (at least 0.1 seconds). ffmpeg auto-selects the video track and decodes once, saving one `frame_MM_SS.jpg` every N seconds from second 0; the first and last frames pad the ends, frames go into a hidden staging directory first and the caller publishes them. When a command fails, it logs a redacted diagnostic and the exit code; for a truncated recording it also logs the readable seconds and the expected seconds. On failure it raises `RuntimeError` and removes the temporary images |
| `md2html.py` | Standalone script: `create_html_template`, `convert_md_to_html` |
| `export.py` | `ExportUtils.export(output_format, title, content)`: rewrites static image paths and dispatches by format; `_to_pdf` is implemented, while the `html`, `word` and `image` branches have no implementation yet |

## Integration

- Callers: the recording and sidenote flows in [document_parsing](../document_parsing/README.md) use `staged_frames` and `filter_similar_images`; the [screenshot pipeline](../document_parsing/README.md#recording-pipeline) publishes frame files one by one inside `with staged_frames(...)` and removes the sibling `.skiplec-frames-*` directory on exit. `sidenote_handler.dedup_frames` registers the selected frames, and `dedup_slides` deletes duplicate pages. Both collect hashing, deletion or re-upload failures into `warnings`.
- Failures should return recognizable domain errors and log structured context.
- Before using `ExportUtils`, confirm that the target format has an implementation.

## Verification

Run these inside the `backend-test` container; see the [test map](../../../docs/testing.md) for the command prefix:

```bash
pytest tests/media_processing
```
