#!/usr/bin/env bash
# Prints the image tags of a release, separated by commas: the version, and
# each floating tag (X.Y, X and latest) for which the version is the newest
# stable tag. A release of an older version then does not move them back.
#
#   git ls-remote --tags --refs origin | scripts/image-tags.sh ghcr.io/jetkvm/cloud-api 1.2.3
set -euo pipefail

image=$1
version=$2
stable=$(sed 's|.*refs/tags/||' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true)

# The newest stable tag that starts with $1
newest() {
  local tag
  for tag in $stable; do
    case $tag in "$1"*) echo "$tag" ;; esac
  done | sort -V | tail -n 1
}

tags=$image:$version
for floating in "${version%.*}" "${version%%.*}"; do
  if [[ $(newest "v$floating.") == "v$version" ]]; then tags+=",$image:$floating"; fi
done
if [[ $(newest v) == "v$version" ]]; then tags+=",$image:latest"; fi
echo "$tags"
