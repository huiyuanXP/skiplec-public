import os
import re

from app.core.errors import capture_error
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.errors import AgentProviderError, BillingBlockedError, GatewayError, GatewayNotFoundError
from app.gateway.service import get_chat_service
from app.llm.endpoint_config_service import EndpointNotFoundError
from app.media_processing.frame_names import FRAME_REF_PATTERN
from app.note_generation.chaptered.merge import finalize_single_note
from app.note_generation.chaptered.transcript import format_transcript, load_transcript_segments
from app.note_generation.prompts import generate_note_prompt
from app.note_generation.topic import load_topic
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.source_markers import strip_marker_closers

logger = get_logger(__name__)


def read_transcription_file(task_folder: str) -> str:
    """Read ``transcription.*`` (VTT / SRT / Whisper JSON / plain text) as ``mm:ss - text`` prompt lines."""
    try:
        segments = load_transcript_segments(task_folder)
        if not segments:
            logger.warning(f"未找到 transcription 内容 (slides-only note): {task_folder}")
        return format_transcript(segments)
    except StorageReadError:
        raise
    except Exception as e:
        capture_error(e, context="read-transcription")
        logger.error(f"读取 transcription 文件失败: {e}")
        return ""


def get_lecture_name(task_folder: str) -> str:
    """从 task 文件夹中获取录音原始文件名作为讲座名称：先视频，再音频（视频转出的 mp3 与视频同名）"""
    try:
        recording_extensions = [
            ".mp4",
            ".avi",
            ".mov",
            ".mkv",
            ".webm",
            ".flv",
            ".wmv",
            ".ts",
            ".m4a",
            ".mp3",
            ".wav",
        ]
        for ext in recording_extensions:
            # 使用 UniversalFileHandler 查找文件
            files = UniversalFileHandler.list_files(task_folder, f"*{ext}", strict=True)
            if files:
                filename = os.path.basename(files[0])
                # 移除扩展名
                return os.path.splitext(filename)[0]

        # 如果没找到，返回文件夹名
        return os.path.basename(task_folder)

    except StorageReadError:
        raise
    except Exception as e:
        logger.error(f"获取讲座名称失败: {e}")
        return "未知讲座"


def read_all_pages_json(file_path: str) -> tuple[str | None, str | None]:
    """
    读取 all_pages.json 文件内容

    Returns:
        tuple: (content, parent_dir_name)；文件不存在或内容无法解码时 content 为 None

    Raises:
        StorageReadError: 存储读取失败，调用方停止付费调用
    """
    parent_dir_name = os.path.basename(os.path.dirname(file_path)) if file_path else None
    try:
        # 使用 UniversalFileHandler 读取文件
        content = UniversalFileHandler.read_current_file(file_path)
        if content is None:
            logger.warning(f"all_pages.json 文件不存在: {file_path}")
            return None, parent_dir_name

        logger.info(f"成功读取 {parent_dir_name}/all_pages.json，共 {len(content)} 字符")
        return content, parent_dir_name

    except StorageReadError:
        raise
    except Exception as e:
        logger.error(f"读取 {parent_dir_name}/all_pages.json 文件失败: {e}")
        return None, parent_dir_name


