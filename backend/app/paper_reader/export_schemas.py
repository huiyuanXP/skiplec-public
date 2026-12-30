from pydantic import BaseModel, Field


class PaperReaderPdfExportRequest(BaseModel):
    title: str = Field(default="paper-reader-export", max_length=240)
    task_id: str = Field(max_length=240)
    html: str = Field(min_length=1)
