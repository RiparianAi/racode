#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ALLOWED_BUCKET="riparian-stage-releases"
APP="t3code"
AWS_BIN="${AWS_BIN:-aws}"
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required
export AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
export AWS_DEFAULT_REGION=auto AWS_REGION=auto

die() {
  echo "::error::$*" >&2
  exit 1
}
usage() {
  echo "Usage: $0 --publish --channel stable --version X.Y.Z --dir DIR" >&2
  exit 2
}

mode="" channel="" version="" dir="" keep=5 commit="${GITHUB_SHA:-}" pointer_out=""
release_key="${ROOT}/apps/server/keys/stage.pub"
update_keys="${ROOT}/apps/desktop/keys/stage.pub"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --publish)
      [[ -z "${mode}" ]] || usage
      mode="${1#--}"
      shift
      ;;
    --channel) [[ $# -ge 2 ]] || usage; channel="$2"; shift 2 ;;
    --version) [[ $# -ge 2 ]] || usage; version="$2"; shift 2 ;;
    --dir) [[ $# -ge 2 ]] || usage; dir="$2"; shift 2 ;;
    --keep) [[ $# -ge 2 ]] || usage; keep="$2"; shift 2 ;;
    --commit) [[ $# -ge 2 ]] || usage; commit="$2"; shift 2 ;;
    --pointer-out) [[ $# -ge 2 ]] || usage; pointer_out="$2"; shift 2 ;;
    --release-key) [[ $# -ge 2 ]] || usage; release_key="$2"; shift 2 ;;
    --update-keys) [[ $# -ge 2 ]] || usage; update_keys="$2"; shift 2 ;;
    *) usage ;;
  esac
done

num='(0|[1-9][0-9]{0,8})'
STABLE_RE="^${num}\.${num}\.${num}\$"

case "${mode}" in
  publish)
    [[ -n "${channel}" && -n "${version}" && -n "${dir}" ]] || usage
    case "${channel}" in
      stable) [[ "${version}" =~ ${STABLE_RE} ]] || die "'${version}' isn't a stable version (X.Y.Z)" ;;
      *) die "--channel must be stable, not '${channel}'" ;;
    esac
    [[ "${keep}" =~ ^[1-9][0-9]?$ ]] || die "--keep must be between 1 and 99, not '${keep}'"
    [[ -z "${commit}" || "${commit}" =~ ^[0-9a-f]{40}$ ]] || die "--commit must be a full commit SHA"
    ;;
  *) usage ;;
esac

bucket="${STAGE_RELEASES_R2_BUCKET:-}"
endpoint="${STAGE_RELEASES_R2_ENDPOINT:-}"
[[ "${bucket}" == "${ALLOWED_BUCKET}" ]] || die "refusing bucket '${bucket}': RA Code Stage builds go only to ${ALLOWED_BUCKET}"
[[ "${endpoint}" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$ ]] || die "STAGE_RELEASES_R2_ENDPOINT must be an https:// endpoint with no path"
[[ -n "${AWS_ACCESS_KEY_ID:-}" && -n "${AWS_SECRET_ACCESS_KEY:-}" ]] || die "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set to the Stage releases R2 token"
command -v jq >/dev/null 2>&1 || die "jq is required"
command -v openssl >/dev/null 2>&1 || die "openssl is required"
command -v node >/dev/null 2>&1 || die "node is required"
bash "${ROOT}/scripts/riparian/check-release-key.sh" "${release_key}" >/dev/null || die "${release_key} isn't a valid P-256 release key"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum <"$1" | awk '{print $1}'; else shasum -a 256 <"$1" | awk '{print $1}'; fi
}

# verify_sums_sig <SHA256SUMS> <SHA256SUMS.sig>
verify_sums_sig() {
  tr -d '\r\n ' <"$2" | openssl base64 -d -A >"${tmp}/sig.bin" 2>/dev/null || true
  [[ -s "${tmp}/sig.bin" ]] || die "SHA256SUMS.sig isn't a base64 signature"
  openssl dgst -sha256 -verify "${release_key}" -signature "${tmp}/sig.bin" "$1" >/dev/null 2>&1 ||
    die "SHA256SUMS.sig doesn't verify against ${release_key}"
}

version_key() {
  if [[ "$1" =~ ${STABLE_RE} ]]; then
    printf '%09d.%09d.%09d\n' "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))" "$((10#${BASH_REMATCH[3]}))"
  else
    return 1
  fi
}

# ------------------------------------------------------------------ R2 calls --
r2() { "${AWS_BIN}" --region auto --endpoint-url "${endpoint}" "$@"; }

put() {
  local src="$1" key="$2"
  shift 2
  r2 s3 cp "${src}" "s3://${bucket}/${key}" --only-show-errors "$@" || die "couldn't upload ${key}"
}

# get <key> <file> fetches one object; it returns 1 for a missing key and
# fails for any other error.
get() {
  if r2 s3api get-object --bucket "${bucket}" --key "$1" "$2" >/dev/null 2>"${tmp}/get.err"; then
    return 0
  elif grep -qE 'NoSuchKey|\(404\)|Not Found' "${tmp}/get.err"; then
    return 1
  fi
  cat "${tmp}/get.err" >&2
  die "couldn't read ${1} from ${bucket}"
}

# list_keys <prefix> prints every object key under prefix, one per line.
list_keys() {
  local out
  out="$(r2 s3api list-objects-v2 --bucket "${bucket}" --prefix "$1" --query 'Contents[].Key' --output text)" ||
    die "couldn't list ${1} in ${bucket}"
  printf '%s\n' "${out}" | tr '\t' '\n' | grep -vx -e None -e '' || true
}

# list_prefixes <prefix> prints the "folders" directly under prefix.
list_prefixes() {
  local out
  out="$(r2 s3api list-objects-v2 --bucket "${bucket}" --prefix "$1" --delimiter / --query 'CommonPrefixes[].Prefix' --output text)" ||
    die "couldn't list ${1} in ${bucket}"
  printf '%s\n' "${out}" | tr '\t' '\n' | grep -vx -e None -e '' || true
}

remove_prefix() {
  [[ "$1" =~ ^t3code/stable/builds/[0-9A-Za-z.-]+/$ ]] || die "refusing to remove '${1}'"
  r2 s3 rm "s3://${bucket}/$1" --recursive --only-show-errors || die "couldn't remove ${1}"
}

# read_pointer <channel> <file> fetches and checks t3code/<channel>/CURRENT.json
# and prints its version, or nothing when there's none yet.
read_pointer() {
  local ch="$1" file="$2" v
  get "${APP}/${ch}/CURRENT.json" "${file}" || return 0
  jq -e --arg app "${APP}" '
    type == "object" and .schema == 1 and .app == $app
    and (.version | type == "string") and (.prefix | type == "string")
    and (.sha256sums_sha256 | type == "string" and test("^[0-9a-f]{64}$"))
  ' "${file}" >/dev/null 2>&1 || die "${APP}/${ch}/CURRENT.json isn't a CURRENT.json this script understands; fix it by hand"
  v="$(jq -r .version "${file}")"
    [[ "${v}" =~ ${STABLE_RE} ]] || die "${APP}/${ch}/CURRENT.json names an invalid version"
  [[ "$(jq -r .prefix "${file}")" == "${APP}/${ch}/builds/${v}/" ]] || die "${APP}/${ch}/CURRENT.json's prefix doesn't match its version"
  printf '%s\n' "${v}"
}


# ---------------------------------------------------------------- the build --
[[ -d "${dir}" && ! -L "${dir}" ]] || die "${dir} isn't a folder"

files=()
while IFS= read -r -d '' path; do
  name="${path##*/}"
  case "${name}" in
    .*) die "${dir} holds a dot file (${name}); a build may hold only its listed files" ;;
    install.*) die "${dir} holds ${name}; servers generate install scripts, so a build never carries one" ;;
  esac
  [[ "${name}" =~ ^[A-Za-z0-9_+][A-Za-z0-9._+-]*$ ]] || die "${dir} holds a file with an unsafe name: $(printf %q "${name}")"
  [[ -f "${path}" && ! -L "${path}" ]] || die "${dir}/${name} isn't a regular file (no symlinks or folders)"
  files+=("${name}")
done < <(find "${dir}" -mindepth 1 -maxdepth 1 -print0)

[[ -f "${dir}/SHA256SUMS" ]] || die "${dir} has no SHA256SUMS"
[[ -f "${dir}/SHA256SUMS.sig" ]] || die "${dir} has no SHA256SUMS.sig"
verify_sums_sig "${dir}/SHA256SUMS" "${dir}/SHA256SUMS.sig"

listed="$(awk '{ sub(/\r$/, ""); print substr($0, 67) }' "${dir}/SHA256SUMS" | sort)"
[[ -n "${listed}" ]] || die "SHA256SUMS lists no files"
[[ "$(printf '%s\n' "${listed}" | uniq -d)" == "" ]] || die "SHA256SUMS lists a file more than once"
assets=()
for name in "${files[@]}"; do
  case "${name}" in SHA256SUMS | SHA256SUMS.sig) continue ;; esac
  assets+=("${name}")
