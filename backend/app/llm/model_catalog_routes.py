"""Unified model catalog route, mounted at `/api/settings`."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from app.auth.dependencies import CurrentUser, get_current_user

from .model_catalog import Block, CatalogEntry, CatalogSource, load_model_catalog

router = APIRouter(prefix="/settings")


class ModelCatalogBlockResponse(BaseModel):
    code: str
    reason: str


class ModelCatalogThinkingOptionResponse(BaseModel):
    id: str
    label: str


class ModelCatalogModelResponse(BaseModel):
    id: str
    label: str
    thinking_options: list[ModelCatalogThinkingOptionResponse] = []
    blocked: dict[str, ModelCatalogBlockResponse] = {}


class ModelCatalogSourceResponse(BaseModel):
    source: str
    provider_id: str
    endpoint_id: str
    label: str
    kind: str
    is_default: bool
    usable: bool
    code: str
    reason: str
    models: list[ModelCatalogModelResponse]
    driver: str


class ModelCatalogResponse(BaseModel):
    sources: list[ModelCatalogSourceResponse]


def _block_response(block: Block) -> ModelCatalogBlockResponse:
    return ModelCatalogBlockResponse(code=block.code, reason=block.reason)


def _model_response(entry: CatalogEntry) -> ModelCatalogModelResponse:
    return ModelCatalogModelResponse(
        id=entry.id,
        label=entry.label,
        thinking_options=[
            ModelCatalogThinkingOptionResponse(id=option.id, label=option.label)
            for option in entry.thinking_options
        ],
        blocked={
            purpose_id: _block_response(block)
            for purpose_id, block in entry.blocked.items()
        },
    )


def _source_response(source: CatalogSource) -> ModelCatalogSourceResponse:
    return ModelCatalogSourceResponse(
        source=source.source,
        provider_id=source.provider_id,
        endpoint_id=source.endpoint_id,
        label=source.label,
        kind=source.kind,
        is_default=source.is_default,
        usable=source.usable,
        code=source.code,
        reason=source.reason,
        models=[_model_response(entry) for entry in source.models],
        driver=source.driver,
    )


@router.get("/model-catalog", response_model=ModelCatalogResponse)
def get_model_catalog(
    current_user: CurrentUser = Depends(get_current_user),
) -> ModelCatalogResponse:
    catalog = load_model_catalog(
        current_user.clerk_user_id, role=current_user.effective_role
    )
    return ModelCatalogResponse(
        sources=[_source_response(source) for source in catalog.sources]
    )
