#!/usr/bin/env bash
# Print the RA Code nightly version for a build from main (Riparian V2 ADR-0115):
#
#   X.Y.Z-nightly.YYYYMMDD.N
#
# X.Y.Z is the highest of apps/desktop/package.json's version, any stable
# vX.Y.Z tag and any Riparian Stage stable marker tag riparian-stage-vX.Y.Z,
# with PATCH + 1. A nightly so sorts above every stable build it follows,
# including the last Stage promotion, and below the next one. YYYYMMDD is the
# UTC build date and N is CI's run number, so later builds sort higher.
#
# Usage: scripts/riparian/nightly-version.sh --package-json <file>
#          --tags-file <file|-> --date <YYYYMMDD> --run-number <N>
#
# The tags file lists one tag name per line; prerelease tags (such as
# v0.1.13-stage.1 or upstream's nightly tags) and other names are ignored.
set -euo pipefail
export LC_ALL=C

usage() {
  echo "usage: $0 --package-json <file> --tags-file <file|-> --date <YYYYMMDD> --run-number <N>" >&2
  exit 2
}

pkg="" tags_file="" date="" run=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --package-json) [[ $# -ge 2 ]] || usage; pkg="$2"; shift 2 ;;
    --tags-file) [[ $# -ge 2 ]] || usage; tags_file="$2"; shift 2 ;;
    --date) [[ $# -ge 2 ]] || usage; date="$2"; shift 2 ;;
    --run-number) [[ $# -ge 2 ]] || usage; run="$2"; shift 2 ;;
    *) usage ;;
  esac
done
[[ -n "${pkg}" && -n "${tags_file}" && -n "${date}" && -n "${run}" ]] || usage

num='(0|[1-9][0-9]{0,8})'
stable_re="^${num}\.${num}\.${num}\$"

if [[ ! "${date}" =~ ^(2[0-9]{3})(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$ ]]; then
  echo "error: --date must be a UTC date as YYYYMMDD, not '${date}'" >&2
  exit 1
fi
if [[ ! "${run}" =~ ^[1-9][0-9]{0,9}$ ]]; then
  echo "error: --run-number must be a positive integer without leading zeros, not '${run}'" >&2
  exit 1
fi
if [[ ! -f "${pkg}" ]]; then
  echo "error: ${pkg} doesn't exist" >&2
  exit 1
fi
pkg_version="$(jq -er '.version | strings' "${pkg}" 2>/dev/null)" || {
  echo "error: ${pkg} has no string version" >&2
  exit 1
}
if [[ ! "${pkg_version}" =~ ${stable_re} ]]; then
  echo "error: ${pkg}'s version '${pkg_version}' isn't MAJOR.MINOR.PATCH" >&2
  exit 1
fi

# newer A B succeeds when stable version A is higher than B.
newer() {
  local IFS=.
  # shellcheck disable=SC2206
  local a=($1) b=($2) i
  for i in 0 1 2; do
    if ((10#${a[i]} != 10#${b[i]})); then
      ((10#${a[i]} > 10#${b[i]}))
      return
    fi
  done
  return 1
}

base="${pkg_version}"
if [[ "${tags_file}" == - ]]; then
  tags="$(cat)"
else
  if [[ ! -r "${tags_file}" || -d "${tags_file}" ]]; then
    echo "error: ${tags_file} doesn't exist" >&2
    exit 1
  fi
  tags="$(cat "${tags_file}")"
fi
while IFS= read -r tag; do
  tag="${tag%$'\r'}"
  case "${tag}" in
    riparian-stage-v*) v="${tag#riparian-stage-v}" ;;
    v*) v="${tag#v}" ;;
    *) continue ;;
  esac
  [[ "${v}" =~ ${stable_re} ]] || continue
  if newer "${v}" "${base}"; then
    base="${v}"
  fi
done <<<"${tags}"

IFS=. read -r major minor patch <<<"${base}"
echo "${major}.${minor}.$((10#${patch} + 1))-nightly.${date}.${run}"
