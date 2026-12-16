#!/bin/bash
# Downloads the cloud UI build of every stable kvm release from 0.5.0 up that
# has one (jetkvm-cloud-ui-VERSION.tar.gz) into DIR/v/VERSION/, for the image
# to bundle. Needs gh, curl and sha256sum. The release workflow runs it.
set -euo pipefail

DIR=${1:?Usage: $0 DIR}
BASE=https://github.com/jetkvm/kvm/releases/download

# Tags are release/VERSION. jq compares the [major, minor, patch] arrays.
# shellcheck disable=SC2016 # $v is a jq variable
versions=$(gh api --paginate 'repos/jetkvm/kvm/releases?per_page=100' --jq '
  .[]
  | select((.draft or .prerelease) | not)
  | (.tag_name | ltrimstr("release/")) as $v
  | select($v | test("^[0-9]+\\.[0-9]+\\.[0-9]+$"))
  | select(($v | split(".") | map(tonumber)) >= [0, 5, 0])
  | select(any(.assets[]; .name == "jetkvm-cloud-ui-\($v).tar.gz"))
  | $v')

if [ -z "$versions" ]; then
  echo "No kvm release has a cloud UI build" >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

for v in $versions; do
  name=jetkvm-cloud-ui-$v.tar.gz
  curl -fsSL -o "$work/$name" "$BASE/release/$v/$name"
  curl -fsSL -o "$work/$name.sha256" "$BASE/release/$v/$name.sha256"
  expected=$(awk '{ print $1; exit }' "$work/$name.sha256")
  actual=$(sha256sum "$work/$name" | awk '{ print $1 }')
  if [ "$expected" != "$actual" ]; then
    echo "$name does not match its SHA-256" >&2
    exit 1
  fi
  mkdir -p "$DIR/v/$v"
  tar -xzf "$work/$name" -C "$DIR/v/$v" --no-same-owner
  echo "Bundled the cloud UI of $v"
done
