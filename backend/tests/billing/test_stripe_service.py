"""Tests for Stripe service with Clerk ID as primary billing identifier.

Tests Stripe Checkout integration including:
- Token package definitions
- Stripe Customer creation/retrieval by clerk_id
- Checkout session creation with ClerkBillingUser
- Webhook handling with clerk_id (primary) and user_id (backward compat)
- Token crediting after successful payment
- Idempotency for duplicate webhooks
- Webhook failure returns 5xx for Stripe retry
- DB error propagation from add_tokens
- Admin reconciliation endpoint
"""

from datetime import datetime
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.auth.dependencies import ClerkBillingUser
from app.core.db import engine
from app.core.db_models import AuthUser
from tests.conftest import create_user, delete_user


def _make_billing_user(clerk_id: str, email: str | None = None, display_name: str | None = None) -> ClerkBillingUser:
    """Helper to build a ClerkBillingUser for tests."""
    return ClerkBillingUser(
        clerk_id=clerk_id,
        email=email or f"{clerk_id}@example.com",
        display_name=display_name or "Test User",
    )


class TestStripeServicePackages:
    """Test suite for token package retrieval."""

    def test_get_token_packages(self):
        """Test that get_token_packages returns all available packages."""
        from app.billing.stripe_service import StripeService

        stripe_service = StripeService()
        packages = stripe_service.get_token_packages()

        assert len(packages) == 3

        basic = next((p for p in packages if p["id"] == "basic"), None)
        assert basic is not None
        assert basic["price_cents"] == 500
        assert basic["tokens"] == 500
        assert basic["name"] == "Basic Pack"

        standard = next((p for p in packages if p["id"] == "standard"), None)
        assert standard is not None
        assert standard["price_cents"] == 1000
        assert standard["tokens"] == 1200

        premium = next((p for p in packages if p["id"] == "premium"), None)
        assert premium is not None
        assert premium["price_cents"] == 2500
        assert premium["tokens"] == 3500

    def test_token_packages_constant(self):
        """Test that TOKEN_PACKAGES constant is properly defined."""
        from app.billing.stripe_service import TOKEN_PACKAGES

        assert "basic" in TOKEN_PACKAGES
        assert "standard" in TOKEN_PACKAGES
        assert "premium" in TOKEN_PACKAGES


