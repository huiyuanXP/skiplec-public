"""Declaration and transport contracts for goals and recipes."""

from collections.abc import Callable
from dataclasses import replace
from datetime import timedelta

import pytest
from pydantic import BaseModel

from app.auth.access_tokens import issue_run_token
from app.auth.dependencies import current_user_for_id
from app.document_parsing import execution
from app.document_parsing.task_service import TaskType, task_manager
from app.kernel import recipes
from app.kernel.recipes import Budget, Goal, Recipe, RecipeDeclarationError, Step
from tests.conftest import create_user
from tests.mcp_server.test_server import call, personal


class Outline(BaseModel):
    chapters: list[str]


class InvalidOutput(BaseModel):
    callback: Callable


OUTLINE = Step(
    "outline",
    "Plan",
    "Plan chapters.\nKeep order.",
    ("source",),
    "outline",
    output=Outline,
    tools=("artifact.get",),
    plan=lambda run: [],
)
WRITE = Step("write", "Write", "Write a chapter.", ("outline",), "note", per="chapter", compute=lambda run: "")
RECIPE = Recipe("note.generate", "Generate a note", "note_generation", (OUTLINE, WRITE))
GOAL = Goal("study", "Study", "note", ("source",), Budget(100, 5, 2), RECIPE.name)


@pytest.fixture(autouse=True)
def isolated_catalog(monkeypatch):
    monkeypatch.setattr(recipes, "_recipes", {})
    monkeypatch.setattr(recipes, "_goals", {})


@pytest.fixture
def catalog():
    assert recipes.register_recipe(RECIPE) is RECIPE
    assert recipes.register_goal(GOAL) is GOAL
    recipes.register_goal(replace(GOAL, name="review"))
    recipes.check_catalog()


@pytest.mark.parametrize(
    ("declaration", "changes"),
    [
        (OUTLINE, {"name": "Bad.name"}),
        (OUTLINE, {"description": " "}),
        (OUTLINE, {"prompt": ""}),
        (OUTLINE, {"inputs": ()}),
        (OUTLINE, {"produces": ""}),
        (OUTLINE, {"attempts": 0}),
        (OUTLINE, {"max_tokens": -1}),
        (OUTLINE, {"plan": None}),
        (OUTLINE, {"compute": WRITE.compute}),
        (OUTLINE, {"output": str}),
        (OUTLINE, {"output": InvalidOutput}),
        (RECIPE, {"name": "undotted"}),
        (RECIPE, {"description": ""}),
        (RECIPE, {"purpose": ""}),
        (RECIPE, {"steps": ()}),
        (RECIPE, {"steps": (WRITE, WRITE)}),
        (GOAL.budget, {"tokens": 0}),
        (GOAL.budget, {"minutes": 0}),
        (GOAL.budget, {"submissions": 0}),
        (GOAL, {"name": ""}),
        (GOAL, {"description": ""}),
        (GOAL, {"target": ""}),
        (GOAL, {"sources": ()}),
        (GOAL, {"sources": ("",)}),
        (GOAL, {"recipe": ""}),
        (GOAL, {"budget": None}),
    ],
)
def test_invalid_declaration(declaration, changes):
    with pytest.raises(RecipeDeclarationError):
        replace(declaration, **changes)


def test_duplicate_names(catalog):
    with pytest.raises(RecipeDeclarationError, match=RECIPE.name):
        recipes.register_recipe(RECIPE)
    with pytest.raises(RecipeDeclarationError, match=GOAL.name):
        recipes.register_goal(GOAL)


@pytest.mark.parametrize(
    ("recipe", "goal", "message"),
    [
        (None, GOAL, "study.*unknown recipe note.generate"),
        (RECIPE, None, "note.generate.*no goal"),
        (
            replace(RECIPE, steps=(OUTLINE, replace(WRITE, tools=("missing.tool",)))),
            GOAL,
            "note.generate.*write.*missing.tool",
        ),
        (replace(RECIPE, steps=(WRITE, OUTLINE)), GOAL, "note.generate.*write.*outline"),
        (RECIPE, replace(GOAL, target="paper"), "note.generate.*write.*note.*paper"),
    ],
)
def test_incomplete_catalog(recipe, goal, message):
    recipes.check_catalog()
    if recipe:
        recipes.register_recipe(recipe)
    if goal:
        recipes.register_goal(goal)
    with pytest.raises(RecipeDeclarationError, match=message):
        recipes.check_catalog()


def test_list_goals(unified_authenticated_client, catalog):
    result = unified_authenticated_client.post("/api/operations/goal.get", json={})
    assert result.status_code == 200
    assert [item["name"] for item in result.json()["goals"]] == ["review", "study"]


@pytest.mark.parametrize(
    ("operation", "name", "expected"),
    [
        (
            "goal.get",
            GOAL.name,
            {
                "goals": [
                    {
                        "name": "study",
                        "description": "Study",
                        "target": "note",
                        "sources": ["source"],
                        "budget": {"tokens": 100, "minutes": 5, "submissions": 2},
                        "recipe": "note.generate",
                    }
                ]
            },
        ),
        (
            "recipe.get",
            RECIPE.name,
            {
                "name": "note.generate",
                "description": "Generate a note",
                "steps": [
                    {
                        "name": "outline",
                        "description": "Plan",
                        "prompt": OUTLINE.prompt,
                        "tools": ["artifact.get"],
                        "inputs": ["source"],
                        "produces": "outline",
                        "per": None,
                        "output_format": "json",
                        "output_schema": Outline.model_json_schema(),
                    },
                    {
                        "name": "write",
                        "description": "Write",
                        "prompt": WRITE.prompt,
                        "tools": [],
                        "inputs": ["outline"],
                        "produces": "note",
                        "per": "chapter",
                        "output_format": "markdown",
                        "output_schema": None,
                    },
                ],
            },
        ),
    ],
)
def test_read_catalog(unified_authenticated_client, data_tmp_path, catalog, operation, name, expected):
    url = f"/api/operations/{operation}"
    args = {"name": name}
    response = unified_authenticated_client.post(url, json=args)
    assert response.status_code == 200
    assert response.json() == expected
    assert unified_authenticated_client.post(url, json={"name": "missing"}).status_code == 404
    assert (
        unified_authenticated_client.post(url, json={**args, "workspace": "users/other/tasks/abc12345"}).status_code
        == 404
    )

    with unified_authenticated_client as api:
        user = current_user_for_id(create_user(data_tmp_path.parent.name))
        token = personal(user, scopes=["artifacts:read"])
        assert call(api, token, operation, args)["structuredContent"] == expected
        call(api, token, operation, {"name": "missing"}, error=404)
        call(api, personal(user, scopes=["notes:read"]), operation, args, error=403)

        task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
        execution.start_run("lambda", task.id)
        workspace = f"users/{user.username}/tasks/{task.id}"
        run = issue_run_token(user, workspace=workspace, run_id=task.id, ttl=timedelta(hours=1)).token
        call(api, run, operation, args, error=403)
        call(api, run, operation, {**args, "workspace": workspace + "-other"}, error=403)
        assert call(api, run, operation, {**args, "workspace": workspace})["structuredContent"] == expected