def convert_image_references(note_content: str, task_folder: str) -> str:
    """
    将笔记中的图片引用标记转换为真实的 markdown 图片引用

    Uses UniversalFileHandler to automatically download images from S3 if not present locally.
    S3 key format: {username}/task/{task_folder}/...

    Args:
        note_content: 原始笔记内容
        task_folder: task 文件夹路径 (under backend/data/{username}/task/{id}/)

    Returns:
        转换后的笔记内容
    """
    try:
        logger.info(f"[IMAGE REF] Starting conversion for task_folder: {task_folder}")
        converted_content = strip_marker_closers(note_content)
        frames_converted = 0
        slides_converted = 0
        frames_missing = 0
        slides_missing = 0

        # 1. 转换 frames 引用: *frames-[mm:ss] -> ![](frames/frame_mm_ss.jpg)
        def replace_frames(match):
            nonlocal frames_converted, frames_missing
            time_str = match.group(1)  # mm:ss
            time_filename = time_str.replace(":", "_")
            relative_path = f"frames/frame_{time_filename}.jpg"
            full_path = os.path.join(task_folder, relative_path)

            # UniversalFileHandler will download from S3 if file doesn't exist locally
            if UniversalFileHandler.ensure_file(full_path):
                frames_converted += 1
                return f"![]({relative_path})"
            else:
                frames_missing += 1
                logger.debug(f"[IMAGE REF] Frame not found (local or S3): {relative_path}")
                return match.group(0)

        converted_content = FRAME_REF_PATTERN.sub(replace_frames, converted_content)

        # 2. 转换 slides 引用 (hash-based): *slides-[hash_NNN] -> <span data-citation ...>
        hash_slides_converted = 0

        def replace_slides_hash(match):
            nonlocal hash_slides_converted
            key = match.group(1).lower()  # e.g., "a1b2c3d4_001"
            hash_id, page_str = key.rsplit("_", 1)
            page_num = int(page_str)
            hash_slides_converted += 1
            return (
                f'<span data-citation="" data-hash="{hash_id}" data-page="{page_num}" data-label="p.{page_num}"></span>'
            )

        converted_content = re.sub(
            r"\*slides-\[([a-fA-F0-9]{8}_\d+)\]",
            replace_slides_hash,
            converted_content,
        )

        # 2b. 转换 slides 引用 (legacy): *slides-[page_i] -> ![](slides_img/page_i.png)
        def replace_slides_legacy(match):
            nonlocal slides_converted, slides_missing
            page_num = match.group(1)  # page_001, page_002, etc.
            relative_path = f"slides_img/{page_num}.png"
            full_path = os.path.join(task_folder, relative_path)

            if UniversalFileHandler.ensure_file(full_path):
                slides_converted += 1
                return f"![]({relative_path})"
            else:
                slides_missing += 1
                logger.debug(f"[IMAGE REF] Slide not found (local or S3): {relative_path}")
                return match.group(0)

        converted_content = re.sub(r"\*slides-\[(page_\d+)\]", replace_slides_legacy, converted_content)

        # 3. 转换 PDF page refs (legacy): *ref-[hash:page_NNN] -> <span data-citation ...>
        refs_converted = 0

        def replace_refs(match):
            nonlocal refs_converted
            hash_id = match.group(1)
            page_str = match.group(2)  # "009", "012", etc.
            page_num = int(page_str)
            refs_converted += 1
            return (
                f'<span data-citation="" data-hash="{hash_id}" data-page="{page_num}" data-label="p.{page_num}"></span>'
            )

        converted_content = re.sub(r"\*ref-\[([a-f0-9]+):page_(\d+)\]", replace_refs, converted_content)

        logger.info(
            f"[IMAGE REF] Conversion complete: frames={frames_converted}/{frames_converted + frames_missing}, "
            f"slides(hash)={hash_slides_converted}, slides(legacy)={slides_converted}/{slides_converted + slides_missing}, "
            f"refs(legacy)={refs_converted}"
        )
        return converted_content

    except Exception as e:
        capture_error(e, context="image-ref-conversion")
        logger.error(
            "Image reference conversion failed",
            exc_info=True,
            extra={
                "event_domain": "processing",
                "event_action": "image_reference_convert",
                "event_outcome": "failure",
            },
        )
        return note_content


