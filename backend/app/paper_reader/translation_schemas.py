from typing import Annotated

from pydantic import BaseModel, Field

MAX_BLOCK_TEXT = 20_000
BlockId = Annotated[str, Field(min_length=1, max_length=120)]


class PaperReaderTranslationBlockRequest(BaseModel):
    id: BlockId
    text: str = Field(..., min_length=1, max_length=MAX_BLOCK_TEXT)


class PaperReaderTranslationGenerateRequest(BaseModel):
    file_name: str = Field(..., min_length=1, max_length=500)
    model: str = Field(..., min_length=1, max_length=200)
    provider: str = Field("", max_length=64)
    target_language: str = Field("zh-CN", max_length=40)
    blocks: list[PaperReaderTranslationBlockRequest] = Field(..., min_length=1, max_length=5000)


class PaperReaderTranslationResponse(BaseModel):
    task_id: str
    file_name: str
    target_language: str
    translations: dict[str, str]
    failures: dict[str, str] = Field(default_factory=dict)


class PaperReaderTranslationRetranslateRequest(BaseModel):
    file_name: str = Field(..., min_length=1, max_length=500)
    model: str = Field(..., min_length=1, max_length=200)
    provider: str = Field("", max_length=64)
    target_language: str = Field("zh-CN", max_length=40)
    block: PaperReaderTranslationBlockRequest


class PaperReaderTranslationDeleted(BaseModel):
    success: bool
    trash_id: str
