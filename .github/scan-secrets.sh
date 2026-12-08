#!/usr/bin/env bash
# Fails when a tracked file contains something shaped like a real credential.
# File names and line numbers are printed, never the matching text.
set -u

patterns=(
  # A database URL with a password that is not an obvious placeholder
  'mongodb(\+srv)?://[^:/@[:space:]"]+:[^@<$[:space:]"]{6,}@[A-Za-z0-9.-]+\.mongodb\.net'
  'rzp_(live|test)_[A-Za-z0-9]{10,}'
  're_[A-Za-z0-9]{8}_[A-Za-z0-9]{16,}'
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  'AKIA[0-9A-Z]{16}'
  'gh[pousr]_[A-Za-z0-9]{30,}'
  'xox[abprs]-[A-Za-z0-9-]{20,}'
)

found=0
for pattern in "${patterns[@]}"; do
  matches=$(git grep -nIE -e "$pattern" -- . ':!*package-lock.json' ':!.github/scan-secrets.sh' | cut -d: -f1,2)
  if [ -n "$matches" ]; then
    echo "Possible credential in:"
    echo "$matches"
    found=1
  fi
done

if git ls-files | grep -E '(^|/)\.env($|\.)' | grep -vE '\.env\.example$'; then
  echo "Environment files must not be committed."
  found=1
fi

[ "$found" -eq 0 ] && echo "No tracked credentials found."
exit "$found"
