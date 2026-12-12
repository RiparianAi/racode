#!/usr/bin/env bash
# Tests for scripts/riparian/publish-stage-r2.sh against a fake AWS CLI that
# keeps the bucket in a local folder, with throwaway Ed25519 and P-256 keys.
#
# Usage: bash scripts/riparian/publish-stage-r2.test.sh
set -euo pipefail
export LC_ALL=C

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/riparian/publish-stage-r2.sh"
FIXTURES="${ROOT}/scripts/riparian/test-fixtures.mjs"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

failures=0
pass() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1" >&2
  failures=$((failures + 1))
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi
}

# ------------------------------------------------------------- fake AWS CLI --
mkdir -p "${tmp}/bin"
cat >"${tmp}/bin/aws" <<'FAKE'
#!/usr/bin/env bash
# Fake AWS CLI: s3 cp/rm and s3api get-object/list-objects-v2 against
# $FAKE_S3_ROOT/<bucket>/<key>.
set -euo pipefail
root="${FAKE_S3_ROOT:?}"
args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --region | --endpoint-url) shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
set -- "${args[@]}"
printf '%s\n' "$*" >>"${FAKE_S3_LOG:-/dev/null}"
svc="$1" op="$2"
shift 2
opt() {
  local name="$1"
  shift
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == "${name}" ]]; then echo "$2"; return; fi
    shift
  done
}
case "${svc} ${op}" in
  "s3 cp")
    src="$1" dst="$2"
    n=$(($(cat "${root}/.puts" 2>/dev/null || echo 0) + 1))
    echo "${n}" >"${root}/.puts"
    if [[ -n "${FAKE_S3_FAIL_PUT_AT:-}" && "${n}" -ge "${FAKE_S3_FAIL_PUT_AT}" ]]; then
      echo "upload failed: ${src} to ${dst} An error occurred (InternalError) when calling the PutObject operation" >&2
      exit 1
    fi
    k="${dst#s3://}"
    mkdir -p "${root}/$(dirname "${k}")"
    cp "${src}" "${root}/${k}"
    ;;
  "s3 rm")
    k="${1#s3://}"
    rm -rf "${root:?}/${k%/}"
    ;;
  "s3api get-object")
    b="$(opt --bucket "$@")" k="$(opt --key "$@")"
    out="${*: -1}"
    if [[ -n "${FAKE_S3_FAIL_GET:-}" ]]; then
      echo "An error occurred (InternalError) when calling the GetObject operation (reached max retries: 2): We encountered an internal error." >&2
      exit 254
    fi
    if [[ ! -f "${root}/${b}/${k}" ]]; then
      echo "An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist." >&2
      exit 254
    fi
    cp "${root}/${b}/${k}" "${out}"
    echo '{}'
    ;;
  "s3api list-objects-v2")
    if [[ -n "${FAKE_S3_FAIL_LIST:-}" ]]; then
      echo "An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied" >&2
      exit 254
    fi
    b="$(opt --bucket "$@")" p="$(opt --prefix "$@")" d="$(opt --delimiter "$@")"
    dir="${root}/${b}/${p%/}"
    items=()
    if [[ -d "${dir}" ]]; then
      if [[ -n "${d}" ]]; then
        while IFS= read -r e; do items+=("${p}${e}/"); done < <(find "${dir}" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | sort)
      else
        while IFS= read -r f; do items+=("${f#"${root}/${b}/"}"); done < <(find "${dir}" -type f | sort)
      fi
    fi
    if [[ ${#items[@]} -eq 0 ]]; then echo None; else (IFS=$'\t'; echo "${items[*]}"); fi
    ;;
  *)
    echo "fake aws: unsupported $svc $op" >&2
    exit 2
    ;;
esac
FAKE
chmod +x "${tmp}/bin/aws"

export AWS_BIN="${tmp}/bin/aws"
export FAKE_S3_ROOT="${tmp}/s3"
export FAKE_S3_LOG="${tmp}/aws.log"
export STAGE_RELEASES_R2_BUCKET=riparian-stage-releases
export STAGE_RELEASES_R2_ENDPOINT=https://example.r2.cloudflarestorage.com
export AWS_ACCESS_KEY_ID=test-access AWS_SECRET_ACCESS_KEY=test-secret
unset GITHUB_SHA
B="${FAKE_S3_ROOT}/riparian-stage-releases"
mkdir -p "${FAKE_S3_ROOT}"

# ------------------------------------------------------------------- keys --
node "${FIXTURES}" keys --out "${tmp}/keys"
node "${FIXTURES}" keys --out "${tmp}/other-keys"
KEYS=(--release-key "${tmp}/keys/release.pub" --update-keys "${tmp}/keys/update.pub")

# release <dir> <version> <channel> [salt] writes a complete signed release.
release() {
  rm -rf "$1"
  node "${FIXTURES}" release --out "$1" --version "$2" --channel "$3" --keys "${tmp}/keys" --salt "${4:-}"
}

# resign_sums <dir> [key] rewrites SHA256SUMS over the folder and signs it.
resign_sums() {
  local d="$1" key="${2:-${tmp}/keys/release.pem}"
  (cd "${d}" && find . -maxdepth 1 -type f ! -name SHA256SUMS ! -name SHA256SUMS.sig -exec basename {} \; | sort |
    while IFS= read -r n; do printf '%s  %s\n' "$(sha256 <"${n}" | cut -c1-64)" "${n}"; done) >"${tmp}/SHA256SUMS.new"
  mv "${tmp}/SHA256SUMS.new" "${d}/SHA256SUMS"
  openssl dgst -sha256 -sign "${key}" "${d}/SHA256SUMS" | openssl base64 -A >"${d}/SHA256SUMS.sig"
}

run_script() {
  : >"${FAKE_S3_LOG}"
  bash "${SCRIPT}" "$@" >"${tmp}/out" 2>&1
}
publish() { run_script --publish "${KEYS[@]}" "$@"; }
verify_source() { run_script --verify-source --release-key "${tmp}/keys/release.pub" "$@"; }

expect_ok() {
  local desc="$1"
  shift
  if "$@"; then pass "${desc}"; else
    fail "${desc}"
    sed 's/^/    /' "${tmp}/out" >&2
  fi
}

expect_refused() {
  local desc="$1" want="$2"
  shift 2
  if "$@"; then
    fail "${desc}: succeeded"
  elif grep -qF -- "${want}" "${tmp}/out"; then
    pass "${desc}"
  else
    fail "${desc}: wrong error"
    sed 's/^/    /' "${tmp}/out" >&2
  fi
}

current() { jq -r ".$2" "${B}/t3code/$1/CURRENT.json"; }
snapshots() { find "${B}/t3code/$1/builds" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; 2>/dev/null | sort; }

N1=0.1.16-nightly.20261212.10
N2=0.1.16-nightly.20261212.11
N3=0.1.16-nightly.20261213.12
C="$(printf 'a%.0s' {1..40})"

# --------------------------------------------------------- nightly happy path --
release "${tmp}/n1" "${N1}" nightly
expect_ok "publishes the first nightly when there's no CURRENT.json" publish --channel nightly --version "${N1}" --dir "${tmp}/n1" --commit "${C}" --pointer-out "${tmp}/pointer.json"
if [[ "$(current nightly version)" == "${N1}" && "$(current nightly prefix)" == "t3code/nightly/builds/${N1}/" &&
  "$(current nightly schema)" == 1 && "$(current nightly app)" == t3code &&
  "$(current nightly sha256sums_sha256)" == "$(sha256 <"${tmp}/n1/SHA256SUMS" | cut -c1-64)" &&
  "$(current nightly commit)" == "${C}" && "$(current nightly published_at)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ &&
  "$(jq -r 'keys | join(",")' "${B}/t3code/nightly/CURRENT.json")" == app,commit,prefix,published_at,schema,sha256sums_sha256,version ]]; then
  pass "CURRENT.json has exactly the seven schema-1 fields"
else
  fail "CURRENT.json fields: $(cat "${B}/t3code/nightly/CURRENT.json")"
fi
if cmp -s "${tmp}/pointer.json" "${B}/t3code/nightly/CURRENT.json"; then pass "--pointer-out gets the published CURRENT.json"; else fail "--pointer-out"; fi
if diff -r "${tmp}/n1" "${B}/t3code/nightly/builds/${N1}" >/dev/null; then pass "the snapshot holds exactly the release"; else fail "snapshot differs"; fi
puts="$(grep '^s3 cp ' "${FAKE_S3_LOG}" | awk '{print $4}' | sed 's|.*/||')"
if [[ "$(printf '%s\n' "${puts}" | tail -3 | tr '\n' ' ')" == "SHA256SUMS SHA256SUMS.sig CURRENT.json " ]]; then
  pass "uploads assets, then SHA256SUMS, then SHA256SUMS.sig, then CURRENT.json"
else
  fail "upload order: ${puts}"
fi
if grep -q 'CURRENT.json --only-show-errors --content-type application/json --cache-control no-store' "${FAKE_S3_LOG}"; then
  pass "CURRENT.json is uploaded uncached"
else
  fail "CURRENT.json upload options"
fi
if [[ -z "$(find "${B}" -path '*stable*')" ]]; then pass "a nightly writes nothing under stable"; else fail "wrote under stable"; fi

# ------------------------------------------------------------------- ordering --
release "${tmp}/n2" "${N2}" nightly
expect_ok "publishes a newer nightly" publish --channel nightly --version "${N2}" --dir "${tmp}/n2"
before="$(cat "${B}/t3code/nightly/CURRENT.json")"
rm -f "${tmp}/late.json"
expect_ok "a delayed older nightly exits cleanly" publish --channel nightly --version "${N1}" --dir "${tmp}/n1" --pointer-out "${tmp}/late.json"
if [[ "$(cat "${B}/t3code/nightly/CURRENT.json")" == "${before}" && ! -e "${tmp}/late.json" ]] && ! grep -q '^s3 cp ' "${FAKE_S3_LOG}"; then
  pass "a delayed older nightly uploads nothing and writes no pointer"
else
  fail "a delayed older nightly changed something"
fi
expect_ok "rerunning the published version with the same SHA256SUMS is a no-op" publish --channel nightly --version "${N2}" --dir "${tmp}/n2" --pointer-out "${tmp}/again.json"
if grep -q 'nothing to do' "${tmp}/out" && ! grep -q '^s3 cp ' "${FAKE_S3_LOG}" && cmp -s "${tmp}/again.json" "${B}/t3code/nightly/CURRENT.json"; then
  pass "an identical rerun uploads nothing and still hands back the pointer"
else
  fail "an identical rerun"
fi
release "${tmp}/n2x" "${N2}" nightly different
expect_refused "rerunning the published version with a different SHA256SUMS fails" "a published snapshot never changes" publish --channel nightly --version "${N2}" --dir "${tmp}/n2x"

# ------------------------------------------------- interrupted partial upload --
release "${tmp}/n3" "${N3}" nightly
rm -f "${FAKE_S3_ROOT}/.puts"
export FAKE_S3_FAIL_PUT_AT=3
expect_refused "an upload that fails part-way fails" "couldn't upload" publish --channel nightly --version "${N3}" --dir "${tmp}/n3"
unset FAKE_S3_FAIL_PUT_AT
if [[ "$(current nightly version)" == "${N2}" && -d "${B}/t3code/nightly/builds/${N3}" ]]; then
  pass "an interrupted upload leaves CURRENT.json on the previous build"
else
  fail "an interrupted upload moved CURRENT.json"
fi
printf 'stray\n' >"${B}/t3code/nightly/builds/${N3}/stray-from-old-run"
expect_ok "the rerun after an interruption publishes" publish --channel nightly --version "${N3}" --dir "${tmp}/n3"
if [[ "$(current nightly version)" == "${N3}" && ! -e "${B}/t3code/nightly/builds/${N3}/stray-from-old-run" ]] && grep -q 'interrupted run' "${tmp}/out"; then
  pass "the rerun removes the unpointed partial snapshot first"
else
  fail "the rerun didn't clean the partial snapshot"
fi

# ----------------------------------------------------------------- retention --
mkdir -p "${B}/t3code/nightly/builds/not-a-version" "${B}/cli/nightly/builds/0.0.1-nightly.20260101.1"
printf 'keep\n' >"${B}/t3code/nightly/builds/not-a-version/x"
printf 'keep\n' >"${B}/cli/nightly/builds/0.0.1-nightly.20260101.1/x"
for n in 13 14 15; do
  release "${tmp}/nn" "0.1.16-nightly.20261214.${n}" nightly
  publish --channel nightly --version "0.1.16-nightly.20261214.${n}" --dir "${tmp}/nn" || { fail "publishing ${n}"; sed 's/^/    /' "${tmp}/out" >&2; }
done
want="$(printf '%s\n' "${N2}" "${N3}" 0.1.16-nightly.20261214.13 0.1.16-nightly.20261214.14 0.1.16-nightly.20261214.15 not-a-version | sort)"
if [[ "$(snapshots nightly)" == "${want}" ]]; then pass "keeps the newest 5 nightly snapshots"; else fail "kept: $(snapshots nightly | tr '\n' ' ')"; fi
if [[ -f "${B}/t3code/nightly/builds/not-a-version/x" && -f "${B}/cli/nightly/builds/0.0.1-nightly.20260101.1/x" ]]; then
  pass "retention never touches other apps or prefixes that aren't snapshots"
else
  fail "retention removed something outside t3code's snapshots"
fi

# ----------------------------------------------------------- verify source --
S1=0.1.16
expect_ok "verify-source accepts the live nightly" verify_source --nightly-version 0.1.16-nightly.20261214.15 --stable-version "${S1}" \
  --expect-sha256sums "$(current nightly sha256sums_sha256)"
expect_refused "verify-source refuses a nightly no longer current unless pinned" "now names 0.1.16-nightly.20261214.15" \
  verify_source --nightly-version 0.1.16-nightly.20261214.14 --stable-version "${S1}"
expect_ok "verify-source accepts a pinned older nightly" verify_source --nightly-version 0.1.16-nightly.20261214.14 --stable-version "${S1}" --pinned
expect_refused "verify-source refuses a pruned nightly" "was pruned or never published" \
  verify_source --nightly-version "${N1}" --stable-version "${S1}" --pinned
expect_refused "verify-source refuses a SHA256SUMS that isn't the pointer's" "isn't the one the nightly pointer recorded" \
  verify_source --nightly-version 0.1.16-nightly.20261214.15 --stable-version "${S1}" --expect-sha256sums "$(printf '0%.0s' {1..64})"
cp "${B}/t3code/nightly/builds/0.1.16-nightly.20261214.14/SHA256SUMS.sig" "${tmp}/sig.bak"
cp "${B}/t3code/nightly/builds/0.1.16-nightly.20261214.13/SHA256SUMS.sig" "${B}/t3code/nightly/builds/0.1.16-nightly.20261214.14/SHA256SUMS.sig"
expect_refused "verify-source refuses a bad SHA256SUMS signature" "doesn't verify" \
  verify_source --nightly-version 0.1.16-nightly.20261214.14 --stable-version "${S1}" --pinned
cp "${tmp}/sig.bak" "${B}/t3code/nightly/builds/0.1.16-nightly.20261214.14/SHA256SUMS.sig"
if ! grep -q '^s3 cp \|^s3 rm ' "${FAKE_S3_LOG}"; then pass "verify-source never writes"; else fail "verify-source wrote"; fi

# ---------------------------------------------------------- stable publish --
release "${tmp}/s1" "${S1}" stable
expect_ok "publishes the first Stage stable" publish --channel stable --version "${S1}" --dir "${tmp}/s1" --commit "${C}" --pointer-out "${tmp}/stable.json"
if [[ "$(current stable version)" == "${S1}" && "$(current stable prefix)" == "t3code/stable/builds/${S1}/" && "$(current stable app)" == t3code ]] &&
  cmp -s "${tmp}/stable.json" "${B}/t3code/stable/CURRENT.json" && [[ "$(current nightly version)" == 0.1.16-nightly.20261214.15 ]]; then
  pass "stable gets its own CURRENT.json and leaves nightly alone"
else
  fail "stable pointer: $(cat "${B}/t3code/stable/CURRENT.json")"
fi
expect_refused "verify-source refuses a stable version that isn't higher than Stage stable" "must be higher" \
  verify_source --nightly-version 0.1.16-nightly.20261214.15 --stable-version "${S1}"
expect_ok "verify-source accepts a higher stable version" verify_source --nightly-version 0.1.16-nightly.20261214.15 --stable-version 0.1.17
release "${tmp}/s0" 0.1.15 stable
expect_refused "an older stable promotion fails rather than skips" "newer than 0.1.15" publish --channel stable --version 0.1.15 --dir "${tmp}/s0"
expect_ok "republishing the same stable is a no-op" publish --channel stable --version "${S1}" --dir "${tmp}/s1"
release "${tmp}/s1x" "${S1}" stable different
expect_refused "a different build of the same stable fails" "a published snapshot never changes" publish --channel stable --version "${S1}" --dir "${tmp}/s1x"
expect_refused "a nightly release can't publish as stable" "isn't a stable version" publish --channel stable --version "${N3}" --dir "${tmp}/n3"
expect_refused "a stable release can't publish as nightly" "isn't a nightly version" publish --channel nightly --version "${S1}" --dir "${tmp}/s1"
release "${tmp}/s9" 0.1.99 stable
expect_ok "publishes a higher stable" publish --channel stable --version 0.1.99 --dir "${tmp}/s9"
release "${tmp}/s100" 0.1.100 stable
expect_ok "0.1.100 is higher than 0.1.99" publish --channel stable --version 0.1.100 --dir "${tmp}/s100"
if [[ "$(current stable version)" == 0.1.100 ]]; then pass "stable versions compare numerically"; else fail "stable compared as strings"; fi

# ------------------------------------------------------------------ R2 errors --
release "${tmp}/n20" 0.1.16-nightly.20261215.20 nightly
export FAKE_S3_FAIL_GET=1
expect_refused "a non-404 error reading CURRENT.json fails closed" "couldn't read t3code/nightly/CURRENT.json" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
unset FAKE_S3_FAIL_GET
export FAKE_S3_FAIL_LIST=1
expect_refused "a listing error fails closed" "couldn't list" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
unset FAKE_S3_FAIL_LIST
cp "${B}/t3code/nightly/CURRENT.json" "${tmp}/good.json"
printf 'not json' >"${B}/t3code/nightly/CURRENT.json"
expect_refused "a CURRENT.json it can't read fails closed" "isn't a CURRENT.json this script understands" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
jq '.prefix = "t3code/nightly/builds/other/"' "${tmp}/good.json" >"${B}/t3code/nightly/CURRENT.json"
expect_refused "a CURRENT.json whose prefix doesn't match its version fails closed" "prefix doesn't match" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
jq '.app = "desktop"' "${tmp}/good.json" >"${B}/t3code/nightly/CURRENT.json"
expect_refused "another app's CURRENT.json fails closed" "isn't a CURRENT.json" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
cp "${tmp}/good.json" "${B}/t3code/nightly/CURRENT.json"

# ------------------------------------------------------------ allowlists --
STAGE_RELEASES_R2_BUCKET=riparian-prod-releases expect_refused "the prod releases bucket is refused" "go only to riparian-stage-releases" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
STAGE_RELEASES_R2_BUCKET=riparian-prod-releases expect_refused "verify-source refuses the prod bucket too" "go only to riparian-stage-releases" verify_source --nightly-version 0.1.16-nightly.20261214.15 --stable-version 0.1.200
STAGE_RELEASES_R2_BUCKET='' expect_refused "an empty bucket is refused" "refusing bucket" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
STAGE_RELEASES_R2_ENDPOINT=http://example.com expect_refused "an http:// endpoint is refused" "https://" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
AWS_SECRET_ACCESS_KEY='' expect_refused "missing R2 credentials are refused" "must be set" publish --channel nightly --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
expect_refused "an unknown channel is refused" "--channel must be nightly or stable" publish --channel beta --version 0.1.16-nightly.20261215.20 --dir "${tmp}/n20"
for bad in v0.1.16-nightly.20261215.20 0.1.16-nightly.20261215.0 0.1.16-nightly.20261215.020 01.1.16-nightly.20261215.20 0.1.16-rc.20261215.20 '0.1.16-nightly.20261215.20/../x'; do
  expect_refused "nightly version '${bad}' is refused" "isn't a nightly version" publish --channel nightly --version "${bad}" --dir "${tmp}/n20"
done
for bad in 0.1 v0.1.16 0.1.16-rc.1 01.1.16; do
  expect_refused "stable version '${bad}' is refused" "isn't a stable version" publish --channel stable --version "${bad}" --dir "${tmp}/s1"
done
if ! grep -q . "${FAKE_S3_LOG}"; then pass "refused inputs never reach R2"; else fail "refused input reached R2"; fi

# ------------------------------------------------------ release folder checks --
V=0.1.16-nightly.20261215.21
release "${tmp}/good" "${V}" nightly
bad_release() {
  local desc="$1" want="$2" setup="$3"
  rm -rf "${tmp}/bad"
  cp -R "${tmp}/good" "${tmp}/bad"
  (cd "${tmp}/bad" && eval "${setup}")
  expect_refused "${desc}" "${want}" publish --channel nightly --version "${V}" --dir "${tmp}/bad"
  if grep -q '^s3 ' "${FAKE_S3_LOG}"; then fail "${desc}: reached R2"; fi
}
bad_release "a SHA256SUMS signature from another key is refused" "doesn't verify" "resign_sums . '${tmp}/other-keys/release.pem'"
bad_release "a tampered SHA256SUMS is refused" "doesn't verify" "printf '%064d  extra\n' 0 >> SHA256SUMS"
bad_release "an empty signature is refused" "isn't a base64 signature" ": > SHA256SUMS.sig"
bad_release "a missing signature is refused" "has no SHA256SUMS.sig" "rm SHA256SUMS.sig"
bad_release "a tampered asset is refused" "doesn't match its SHA256SUMS" "printf x >> RA-Code-Nightly-x86_64.AppImage"
bad_release "an unlisted file is refused" "1-to-1" "printf x > RA-Code-extra.bin"
bad_release "a dot file is refused" "dot file" "printf x > .hidden"
bad_release "an install script is refused" "install.sh" "printf x > install.sh"
bad_release "a symlink is refused" "isn't a regular file" "ln -s latest.yml RA-Code-link"
bad_release "a subfolder is refused" "isn't a regular file" "mkdir RA-Code-sub"
bad_release "a missing manifest signature is refused" "must carry latest-linux-arm64.yml and latest-linux-arm64.yml.sig" "rm latest-linux-arm64.yml.sig; resign_sums ."
bad_release "a manifest naming another version is refused" "doesn't name version" "sed -i.bak 's/^version: .*/version: 0.0.1/' latest-mac.yml && rm latest-mac.yml.bak; resign_sums ."
bad_release "a tampered manifest signature is refused" "latest*.yml signatures don't verify" "cp latest.yml.sig latest-mac.yml.sig; resign_sums ."
bad_release "a manifest signed by another key is refused" "latest*.yml signatures don't verify" \
  "DESKTOP_UPDATE_SIGNING_KEY_PEM=\"\$(cat '${tmp}/other-keys/update.pem')\" node '${ROOT}/scripts/riparian/sign-update-manifests.mjs' sign --dir . --edition cloud --keys '${tmp}/other-keys/update.pub' >/dev/null; resign_sums ."
bad_release "a release missing a CLI alias is refused" "isn't a complete RA Code nightly release" "rm t3-cli-win32-x64.zip; resign_sums ."
bad_release "an upstream artifact is refused" "isn't a complete RA Code nightly release" "printf x > T3-Code-0.1.16-arm64.dmg; resign_sums ."
expect_refused "an invalid release key file is refused" "isn't a valid P-256 release key" \
  run_script --publish --release-key "${tmp}/keys/release.pem" --update-keys "${tmp}/keys/update.pub" --channel nightly --version "${V}" --dir "${tmp}/good"

# The committed Stage keys are the defaults.
if bash "${SCRIPT}" --publish --channel nightly --version "${V}" --dir "${tmp}/good" >"${tmp}/out" 2>&1; then
  fail "a release signed with test keys verified against the committed Stage keys"
elif grep -q "doesn't verify against ${ROOT}/apps/server/keys/stage.pub" "${tmp}/out"; then
  pass "the default release key is the committed apps/server/keys/stage.pub"
else
  fail "default key check: $(cat "${tmp}/out")"
fi

if [[ ${failures} -ne 0 ]]; then
  echo "${failures} test(s) failed" >&2
  exit 1
fi
echo "All publish-stage-r2 tests passed."
