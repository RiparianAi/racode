#!/usr/bin/env bash
# Publish a signed RA Code build to the Stage releases bucket, or check the
# nightly a Stage stable promotion starts from (Riparian V2 ADR-0115).
#
# Usage:
#   scripts/riparian/publish-stage-r2.sh --publish --channel <nightly|stable>
#     --version <version> --dir <release dir> [--commit <sha>] [--keep <n>]
#     [--pointer-out <file>] [--release-key <p256.pub>]
#     [--update-keys <ed25519 set.pub>]
#   scripts/riparian/publish-stage-r2.sh --verify-source
#     --nightly-version <X.Y.Z-nightly.YYYYMMDD.N> --stable-version <X.Y.Z>
#     [--expect-sha256sums <sha256>] [--pinned] [--release-key <p256.pub>]
#
# Needs STAGE_RELEASES_R2_BUCKET (only riparian-stage-releases is allowed),
# STAGE_RELEASES_R2_ENDPOINT (https://), AWS_ACCESS_KEY_ID and
# AWS_SECRET_ACCESS_KEY, jq, openssl, node, and the AWS CLI (AWS_BIN, default
# aws). The keys default to the committed apps/server/keys/stage.pub and
# apps/desktop/keys/stage.pub.
#
# --publish checks the release folder before uploading anything: only plainly
# named regular files listed 1-to-1 in SHA256SUMS, every hash matching,
# SHA256SUMS.sig verifying against the release key, all four latest*.yml
# naming the version with a .sig that verifies for RA Code cloud, and the
# full release layout (scripts/riparian/assemble-release.mjs verify). It then
# reads t3code/<channel>/CURRENT.json:
#   - absent: publish;
#   - a newer version: a nightly skips, so a late run never replaces a newer
#     build; a stable promotion fails;
#   - the same version with the same SHA256SUMS: nothing to do;
#   - the same version with a different SHA256SUMS: fail, since published
#     snapshots never change;
#   - unreadable for any reason but a missing key: fail.
# It uploads the snapshot to t3code/<channel>/builds/<version>/ (removing what
# an interrupted run left there first), assets before SHA256SUMS and
# SHA256SUMS.sig last, checks every object arrived, replaces CURRENT.json in
# one PUT, and removes all but the newest --keep snapshots (default 5).
# --pointer-out gets a copy of the CURRENT.json this run published, or of the
# identical one already there; a run that publishes nothing writes none.
#
# --verify-source checks, before a promotion builds or signs anything, that
# t3code/nightly/builds/<nightly>/ still holds a SHA256SUMS whose .sig
# verifies (and whose digest is --expect-sha256sums, when given), that the
# nightly is still the one t3code/nightly/CURRENT.json names unless --pinned,
# and that <stable> is higher than t3code/stable/CURRENT.json's version.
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
  sed -n '4,13p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

mode="" channel="" version="" dir="" keep=5 commit="${GITHUB_SHA:-}" pointer_out=""
nightly_version="" stable_version="" expect_sums="" pinned=0
release_key="${ROOT}/apps/server/keys/stage.pub"
update_keys="${ROOT}/apps/desktop/keys/stage.pub"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --publish | --verify-source)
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
    --nightly-version) [[ $# -ge 2 ]] || usage; nightly_version="$2"; shift 2 ;;
    --stable-version) [[ $# -ge 2 ]] || usage; stable_version="$2"; shift 2 ;;
    --expect-sha256sums) [[ $# -ge 2 ]] || usage; expect_sums="$2"; shift 2 ;;
    --pinned) pinned=1; shift ;;
    --release-key) [[ $# -ge 2 ]] || usage; release_key="$2"; shift 2 ;;
    --update-keys) [[ $# -ge 2 ]] || usage; update_keys="$2"; shift 2 ;;
    *) usage ;;
  esac
done

num='(0|[1-9][0-9]{0,8})'
NIGHTLY_RE="^${num}\.${num}\.${num}-nightly\.(2[0-9]{3}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01]))\.([1-9][0-9]{0,9})\$"
STABLE_RE="^${num}\.${num}\.${num}\$"

case "${mode}" in
  publish)
    [[ -n "${channel}" && -n "${version}" && -n "${dir}" ]] || usage
    case "${channel}" in
      nightly) [[ "${version}" =~ ${NIGHTLY_RE} ]] || die "'${version}' isn't a nightly version (X.Y.Z-nightly.YYYYMMDD.N)" ;;
      stable) [[ "${version}" =~ ${STABLE_RE} ]] || die "'${version}' isn't a stable version (X.Y.Z)" ;;
      *) die "--channel must be nightly or stable, not '${channel}'" ;;
    esac
    [[ "${keep}" =~ ^[1-9][0-9]?$ ]] || die "--keep must be between 1 and 99, not '${keep}'"
    [[ -z "${commit}" || "${commit}" =~ ^[0-9a-f]{40}$ ]] || die "--commit must be a full commit SHA"
    ;;
  verify-source)
    [[ "${nightly_version}" =~ ${NIGHTLY_RE} ]] || die "'${nightly_version}' isn't a nightly version (X.Y.Z-nightly.YYYYMMDD.N)"
    [[ "${stable_version}" =~ ${STABLE_RE} ]] || die "'${stable_version}' isn't a stable version (X.Y.Z)"
    [[ -z "${expect_sums}" || "${expect_sums}" =~ ^[0-9a-f]{64}$ ]] || die "--expect-sha256sums must be a SHA-256 hex digest"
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