class TestStripeServiceCheckoutSession:
    """Test suite for checkout session creation with ClerkBillingUser."""

    @pytest.fixture
    def test_user_with_clerk(self):
        """Create a test user with clerk_user_id for checkout tests."""
        test_username = f"checkout_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"
        clerk_id = f"user_checkout_{int(datetime.now().timestamp())}"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.clerk_user_id = clerk_id
            user.email = f"{test_username}@example.com"
            user.display_name = "Checkout Tester"
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        yield {
            "username": test_username,
            "user_id": user_id,
            "clerk_id": clerk_id,
        }

        try:
            delete_user(test_username)
        except Exception:
            pass

    @patch("stripe.checkout.Session.create")
    @patch("stripe.Customer.create")
    def test_create_checkout_session_basic_package(
        self, mock_customer_create, mock_stripe_create, test_user_with_clerk
    ):
        """Test creating checkout session for basic package with ClerkBillingUser."""
        from app.billing.stripe_service import StripeService

        mock_customer_create.return_value = MagicMock(id="cus_checkout_test")
        mock_stripe_create.return_value = MagicMock(url="https://checkout.stripe.com/test_session_basic")

        billing_user = _make_billing_user(clerk_id=test_user_with_clerk["clerk_id"])

        stripe_service = StripeService()
        result = stripe_service.create_checkout_session(
            billing_user=billing_user,
            package_id="basic",
            success_url="http://localhost:5173/tokens?success=true",
            cancel_url="http://localhost:5173/tokens?canceled=true",
        )

        assert result == "https://checkout.stripe.com/test_session_basic"
        mock_stripe_create.assert_called_once()

        call_args = mock_stripe_create.call_args
        assert call_args.kwargs["customer_email"] == f"{test_user_with_clerk['clerk_id']}@example.com"
        assert call_args.kwargs["metadata"]["clerk_id"] == test_user_with_clerk["clerk_id"]
        assert call_args.kwargs["metadata"]["package_id"] == "basic"
        assert "user_id" not in call_args.kwargs["metadata"]

        line_items = call_args.kwargs["line_items"]
        assert line_items[0]["price_data"]["unit_amount"] == 500

    @patch("stripe.checkout.Session.create")
    @patch("stripe.Customer.create")
    def test_create_checkout_session_standard_package(
        self, mock_customer_create, mock_stripe_create, test_user_with_clerk
    ):
        """Test creating checkout session for standard package."""
        from app.billing.stripe_service import StripeService

        mock_customer_create.return_value = MagicMock(id="cus_test")
        mock_stripe_create.return_value = MagicMock(url="https://checkout.stripe.com/test_standard")

        billing_user = _make_billing_user(clerk_id=test_user_with_clerk["clerk_id"])

        stripe_service = StripeService()
        result = stripe_service.create_checkout_session(
            billing_user=billing_user,
            package_id="standard",
            success_url="http://localhost:5173/tokens?success=true",
            cancel_url="http://localhost:5173/tokens?canceled=true",
        )

        assert result == "https://checkout.stripe.com/test_standard"
        call_args = mock_stripe_create.call_args
        assert call_args.kwargs["line_items"][0]["price_data"]["unit_amount"] == 1000

    def test_create_checkout_session_invalid_package(self, test_user_with_clerk):
        """Test that invalid package ID raises ValueError."""
        from app.billing.stripe_service import StripeService

        billing_user = _make_billing_user(clerk_id=test_user_with_clerk["clerk_id"])

        stripe_service = StripeService()
        with pytest.raises(ValueError, match="Invalid package ID"):
            stripe_service.create_checkout_session(
                billing_user=billing_user,
                package_id="invalid_package",
                success_url="http://localhost:5173/tokens",
                cancel_url="http://localhost:5173/tokens",
            )

    def test_create_checkout_session_rejects_external_redirect_url(self, test_user_with_clerk):
        """Test that redirect URLs to non-allowed domains are rejected."""
        from app.billing.stripe_service import StripeService

        billing_user = _make_billing_user(clerk_id=test_user_with_clerk["clerk_id"])

        stripe_service = StripeService()
        with pytest.raises(ValueError, match="Redirect URL host not allowed"):
            stripe_service.create_checkout_session(
                billing_user=billing_user,
                package_id="basic",
                success_url="https://evil-phishing-site.com/success",
                cancel_url="http://localhost:5173/tokens",
            )