def generate_note_from_task(
    task_folder: str,
    model: str,
    max_tokens: int | None = None,
    max_completion_tokens: int | None = None,
    provider: str | None = None,
    clerk_user_id: str = "",
    write_note: bool = True,
    task_id: str | None = None,
) -> str | None:
    """
    Generate note from a task folder.

    Args:
        task_folder: task folder path
        model: GPT model to use
        max_tokens: max token count
        max_completion_tokens: max completion token count for compatible providers
        provider: Provider id for the gateway Endpoint
        clerk_user_id: Account authorized for the gateway call

    Returns:
        The note content, or None on failure.

    Raises:
        InsufficientBalanceError: If the account balance is negative.
    """
    try:
        logger.info(f"[NOTE GEN] Starting note generation for task folder: {task_folder}")
        logger.info(f"[NOTE GEN] Model: '{model}' | Provider: '{provider}'")

        # 1. 获取讲座名称
        lecture_name = get_lecture_name(task_folder)
        logger.info(f"讲座名称: {lecture_name}")

        # 2. 读取转录文件（支持任意扩展名）
        subtitle = read_transcription_file(task_folder)
        if not subtitle:
            logger.error("转录内容为空或未找到")
            # return None
            subtitle = "no subtitle found, just use other information to generate note"

        logger.info(f"读取转录内容，共 {len(subtitle)} 字符")
        # 3. 读取 frames 文件夹中的all_pages.json
        frames_picture_info = read_all_pages_json(os.path.join(task_folder, "frames", "all_pages.json"))
        # 4. 读取 slides_img 文件夹中的 all_pages.json
        picture_info = read_all_pages_json(os.path.join(task_folder, "slides_img", "all_pages.json"))

        # 5. 生成提示词
        prompt = generate_note_prompt(
            lecture_name=lecture_name,
            subtitle=subtitle,
            picture_info=picture_info,
            frames_picture_info=frames_picture_info,
            topic=load_topic(task_folder),
        )

        # 6. Resolve the authorized gateway Endpoint
        gpt_service = get_chat_service(
            clerk_user_id,
            provider,
            model,
            Capability.CHAT,
            attribution=CallAttribution("note_generation", task_id=task_id),
        )

        # 7. 创建消息
        messages = gpt_service.create_messages(prompt=prompt)

        # 8. 调用 GPT 生成笔记
        effective_max_tokens = max_completion_tokens or max_tokens
        logger.info(
            f"[NOTE GEN] Calling LLM: model='{model}', provider='{provider}', max_tokens={effective_max_tokens}"
        )
        logger.info(f"[NOTE GEN] Message length: {len(prompt)} characters")

        try:
            response = gpt_service.generate_response(model=model, messages=messages, max_tokens=effective_max_tokens)
        except (AgentProviderError, BillingBlockedError, EndpointNotFoundError, GatewayNotFoundError):
            raise
        except GatewayError as exc:
            raise RuntimeError(f"Model error: {exc.message}") from exc

        logger.info(f"[NOTE GEN] LLM response received successfully for model '{model}'")

        # 9. 提取生成的内容（从字典格式中获取）
        note_content = response["choices"][0]["message"]["content"]
        logger.info(f"Note generated: {len(note_content)} chars")

        note_content = finalize_single_note(note_content, task_folder)
        note_path = os.path.join(task_folder, "note.md")
        if write_note:
            from app.notes import note_store

            try:
                note_store.save_note_in_folder(task_folder, note_content, source="generate", file_name="note.md")
                logger.info(f"笔记已保存到: {note_path}")
            except Exception:
                logger.error(f"保存笔记失败: {note_path}", exc_info=True)

        note_with_images_path = os.path.join(task_folder, "note_with_images.md")
        if UniversalFileHandler.write_file(note_with_images_path, note_content):
            logger.info(f"带图片引用的笔记已保存到: {note_with_images_path}")
        else:
            logger.error(f"保存带图片引用的笔记失败: {note_with_images_path}")

        return note_content

    except (
        AgentProviderError,
        BillingBlockedError,
        EndpointNotFoundError,
        GatewayNotFoundError,
        StorageReadError,
    ):
        # The caller reports this reason; a None result would hide it.
        raise
    except Exception as e:
        capture_error(e, context="note-from-task")
        logger.error(
            "Note generation failed",
            exc_info=True,
            extra={
                "event_domain": "processing",
                "event_action": "note_generate",
                "event_outcome": "failure",
            },
        )
        return None