done
actual="$(printf '%s\n' "${assets[@]}" | sort)"
if [[ "${actual}" != "${listed}" ]]; then
  diff -u <(printf '%s\n' "${listed}") <(printf '%s\n' "${actual}") >&2 || true
  die "${dir}'s files don't match SHA256SUMS 1-to-1"
fi
if command -v sha256sum >/dev/null 2>&1; then
  (cd "${dir}" && sha256sum --quiet --strict -c SHA256SUMS) >/dev/null 2>&1 || die "${dir} doesn't match its SHA256SUMS"
else
  (cd "${dir}" && shasum -a 256 --quiet --strict -c SHA256SUMS) >/dev/null 2>&1 || die "${dir} doesn't match its SHA256SUMS"
fi

for want in latest.yml latest-mac.yml latest-linux.yml latest-linux-arm64.yml; do
  [[ -f "${dir}/${want}" && -f "${dir}/${want}.sig" ]] || die "an RA Code build must carry ${want} and ${want}.sig"
  grep -qxF "version: ${version}" "${dir}/${want}" || die "${want} doesn't name version ${version}"
done
node "${ROOT}/scripts/riparian/sign-update-manifests.mjs" verify --dir "${dir}" --edition cloud --keys "${update_keys}" >/dev/null ||
  die "the latest*.yml signatures don't verify against ${update_keys}"