class TestStripeServiceWebhook:
    """Test suite for webhook handling with clerk_id primary lookup."""

    @pytest.fixture
    def test_user_for_webhook(self):
        """Create a test user with clerk_user_id for webhook tests."""
        test_username = f"webhook_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"
        clerk_id = f"user_webhook_{int(datetime.now().timestamp())}"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.clerk_user_id = clerk_id
            user.email = f"{test_username}@example.com"
            user.token_balance = 0
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        yield {
            "username": test_username,
            "user_id": user_id,
            "clerk_id": clerk_id,
        }

        try:
            delete_user(test_username)
        except Exception:
            pass

    @patch("stripe.Webhook.construct_event")
    def test_handle_webhook_with_clerk_id(self, mock_construct_event, test_user_for_webhook):
        """Test webhook resolves user by clerk_id in metadata."""
        from app.billing.stripe_service import StripeService

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_test_123",
                    "payment_intent": "pi_test_clerk_123",
                    "metadata": {
                        "clerk_id": test_user_for_webhook["clerk_id"],
                        "package_id": "basic",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        from app.billing.token_service import TokenService
        stripe_service._token_service = TokenService()
        result = stripe_service.handle_webhook(
            payload=b"test_payload",
            signature="test_signature",
        )

        assert result["received"] is True
        assert result["event_type"] == "checkout.session.completed"
        assert result.get("processed") is True
        assert result.get("tokens_added") == 500
        assert result.get("error") is None

        from app.core.db_models import TokenTransaction

        with Session(engine) as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == test_user_for_webhook["clerk_id"])
            ).first()
            assert user.token_balance == 500
            transaction = session.exec(
                select(TokenTransaction)
                .where(TokenTransaction.clerk_user_id == test_user_for_webhook["clerk_id"])
                .where(TokenTransaction.stripe_payment_id == "pi_test_clerk_123")
            ).first()
            assert transaction is not None
            assert transaction.amount == 500
            assert transaction.transaction_type == "stripe_payment"

    @patch("stripe.Webhook.construct_event")
    def test_handle_webhook_adds_tokens_to_user(self, mock_construct_event, test_user_for_webhook):
        """Test that successful checkout webhook adds tokens to user account."""
        from app.billing.stripe_service import TOKEN_PACKAGES, StripeService
        from app.billing.token_service import TokenService

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_test_123",
                    "payment_intent": "pi_test_tokens_123",
                    "metadata": {
                        "clerk_id": test_user_for_webhook["clerk_id"],
                        "package_id": "basic",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        # Set token service using the same class used in actual code
        stripe_service._token_service = TokenService()
        stripe_service.handle_webhook(payload=b"test_payload", signature="test_signature")

        with Session(engine) as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == test_user_for_webhook["clerk_id"])
            ).first()
            assert user.token_balance == TOKEN_PACKAGES["basic"]["tokens"]

    @patch("stripe.Webhook.construct_event")
    def test_handle_webhook_standard_package_tokens(self, mock_construct_event, test_user_for_webhook):
        """Test that standard package adds correct tokens (1200)."""
        from app.billing.stripe_service import TOKEN_PACKAGES, StripeService
        from app.billing.token_service import TokenService

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_test_std",
                    "payment_intent": "pi_test_std_123",
                    "metadata": {
                        "clerk_id": test_user_for_webhook["clerk_id"],
                        "package_id": "standard",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        stripe_service._token_service = TokenService()
        stripe_service.handle_webhook(payload=b"test_payload", signature="test_signature")

        with Session(engine) as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == test_user_for_webhook["clerk_id"])
            ).first()
            assert user.token_balance == TOKEN_PACKAGES["standard"]["tokens"]

    @patch("stripe.Webhook.construct_event")
    def test_handle_webhook_creates_transaction_record(self, mock_construct_event, test_user_for_webhook):
        """Test that webhook creates a token transaction record."""
        from app.billing.stripe_service import StripeService
        from app.billing.token_service import TokenService
        from app.core.db_models import TokenTransaction

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_test_txn",
                    "payment_intent": "pi_test_txn_123",
                    "metadata": {
                        "clerk_id": test_user_for_webhook["clerk_id"],
                        "package_id": "basic",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        stripe_service._token_service = TokenService()
        stripe_service.handle_webhook(payload=b"test_payload", signature="test_signature")

        with Session(engine) as session:
            transaction = session.exec(
                select(TokenTransaction)
                .where(TokenTransaction.clerk_user_id == test_user_for_webhook["clerk_id"])
                .where(TokenTransaction.stripe_payment_id == "pi_test_txn_123")
            ).first()

            assert transaction is not None
            assert transaction.amount == 500
            assert transaction.transaction_type == "stripe_payment"

    @patch("stripe.Webhook.construct_event")
    def test_handle_webhook_invalid_signature(self, mock_construct_event):
        """Test that invalid webhook signature raises ValueError."""
        import stripe as stripe_lib

        from app.billing.stripe_service import StripeService

        mock_construct_event.side_effect = stripe_lib.error.SignatureVerificationError(
            "Invalid signature", "test_sig"
        )

        stripe_service = StripeService()
        with pytest.raises(ValueError, match="Invalid signature"):
            stripe_service.handle_webhook(payload=b"test_payload", signature="invalid_signature")

    @patch("stripe.Webhook.construct_event")
    def test_handle_webhook_ignores_other_events(self, mock_construct_event):
        """Test that non-checkout events are acknowledged but not processed."""
        from app.billing.stripe_service import StripeService

        mock_event = {
            "type": "payment_intent.created",
            "data": {"object": {"id": "pi_test_123"}},
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        result = stripe_service.handle_webhook(payload=b"test_payload", signature="test_signature")

        assert result["received"] is True
        assert result["event_type"] == "payment_intent.created"
        assert result.get("processed") is False

    @patch("stripe.Webhook.construct_event")
    def test_handle_webhook_missing_metadata(self, mock_construct_event):
        """Test webhook with no user identity in metadata returns error."""
        from app.billing.stripe_service import StripeService

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_test_no_meta",
                    "payment_intent": "pi_test_no_meta",
                    "metadata": {"package_id": "basic"},
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        result = stripe_service.handle_webhook(payload=b"test_payload", signature="test_signature")

        assert result["received"] is True
        assert result.get("error") is not None
        assert "Missing clerk_id or package_id" in result["error"]

    @patch("stripe.Webhook.construct_event")
    def test_handle_webhook_invalid_package_id(self, mock_construct_event, test_user_for_webhook):
        """Test webhook with invalid package_id returns error without crediting tokens."""
        from app.billing.stripe_service import StripeService

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_test_bad_pkg",
                    "payment_intent": "pi_test_bad_pkg",
                    "metadata": {
                        "clerk_id": test_user_for_webhook["clerk_id"],
                        "package_id": "nonexistent_pack",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        result = stripe_service.handle_webhook(payload=b"test_payload", signature="test_signature")

        assert result["received"] is True
        assert result.get("error") is not None
        assert "Invalid package_id" in result["error"]

        # Verify no tokens were added
        with Session(engine) as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == test_user_for_webhook["clerk_id"])
            ).first()
            assert user.token_balance == 0


class TestStripeServiceIdempotency:
    """Test suite for webhook idempotency with clerk_id."""

    @pytest.fixture
    def test_user_for_idempotency(self):
        """Create a test user for idempotency tests."""
        test_username = f"idempotency_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"
        clerk_id = f"user_idem_{int(datetime.now().timestamp())}"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.clerk_user_id = clerk_id
            user.token_balance = 0
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        yield {
            "username": test_username,
            "user_id": user_id,
            "clerk_id": clerk_id,
        }

        try:
            delete_user(test_username)
        except Exception:
            pass

    @patch("stripe.Webhook.construct_event")
    def test_webhook_idempotency_prevents_duplicate_tokens(
        self, mock_construct_event, test_user_for_idempotency
    ):
        """Test that processing the same webhook twice doesn't add tokens twice."""
        from app.billing.stripe_service import TOKEN_PACKAGES, StripeService

        payment_intent_id = "pi_idempotency_clerk_test_123"

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_test_idem",
                    "payment_intent": payment_intent_id,
                    "metadata": {
                        "clerk_id": test_user_for_idempotency["clerk_id"],
                        "package_id": "basic",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        from app.billing.token_service import TokenService
        stripe_service._token_service = TokenService()

        result1 = stripe_service.handle_webhook(payload=b"test_payload", signature="test_signature")
        assert result1["received"] is True
        assert result1.get("processed") is True

        result2 = stripe_service.handle_webhook(payload=b"test_payload", signature="test_signature")
        assert result2["received"] is True

        with Session(engine) as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == test_user_for_idempotency["clerk_id"])
            ).first()
            assert user.token_balance == TOKEN_PACKAGES["basic"]["tokens"]


