#!/usr/bin/env bash
# Download and verify the pinned Cosign v2.6.6 release binary directly from
# GitHub Releases against its SHA-256 checksum (Riparian V2 ADR-0088).
#
# Replaces sigstore/cosign-installer, whose bootstrap invokes cosign
# verify-blob against public Sigstore TUF/Rekor infrastructure. This script
# contacts only github.com to fetch the release binary and performs zero
# Sigstore/TUF/Rekor calls.
#
# Usage: scripts/riparian/install-cosign.sh [install-dir]
#   Installs into ${1:-${RUNNER_TEMP:-/tmp}/cosign-bin}/cosign and appends the
#   directory to $GITHUB_PATH when running in GitHub Actions.
set -euo pipefail

COSIGN_VERSION="v2.6.6"
INSTALL_DIR="${1:-${RUNNER_TEMP:-/tmp}/cosign-bin}"

if [[ $# -gt 1 ]]; then
  echo "usage: $0 [install-dir]" >&2
  exit 2
fi

os="$(uname -s | tr '[:upper:]' '[:lower:]')"
arch="$(uname -m)"
case "${arch}" in
  x86_64 | amd64) arch="amd64" ;;
  arm64 | aarch64) arch="arm64" ;;
  *)
    echo "error: unsupported CPU architecture for cosign ${COSIGN_VERSION}: ${arch}" >&2
    exit 1
    ;;
esac

asset=""
expected_sha=""
case "${os}-${arch}" in
  linux-amd64)
    asset="cosign-linux-amd64"
    expected_sha="5fa3aa8eb78b8bdb29f129ee080a7581b411fa2240e270174f8b0ce18ef78905"
    ;;
  linux-arm64)
    asset="cosign-linux-arm64"
    expected_sha="542d347f063b024a68bdf6f84927f5093b9684c843021a04b0ecdf2fef9e39d7"
    ;;
  darwin-amd64)
    asset="cosign-darwin-amd64"
    expected_sha="0e7ec41153e375c4c3a6f56d79553463ac5ddf4ba62fc43a577875e096686208"
    ;;
  darwin-arm64)
    asset="cosign-darwin-arm64"
    expected_sha="0f2d189dcedbd5da8025072ab7ba27d76687164bf5f60ea3601050cc173363e4"
    ;;
  *)
    echo "error: unsupported platform for cosign ${COSIGN_VERSION}: ${os}-${arch}" >&2
    exit 1
    ;;
esac

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print tolower($1)}'
  else
    echo "error: neither sha256sum nor shasum is installed" >&2
    return 1
  fi
}

mkdir -p "${INSTALL_DIR}"
DEST="${INSTALL_DIR}/cosign"

if [[ -x "${DEST}" ]]; then
  existing_sha="$(sha256_file "${DEST}")"
  if [[ "${existing_sha}" == "${expected_sha}" ]]; then
    if [[ -n "${GITHUB_PATH:-}" ]]; then
      printf '%s\n' "${INSTALL_DIR}" >> "${GITHUB_PATH}"
    fi
    echo "cosign ${COSIGN_VERSION} already verified at ${DEST}"
    exit 0
  fi
fi

URL="https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/${asset}"
tmp="$(mktemp "${INSTALL_DIR}/.cosign.XXXXXX")"
trap 'rm -f "${tmp}"' EXIT

curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --output "${tmp}" "${URL}"

actual_sha="$(sha256_file "${tmp}")"
if [[ "${actual_sha}" != "${expected_sha}" ]]; then
  echo "error: SHA-256 mismatch for ${asset} (${COSIGN_VERSION}): got ${actual_sha}, want ${expected_sha}" >&2
  exit 1
fi

chmod 0755 "${tmp}"
mv -f "${tmp}" "${DEST}"
trap - EXIT

if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n' "${INSTALL_DIR}" >> "${GITHUB_PATH}"
fi

echo "Installed cosign ${COSIGN_VERSION} (${asset}) at ${DEST}"
