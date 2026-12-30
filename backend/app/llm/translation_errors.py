"""Translation failure types shared by the translation engine and formula guard."""


class TranslationError(RuntimeError):
    """Raised when translation generation or persistence fails.

    ``paid`` marks a failure that spent model usage without leaving a reusable result.
    """

    def __init__(self, message: str, *, paid: bool = False):
        super().__init__(message)
        self.paid = paid


class RejectedReplyError(TranslationError):
    """Raised when the model's reply cannot be used as a translation."""


class EmptyTranslationError(RejectedReplyError):
    """Raised when the model returns no usable translation."""
