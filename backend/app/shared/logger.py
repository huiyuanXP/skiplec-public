"""
Logging utilities for the application.

Provides:
- Console and file-based log handlers
- Timed rotation (daily, 30 days retention)
- Size-based rotation (10MB per file, 5 backups)

Moved from app.utils.logger to app.shared.logger during codebase restructuring.
"""

import logging
import os
import sys
from logging.handlers import RotatingFileHandler, TimedRotatingFileHandler
from pathlib import Path

from app.shared.structured_logging import SanitizingLogFilter, StructuredJsonFormatter

# Lambda runtime: only /tmp is writable, and CloudWatch captures stdout/stderr
# automatically, so file handlers are redundant. Detect via reserved env var.
_IS_LAMBDA = bool(os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))

# CloudWatch and future downstream consumers ingest one JSON event per line.
formatter = StructuredJsonFormatter()
sanitizing_filter = SanitizingLogFilter()

# 控制台输出 (also captured by CloudWatch on Lambda)
console_handler = logging.StreamHandler(sys.stdout)
console_handler.setFormatter(formatter)

# File handlers are only created outside of Lambda (where the filesystem is writable).
timed_file_handler: logging.Handler | None = None
size_file_handler: logging.Handler | None = None

if not _IS_LAMBDA:
    LOG_DIR = Path("logs")
    LOG_DIR.mkdir(exist_ok=True)

    # 文件输出 - 按日期轮转 (每天一个新文件，保留30天)
    timed_file_handler = TimedRotatingFileHandler(
        LOG_DIR / "app.log",
        when="midnight",
        interval=1,
        backupCount=30,
        encoding="utf-8",
    )
    timed_file_handler.setFormatter(formatter)
    timed_file_handler.suffix = "%Y-%m-%d"

    # 大小限制轮转 - 当单个日志文件超过10MB时轮转
    size_file_handler = RotatingFileHandler(
        LOG_DIR / "app-size.log",
        maxBytes=10 * 1024 * 1024,
        backupCount=5,
        encoding="utf-8",
    )
    size_file_handler.setFormatter(formatter)

# 已初始化的 logger 集合
_initialized_loggers = set()


def get_logger(name: str) -> logging.Logger:
    """获取日志器，支持按日期和大小轮转"""
    logger = logging.getLogger(name)
    if name not in _initialized_loggers:
        logger.setLevel(logging.INFO)
        logger.addFilter(sanitizing_filter)
        logger.addHandler(console_handler)
        if timed_file_handler is not None:
            logger.addHandler(timed_file_handler)
        if size_file_handler is not None:
            logger.addHandler(size_file_handler)
        # Lambda's root handler would otherwise emit a second, unformatted copy
        # beside the privacy-filtered JSON event.
        logger.propagate = False
        _initialized_loggers.add(name)
    return logger
