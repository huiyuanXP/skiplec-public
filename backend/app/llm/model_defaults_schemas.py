from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, StringConstraints

EndpointId = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
ModelId = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
ProfileId = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
ThinkingId = Annotated[str, StringConstraints(strip_whitespace=True, max_length=32)]


class ProfileDefaultUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    profile_id: ProfileId | None


class DirectDefaultUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    endpoint_id: EndpointId
    model: ModelId
    thinking: ThinkingId = ""


ModelDefaultUpdateRequest = ProfileDefaultUpdateRequest | DirectDefaultUpdateRequest


class InvalidatedDefaultResponse(BaseModel):
    profile_id: str
    profile_name: str
    endpoint_id: str
    model: str
    reason: Literal[
        "provider_unsupported",
        "provider_unavailable",
        "endpoint_missing",
        "endpoint_disabled",
        "model_unavailable",
    ]


class ModelDefaultEntryResponse(BaseModel):
    profile_id: str | None
    profile_name: str | None
    endpoint_id: str
    model: str
    source: Literal["saved", "fallback"]
    invalidated: InvalidatedDefaultResponse | None = None
    thinking: str = ""


class ModelDefaultsResponse(BaseModel):
    defaults: dict[str, ModelDefaultEntryResponse]
