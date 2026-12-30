"""
Windows UTF-8 Encoding Patches

This module patches Python's standard library to use UTF-8 encoding by default
on Windows systems, which otherwise default to locale-specific encodings like
GBK that can cause encoding errors with international characters.

Moved from app.utils.windows_encoding to app.shared.windows_encoding during codebase restructuring.

IMPORTANT: This module must be imported before any code that uses:
- pathlib.Path.read_text() / write_text()
- tempfile.NamedTemporaryFile()
- tempfile.SpooledTemporaryFile()

Usage:
    from app.shared.windows_encoding import apply_utf8_patches
    apply_utf8_patches()  # Call once at application startup
"""

import sys
import tempfile

_patches_applied = False


def apply_utf8_patches() -> None:
    """
    Apply UTF-8 encoding patches for Windows.

    This function is idempotent - calling it multiple times has no effect
    after the first call.
    """
    global _patches_applied

    if _patches_applied or sys.platform != "win32":
        return

    import pathlib

    # Patch pathlib.Path.read_text to default to UTF-8
    _original_read_text = pathlib.Path.read_text

    def _patched_read_text(self, encoding=None, errors=None):
        if encoding is None:
            encoding = "utf-8"
        return _original_read_text(self, encoding=encoding, errors=errors)

    pathlib.Path.read_text = _patched_read_text

    # Patch pathlib.Path.write_text to default to UTF-8
    _original_write_text = pathlib.Path.write_text

    def _patched_write_text(self, data, encoding=None, errors=None, newline=None):
        if encoding is None:
            encoding = "utf-8"
        return _original_write_text(self, data, encoding=encoding, errors=errors, newline=newline)

    pathlib.Path.write_text = _patched_write_text

    # Patch NamedTemporaryFile
    _original_named_temp = tempfile.NamedTemporaryFile

    def _patched_named_temp(
        mode="w+b",
        buffering=-1,
        encoding=None,
        newline=None,
        suffix=None,
        prefix=None,
        dir=None,
        delete=True,
        *,
        errors=None,
        delete_on_close=True,
    ):
        if "b" not in mode and encoding is None:
            encoding = "utf-8"
        return _original_named_temp(
            mode=mode,
            buffering=buffering,
            encoding=encoding,
            newline=newline,
            suffix=suffix,
            prefix=prefix,
            dir=dir,
            delete=delete,
            errors=errors,
            delete_on_close=delete_on_close,
        )

    tempfile.NamedTemporaryFile = _patched_named_temp

    # Patch SpooledTemporaryFile
    _original_spooled_init = tempfile.SpooledTemporaryFile.__init__

    def _patched_spooled_init(
        self,
        max_size=0,
        mode="w+b",
        buffering=-1,
        encoding=None,
        newline=None,
        suffix=None,
        prefix=None,
        dir=None,
        *,
        errors=None,
    ):
        if "b" not in mode and encoding is None:
            encoding = "utf-8"
        _original_spooled_init(self, max_size, mode, buffering, encoding, newline, suffix, prefix, dir, errors=errors)

    tempfile.SpooledTemporaryFile.__init__ = _patched_spooled_init

    _patches_applied = True
