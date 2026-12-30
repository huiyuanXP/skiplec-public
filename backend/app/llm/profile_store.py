"""Storage boundary for profiles, provider settings and purpose defaults.

The SQLAlchemy and Data API backends both live behind this module so callers do not
depend on the configured persistence backend.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy import delete, update
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import Session, col, select

from app.core.config import settings as app_settings
from app.core.db import engine
from app.core.db_models import AgentProfileRow, AgentProviderSettingsRow, PurposeDefaultRow


@dataclass(frozen=True)
class Profile:
    profile_id: str
    name: str
    provider_id: str
    endpoint_id: str
    model: str
    mode: str = ""
    thinking: str = ""
    system_prompt: str = ""


@dataclass(frozen=True)
class ProviderSettings:
    enabled: bool = True
    hidden_models: tuple[str, ...] = ()
    additional_models: tuple[str, ...] = ()


def _is_data_api_runtime() -> bool:
    return app_settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _profile_from_row(row: AgentProfileRow) -> Profile:
    return Profile(
        profile_id=row.profile_id,
        name=row.name,
        provider_id=row.provider_id,
        endpoint_id=row.endpoint_id,
        model=row.model,
        mode=row.mode,
        thinking=row.thinking,
        system_prompt=row.system_prompt,
    )


def _profile_values(profile: Profile) -> dict:
    return {
        "name": profile.name,
        "provider_id": profile.provider_id,
        "endpoint_id": profile.endpoint_id,
        "model": profile.model,
        "mode": profile.mode,
        "thinking": profile.thinking,
        "system_prompt": profile.system_prompt,
    }


def list_profiles(clerk_user_id: str) -> list[Profile]:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        return [
            Profile(
                profile_id=record.profile_id,
                name=record.name,
                provider_id=record.provider_id,
                endpoint_id=record.endpoint_id,
                model=record.model,
                mode=record.mode,
                thinking=record.thinking,
                system_prompt=record.system_prompt,
            )
            for record in repository.list_profiles(clerk_user_id)
        ]
    with Session(engine) as session:
        rows = session.exec(
            select(AgentProfileRow)
            .where(AgentProfileRow.clerk_user_id == clerk_user_id)
            .order_by(AgentProfileRow.name, AgentProfileRow.profile_id)
        ).all()
    return [_profile_from_row(row) for row in rows]


def get_profile(clerk_user_id: str, profile_id: str) -> Profile | None:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        record = repository.get_profile(clerk_user_id, profile_id)
        if record is None:
            return None
        return Profile(
            profile_id=record.profile_id,
            name=record.name,
            provider_id=record.provider_id,
            endpoint_id=record.endpoint_id,
            model=record.model,
            mode=record.mode,
            thinking=record.thinking,
            system_prompt=record.system_prompt,
        )
    with Session(engine) as session:
        row = session.exec(
            select(AgentProfileRow).where(
                AgentProfileRow.clerk_user_id == clerk_user_id,
                AgentProfileRow.profile_id == profile_id,
            )
        ).first()
    return _profile_from_row(row) if row is not None else None


def insert_profile(clerk_user_id: str, profile: Profile) -> None:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        repository.insert_profile(
            clerk_user_id=clerk_user_id,
            profile_id=profile.profile_id,
            **_profile_values(profile),
        )
        return
    with Session(engine) as session:
        session.add(
            AgentProfileRow(
                clerk_user_id=clerk_user_id,
                profile_id=profile.profile_id,
                **_profile_values(profile),
            )
        )
        session.commit()


def update_profile(clerk_user_id: str, profile: Profile) -> bool:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        return repository.update_profile(
            clerk_user_id=clerk_user_id,
            profile_id=profile.profile_id,
            **_profile_values(profile),
        )
    statement = (
        update(AgentProfileRow)
        .where(
            col(AgentProfileRow.clerk_user_id) == clerk_user_id,
            col(AgentProfileRow.profile_id) == profile.profile_id,
        )
        .values(**_profile_values(profile), updated_at=_utc_now())
    )
    with Session(engine) as session:
        result = session.execute(statement)
        session.commit()
    return result.rowcount == 1  # type: ignore[attr-defined]


def delete_profile(clerk_user_id: str, profile_id: str) -> bool:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        return repository.delete_profile(clerk_user_id, profile_id)
    with Session(engine) as session:
        try:
            session.execute(
                update(PurposeDefaultRow)
                .where(
                    col(PurposeDefaultRow.clerk_user_id) == clerk_user_id,
                    col(PurposeDefaultRow.profile_id) == profile_id,
                )
                .values(profile_id=None, updated_at=_utc_now())
            )
            result = session.execute(
                delete(AgentProfileRow).where(
                    col(AgentProfileRow.clerk_user_id) == clerk_user_id,
                    col(AgentProfileRow.profile_id) == profile_id,
                )
            )
            session.commit()
        except Exception:
            session.rollback()
            raise
    return result.rowcount == 1  # type: ignore[attr-defined]


def list_provider_settings(clerk_user_id: str) -> dict[str, ProviderSettings]:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        return {
            record.provider_id: ProviderSettings(
                enabled=record.enabled,
                hidden_models=tuple(record.hidden_models),
                additional_models=tuple(record.additional_models),
            )
            for record in repository.list_provider_settings(clerk_user_id)
        }
    with Session(engine) as session:
        rows = session.exec(
            select(AgentProviderSettingsRow)
            .where(AgentProviderSettingsRow.clerk_user_id == clerk_user_id)
            .order_by(AgentProviderSettingsRow.provider_id)
        ).all()
    return {
        row.provider_id: ProviderSettings(
            enabled=row.enabled,
            hidden_models=tuple(row.hidden_models or ()),
            additional_models=tuple(row.additional_models or ()),
        )
        for row in rows
    }


def save_provider_settings(
    clerk_user_id: str, provider_id: str, settings: ProviderSettings
) -> None:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        repository.save_provider_settings(
            clerk_user_id=clerk_user_id,
            provider_id=provider_id,
            enabled=settings.enabled,
            hidden_models=list(settings.hidden_models),
            additional_models=list(settings.additional_models),
        )
        return
    values = {
        "enabled": settings.enabled,
        "hidden_models": list(settings.hidden_models),
        "additional_models": list(settings.additional_models),
        "updated_at": _utc_now(),
    }
    statement = (
        insert(AgentProviderSettingsRow)
        .values(clerk_user_id=clerk_user_id, provider_id=provider_id, **values)
        .on_conflict_do_update(
            index_elements=["clerk_user_id", "provider_id"], set_=values
        )
    )
    with Session(engine) as session:
        session.execute(statement)
        session.commit()


def list_purpose_defaults(clerk_user_id: str) -> dict[str, str | None]:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        return {
            record.purpose: record.profile_id
            for record in repository.list_purpose_defaults(clerk_user_id)
        }
    with Session(engine) as session:
        rows = session.exec(
            select(PurposeDefaultRow)
            .where(PurposeDefaultRow.clerk_user_id == clerk_user_id)
            .order_by(PurposeDefaultRow.purpose)
        ).all()
    return {row.purpose: row.profile_id for row in rows}


def save_purpose_default(
    clerk_user_id: str, purpose: str, profile_id: str | None
) -> None:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        repository.save_purpose_default(clerk_user_id, purpose, profile_id)
        return
    values = {"profile_id": profile_id, "updated_at": _utc_now()}
    statement = (
        insert(PurposeDefaultRow)
        .values(clerk_user_id=clerk_user_id, purpose=purpose, **values)
        .on_conflict_do_update(
            index_elements=["clerk_user_id", "purpose"], set_=values
        )
    )
    with Session(engine) as session:
        session.execute(statement)
        session.commit()


def seed_purpose_default(
    clerk_user_id: str, purpose: str, profile_id: str | None
) -> None:
    if _is_data_api_runtime():
        from app.persistence import agent_profiles as repository

        repository.seed_purpose_default(clerk_user_id, purpose, profile_id)
        return
    statement = (
        insert(PurposeDefaultRow)
        .values(
            clerk_user_id=clerk_user_id,
            purpose=purpose,
            profile_id=profile_id,
            updated_at=_utc_now(),
        )
        .on_conflict_do_nothing()
    )
    with Session(engine) as session:
        session.execute(statement)
        session.commit()
