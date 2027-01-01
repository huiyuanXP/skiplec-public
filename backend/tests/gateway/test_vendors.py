"""Vendor request options: minimal reasoning effort for low-effort hosts."""

import pytest

from app.core.config import settings
from app.gateway.vendors import minimal_reasoning_effort, vendor_features


@pytest.fixture
def reasoning_vendor(monkeypatch):
    monkeypatch.setattr(settings, "LOW_EFFORT_HOSTS", "first.example.test, , Campus.Example.Test. ")


def test_low_effort_hosts_default_to_empty(monkeypatch):
    default = type(settings).model_fields["LOW_EFFORT_HOSTS"].default
    assert default == ""
    monkeypatch.setattr(settings, "LOW_EFFORT_HOSTS", default)
    assert vendor_features("https://campus.example.test/v1").minimal_effort == ()
    assert minimal_reasoning_effort("https://campus.example.test/v1", "glm-5.3-flash") is None


@pytest.mark.usefixtures("reasoning_vendor")
@pytest.mark.parametrize(
    ("base_url", "model", "expected"),
    [
        ("https://campus.example.test/v1", "deepseek-v4.1-flash", "none"),
        ("https://campus.example.test/v1", "glm-5.3-flash", "low"),
        ("https://campus.example.test/v1", "gpt-oss-120b", "low"),
        ("https://api.campus.example.test/v1", "Qwen3.8:27b", "low"),
        ("https://first.example.test/v1", "glm-5.3-flash", "low"),
        ("https://campus.example.test/v1", "another-model", None),
        ("https://other.example/v1", "glm-5.3-flash", None),
        ("https://xcampus.example.test/v1", "deepseek-v4.1-flash", None),
    ],
)
def test_minimal_reasoning_effort_matches_listed_hosts_and_model_prefixes(base_url, model, expected):
    assert minimal_reasoning_effort(base_url, model) == expected