class TestClerkBillingUserDependency:
    """Test suite for the get_current_clerk_user dependency gating."""

    @pytest.fixture
    def user_without_clerk(self):
        """Create a test user WITHOUT clerk_user_id."""
        test_username = f"noclerk_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user_id = user.clerk_user_id

        yield {"username": test_username, "user_id": user_id}

        try:
            delete_user(test_username)
        except Exception:
            pass

    @pytest.fixture
    def user_with_clerk(self):
        """Create a test user WITH clerk_user_id."""
        test_username = f"withclerk_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"
        clerk_id = f"user_dep_{int(datetime.now().timestamp())}"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.clerk_user_id = clerk_id
            user.email = f"{test_username}@example.com"
            user.display_name = "Test Clerk User"
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        yield {
            "username": test_username,
            "user_id": user_id,
            "clerk_id": clerk_id,
        }

        try:
            delete_user(test_username)
        except Exception:
            pass

    def test_get_current_clerk_user_returns_billing_user(self, user_with_clerk):
        """Test that get_current_clerk_user returns ClerkBillingUser for Clerk-linked users."""
        from app.auth.dependencies import CurrentUser, get_current_clerk_user

        current_user = CurrentUser(clerk_user_id=user_with_clerk["clerk_id"], username=user_with_clerk["username"], role="user")
        billing_user = get_current_clerk_user(current_user)

        assert isinstance(billing_user, ClerkBillingUser)
        assert billing_user.clerk_id == user_with_clerk["clerk_id"]
        assert billing_user.email == f"{user_with_clerk['username']}@example.com"
        assert billing_user.display_name == "Test Clerk User"

    def test_get_current_clerk_user_raises_403_without_clerk(self, user_without_clerk):
        """Test that get_current_clerk_user raises 403 for users without Clerk ID."""
        from fastapi import HTTPException

        from app.auth.dependencies import CurrentUser, get_current_clerk_user

        current_user = CurrentUser(clerk_user_id="clerk_missing", username=user_without_clerk["username"], role="user")

        with pytest.raises(HTTPException) as exc_info:
            get_current_clerk_user(current_user)

        assert exc_info.value.status_code == 403
        assert "Clerk account required" in exc_info.value.detail


