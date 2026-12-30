from pydantic import BaseModel, Field


class PaperReaderTranslationOptions(BaseModel):
    translate_tables: bool = True
    translate_mineru_non_translatable_text: bool = False
    table_skip_word_threshold: int = Field(default=3, ge=0, le=1000)
    force_translate_table_header_edges: bool = True


class MinerUSettingsResponse(BaseModel):
    api_token_configured: bool
    editable: bool


class MinerUSettingsUpdate(BaseModel):
    api_token: str = Field(default="", max_length=512)
