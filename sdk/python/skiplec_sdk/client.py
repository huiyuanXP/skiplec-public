import json

import httpx

from .operations_gen import JOB_OPERATIONS, OperationCalls


class OperationError(Exception):
    def __init__(
        self,
        operation: str,
        code: str,
        status: int,
        detail: object,
        *,
        details: object = None,
        retry_after: str | None = None,
    ):
        self.operation = operation
        self.code = code
        self.status = status
        self.detail = detail
        self.details = details
        self.retry_after = retry_after
        message = detail.get("message") if isinstance(detail, dict) else detail
        super().__init__(message if isinstance(message, str) else json.dumps(detail, ensure_ascii=False))


class OperationClient(OperationCalls):
    def __init__(self, http: httpx.Client, api_root: str = "/api"):
        self._http = http
        self._api_root = api_root.rstrip("/")

    def _call(self, name: str, input: object) -> object:
        target = name
        if name in JOB_OPERATIONS:
            target = "job.start"
            input = {"operation": name, "input": input}
        response = self._http.post(f"{self._api_root}/operations/{target}", json=input)
        try:
            body = response.json()
        except ValueError:
            body = None
        else:
            if response.is_success:
                return body

        status = response.status_code
        retry = response.headers.get("Retry-After")
        if (
            isinstance(body, dict)
            and isinstance(body.get("code"), str)
            and body.get("status") == status
            and "detail" in body
        ):
            raise OperationError(
                name,
                body["code"],
                status,
                body["detail"],
                details=body.get("details"),
                retry_after=body.get("retry_after") or retry,
            )
        code = "unavailable" if status in (502, 503, 504) else "failed"
        raise OperationError(name, code, status, response.reason_phrase or f"HTTP {status}", retry_after=retry)
