#!/bin/bash

# Test harness for Ollama API compatibility
# This script validates the API contract and test fixtures

echo "=== OLLAMA API COMPATIBILITY TEST HARNESS ==="
echo "Testing API contract validity..."

# Validate JSON schemas
echo "Validating JSON schemas..."
if ! command -v jq > /dev/null; then
    echo "Warning: jq not found. Skipping JSON validation."
else
    if jq empty tests/test_schema.json > /dev/null 2>&1; then
        echo "✓ test_schema.json is valid JSON"
    else
        echo "✗ test_schema.json is invalid JSON"
        exit 1
    fi
fi

# Validate test fixtures
echo "Validating test fixtures..."
if jq empty tests/candidate_fixture.json > /dev/null 2>&1; then
    echo "✓ candidate_fixture.json is valid JSON"
else
    echo "✗ candidate_fixture.json is invalid JSON"
    exit 1
fi

if jq empty tests/job_posting_fixture.json > /dev/null 2>&1; then
    echo "✓ job_posting_fixture.json is valid JSON"
else
    echo "✗ job_posting_fixture.json is invalid JSON"
    exit 1
fi

# Validate example request
echo "Validating example request..."
if jq empty tests/example_request.json > /dev/null 2>&1; then
    echo "✓ example_request.json is valid JSON"
else
    echo "✗ example_request.json is invalid JSON"
    exit 1
fi

echo "All fixtures are valid."