class TestWebhookRouteErrorHandling:
    """Test suite for webhook route returning 5xx on token credit failure."""

    @pytest.fixture
    def test_user_for_webhook_route(self):
        """Create a test user for webhook route tests."""
        test_username = f"wh_route_{int(datetime.now().timestamp())}"
        clerk_id = f"user_wh_route_{int(datetime.now().timestamp())}"

        create_user(test_username, "testpassword123")

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.clerk_user_id = clerk_id
            user.token_balance = 0
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        yield {"username": test_username, "user_id": user_id, "clerk_id": clerk_id}

        try:
            delete_user(test_username)
        except Exception:
            pass

    @patch("stripe.Webhook.construct_event")
    def test_webhook_returns_502_on_token_credit_failure(
        self, mock_construct_event, test_user_for_webhook_route
    ):
        """Test that webhook returns 502 when add_tokens returns False (user not found, etc.)."""
        from app.billing.stripe_service import StripeService

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_fail_test",
                    "payment_intent": "pi_fail_test_123",
                    "metadata": {
                        "clerk_id": test_user_for_webhook_route["clerk_id"],
                        "package_id": "basic",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()

        # Mock add_tokens to return False (simulating failure)
        with patch.object(stripe_service._token_service, "add_tokens", return_value=False):
            result = stripe_service.handle_webhook(payload=b"test", signature="sig")

        assert result.get("error") is not None
        assert "Failed to add tokens" in result["error"]

    @patch("stripe.Webhook.construct_event")
    def test_webhook_returns_5xx_on_db_error(self, mock_construct_event, test_user_for_webhook_route):
        """Test that unhandled DB errors from add_tokens propagate as exceptions."""
        from app.billing.stripe_service import StripeService

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_db_err",
                    "payment_intent": "pi_db_err_123",
                    "metadata": {
                        "clerk_id": test_user_for_webhook_route["clerk_id"],
                        "package_id": "basic",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()

        # Mock add_tokens to raise a DB error
        with patch.object(
            stripe_service._token_service, "add_tokens", side_effect=RuntimeError("DB connection lost")
        ):
            with pytest.raises(RuntimeError, match="DB connection lost"):
                stripe_service.handle_webhook(payload=b"test", signature="sig")

    @patch("stripe.Webhook.construct_event")
    def test_webhook_returns_200_on_success(self, mock_construct_event, test_user_for_webhook_route):
        """Test that webhook returns success result when token credit succeeds."""
        from app.billing.stripe_service import StripeService

        mock_event = {
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_success",
                    "payment_intent": "pi_success_123",
                    "metadata": {
                        "clerk_id": test_user_for_webhook_route["clerk_id"],
                        "package_id": "basic",
                    },
                }
            },
        }
        mock_construct_event.return_value = mock_event

        stripe_service = StripeService()
        from app.billing.token_service import TokenService
        stripe_service._token_service = TokenService()
        result = stripe_service.handle_webhook(payload=b"test", signature="sig")

        assert result["received"] is True
        assert result.get("processed") is True
        assert result.get("tokens_added") == 500
        assert result.get("error") is None


