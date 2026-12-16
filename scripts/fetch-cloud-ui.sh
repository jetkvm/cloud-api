#!/bin/bash
# Downloads the cloud UI build of every stable release from 0.5.0 up that has
# one into DIR/v/, for the image to bundle:
#   jetkvm/kvm   jetkvm-cloud-ui-VERSION.tar.gz       into DIR/v/VERSION/
#   jetkvm/mini  jetkvm-cloud-ui-VERSION-mini.tar.gz  into DIR/v/VERSION-mini/
# It fails when no kvm release has a build. Mini releases may have none yet.
# Needs gh, curl and sha256sum. The release workflow runs it.
set -euo pipefail

DIR=${1:?Usage: $0 DIR}

# versions REPO SUFFIX: the stable releases of jetkvm/REPO that have a build
versions() {
  # Tags are release/VERSION. jq compares the [major, minor, patch] arrays.
  # shellcheck disable=SC2016 # $v is a jq variable
  gh api --paginate "repos/jetkvm/$1/releases?per_page=100" --jq '
    .[]
    | select((.draft or .prerelease) | not)
    | (.tag_name | ltrimstr("release/")) as $v
    | select($v | test("^[0-9]+\\.[0-9]+\\.[0-9]+$"))
    | select(($v | split(".") | map(tonumber)) >= [0, 5, 0])
    | select(any(.assets[]; .name == "jetkvm-cloud-ui-\($v)'"$2"'.tar.gz"))
    | $v'
}

# fetch REPO SUFFIX VERSION...: downloads, checks and unpacks each build
fetch() {
  local base="https://github.com/jetkvm/$1/releases/download" suffix=$2 v name
  shift 2
  for v in "$@"; do
    name=jetkvm-cloud-ui-$v$suffix.tar.gz
    curl -fsSL -o "$work/$name" "$base/release/$v/$name"
    curl -fsSL -o "$work/$name.sha256" "$base/release/$v/$name.sha256"
    expected=$(awk '{ print $1; exit }' "$work/$name.sha256")
    actual=$(sha256sum "$work/$name" | awk '{ print $1 }')
    if [ "$expected" != "$actual" ]; then
      echo "$name does not match its SHA-256" >&2
      exit 1
    fi
    mkdir -p "$DIR/v/$v$suffix"
    tar -xzf "$work/$name" -C "$DIR/v/$v$suffix" --no-same-owner
    echo "Bundled the cloud UI of $v$suffix"
  done
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

kvm=$(versions kvm "")
if [ -z "$kvm" ]; then
  echo "No kvm release has a cloud UI build" >&2
  exit 1
fi
# shellcheck disable=SC2086 # one word for each version
fetch kvm "" $kvm

mini=$(versions mini -mini)
if [ -n "$mini" ]; then
  # shellcheck disable=SC2086 # one word for each version
  fetch mini -mini $mini
else
  echo "No Mini release has a cloud UI build yet. The server downloads it when a Mini asks for it."
fi
