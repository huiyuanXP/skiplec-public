"""Request options specific to the destination of an authorized gateway call."""

from dataclasses import dataclass, replace
from urllib.parse import urlsplit

from app.core.config import settings


@dataclass(frozen=True)
class VendorFeatures:
    app_headers: bool = False
    default_reasoning_effort: bool = True
    minimal_effort: tuple[tuple[str, str], ...] = ()


_DEFAULT = VendorFeatures()
_OPENROUTER = VendorFeatures(app_headers=True, default_reasoning_effort=False)
_MINIMAL_EFFORT = (("deepseek", "none"), ("glm-5", "low"), ("gpt-oss", "low"), ("qwen3.8", "low"))


def _matches_domain(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def vendor_features(base_url: str) -> VendorFeatures:
    host = (urlsplit(base_url).hostname or "").rstrip(".")
    features = _OPENROUTER if _matches_domain(host, "openrouter.ai") else _DEFAULT
    for value in settings.LOW_EFFORT_HOSTS.split(","):
        domain = value.strip().lower().rstrip(".")
        if domain and _matches_domain(host, domain):
            return replace(features, minimal_effort=_MINIMAL_EFFORT)
    return features


def minimal_reasoning_effort(base_url: str, model: str) -> str | None:
    model = model.lower()
    for prefix, effort in vendor_features(base_url).minimal_effort:
        if model.startswith(prefix):
            return effort
    return None


def is_mistral_stt_service(base_url: str, model: str) -> bool:
    """Whether speech-to-text requests target Mistral, whose timestamp and language fields are mutually exclusive."""
    host = (urlsplit(base_url).hostname or "").rstrip(".").lower()
    if _matches_domain(host, "mistral.ai"):
        return True
    return model.strip().lower().startswith("voxtral")
