"""Declarations published by a plugin's MCP server."""

from collections.abc import Iterable
from typing import Annotated, Any, Literal, Self

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

Labels = dict[str, str]
_PurposeId = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]{0,31}$")]
_Name = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]*$")]
EventName = Literal[
    "note.trashed",
    "note.restored",
    "note.purged",
    "knowledge.merged",
    "knowledge.deleted",
    "course.deleted",
    "account.purged",
    "plugin.enabled",
    "plugin.disabled",
]


def _unique(names: Iterable[str], kind: str) -> None:
    seen = set()
    for name in names:
        if name in seen:
            raise ValueError(f"Duplicate {kind}: {name}")
        seen.add(name)


def _distinct(values: list[str]) -> list[str]:
    _unique(values, "entry")
    return values


_Strings = Annotated[list[str], AfterValidator(_distinct)]
# Tool lists can also refer to registered Operations such as artifact.get.
_ToolRef = Annotated[str, Field(pattern=r"^([a-z][a-z0-9_-]*\.)*[a-z][a-z0-9_]*$")]
_Tools = Annotated[list[_ToolRef], AfterValidator(_distinct)]


class _Declaration(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Purpose(_Declaration):
    id: _PurposeId
    usage_label: Labels
    needs: Literal["chat", "vision", "tools"] = "chat"
    fallback_purpose: _PurposeId | None = None
    reasoning_effort: str | None = None
    platform_note_models: bool = False
    defaultable: bool = True
    system_prompt: str = ""
    tools: _Tools = Field(default_factory=list)
    on_finish: _Name | None = None

    @model_validator(mode="after")
    def _english_label(self) -> Self:
        if "en" not in self.usage_label:
            raise ValueError("usage_label requires an English (en) label")
        return self


class DocumentType(_Declaration):
    collection: str = Field(pattern=r"^[a-z][a-z0-9]*([_-][a-z0-9]+)*$", max_length=48)
    data_schema: dict[str, Any] | None = None
    validator: _Name | None = None


class RecipeStep(_Declaration):
    name: str = Field(pattern=r"^[a-z][a-z_]*$")
    description: str
    prompt: str
    inputs: _Strings
    produces: str
    tool: _Name
    tools: _Tools = Field(default_factory=list)
    output_schema: dict[str, Any] | None = None


class Budget(_Declaration):
    tokens: int = Field(gt=0, strict=True)
    minutes: int = Field(gt=0, strict=True)
    submissions: int = Field(gt=0, strict=True)


class Recipe(_Declaration):
    name: _Name
    description: str
    purpose: _PurposeId
    steps: list[RecipeStep]
    target: str
    sources: _Strings
    budget: Budget

    @model_validator(mode="after")
    def _distinct_steps(self) -> Self:
        _unique((step.name for step in self.steps), "step")
        return self


class Task(_Declaration):
    name: _Name
    description: str
    scope: str = Field(pattern=r"^[a-z_]+:[a-z]+$")
    undo: Literal["head", "trash", "void", "change", "none"] = "change"
    tool: _Name | None = None
    recipe: _Name | None = None
    input_schema: dict[str, Any] | None = None

    @model_validator(mode="after")
    def _task_target(self) -> Self:
        if (self.tool is None) == (self.recipe is None):
            raise ValueError("Provide exactly one of tool or recipe")
        if self.recipe is not None and self.input_schema is None:
            raise ValueError("A recipe task requires input_schema")
        return self


class EventSubscription(_Declaration):
    event: EventName
    tool: _Name


class Contributions(_Declaration):
    purposes: list[Purpose] = Field(default_factory=list)
    documents: list[DocumentType] = Field(default_factory=list)
    recipes: list[Recipe] = Field(default_factory=list)
    tasks: list[Task] = Field(default_factory=list)
    events: list[EventSubscription] = Field(default_factory=list)

    @model_validator(mode="after")
    def _distinct_names(self) -> Self:
        _unique((purpose.id for purpose in self.purposes), "purpose")
        _unique((document.collection for document in self.documents), "collection")
        _unique((recipe.name for recipe in self.recipes), "recipe")
        _unique((task.name for task in self.tasks), "task")
        _unique((subscription.event for subscription in self.events), "event")
        return self
