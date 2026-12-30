"""
Unified test credentials for all backend tests.

This file provides a single source of truth for test user credentials
used across unit tests, integration tests, and e2e tests.

Usage:
    from tests.test_credentials import TEST_USER, TEST_PASSWORD, get_test_token

Docker Testing:
    These credentials are used when running tests in Docker containers.
    conftest.py creates the test user.
"""

# =============================================================================
# Unified Test User Credentials
# =============================================================================

# Primary test user - used for all authenticated tests
TEST_USER = "testuser"
TEST_PASSWORD = "TestPassword123!"

# Guest test user - used for guest authentication tests
TEST_GUEST_USER = "guest_testuser"

# Integration test user - used for integration/e2e tests
TEST_INTEGRATION_USER = "integration_testuser"
TEST_INTEGRATION_PASSWORD = "IntegrationTest123!"

# =============================================================================
# Cookie Configuration
# =============================================================================

# Cookie name used by the backend for authentication
# This should match settings.AUTH_COOKIE_NAME
AUTH_COOKIE_NAME = "swllm_access_token"

# =============================================================================
# Helper Functions
# =============================================================================


def get_test_token(username: str = TEST_USER) -> str:
    """
    Generate a JWT token for the specified test user.

    Args:
        username: Username to generate token for (default: TEST_USER)

    Returns:
        JWT access token string

    Example:
        >>> from tests.test_credentials import get_test_token, AUTH_COOKIE_NAME
        >>> token = get_test_token()
        >>> client.cookies.set(AUTH_COOKIE_NAME, token)
    """
    from app.auth.service import create_access_token

    return create_access_token(clerk_user_id=f"clerk_{username}", username=username)


def get_authenticated_headers(username: str = TEST_USER) -> dict:
    """
    Get HTTP headers with Bearer token for authenticated requests.

    Args:
        username: Username to authenticate as

    Returns:
        Dict with Authorization header

    Example:
        >>> headers = get_authenticated_headers()
        >>> requests.get(url, headers=headers)
    """
    token = get_test_token(username)
    return {"Authorization": f"Bearer {token}"}
