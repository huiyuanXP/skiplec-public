"""
Task Registry Pattern for Celery Task Queue Management

This module provides a centralized configuration for all Celery tasks,
including their queue assignments, timeouts, retry policies, and relationships.

Design Goals:
1. Centralized management - all task configs in one place
2. Type safety - using Enum and dataclass to prevent errors
3. Extensible - easy to add new queue types (e.g., GPU_QUEUE)
4. Self-documenting - each task has description and recommended config
5. Composite task support - parent tasks can specify subtask queue routing
6. Fallback mechanism - unspecified queues fall back to subtask queues or default
"""

from dataclasses import dataclass, field
from enum import Enum


class QueueType(str, Enum):
    """Available task queue types"""

    DEFAULT = "default_queue"
    VIDEO = "video_queue"
    # Future expansion:
    # GPU = "gpu_queue"
    # PRIORITY = "priority_queue"


@dataclass
class TaskConfig:
    """Configuration for a single Celery task"""

    name: str
    queue: QueueType | None = None  # None means use default or inherit from subtasks
    timeout: int = 3600  # seconds
    retry_limit: int = 3
    retry_delay: int = 60  # seconds
    description: str = ""
    # List of subtask names for composite tasks
    subtasks: list[str] = field(default_factory=list)
    # Whether this task should be executed by dispatching subtasks to their queues
    dispatch_subtasks: bool = False


class TaskRegistry:
    """
    Centralized registry for all Celery tasks.

    Usage:
        # Register a task
        registry.register(TaskConfig(
            name="my_task",
            queue=QueueType.DEFAULT,
            description="My task description"
        ))

        # Get queue for a task
        queue = registry.get_queue("my_task")

        # Generate Celery task_routes
        routes = registry.get_task_routes()
    """

    def __init__(self):
        self._tasks: dict[str, TaskConfig] = {}
        self._default_queue = QueueType.DEFAULT

    def register(self, config: TaskConfig) -> None:
        """Register a task configuration"""
        self._tasks[config.name] = config

    def get_config(self, task_name: str) -> TaskConfig | None:
        """Get configuration for a task"""
        return self._tasks.get(task_name)

    def get_queue(self, task_name: str) -> QueueType:
        """
        Get the effective queue for a task.

        Resolution order:
        1. Task's own queue if specified
        2. For composite tasks: highest priority queue among subtasks
        3. Default queue
        """
        config = self._tasks.get(task_name)
        if not config:
            return self._default_queue

        # If task has explicit queue, use it
        if config.queue is not None:
            return config.queue

        # For composite tasks, determine queue from subtasks
        if config.subtasks:
            return self._resolve_composite_queue(config)

        return self._default_queue

    def _resolve_composite_queue(self, config: TaskConfig) -> QueueType:
        """
        Resolve queue for composite tasks.

        Strategy: Use the "heaviest" queue among subtasks.
        Priority: VIDEO > DEFAULT (can be extended for GPU, etc.)
        """
        queue_priority = {
            QueueType.VIDEO: 2,
            QueueType.DEFAULT: 1,
            # Future: QueueType.GPU: 3
        }

        max_priority = 0
        resolved_queue = self._default_queue

        for subtask_name in config.subtasks:
            subtask_queue = self.get_queue(subtask_name)
            priority = queue_priority.get(subtask_queue, 0)
            if priority > max_priority:
                max_priority = priority
                resolved_queue = subtask_queue

        return resolved_queue

    def get_subtask_queues(self, task_name: str) -> dict[str, QueueType]:
        """
        Get queue assignments for all subtasks of a composite task.

        Returns:
            Dict mapping subtask name to its queue
        """
        config = self._tasks.get(task_name)
        if not config or not config.subtasks:
            return {}

        return {subtask: self.get_queue(subtask) for subtask in config.subtasks}

    def should_dispatch_subtasks(self, task_name: str) -> bool:
        """Check if a task should dispatch its subtasks to their respective queues"""
        config = self._tasks.get(task_name)
        return config.dispatch_subtasks if config else False

    def get_task_routes(self) -> dict:
        """
        Generate Celery task_routes configuration.

        Returns:
            Dict suitable for celery_app.conf.update(task_routes=...)
        """
        routes = {}
        for task_name, _config in self._tasks.items():
            queue = self.get_queue(task_name)
            routes[task_name] = {"queue": queue.value}
        return routes

    def list_tasks(self) -> list[TaskConfig]:
        """List all registered tasks"""
        return list(self._tasks.values())


