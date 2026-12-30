"""Personal MCP credentials for the signed-in account."""

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from app.auth.access_tokens import create_personal_token
from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.persistence.access_tokens import AccessToken, WriteTier, list_personal, revoke

router = APIRouter()


class TokenRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    write_tier: WriteTier
    scopes: list[str] | None = None
    expires_in_days: int | None = Field(default=None, ge=1, le=3650, strict=True)


class TokenInfo(BaseModel):
    id: str
    name: str
    write_tier: WriteTier
    scopes: list[str]
    created_at: datetime
    expires_at: datetime | None
    last_used_at: datetime | None

    @classmethod
    def from_record(cls, record: AccessToken) -> "TokenInfo":
        return cls(
            id=record.id,
            name=record.name,
            write_tier=record.write_tier,
            scopes=record.scopes,
            created_at=record.created_at.replace(tzinfo=UTC),
            expires_at=record.expires_at.replace(tzinfo=UTC) if record.expires_at else None,
            last_used_at=record.last_used_at.replace(tzinfo=UTC) if record.last_used_at else None,
        )


class TokenList(BaseModel):
    creatable: bool
    tokens: list[TokenInfo]


class IssuedToken(TokenInfo):
    token: str = Field(repr=False)


@router.get("")
def list_tokens(user: CurrentUser = Depends(get_current_user)) -> TokenList:
    return TokenList(
        creatable=settings.is_local_mode,
        tokens=[TokenInfo.from_record(record) for record in list_personal(user.clerk_user_id)],
    )


@router.post("", status_code=201)
def create_token(body: TokenRequest, response: Response, user: CurrentUser = Depends(get_current_user)) -> IssuedToken:
    if not settings.is_local_mode:
        raise HTTPException(403, "线上版请使用 OAuth 授权")
    try:
        created = create_personal_token(user, **body.model_dump())
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    response.headers["Cache-Control"] = "no-store"
    return IssuedToken(token=created.token, **TokenInfo.from_record(created.record).model_dump())


@router.delete("/{token_id}", status_code=204)
def delete_token(token_id: str, user: CurrentUser = Depends(get_current_user)) -> Response:
    if not revoke(user.clerk_user_id, token_id):
        raise HTTPException(404, "Access token not found")
    return Response(status_code=204)
