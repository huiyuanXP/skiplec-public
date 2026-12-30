#!/bin/bash
# Environment Variable Check Script
# Validates API keys and critical environment variables on startup

echo "============================================"
echo "🔍 Environment Variables Check"
echo "============================================"

# Function to check and display env var status
check_env_var() {
    local var_name=$1
    local var_value="${!var_name}"

    if [ -z "$var_value" ]; then
        echo "❌ $var_name: NOT SET"
        return 1
    else
        # Show only status for security - no key preview
        echo "✅ $var_name: CONFIGURED (${#var_value} chars)"
        return 0
    fi
}

echo "Manage model Endpoints and credentials in Settings → Models."
echo "Speech-to-text configuration"
if [ "${APP_MODE:-clerk}" = "local" ]; then
    echo "Self-hosted transcription is configured in Settings → Models → Transcription."
else
    check_env_var "MISTRAL_API_KEY"
fi

# Check Database
echo ""
echo "🗄️  Database Configuration:"
check_env_var "DATABASE_URL"

# Check object storage
echo ""
echo "☁️  S3 Object Storage Configuration:"
check_env_var "S3_ENDPOINT_URL"
check_env_var "AWS_ACCESS_KEY_ID"
check_env_var "S3_BUCKET_NAME"

# Check Redis
echo ""
echo "🔴 Redis Configuration:"
check_env_var "REDIS_URL"

echo ""
echo "============================================"