node "${ROOT}/scripts/riparian/assemble-release.mjs" verify --dir "${dir}" --edition cloud --channel "${channel}" \
  --version "${version}" --stage complete >/dev/null || die "${dir} isn't a complete RA Code ${channel} release"

sums_sha="$(sha256_of "${dir}/SHA256SUMS")"
base="${APP}/${channel}"
snapshot="${base}/builds/${version}/"
pointer="${base}/CURRENT.json"

# ------------------------------------------------------------ the pointer --
current_version="$(read_pointer "${channel}" "${tmp}/CURRENT.json")"
if [[ -z "${current_version}" ]]; then
  echo "No ${pointer} yet; publishing the first RA Code ${channel} build."
else
  cur_key="$(version_key "${current_version}")"
  new_key="$(version_key "${version}")"
  if [[ "${cur_key}" > "${new_key}" ]]; then
      die "Stage stable is already ${current_version}, newer than ${version}; release a higher version"
  fi
  if [[ "${cur_key}" == "${new_key}" ]]; then
    if [[ "$(jq -r .sha256sums_sha256 "${tmp}/CURRENT.json")" == "${sums_sha}" ]]; then
      echo "::notice::RA Code ${channel} ${version} is already published with this SHA256SUMS; nothing to do."
      [[ -z "${pointer_out}" ]] || cp "${tmp}/CURRENT.json" "${pointer_out}"
      exit 0
    fi
    die "RA Code ${channel} ${version} is already published with a different SHA256SUMS; a published snapshot never changes"
  fi
fi

# --------------------------------------------------------------- upload --
leftover="$(list_keys "${snapshot}")"
if [[ -n "${leftover}" ]]; then
  echo "::warning::Removing ${snapshot}, which an interrupted run left unpublished."
  remove_prefix "${snapshot}"
fi

echo "==> Uploading RA Code ${channel} ${version} to ${bucket}/${snapshot}"
for name in "${assets[@]}"; do
  put "${dir}/${name}" "${snapshot}${name}"
done
put "${dir}/SHA256SUMS" "${snapshot}SHA256SUMS"
put "${dir}/SHA256SUMS.sig" "${snapshot}SHA256SUMS.sig"

uploaded="$(list_keys "${snapshot}" | sort)"
expected="$(for name in "${assets[@]}" SHA256SUMS SHA256SUMS.sig; do printf '%s%s\n' "${snapshot}" "${name}"; done | sort)"
[[ "${uploaded}" == "${expected}" ]] || die "${snapshot} doesn't hold exactly this build after uploading; CURRENT.json is unchanged"

jq -n --arg app "${APP}" --arg version "${version}" --arg prefix "${snapshot}" \
  --arg sums "${sums_sha}" --arg commit "${commit}" \
  --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{schema: 1, app: $app, version: $version, prefix: $prefix, sha256sums_sha256: $sums, commit: $commit, published_at: $at}' \
  >"${tmp}/CURRENT.json.new"
put "${tmp}/CURRENT.json.new" "${pointer}" --content-type application/json --cache-control no-store
[[ -z "${pointer_out}" ]] || cp "${tmp}/CURRENT.json.new" "${pointer_out}"
echo "==> ${pointer} now names ${version}"

# ---------------------------------------------------------------- retention --
keys_and_prefixes=()
while IFS= read -r p; do
  [[ -n "${p}" ]] || continue
  v="${p#"${base}/builds/"}"
  v="${v%/}"
  if ! k="$(version_key "${v}")" || [[ "${p}" != "${base}/builds/${v}/" ]] ||
    { [[ "${channel}" == stable ]] && [[ ! "${v}" =~ ${STABLE_RE} ]]; }; then
    echo "::warning::Leaving ${p} alone: it isn't a ${channel} snapshot."
    continue
  fi
  keys_and_prefixes+=("${k} ${p}")
done < <(list_prefixes "${base}/builds/")

kept=0
while IFS=' ' read -r _ p; do
  [[ -n "${p}" ]] || continue
  if [[ "${p}" == "${snapshot}" ]] || ((kept < keep)); then
    kept=$((kept + 1))
    continue
  fi
  echo "==> Removing old snapshot ${p}"
  remove_prefix "${p}"
done < <(printf '%s\n' "${keys_and_prefixes[@]+"${keys_and_prefixes[@]}"}" | sort -r)

echo "Published RA Code ${channel} ${version}."
