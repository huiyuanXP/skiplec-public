"""Evaluating the arithmetic a model writes beside a numeric answer.

The expression is untrusted: it is parsed, and only the listed operators, functions and
constants are computed. Every value is a finite float, which bounds exponents and magnitudes.
"""

from __future__ import annotations

import ast
import math
import operator
from collections.abc import Callable

MAX_EXPRESSION_CHARS = 500

_BINARY: dict[type[ast.operator], Callable[[float, float], float]] = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    # Stays real: a fractional power of a negative number is an error, not a complex value.
    ast.Pow: math.pow,
}
_UNARY: dict[type[ast.unaryop], Callable[[float], float]] = {ast.UAdd: operator.pos, ast.USub: operator.neg}
_FUNCTIONS: dict[str, Callable[..., float]] = {
    "sqrt": math.sqrt,
    "log": math.log,
    "log2": math.log2,
    "log10": math.log10,
    "exp": math.exp,
    "sin": math.sin,
    "cos": math.cos,
}
_CONSTANTS = {"pi": math.pi}


def _value(node: ast.expr) -> float:
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        result = float(node.value)
    elif isinstance(node, ast.Name) and node.id in _CONSTANTS:
        result = _CONSTANTS[node.id]
    elif isinstance(node, ast.BinOp) and type(node.op) in _BINARY:
        result = _BINARY[type(node.op)](_value(node.left), _value(node.right))
    elif isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY:
        result = _UNARY[type(node.op)](_value(node.operand))
    elif (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id in _FUNCTIONS
        and not node.keywords
    ):
        result = _FUNCTIONS[node.func.id](*[_value(argument) for argument in node.args])
    else:
        raise ValueError("Unsupported expression")
    if not math.isfinite(result):
        raise ValueError("The value is not finite")
    return result


def evaluate(expression: str) -> float | None:
    """The value of a plain arithmetic expression, or None when it has no finite value here."""
    if len(expression) > MAX_EXPRESSION_CHARS:
        return None
    try:
        return _value(ast.parse(expression.strip(), mode="eval").body)
    # TypeError: a function given the wrong number of arguments.
    except (SyntaxError, ValueError, TypeError, ArithmeticError, RecursionError, MemoryError):
        return None
