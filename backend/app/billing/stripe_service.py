"""
Stripe service for managing payments and token purchases.

Uses Clerk ID as the sole billing identifier.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import TYPE_CHECKING, NotRequired, TypedDict
from urllib.parse import urlparse

import certifi
import stripe

from app.billing.token_service import TokenService
from app.core.config import settings
from app.core.errors import capture_error
from app.shared.logger import get_logger

if TYPE_CHECKING:
    from app.auth.dependencies import ClerkBillingUser

logger = get_logger(__name__)

# Stripe verifies TLS against certifi's CA bundle for every SDK call in the process.
stripe.ca_bundle_path = certifi.where()


class WebhookResult(TypedDict, total=False):
    """Result from webhook processing."""

    received: bool
    event_type: str
    processed: bool
    error: str
    tokens_added: int
    clerk_user_id: str


class TokenPackageConfig(TypedDict):
    price_cents: int
    tokens: int
    name: str
    admin_only: NotRequired[bool]


# The public website reads the same file at build time.
TOKEN_PACKAGES: dict[str, TokenPackageConfig] = json.loads(
    Path(__file__).with_name("token_packages.json").read_text(encoding="utf-8")
)


class StripeService:
    """
    Service for handling Stripe payments and token purchases.

    All billing operations use clerk_user_id as the primary identifier.
    """

    def __init__(self):
        """Initialize Stripe with API key from settings."""
        stripe.api_key = settings.STRIPE_SECRET_KEY
        self._token_service = TokenService()

    def get_token_packages(self, include_admin: bool = False) -> list[dict]:
        """
        Return available token packages for purchase.

        Args:
            include_admin: If True, include admin-only packages (e.g. test pack)

        Returns:
            List of package dictionaries with id, price_cents, tokens, and name
        """
        return [
            {"id": pkg_id, "price_cents": pkg["price_cents"], "tokens": pkg["tokens"], "name": pkg["name"]}
            for pkg_id, pkg in TOKEN_PACKAGES.items()
            if include_admin or not pkg.get("admin_only")
        ]

    @staticmethod
    def _validate_redirect_url(url: str) -> None:
        """
        Validate that a redirect URL belongs to an allowed origin.

        Prevents attackers from setting success/cancel URLs to phishing domains.

        Raises:
            ValueError: If URL host is not in ALLOWED_ORIGINS
        """
        parsed = urlparse(url)
        allowed_hosts = {urlparse(origin).hostname for origin in settings.ALLOWED_ORIGINS}
        if parsed.hostname not in allowed_hosts:
            raise ValueError(f"Redirect URL host not allowed: {parsed.hostname}")

    def create_checkout_session(
        self,
        billing_user: ClerkBillingUser,
        package_id: str,
        success_url: str,
        cancel_url: str,
    ) -> str:
        """
        Create a Stripe Checkout Session for token purchase.

        Args:
            billing_user: ClerkBillingUser with clerk_id as sole identifier
            package_id: ID of the token package to purchase
            success_url: URL to redirect after successful payment
            cancel_url: URL to redirect if payment is cancelled

        Returns:
            Checkout session URL for redirecting the user

        Raises:
            ValueError: If package_id is invalid
        """
        if package_id not in TOKEN_PACKAGES:
            raise ValueError(f"Invalid package ID: {package_id}")

        package = TOKEN_PACKAGES[package_id]
        if package.get("admin_only"):
            # Admin-only packages are hidden from listings; checkout re-checks the role so a
            # direct API call cannot buy them.
            from app.auth.dependencies import account_role, has_admin_access

            if not has_admin_access(billing_user.clerk_id, account_role(billing_user.clerk_id)):
                raise PermissionError(f"Package {package_id} is not available for purchase")

        self._validate_redirect_url(success_url)
        self._validate_redirect_url(cancel_url)

        try:
            # We don't link Stripe Customers to local DB anymore as per the sunset
            # We just create a checkout session using the clerk_id in metadata
            # and optionally pass the email to pre-fill the checkout page.
            checkout_session = stripe.checkout.Session.create(
                mode="payment",
                customer_email=billing_user.email,
                success_url=success_url,
                cancel_url=cancel_url,
                line_items=[
                    {
                        "quantity": 1,
                        "price_data": {
                            "currency": "usd",
                            "unit_amount": package["price_cents"],
                            "product_data": {
                                "name": package["name"],
                                "description": f"{package['tokens']} tokens for Study With LLM",
                            },
                        },
                    }
                ],
                metadata={
                    "clerk_id": billing_user.clerk_id,
                    "package_id": package_id,
                },
            )
        except stripe.error.StripeError as e:
            capture_error(e, context="stripe-checkout-session-create")
            raise

        logger.info(
            "Checkout session created",
            extra={
                "event_domain": "billing",
                "event_action": "checkout_session_create",
                "event_outcome": "success",
                "fields": {"clerk_user_id": billing_user.clerk_id, "package_id": package_id},
            },
        )
        return checkout_session.url

    def handle_webhook(self, payload: bytes, signature: str) -> WebhookResult:
        """
        Verify and handle Stripe webhook events.

        Args:
            payload: Raw webhook payload bytes
            signature: Stripe-Signature header value

        Returns:
            Dictionary with processing result

        Raises:
            ValueError: If signature verification fails
        """
        try:
            event = stripe.Webhook.construct_event(
                payload,
                signature,
                settings.STRIPE_WEBHOOK_SECRET,
            )
        except stripe.error.SignatureVerificationError as e:
            raise ValueError(f"Invalid signature: {e}") from e

        event_type = event["type"]

        if event_type == "checkout.session.completed":
            return self._handle_checkout_completed(event)

        return {
            "received": True,
            "event_type": event_type,
            "processed": False,
        }

    def _handle_checkout_completed(self, event: dict) -> WebhookResult:
        """
        Handle successful checkout session completion.

        Resolves user by clerk_id and credits tokens via token_service.

        Args:
            event: Stripe webhook event dictionary

        Returns:
            Dictionary with processing result
        """
        session_data = event["data"]["object"]
        metadata = session_data.get("metadata", {})
        package_id = metadata.get("package_id")
        payment_intent = session_data.get("payment_intent")

        clerk_id = metadata.get("clerk_id")

        if not clerk_id or not package_id:
            return {
                "received": True,
                "event_type": "checkout.session.completed",
                "error": "Missing clerk_id or package_id in metadata",
            }

        if package_id not in TOKEN_PACKAGES:
            return {
                "received": True,
                "event_type": "checkout.session.completed",
                "error": f"Invalid package_id: {package_id}",
            }

        package = TOKEN_PACKAGES[package_id]
        tokens_to_add = package["tokens"]

        success = self._token_service.add_tokens(
            clerk_user_id=clerk_id,
            amount=tokens_to_add,
            stripe_payment_id=payment_intent,
            description=f"{package['name']} ({tokens_to_add:,} tokens)",
        )

        if not success:
            logger.error(
                "Payment token credit failed",
                extra={
                    "event_domain": "billing",
                    "event_action": "payment_process",
                    "event_outcome": "failure",
                    "fields": {
                        "clerk_user_id": clerk_id,
                        "package_id": package_id,
                        "stripe_payment_id": payment_intent,
                    },
                },
            )
            return {
                "received": True,
                "event_type": "checkout.session.completed",
                "error": f"Failed to add tokens for clerk_id={clerk_id}",
            }

        logger.info(
            "Payment processed",
            extra={
                "event_domain": "billing",
                "event_action": "payment_process",
                "event_outcome": "success",
                "fields": {
                    "clerk_user_id": clerk_id,
                    "package_id": package_id,
                    "tokens_added": tokens_to_add,
                    "stripe_payment_id": payment_intent,
                },
            },
        )
        return {
            "received": True,
            "event_type": "checkout.session.completed",
            "processed": True,
            "tokens_added": tokens_to_add,
            "clerk_user_id": clerk_id,
        }
