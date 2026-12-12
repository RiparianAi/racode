#!/usr/bin/env bash
# Validate a single ECDSA P-256 (prime256v1) SPKI PEM release signing public
# key file without requiring Go, and optionally confirm it matches a Cosign
# private key stored in an environment variable (Riparian V2 ADR-0088).
#
# Usage:
#   scripts/riparian/check-release-key.sh <pub-file>
#   scripts/riparian/check-release-key.sh --check-match <key-env-var> <pub-file>
#   scripts/riparian/check-release-key.sh <pub-file> --check-match <key-env-var>
#
# Enforces the same contract as Riparian V2 internal/releasekeys.ParseSingleP256PEM, plus
# strict OpenSSL-compatible PEM boundaries:
#   - regular file containing no PRIVATE KEY marker anywhere;
#   - only blank lines and '#' comments outside a single
#     -----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY----- PEM block, with
#     exact unindented/untrailed boundary and base64 lines;
#   - valid ECDSA P-256 (prime256v1) public key accepted directly by OpenSSL
#     whose canonical SPKI DER is exactly 91 bytes with the uncompressed P-256
#     SPKI prefix, matching the PEM body byte-for-byte.
set -euo pipefail
export LC_ALL=C

usage() {
  echo "usage: $0 [--check-match <key-env-var>] <pub-file>" >&2
  exit 2
}

PUB_FILE=""
MATCH_VAR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-match)
      [[ $# -ge 2 ]] || usage
      MATCH_VAR="$2"
      shift 2
      ;;
    -h | --help)
      usage
      ;;
    -*)
      echo "error: unknown flag: $1" >&2
      usage
      ;;
    *)
      if [[ -n "${PUB_FILE}" ]]; then
        usage
      fi
      PUB_FILE="$1"
      shift
      ;;
  esac
done

[[ -n "${PUB_FILE}" ]] || usage

if [[ ! -f "${PUB_FILE}" ]]; then
  echo "error: release public key file '${PUB_FILE}' does not exist or is not a regular file" >&2
  exit 1
fi

if ! command -v openssl >/dev/null 2>&1; then
  echo "error: openssl is required to validate release public keys" >&2
  exit 1
fi

if grep -q 'PRIVATE KEY' "${PUB_FILE}"; then
  echo "error: '${PUB_FILE}' contains a PRIVATE KEY marker; only public keys may be stored" >&2
  exit 1
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/check-release-key.XXXXXX")"
trap 'rm -rf "${tmp}"' EXIT

B64_FILE="${tmp}/pub.b64"
RAW_DER="${tmp}/raw.der"
CANON_DER="${tmp}/canon.der"

in_block=0
found_block=0
line_no=0
: > "${B64_FILE}"

