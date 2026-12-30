"""Shared prerequisite-edge validation: self-loops, dangling references, cycles."""

import pytest

from app.shared.prerequisite_graph import PrerequisiteError, validate_prerequisites

KNOWN = {"a", "b", "c", "d"}


def test_accepts_dag_edges():
    # b requires a; c requires b. Giving d the prerequisites {a, c} keeps a DAG.
    validate_prerequisites("d", {"a", "c"}, known_ids=KNOWN, existing={"b": {"a"}, "c": {"b"}})


def test_accepts_empty_prerequisites():
    validate_prerequisites("a", set(), known_ids=KNOWN, existing={})


def test_rejects_self_loop():
    with pytest.raises(PrerequisiteError) as exc:
        validate_prerequisites("a", {"a"}, known_ids=KNOWN, existing={})
    assert exc.value.code == "self_loop"


def test_rejects_unknown_reference():
    with pytest.raises(PrerequisiteError) as exc:
        validate_prerequisites("a", {"zzz"}, known_ids=KNOWN, existing={})
    assert exc.value.code == "unknown_node"


def test_rejects_unknown_node_itself():
    with pytest.raises(PrerequisiteError) as exc:
        validate_prerequisites("zzz", {"a"}, known_ids=KNOWN, existing={})
    assert exc.value.code == "unknown_node"


def test_rejects_direct_cycle():
    with pytest.raises(PrerequisiteError) as exc:
        validate_prerequisites("a", {"b"}, known_ids=KNOWN, existing={"b": {"a"}})
    assert exc.value.code == "cycle"


def test_rejects_transitive_cycle():
    existing = {"b": {"a"}, "c": {"b"}}
    # a requiring c closes a -> c -> b -> a
    with pytest.raises(PrerequisiteError) as exc:
        validate_prerequisites("a", {"c"}, known_ids=KNOWN, existing=existing)
    assert exc.value.code == "cycle"


def test_replacing_own_edges_ignores_the_old_edges_of_that_course():
    # a currently requires b; replacing a's set with {c} must not see a -> b as a path.
    validate_prerequisites("a", {"c"}, known_ids=KNOWN, existing={"a": {"b"}, "b": set(), "c": {"b"}})


def test_messages_name_the_kind_of_node():
    with pytest.raises(PrerequisiteError) as unknown:
        validate_prerequisites("zzz", {"a"}, known_ids=KNOWN, existing={}, subject="course")
    with pytest.raises(PrerequisiteError) as loop:
        validate_prerequisites("a", {"a"}, known_ids=KNOWN, existing={}, subject="knowledge point")

    assert str(unknown.value) == "Course not found"
    assert str(loop.value) == "A knowledge point cannot be its own prerequisite"
