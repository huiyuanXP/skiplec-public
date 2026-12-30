#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ "$#" -eq 0 ]]; then
  shopt -s nullglob
  WORKFLOWS=(
    "$ROOT_DIR/.github/workflows/"*.yml
    "$ROOT_DIR/.github/workflows/"*.yaml
  )
  shopt -u nullglob
  if [[ "${#WORKFLOWS[@]}" -eq 0 ]]; then
    if [[ ! -f "$ROOT_DIR/scripts/ci-internal.sh" ]]; then
      echo "No GitHub workflows to lint"
      exit 0
    fi
    echo "no GitHub workflows found" >&2
    exit 1
  fi
  set -- "${WORKFLOWS[@]}"
fi

VERSION="1.7.12"
SHELLCHECK_VERSION="0.11.0"

case "$(uname -s)-$(uname -m)" in
  Darwin-x86_64)
    PLATFORM="darwin_amd64"
    CHECKSUM="5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644"
    SHELLCHECK_PLATFORM="darwin.x86_64"
    SHELLCHECK_CHECKSUM="c2c15e08df0e8fbc374c335b230a7ee958c313fa5714817a59aa59f1aa594f51"
    ;;
  Darwin-arm64)
    PLATFORM="darwin_arm64"
    CHECKSUM="aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f"
    SHELLCHECK_PLATFORM="darwin.aarch64"
    SHELLCHECK_CHECKSUM="339b930feb1ea764467013cc1f72d09cd6b869ebf1013296ba9055ab2ffbd26f"
    ;;
  Linux-x86_64)
    PLATFORM="linux_amd64"
    CHECKSUM="8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
    SHELLCHECK_PLATFORM="linux.x86_64"
    SHELLCHECK_CHECKSUM="b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6"
    ;;
  Linux-aarch64|Linux-arm64)
    PLATFORM="linux_arm64"
    CHECKSUM="325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6"
    SHELLCHECK_PLATFORM="linux.aarch64"
    SHELLCHECK_CHECKSUM="68a8133197a50beb8803f8d42f9908d1af1c5540d4bb05fdfca8c1fa47decefc"
    ;;
  *)
    echo "unsupported actionlint platform: $(uname -s)-$(uname -m)" >&2
    exit 1
    ;;
esac

CACHE_ROOT="${XDG_CACHE_HOME:-${HOME:-${TMPDIR:-/tmp}}/.cache}/skiplec/actionlint/$VERSION"
BINARY="$CACHE_ROOT/actionlint"
SHELLCHECK_ROOT="$CACHE_ROOT/shellcheck-$SHELLCHECK_VERSION"
SHELLCHECK_BIN="$SHELLCHECK_ROOT/shellcheck"

if [[ ! -x "$SHELLCHECK_BIN" ]]; then
  TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/skiplec-shellcheck.XXXXXX")"
  trap 'rm -rf "$TEMP_DIR"' EXIT
  SHELLCHECK_ARCHIVE="shellcheck-v${SHELLCHECK_VERSION}.${SHELLCHECK_PLATFORM}.tar.gz"
  curl --fail --silent --show-error --location \
    "https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/${SHELLCHECK_ARCHIVE}" \
    --output "$TEMP_DIR/$SHELLCHECK_ARCHIVE"
  ACTUAL_CHECKSUM="$(shasum -a 256 "$TEMP_DIR/$SHELLCHECK_ARCHIVE" | awk '{print $1}')"
  if [[ "$ACTUAL_CHECKSUM" != "$SHELLCHECK_CHECKSUM" ]]; then
    echo "shellcheck checksum mismatch" >&2
    exit 1
  fi
  tar -xzf "$TEMP_DIR/$SHELLCHECK_ARCHIVE" -C "$TEMP_DIR" \
    "shellcheck-v${SHELLCHECK_VERSION}/shellcheck"
  mkdir -p "$SHELLCHECK_ROOT"
  cp "$TEMP_DIR/shellcheck-v${SHELLCHECK_VERSION}/shellcheck" "$SHELLCHECK_BIN"
  chmod 0755 "$SHELLCHECK_BIN"
  rm -rf "$TEMP_DIR"
  trap - EXIT
fi
PATH="$SHELLCHECK_ROOT:$PATH"
export PATH

if [[ ! -x "$BINARY" ]]; then
  TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/skiplec-actionlint.XXXXXX")"
  trap 'rm -rf "$TEMP_DIR"' EXIT
  ARCHIVE="actionlint_${VERSION}_${PLATFORM}.tar.gz"
  curl --fail --silent --show-error --location \
    "https://github.com/rhysd/actionlint/releases/download/v${VERSION}/${ARCHIVE}" \
    --output "$TEMP_DIR/$ARCHIVE"
  ACTUAL_CHECKSUM="$(shasum -a 256 "$TEMP_DIR/$ARCHIVE" | awk '{print $1}')"
  if [[ "$ACTUAL_CHECKSUM" != "$CHECKSUM" ]]; then
    echo "actionlint checksum mismatch" >&2
    exit 1
  fi
  tar -xzf "$TEMP_DIR/$ARCHIVE" -C "$TEMP_DIR" actionlint
  mkdir -p "$CACHE_ROOT"
  cp "$TEMP_DIR/actionlint" "$BINARY"
  chmod 0755 "$BINARY"
fi

exec "$BINARY" "$@"