while IFS= read -r raw_line || [[ -n "${raw_line}" ]]; do
  line_no=$((line_no + 1))
  line="${raw_line%$'\r'}"
  # Trim leading and trailing whitespace only for blank/comment checks outside
  # the PEM block; PEM boundary and base64 lines must have no surrounding spaces.
  trimmed="${line#"${line%%[![:space:]]*}"}"
  trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"

  if (( in_block == 0 )); then
    if [[ -z "${trimmed}" || "${trimmed}" == \#* ]]; then
      continue
    fi
    if [[ "${line}" == "-----BEGIN PUBLIC KEY-----" ]]; then
      if (( found_block == 1 )); then
        echo "error: '${PUB_FILE}' line ${line_no} starts a second PEM block; expected a single key" >&2
        exit 1
      fi
      in_block=1
      found_block=1
      continue
    fi
    if [[ "${trimmed}" == "-----BEGIN PUBLIC KEY-----" ]]; then
      echo "error: '${PUB_FILE}' line ${line_no} has leading or trailing whitespace around -----BEGIN PUBLIC KEY-----" >&2
      exit 1
    fi
    echo "error: '${PUB_FILE}' line ${line_no} has unexpected content outside the PEM block" >&2
    exit 1
  fi

  if [[ "${line}" == "-----END PUBLIC KEY-----" ]]; then
    in_block=0
    continue
  fi
  if [[ "${trimmed}" == "-----END PUBLIC KEY-----" ]]; then
    echo "error: '${PUB_FILE}' line ${line_no} has leading or trailing whitespace around -----END PUBLIC KEY-----" >&2
    exit 1
  fi
  if [[ -z "${trimmed}" || "${trimmed}" == \#* || "${trimmed}" == "-----BEGIN "* ]]; then
    echo "error: '${PUB_FILE}' line ${line_no} is invalid inside the PEM block" >&2
    exit 1
  fi
  if [[ ! "${line}" =~ ^[A-Za-z0-9+/=]+$ ]]; then
    echo "error: '${PUB_FILE}' line ${line_no} contains invalid characters or whitespace inside the PEM block" >&2
    exit 1
  fi
  printf '%s' "${line}" >> "${B64_FILE}"
done < "${PUB_FILE}"

if (( in_block == 1 )); then
  echo "error: '${PUB_FILE}' has an unterminated PEM block" >&2
  exit 1
fi
if (( found_block == 0 )); then
  echo "error: '${PUB_FILE}' holds no public key (comment-only placeholder or empty file)" >&2
  exit 1
fi

if ! openssl base64 -d -A -in "${B64_FILE}" -out "${RAW_DER}" 2>/dev/null || [[ ! -s "${RAW_DER}" ]]; then
  echo "error: '${PUB_FILE}' PEM body is not valid base64" >&2
  exit 1
fi

# Validate the original file directly with OpenSSL (never a rewritten copy) so
# any PEM formatting OpenSSL rejects (such as indented boundaries) fails here.
if ! openssl pkey -pubin -in "${PUB_FILE}" -noout 2>/dev/null \
  || ! openssl pkey -pubin -in "${PUB_FILE}" -outform der -out "${CANON_DER}" 2>/dev/null; then
  echo "error: '${PUB_FILE}' is not a valid SPKI public key" >&2
  exit 1
fi

KEY_TEXT="$(openssl pkey -pubin -in "${PUB_FILE}" -text -noout 2>/dev/null || true)"
if ! grep -qE 'ASN1 OID: prime256v1|NIST CURVE: P-256' <<<"${KEY_TEXT}"; then
  echo "error: '${PUB_FILE}' is not an ECDSA P-256 (prime256v1) public key" >&2
  exit 1
fi

der_size="$(wc -c < "${CANON_DER}" | tr -d '[:space:]')"
if [[ "${der_size}" != "91" ]]; then
  echo "error: '${PUB_FILE}' canonical SPKI DER is ${der_size} bytes, want 91 (uncompressed P-256)" >&2
  exit 1
fi

# Exact 27-byte ASN.1 DER prefix for uncompressed NIST P-256 SPKI:
# SEQUENCE(89) { SEQUENCE(19) { id-ecPublicKey, prime256v1 }, BIT STRING(66,0) { 0x04 ... } }
EXPECTED_PREFIX="3059301306072a8648ce3d020106082a8648ce3d03010703420004"
actual_prefix="$(head -c 27 "${CANON_DER}" | od -An -tx1 | tr -d '[:space:]')"
if [[ "${actual_prefix}" != "${EXPECTED_PREFIX}" ]]; then
  echo "error: '${PUB_FILE}' SPKI DER prefix is ${actual_prefix}, want uncompressed P-256 (${EXPECTED_PREFIX})" >&2
  exit 1
fi

if ! cmp -s "${RAW_DER}" "${CANON_DER}"; then
  echo "error: '${PUB_FILE}' SPKI DER is non-canonical or uses a compressed EC point" >&2
  exit 1
fi

if [[ -n "${MATCH_VAR}" ]]; then
  if [[ ! "${MATCH_VAR}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    echo "error: invalid environment variable name '${MATCH_VAR}'" >&2
    exit 2
  fi
  if [[ -z "${!MATCH_VAR:-}" ]]; then
    echo "error: environment variable '${MATCH_VAR}' is unset or empty; cannot verify private/public key match" >&2
    exit 1
  fi
  COSIGN="${COSIGN_BIN:-cosign}"
  if ! command -v "${COSIGN}" >/dev/null 2>&1; then
    echo "error: cosign is required for --check-match" >&2
    exit 1
  fi
  DERIVED_PEM="${tmp}/derived.pem"
  DERIVED_DER="${tmp}/derived.der"
  if ! "${COSIGN}" public-key --key "env://${MATCH_VAR}" > "${DERIVED_PEM}" 2>"${tmp}/cosign.err"; then
    echo "error: cosign failed to derive public key from env://${MATCH_VAR}:" >&2
    cat "${tmp}/cosign.err" >&2
    exit 1
  fi
  if ! openssl pkey -pubin -in "${DERIVED_PEM}" -outform der -out "${DERIVED_DER}" 2>/dev/null; then
    echo "error: derived public key from env://${MATCH_VAR} is not valid SPKI PEM" >&2
    exit 1
  fi
  if ! cmp -s "${CANON_DER}" "${DERIVED_DER}"; then
    echo "error: private key in env://${MATCH_VAR} does not match public key '${PUB_FILE}'" >&2
    exit 1
  fi
fi

if command -v sha256sum >/dev/null 2>&1; then
  fp="$(sha256sum "${CANON_DER}" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  fp="$(shasum -a 256 "${CANON_DER}" | awk '{print $1}')"
else
  fp="unknown"
fi

if [[ -n "${MATCH_VAR}" ]]; then
  echo "Verified P-256 public key ${PUB_FILE} (SPKI SHA-256: ${fp}) matches env://${MATCH_VAR}"
else
  echo "Verified P-256 public key ${PUB_FILE} (SPKI SHA-256: ${fp})"
fi
