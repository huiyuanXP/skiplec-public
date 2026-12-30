"""Recipe and goal declarations checked together after all operations are registered."""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel

from app.kernel import operations as ops


class RecipeDeclarationError(ValueError):
    """A recipe or goal cannot be used by the runner."""


def _text(owner: str, **fields: str) -> None:
    for field, value in fields.items():
        if not isinstance(value, str) or not value.strip():
            raise RecipeDeclarationError(f"{owner}: missing {field}")


def _positive(owner: str, **fields: int) -> None:
    for field, value in fields.items():
        if type(value) is not int or value < 1:
            raise RecipeDeclarationError(f"{owner}: {field} must be a positive integer")


@dataclass(frozen=True)
class Step:
    name: str
    description: str
    prompt: str
    inputs: tuple[str, ...]
    produces: str
    output: type[BaseModel] | None = None
    tools: tuple[str, ...] = ()
    per: str | None = None
    attempts: int = 3
    max_tokens: int | None = 32_000
    temperature: float = 1.0
    plan: Callable[[Any], Sequence[Any]] | None = None
    compute: Callable[[Any], Any] | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not re.fullmatch(r"[a-z][a-z_]*", self.name):
            raise RecipeDeclarationError(f"{self.name}: invalid step name")
        _text(self.name, description=self.description, prompt=self.prompt, produces=self.produces)
        if not self.inputs:
            raise RecipeDeclarationError(f"{self.name}: missing inputs")
        _positive(self.name, attempts=self.attempts)
        if self.max_tokens is not None:
            _positive(self.name, max_tokens=self.max_tokens)
        handlers = [fn for fn in (self.plan, self.compute) if fn is not None]
        if len(handlers) != 1 or not callable(handlers[0]):
            raise RecipeDeclarationError(f"{self.name}: provide exactly one callable plan or compute")
        if self.output is not None:
            if not isinstance(self.output, type) or not issubclass(self.output, BaseModel):
                raise RecipeDeclarationError(f"{self.name}: output must derive from BaseModel")
            try:
                self.output.model_json_schema()
            except Exception as exc:
                raise RecipeDeclarationError(f"{self.name}: invalid output schema") from exc


@dataclass(frozen=True)
class Recipe:
    name: str
    description: str
    purpose: str
    steps: tuple[Step, ...]
    exclusive: bool = True

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not re.fullmatch(ops.OPERATION_NAME, self.name):
            raise RecipeDeclarationError(f"{self.name}: invalid recipe name")
        _text(self.name, description=self.description, purpose=self.purpose)
        if not self.steps:
            raise RecipeDeclarationError(f"{self.name}: missing steps")
        seen = set()
        for step in self.steps:
            if step.name in seen:
                raise RecipeDeclarationError(f"{self.name}: duplicate step {step.name}")
            seen.add(step.name)


@dataclass(frozen=True)
class Budget:
    tokens: int
    minutes: int
    submissions: int

    def __post_init__(self) -> None:
        _positive("budget", tokens=self.tokens, minutes=self.minutes, submissions=self.submissions)


@dataclass(frozen=True)
class Goal:
    name: str
    description: str
    target: str
    sources: tuple[str, ...]
    budget: Budget
    recipe: str

    def __post_init__(self) -> None:
        _text(self.name, name=self.name, description=self.description, target=self.target, recipe=self.recipe)
        if not self.sources:
            raise RecipeDeclarationError(f"{self.name}: missing sources")
        for source in self.sources:
            _text(self.name, source=source)
        if not isinstance(self.budget, Budget):
            raise RecipeDeclarationError(f"{self.name}: missing budget")


_recipes: dict[str, Recipe] = {}
_goals: dict[str, Goal] = {}


def register_recipe(recipe: Recipe) -> Recipe:
    if recipe.name in _recipes:
        raise RecipeDeclarationError(f"{recipe.name}: recipe already registered")
    _recipes[recipe.name] = recipe
    return recipe


def register_goal(goal: Goal) -> Goal:
    if goal.name in _goals:
        raise RecipeDeclarationError(f"{goal.name}: goal already registered")
    _goals[goal.name] = goal
    return goal


def get_recipe(name: str) -> Recipe | None:
    return _recipes.get(name)


def get_goal(name: str) -> Goal | None:
    return _goals.get(name)


def list_goals() -> list[Goal]:
    return [_goals[name] for name in sorted(_goals)]


def check_catalog() -> None:
    operations = ops.operation_names()
    referenced = set()
    for goal in list_goals():
        recipe = get_recipe(goal.recipe)
        if recipe is None:
            raise RecipeDeclarationError(f"{goal.name}: unknown recipe {goal.recipe}")
        referenced.add(recipe.name)
        available = set(goal.sources)
        for step in recipe.steps:
            context = f"{goal.name}: {recipe.name} step {step.name}"
            for tool in step.tools:
                if tool not in operations:
                    raise RecipeDeclarationError(f"{context}: unknown operation {tool}")
            for kind in step.inputs:
                if kind not in available:
                    raise RecipeDeclarationError(f"{context}: missing input {kind}")
            available.add(step.produces)
        last = recipe.steps[-1]
        if last.produces != goal.target:
            raise RecipeDeclarationError(
                f"{goal.name}: {recipe.name} step {last.name} produces {last.produces}, expected {goal.target}"
            )
    for name in _recipes:
        if name not in referenced:
            raise RecipeDeclarationError(f"{name}: recipe has no goal")