# version_key prints a fixed-width key that sorts nightly or stable versions.
version_key() {
  if [[ "$1" =~ ${NIGHTLY_RE} ]]; then
    printf '%09d.%09d.%09d.%08d.%010d\n' "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))" \
      "$((10#${BASH_REMATCH[3]}))" "$((10#${BASH_REMATCH[4]}))" "$((10#${BASH_REMATCH[7]}))"
  elif [[ "$1" =~ ${STABLE_RE} ]]; then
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
  [[ "$1" =~ ^t3code/(nightly|stable)/builds/[0-9A-Za-z.-]+/$ ]] || die "refusing to remove '${1}'"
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
  if [[ "${ch}" == nightly ]]; then
    [[ "${v}" =~ ${NIGHTLY_RE} ]] || die "${APP}/${ch}/CURRENT.json names an invalid version"
  else
    [[ "${v}" =~ ${STABLE_RE} ]] || die "${APP}/${ch}/CURRENT.json names an invalid version"
  fi
  [[ "$(jq -r .prefix "${file}")" == "${APP}/${ch}/builds/${v}/" ]] || die "${APP}/${ch}/CURRENT.json's prefix doesn't match its version"
  printf '%s\n' "${v}"
}

# ------------------------------------------------------------ verify source --
if [[ "${mode}" == verify-source ]]; then
  src="${APP}/nightly/builds/${nightly_version}/"
  get "${src}SHA256SUMS" "${tmp}/SHA256SUMS" || die "${src} has no SHA256SUMS; the nightly was pruned or never published"
  get "${src}SHA256SUMS.sig" "${tmp}/SHA256SUMS.sig" || die "${src} has no SHA256SUMS.sig"
  verify_sums_sig "${tmp}/SHA256SUMS" "${tmp}/SHA256SUMS.sig"
  sums="$(sha256_of "${tmp}/SHA256SUMS")"
  if [[ -n "${expect_sums}" && "${sums}" != "${expect_sums}" ]]; then
    die "${src}SHA256SUMS isn't the one the nightly pointer recorded"
  fi
  if [[ "${pinned}" == 0 ]]; then
    live="$(read_pointer nightly "${tmp}/nightly.json")"
    [[ "${live}" == "${nightly_version}" ]] ||
      die "${APP}/nightly/CURRENT.json now names ${live:-nothing}, not ${nightly_version}; dispatch again, or pass nightly_version to promote ${nightly_version}"
  fi
  current_stable="$(read_pointer stable "${tmp}/stable.json")"
  if [[ -n "${current_stable}" && ! "$(version_key "${stable_version}")" > "$(version_key "${current_stable}")" ]]; then
    die "Stage stable is already ${current_stable}; ${stable_version} must be higher"
  fi
  echo "Verified ${src} (SHA256SUMS ${sums}) for Stage stable ${stable_version}."
  exit 0
fi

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
    if [[ "${channel}" == stable ]]; then
      die "Stage stable is already ${current_version}, newer than ${version}; promote a higher version"
    fi
    echo "::notice::RA Code nightly ${current_version} is newer than ${version}; leaving it in place."
    exit 0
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
    { [[ "${channel}" == nightly ]] && [[ ! "${v}" =~ ${NIGHTLY_RE} ]]; } ||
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
