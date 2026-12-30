#!/bin/bash
# Docker creates missing bind-mount directories as root on Linux. Hand
# ~/.skiplec and its credential directory back to the checkout owner so the
# host `npm run -s skiplec -- daemon start` can write its credential file.
set -euo pipefail

read -r owner_uid owner_gid < <(stat -c '%u %g' /host/checkout-file)
if [ "$owner_uid" -eq 0 ]; then
    exit 0
fi

needs_owner=false
for dir in /host/skiplec /host/skiplec/credential; do
    if [ -d "$dir" ] && [ "$(stat -c '%u' "$dir")" -eq 0 ]; then
        needs_owner=true
    fi
done
if [ "$needs_owner" != true ]; then
    exit 0
fi

chown "$owner_uid:$owner_gid" /host/skiplec /host/skiplec/credential
chmod 700 /host/skiplec/credential