class TestWebhookRouteHTTPStatus:
    """Test the webhook HTTP route returns correct status codes."""

    @pytest.fixture
    def client(self):
        from app.main import app

        return TestClient(app)

    @patch("app.billing.stripe_routes._stripe_service.handle_webhook")
    def test_route_returns_502_when_result_has_error(self, mock_handle, client):
        """Test that the route returns HTTP 502 when handle_webhook returns error."""
        mock_handle.return_value = {
            "received": True,
            "event_type": "checkout.session.completed",
            "error": "Failed to add tokens for clerk_id=test",
        }

        response = client.post(
            "/api/stripe/webhook",
            content=b"test_payload",
            headers={"stripe-signature": "test_sig"},
        )

        assert response.status_code == 502

    @patch("app.billing.stripe_routes._stripe_service.handle_webhook")
    def test_route_returns_500_on_unhandled_exception(self, mock_handle, client):
        """Test that unhandled exceptions from handle_webhook return HTTP 500."""
        mock_handle.side_effect = RuntimeError("Unexpected error")

        response = client.post(
            "/api/stripe/webhook",
            content=b"test_payload",
            headers={"stripe-signature": "test_sig"},
        )

        assert response.status_code == 500

    @patch("app.billing.stripe_routes._stripe_service.handle_webhook")
    def test_route_returns_200_on_success(self, mock_handle, client):
        """Test that successful webhook returns HTTP 200."""
        mock_handle.return_value = {
            "received": True,
            "event_type": "checkout.session.completed",
            "processed": True,
            "tokens_added": 500,
        }

        response = client.post(
            "/api/stripe/webhook",
            content=b"test_payload",
            headers={"stripe-signature": "test_sig"},
        )

        assert response.status_code == 200
        assert response.json()["received"] is True

    @patch("app.billing.stripe_routes._stripe_service.handle_webhook")
    def test_route_returns_400_on_invalid_signature(self, mock_handle, client):
        """Test that ValueError (invalid signature) returns HTTP 400."""
        mock_handle.side_effect = ValueError("Invalid signature")

        response = client.post(
            "/api/stripe/webhook",
            content=b"test_payload",
            headers={"stripe-signature": "bad_sig"},
        )

        assert response.status_code == 400


