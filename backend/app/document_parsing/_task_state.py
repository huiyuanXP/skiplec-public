"""
Shared mutable state for tracking running subprocesses.

This module exists to avoid circular imports between the task route handlers
and the pipelines that launch subprocesses for cancellation support.
"""

# Track running subprocesses for cancellation
running_subprocesses: dict = {}
