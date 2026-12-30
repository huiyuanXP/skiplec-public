"""Read goal briefs and recommended recipe steps."""

from functools import partial
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.kernel import operations as ops
from app.kernel import recipes
from app.kernel.artifact_operations import WorkspaceInput, owned_workspace


class CatalogInput(ops.OperationInput):
    workspace: str | None = Field(
        default=None,
        min_length=1,
        max_length=1024,
        description="An owned workspace, required for workspace-bound tokens. Omit to use the current account.",
    )


def _resolve(request: CatalogInput, caller: ops.OperationCaller) -> object:
    if request.workspace is None:
        return ops.own_account(request, caller)
    return owned_workspace(WorkspaceInput(workspace=request.workspace), caller)


_read = partial(
    ops.operation,
    scope="artifacts:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_resolve,
)


class GetGoal(CatalogInput):
    name: str | None = None


class GoalList(BaseModel):
    goals: list[recipes.Goal]


@_read(
    "goal.get",
    input=GetGoal,
    output=GoalList,
    description="Get a goal's target, sources, budget and recommended recipe, or omit name to list all goals.",
)
def get_goal(request: GetGoal, call: ops.OperationCall) -> GoalList:
    if request.name is None:
        return GoalList(goals=recipes.list_goals())
    goal = recipes.get_goal(request.name)
    if goal is None:
        raise ops.not_found(f"Unknown goal: {request.name}")
    return GoalList(goals=[goal])


class GetRecipe(CatalogInput):
    name: str


class RecipeStep(BaseModel):
    name: str
    description: str
    prompt: str
    tools: tuple[str, ...]
    inputs: tuple[str, ...]
    produces: str
    per: str | None
    output_format: Literal["markdown", "json"]
    output_schema: dict[str, Any] | None


class RecipeDetail(BaseModel):
    name: str
    description: str
    steps: list[RecipeStep]


@_read(
    "recipe.get",
    input=GetRecipe,
    output=RecipeDetail,
    description="Get the ordered steps, prompts, available tools and output formats for a recommended recipe.",
)
def get_recipe(request: GetRecipe, call: ops.OperationCall) -> RecipeDetail:
    recipe = recipes.get_recipe(request.name)
    if recipe is None:
        raise ops.not_found(f"Unknown recipe: {request.name}")
    return RecipeDetail(
        name=recipe.name,
        description=recipe.description,
        steps=[
            RecipeStep(
                name=step.name,
                description=step.description,
                prompt=step.prompt,
                tools=step.tools,
                inputs=step.inputs,
                produces=step.produces,
                per=step.per,
                output_format="json" if step.output is not None else "markdown",
                output_schema=step.output.model_json_schema() if step.output is not None else None,
            )
            for step in recipe.steps
        ],
    )
