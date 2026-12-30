#!/bin/bash
# Playwright rejects bare values in `args`, so the per-process macOS preference is added here.
exec "$SMOKE_CHROMIUM" "$@" -AppleShowScrollBars "$SMOKE_SCROLLBARS"
