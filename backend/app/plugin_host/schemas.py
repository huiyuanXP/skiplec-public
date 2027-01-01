"""Bridge MCP JSON Schemas to the kernel's Pydantic Operation interface."""

from typing import Any

from jsonschema import Draft202012Validator
from pydantic import BaseModel, ConfigDict, ValidationError, model_validator
from pydantic_core import InitErrorDetails

from app.kernel.operations import OperationInput


def input_model(schema: dict[str, Any]) -> type[OperationInput]:
    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema)

    class ToolInput(OperationInput):
        # Preserve omitted fields for proposals and let the server apply defaults.
        model_config = ConfigDict(extra="allow")

        @classmethod
        def model_json_schema(cls, *args: Any, **kwargs: Any) -> dict[str, Any]:
            return schema

        @model_validator(mode="before")
        @classmethod
        def check(cls, value: Any) -> Any:
            errors = [
                InitErrorDetails(
                    type="value_error",
                    loc=tuple(error.absolute_path),
                    input=error.instance,
                    ctx={"error": ValueError(error.message)},
                )
                for error in validator.iter_errors(value)
            ]
            if errors:
                raise ValidationError.from_exception_data(cls.__name__, errors)
            return value

    return ToolInput


def output_model(schema: dict[str, Any]) -> type[BaseModel]:
    Draft202012Validator.check_schema(schema)

    class ToolOutput(BaseModel):
        model_config = ConfigDict(extra="allow")

        @classmethod
        def model_json_schema(cls, *args: Any, **kwargs: Any) -> dict[str, Any]:
            return schema

    return ToolOutput
