"""Publish translations in the task folder associated with an owned paper."""

from app.kernel import operations as ops
from app.kernel.artifact_submission import register_output_submission
from app.paper_reader.storage_service import is_paper_reader_document
from app.paper_reader.translation_service import TRANSLATIONS_FILE_NAME
from app.shared.path_helper import get_app_path


def _translation_folder(call: ops.OperationCall) -> str:
    username = call.caller.user.username
    document_id = call.target.rsplit("/", 1)[1]
    if call.target != f"users/{username}/tasks/{document_id}" or not is_paper_reader_document(
        username, document_id, strict=True,
    ):
        raise ops.not_found("Paper not found")
    return get_app_path(call.target)


register_output_submission(
    "paper.translation", key="translations", inputs=(("paper.layout", "*"), ("source.paper", "*")),
    owned_folder=_translation_folder, files=(TRANSLATIONS_FILE_NAME,),
)
