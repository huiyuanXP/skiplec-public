"""
Stripe API routes for payment and token purchase.

Endpoints:
- POST /create-checkout-session - Create Stripe Checkout Session
- POST /webhook - Handle Stripe webhooks
- GET /packages - List available token packages
- GET /reconcile - Admin reconciliation of Stripe vs local transactions
"""

import stripe
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlmodel import Session, select

from app.auth import runtime as auth_runtime
from app.auth.dependencies import (
    ClerkBillingUser,
    CurrentUser,
    get_current_clerk_user,
    has_admin_access,
    require_admin,
)
from app.auth.service import decode_access_token
from app.billing.stripe_service import StripeService
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TokenTransaction
from app.core.errors import capture_error
from app.shared.logger import get_logger

logger = get_logger(__name__)

router = APIRouter()


def _mask_email(email: str | None) -> str | None:
    """Mask an email address for safe display (e.g. 'u***@example.com')."""
    if not email or "@" not in email:
        return None
    local, domain = email.split("@", 1)
    masked_local = local[0] + "***" if local else "***"
    return f"{masked_local}@{domain}"


# Service instance
_stripe_service = StripeService()


class CreateCheckoutSessionRequest(BaseModel):
    """Request body for creating a checkout session."""

    package_id: str
    success_url: str
    cancel_url: str


class CreateCheckoutSessionResponse(BaseModel):
    """Response for checkout session creation."""

    checkout_url: str


class WebhookResponse(BaseModel):
    """Response for webhook handling."""

    received: bool


class TokenPackage(BaseModel):
    """Token package information."""

    id: str
    price_cents: int
    tokens: int
    name: str


class UnmatchedPayment(BaseModel):
    """A Stripe payment with no local token transaction."""

    session_id: str
    payment_intent: str | None
    amount_total: int | None
    customer_email_masked: str | None
    metadata: dict


class ReconcileResponse(BaseModel):
    """Response for reconciliation endpoint."""

    total_checked: int
    unmatched: list[UnmatchedPayment]


@router.post("/create-checkout-session", response_model=CreateCheckoutSessionResponse)
def create_checkout_session(
    req: CreateCheckoutSessionRequest,
    billing_user: ClerkBillingUser = Depends(get_current_clerk_user),
):
    """
    Create a Stripe Checkout Session for token purchase.

    Requires Clerk-linked authentication. Returns 403 for legacy users
    without a Clerk account. Returns checkout URL for redirecting user to Stripe.
    """
    try:
        checkout_url = _stripe_service.create_checkout_session(
            billing_user=billing_user,
            package_id=req.package_id,
            success_url=req.success_url,
            cancel_url=req.cancel_url,
        )
        return CreateCheckoutSessionResponse(checkout_url=checkout_url)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e)) from e
    except stripe.error.StripeError as e:
        # Already captured in stripe_service — re-raise as 502
        raise HTTPException(status_code=502, detail="Payment provider error") from e
    except Exception as e:
        capture_error(e, context="stripe-checkout-route")
        raise HTTPException(status_code=500, detail="Internal error creating checkout session") from e


@router.post("/webhook", response_model=WebhookResponse)
async def stripe_webhook(request: Request):
    """
    Handle Stripe webhook events.

    This endpoint receives events from Stripe (e.g., checkout.session.completed).
    It verifies the webhook signature and processes the event.
    """
    # Read raw body for Stripe signature verification.
    # Sentry/middleware may consume the ASGI stream before this handler runs,
    # causing RuntimeError("Stream consumed"). Fall back to the cached body.
    try:
        payload = await request.body()
    except RuntimeError as exc:
        # Starlette caches the body as _body after first read (implementation detail,
        # starlette >=0.27). BaseHTTPMiddleware or Sentry may consume the stream first.
        payload = getattr(request, "_body", b"")
        if not payload:
            raise HTTPException(status_code=400, detail="Unable to read request body") from exc
    signature = request.headers.get("stripe-signature", "")

    try:
        result = _stripe_service.handle_webhook(
            payload=payload,
            signature=signature,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        capture_error(e, context="stripe-webhook")
        raise HTTPException(status_code=500, detail="Webhook processing error") from e

    # CRITICAL: If token crediting failed, return 5xx so Stripe retries
    # with exponential backoff (up to 72 hours).
    if result.get("error"):
        logger.error("Webhook processing failed: %s", result["error"])
        raise HTTPException(status_code=502, detail="Token crediting failed, will retry")

    return WebhookResponse(received=result.get("received", True))


@router.get("/packages", response_model=list[TokenPackage])
def get_packages(request: Request):
    """
    List available token packages for purchase.

    Public endpoint. Admin users see additional test packages
    (detected via optional auth token in cookie/header).
    """
    is_admin = False
    raw_token = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
    raw_token = raw_token or request.cookies.get(settings.AUTH_COOKIE_NAME, "")
    if raw_token:
        try:
            token_data = decode_access_token(raw_token)
        except ValueError:
            token_data = None
        if token_data is not None:
            try:
                account = auth_runtime.get_account_store().get(
                    settings.CLERK_ISSUER, token_data["clerk_user_id"]
                )
            except Exception:
                logger.warning("Account lookup unavailable; showing public Stripe packages")
            else:
                if (
                    account is not None
                    and int(token_data.get("session_version", 0)) == int(account.session_version)
                    and not account.deletion_due()
                ):
                    is_admin = has_admin_access(account.subject, account.role)

    packages = _stripe_service.get_token_packages(include_admin=is_admin)
    return [TokenPackage(**pkg) for pkg in packages]


@router.get("/reconcile", response_model=ReconcileResponse)
def reconcile_payments(
    limit: int = 50,
    _admin: CurrentUser = Depends(require_admin),
):
    """
    Compare recent Stripe checkout sessions against local token transactions.

    Admin-only safety net to identify payments that succeeded in Stripe
    but have no matching local token_transaction record.
    """
    try:
        sessions = stripe.checkout.Session.list(
            limit=min(limit, 100),
            status="complete",
        )
    except stripe.error.StripeError as e:
        capture_error(e, context="stripe-reconcile")
        raise HTTPException(status_code=502, detail="Failed to fetch Stripe sessions") from e

    # Collect payment_intents from completed sessions
    stripe_sessions = []
    for s in sessions.data:
        pi = s.get("payment_intent")
        if pi:
            raw_email = (
                s.get("customer_details", {}).get("email")
                if s.get("customer_details")
                else None
            )
            stripe_sessions.append({
                "session_id": s["id"],
                "payment_intent": pi,
                "amount_total": s.get("amount_total"),
                "customer_email_masked": _mask_email(raw_email),
                "metadata": dict(s.get("metadata", {})),
            })

    if not stripe_sessions:
        return ReconcileResponse(total_checked=0, unmatched=[])

    # Check which payment_intents have local transaction records
    payment_intents = [s["payment_intent"] for s in stripe_sessions]

    with Session(engine) as db_session:
        existing = db_session.exec(
            select(TokenTransaction.stripe_payment_id).where(
                TokenTransaction.stripe_payment_id.in_(payment_intents)
            )
        ).all()
        matched_ids = set(existing)

    unmatched = [
        UnmatchedPayment(**s)
        for s in stripe_sessions
        if s["payment_intent"] not in matched_ids
    ]

    return ReconcileResponse(total_checked=len(stripe_sessions), unmatched=unmatched)