class TestReconcileEndpoint:
    """Test suite for the admin reconciliation endpoint."""

    @pytest.fixture
    def admin_user(self):
        """Create an admin user for reconciliation tests."""
        test_username = f"admin_recon_{int(datetime.now().timestamp())}"

        create_user(test_username, "testpassword123")

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.role = "admin"
            session.add(user)
            session.commit()
            clerk_id = user.clerk_user_id

        yield {"username": test_username, "clerk_id": clerk_id}

        try:
            delete_user(test_username)
        except Exception:
            pass

    @pytest.fixture
    def admin_client(self, admin_user):
        """Authenticated admin TestClient."""
        from app.auth.service import create_access_token
        from app.core.config import settings
        from app.main import app

        client = TestClient(app)
        token = create_access_token(clerk_user_id=admin_user["clerk_id"], username=admin_user["username"])
        client.cookies.set(settings.AUTH_COOKIE_NAME, token)
        return client

    @patch("stripe.checkout.Session.list")
    def test_reconcile_finds_unmatched_payments(self, mock_list, admin_client, admin_user):
        """Test that reconcile endpoint detects payments without local transactions."""
        mock_list.return_value = MagicMock(
            data=[
                {
                    "id": "cs_matched",
                    "payment_intent": "pi_already_recorded",
                    "amount_total": 500,
                    "customer_details": {"email": "alice@example.com"},
                    "metadata": {"clerk_id": "user_1", "package_id": "basic"},
                },
                {
                    "id": "cs_missing",
                    "payment_intent": "pi_never_recorded",
                    "amount_total": 1000,
                    "customer_details": {"email": "bob@example.com"},
                    "metadata": {"clerk_id": "user_2", "package_id": "standard"},
                },
            ]
        )

        # Insert a matching transaction for pi_already_recorded
        from app.core.db_models import TokenTransaction

        with Session(engine) as session:
            txn = TokenTransaction(
                clerk_user_id=admin_user["clerk_id"],
                amount=500,
                transaction_type="subscription",
                stripe_payment_id="pi_already_recorded",
            )
            session.add(txn)
            session.commit()

        try:
            response = admin_client.get("/api/stripe/reconcile")
            assert response.status_code == 200
            data = response.json()
            assert data["total_checked"] == 2
            assert len(data["unmatched"]) == 1
            assert data["unmatched"][0]["payment_intent"] == "pi_never_recorded"
            assert data["unmatched"][0]["customer_email_masked"] == "b***@example.com"
        finally:
            # Cleanup
            with Session(engine) as session:
                txn = session.exec(
                    select(TokenTransaction).where(TokenTransaction.stripe_payment_id == "pi_already_recorded")
                ).first()
                if txn:
                    session.delete(txn)
                    session.commit()

    def test_reconcile_requires_admin(self):
        """Test that non-admin users get 403."""
        from app.auth.service import create_access_token
        from app.core.config import settings
        from app.main import app

        test_username = f"nonadmin_{int(datetime.now().timestamp())}"
        create_user(test_username, "testpassword123")

        try:
            client = TestClient(app)
            token = create_access_token(clerk_user_id=f"clerk_{test_username}", username=test_username)
            client.cookies.set(settings.AUTH_COOKIE_NAME, token)

            response = client.get("/api/stripe/reconcile")
            assert response.status_code == 403
        finally:
            try:
                delete_user(test_username)
            except Exception:
                pass


class TestStripeServiceAdminOnlyPackages:
    """Checkout re-checks the admin_only flag so a direct API call cannot buy hidden packages."""

    @pytest.fixture
    def test_user_with_clerk(self):
        """Create a test user with clerk_user_id for checkout tests."""
        test_username = f"checkout_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"
        clerk_id = f"user_checkout_{int(datetime.now().timestamp())}"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.clerk_user_id = clerk_id
            user.email = f"{test_username}@example.com"
            user.display_name = "Checkout Tester"
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        yield {
            "username": test_username,
            "user_id": user_id,
            "clerk_id": clerk_id,
        }

        try:
            delete_user(test_username)
        except Exception:
            pass


    def test_regular_user_cannot_check_out_an_admin_only_package(self, test_user_with_clerk):
        from app.billing.stripe_service import StripeService

        billing_user = _make_billing_user(clerk_id=test_user_with_clerk["clerk_id"])

        with pytest.raises(PermissionError, match="admin-only|not available"):
            StripeService().create_checkout_session(
                billing_user=billing_user,
                package_id="test",
                success_url="http://localhost:5173/tokens?success=true",
                cancel_url="http://localhost:5173/tokens?canceled=true",
            )

    @patch("stripe.checkout.Session.create")
    def test_admin_can_check_out_an_admin_only_package(
        self, mock_stripe_create, test_user_with_clerk, monkeypatch
    ):
        from app.billing.stripe_service import StripeService
        from app.core.config import settings

        monkeypatch.setattr(settings, "ADMIN_CLERK_USER_IDS", test_user_with_clerk["clerk_id"])
        mock_stripe_create.return_value = MagicMock(url="https://checkout.stripe.com/test_session_admin")

        result = StripeService().create_checkout_session(
            billing_user=_make_billing_user(clerk_id=test_user_with_clerk["clerk_id"]),
            package_id="test",
            success_url="http://localhost:5173/tokens?success=true",
            cancel_url="http://localhost:5173/tokens?canceled=true",
        )

        assert result == "https://checkout.stripe.com/test_session_admin"
        mock_stripe_create.assert_called_once()