# Global registry instance
task_registry = TaskRegistry()

# =============================================================================
# Task Definitions
# =============================================================================

# Atomic tasks (no subtasks)
task_registry.register(
    TaskConfig(
        name="process_slides",
        queue=QueueType.DEFAULT,
        timeout=3600,
        description="PDF 转图片 + GPT Vision 图片分析。I/O 密集型，可并行。",
    )
)

task_registry.register(
    TaskConfig(
        name="process_recording",
        queue=QueueType.VIDEO,
        timeout=7200,  # 视频处理可能需要更长时间
        description="FFmpeg 视频处理 + 帧提取 + 音频转写。高 CPU 消耗，需独占资源。",
    )
)

task_registry.register(
    TaskConfig(
        name="enrich_note",
        queue=QueueType.DEFAULT,
        timeout=3600,
        description="课后丰富：备份笔记，按录音转录逐章补充老师讲解。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="run_source_step",
        queue=QueueType.VIDEO,
        timeout=7200,
        description="执行单个课件或录音处理步骤，使用带 FFmpeg 的视频工作进程。",
    )
)

task_registry.register(
    TaskConfig(
        name="run_note_step",
        queue=QueueType.DEFAULT,
        timeout=3600,
        description="执行单个笔记生成步骤，规划大纲、撰写章节或修复内容块。",
    )
)

task_registry.register(
    TaskConfig(
        name="generate_cheatsheet",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="按笔记与掌握度调用 GPT 生成个性化速查表并扣费。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="extract_relations",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="按笔记调用模型查找知识点关系建议并扣费。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="extract_terms",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="按笔记调用模型抽取知识点建议并核对百科条目。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="run_plugin_task",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="执行插件声明的后台工具或 Recipe。",
    )
)

task_registry.register(
    TaskConfig(
        name="paper_parse",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="论文解析：调用 MinerU 云端 API，保存 layout、Markdown 与 manifest。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="purge_expired_trash",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="定时清理：永久删除超过保留期的回收站笔记、文件夹与课程。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="export_account_data",
        queue=QueueType.DEFAULT,
        timeout=3600,
        description="用户数据导出：收集账户数据与存储文件并生成 ZIP 归档。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="purge_expired_accounts",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="定时清理：永久删除保护期已过的已注销账户及其数据。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="purge_expired_account_exports",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="定时清理：删除超过 7 天保留期的账户导出归档与记录。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="reclaim_gateway_reservations",
        queue=QueueType.DEFAULT,
        timeout=900,
        description="定时回收：结算超过流式时长上限的网关兼容预留行。I/O 密集型。",
    )
)

task_registry.register(
    TaskConfig(
        name="generate_notes",
        queue=QueueType.DEFAULT,
        timeout=1800,
        description="等待前置任务完成后，调用 GPT 生成 HTML 笔记。I/O 密集型。",
    )
)

# Composite tasks
task_registry.register(
    TaskConfig(
        name="process_slides_and_recording",
        queue=None,  # Will be resolved from subtasks (VIDEO takes priority)
        timeout=10800,  # 3 hours for combined processing
        description="组合任务：依次执行 slides 处理、recording 处理、notes 生成。",
        subtasks=["process_slides", "process_recording", "generate_notes"],
        dispatch_subtasks=True,  # Enable subtask dispatching
    )
)


# =============================================================================
# Helper functions for use in celery_app.py and celery_tasks.py
# =============================================================================


def get_task_routes() -> dict:
    """Get Celery task_routes configuration from registry"""
    return task_registry.get_task_routes()


def get_subtask_routing(parent_task: str) -> dict[str, str]:
    """
    Get subtask-to-queue mapping for a composite task.

    Returns:
        Dict mapping subtask name to queue name (string)
    """
    queues = task_registry.get_subtask_queues(parent_task)
    return {name: q.value for name, q in queues.items()}
