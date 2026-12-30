"""Request-local storage failures for page reads."""

from contextvars import ContextVar
from dataclasses import dataclass

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.shared.logger import get_logger

logger = get_logger(__name__)


@dataclass
class PageRead:
    fault: Exception | None = None
    responded: bool = False


_page_read: ContextVar[PageRead | None] = ContextVar("page_read", default=None)


def active_page_read() -> PageRead | None:
    state = _page_read.get()
    return state if state is not None and not state.responded else None


class PageReadMiddleware:
    """Many readers treat storage failures as missing data. Report a retryable
    error here so those pages never present an outage as empty content.
    """

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] not in {"GET", "HEAD"}:
            await self.app(scope, receive, send)
            return

        state = PageRead()
        token = _page_read.set(state)
        replaced = False

        async def unavailable() -> None:
            nonlocal replaced
            replaced = state.responded = True
            logger.error(
                "Page storage read failed: %s",
                state.fault,
                exc_info=state.fault,
                extra={"event_domain": "storage", "event_action": "page_read", "event_outcome": "failure"},
            )
            response = JSONResponse({"detail": "Document storage is temporarily unavailable"}, status_code=503)
            await response(scope, receive, send)

        async def send_page(message: Message) -> None:
            if replaced:
                return
            if message["type"] == "http.response.start":
                if state.fault is not None and message["status"] != 503:
                    await unavailable()
                    return
                state.responded = True
            await send(message)

        try:
            await self.app(scope, receive, send_page)
        except Exception:
            if state.responded or state.fault is None:
                raise
            await unavailable()
        finally:
            _page_read.reset(token)
