#!/usr/bin/env bash
# Tests for scripts/riparian/nightly-version.sh.
#
# Usage: bash scripts/riparian/nightly-version.test.sh
set -euo pipefail
export LC_ALL=C

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/riparian/nightly-version.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

failures=0
pass() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1" >&2
  failures=$((failures + 1))
}

pkg() { printf '{"name":"@t3tools/desktop","version":"%s"}\n' "$1" >"${tmp}/package.json"; }
tags() { printf '%s\n' "$@" >"${tmp}/tags"; }
nightly() { bash "${SCRIPT}" --package-json "${tmp}/package.json" --tags-file "${tmp}/tags" "$@"; }

expect_version() {
  local desc="$1" want="$2" got
  shift 2
  if got="$(nightly "$@" 2>"${tmp}/err")" && [[ "${got}" == "${want}" ]]; then
    pass "${desc}"
  else
    fail "${desc}: want ${want}, got '${got:-}' ($(cat "${tmp}/err"))"
  fi
}

expect_fail() {
  local desc="$1"
  shift
  if bash "${SCRIPT}" "$@" >/dev/null 2>"${tmp}/err"; then
    fail "${desc}: succeeded"
  else
    pass "${desc}"
  fi
}

# semver_lt A B succeeds when A sorts below B (X.Y.Z[-nightly.D.N] only).
semver_lt() {
  local a="$1" b="$2" ca cb pa pb
  ca="${a%%-*}" cb="${b%%-*}"
  pa="" pb=""
  [[ "${a}" == *-* ]] && pa="${a#*-}"
  [[ "${b}" == *-* ]] && pb="${b#*-}"
  local IFS=.
  # shellcheck disable=SC2206
  local x=(${ca}) y=(${cb}) i
  for i in 0 1 2; do
    if ((10#${x[i]} != 10#${y[i]})); then
      ((10#${x[i]} < 10#${y[i]}))
      return
    fi
  done
  [[ -n "${pa}" && -z "${pb}" ]]
}

pkg 0.1.15
tags
expect_version "no tags: PATCH + 1 above apps/desktop/package.json" 0.1.16-nightly.20261212.17 --date 20261212 --run-number 17

tags v0.1.15 v0.1.16-nightly.20261211.6068 v0.1.13-stage.1 v0.0.43-preview.20260925.2231 v0.0.4-alpha.1
expect_version "prerelease, preview and stage tags are ignored" 0.1.16-nightly.20261212.3 --date 20261212 --run-number 3

tags v0.2.0 v0.1.9
expect_version "a higher stable vX.Y.Z tag wins over package.json" 0.2.1-nightly.20261212.3 --date 20261212 --run-number 3

tags riparian-stage-v0.1.16 v0.1.15
expect_version "a Riparian Stage stable marker tag counts as a stable release" 0.1.17-nightly.20261212.3 --date 20261212 --run-number 3

tags riparian-stage-v0.1.16-rc.1 riparian-stage-v01.2.3 other-v9.9.9
expect_version "malformed or foreign marker tags are ignored" 0.1.16-nightly.20261212.3 --date 20261212 --run-number 3

pkg 1.2.0
tags v0.9.0 riparian-stage-v0.9.5
expect_version "a higher package.json wins over the tags" 1.2.1-nightly.20261212.1 --date 20261212 --run-number 1

pkg 0.1.0
tags v0.99.0 riparian-stage-v0.100.0 v0.9.0
expect_version "versions compare numerically (99 < 100)" 0.100.1-nightly.20261212.5 --date 20261212 --run-number 5

tags $'v0.1.99\r' v0.1.100
expect_version "patch numbers compare numerically and CRLF tag lists work" 0.1.101-nightly.20261212.5 --date 20261212 --run-number 5

pkg 0.1.15
printf 'v0.3.0\n' | {
  if got="$(bash "${SCRIPT}" --package-json "${tmp}/package.json" --tags-file - --date 20261212 --run-number 9)" &&
    [[ "${got}" == 0.3.1-nightly.20261212.9 ]]; then
    pass "--tags-file - reads tags from stdin"
  else
    fail "--tags-file -: got '${got:-}'"
  fi
}

# Two promotions in a row, one with an explicit higher stable version, keep
# stable_1 < nightly_2 < stable_2 < nightly_3 so channel switches never go back.
pkg 0.1.15
tags v0.1.15
n1="$(nightly --date 20261212 --run-number 40)"
s1="${n1%%-*}"
tags v0.1.15 "riparian-stage-v${s1}"
n2="$(nightly --date 20261213 --run-number 41)"
s2=0.3.0
tags v0.1.15 "riparian-stage-v${s1}" "riparian-stage-v${s2}"
n3="$(nightly --date 20261214 --run-number 42)"
if semver_lt "${n1}" "${s1}" && semver_lt "${s1}" "${n2}" && semver_lt "${n2}" "${s2}" && semver_lt "${s2}" "${n3}"; then
  pass "consecutive promotions stay monotonic (${n1} < ${s1} < ${n2} < ${s2} < ${n3})"
else
  fail "promotions not monotonic: ${n1} ${s1} ${n2} ${s2} ${n3}"
fi
if ! semver_lt 0.1.17 0.1.17-nightly.20261212.1 && semver_lt 0.1.17-nightly.20261212.1 0.1.17; then
  pass "the test's semver order puts a nightly below its stable"
else
  fail "semver_lt is wrong"
fi

tags
for bad in 2026121 202612120 20261312 20261200 20261232 19991212 2026-12-12; do
  expect_fail "date '${bad}' is refused" --package-json "${tmp}/package.json" --tags-file "${tmp}/tags" --date "${bad}" --run-number 1
done
for bad in 0 01 -1 1.5 abc 12345678901; do
  expect_fail "run number '${bad}' is refused" --package-json "${tmp}/package.json" --tags-file "${tmp}/tags" --date 20261212 --run-number "${bad}"
done
for bad in 1.2 v1.2.3 1.2.3-beta.1 01.2.3 '"x"'; do
  printf '{"version":"%s"}\n' "${bad}" >"${tmp}/bad.json"
  expect_fail "package version '${bad}' is refused" --package-json "${tmp}/bad.json" --tags-file "${tmp}/tags" --date 20261212 --run-number 1
done
printf '{"name":"x"}\n' >"${tmp}/nover.json"
expect_fail "a package.json without a version is refused" --package-json "${tmp}/nover.json" --tags-file "${tmp}/tags" --date 20261212 --run-number 1
expect_fail "a missing package.json is refused" --package-json "${tmp}/missing.json" --tags-file "${tmp}/tags" --date 20261212 --run-number 1
expect_fail "a missing tags file is refused" --package-json "${tmp}/package.json" --tags-file "${tmp}/missing" --date 20261212 --run-number 1
expect_fail "missing arguments are refused" --package-json "${tmp}/package.json"

if [[ ${failures} -ne 0 ]]; then
  echo "${failures} test(s) failed" >&2
  exit 1
fi
echo "All nightly-version tests passed."
