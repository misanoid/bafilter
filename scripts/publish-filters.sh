#!/usr/bin/env bash
# Publishes a worktree of the filters branch as a single parentless commit, so old files do not
# stay in its history. The worktree's HEAD must be the published tip it was built from, or an
# unborn branch for the first publication.
# Usage: publish-filters.sh <worktree> [remote]
set -euo pipefail

cd "$1"
remote=${2:-origin}
ref=refs/heads/filters
# Anywhere else, git would silently use an enclosing repository.
if [[ ! -e .git || -n "$(git rev-parse --show-prefix)" ]]; then
  echo "Not the root of a git worktree: $1" >&2
  exit 1
fi
tip=$(git rev-parse --verify --quiet 'HEAD^{commit}' || true)

# Replaces the branch with the index contents. An empty lease means the branch must not exist yet.
publish() {
  local tree commit
  tree=$(git write-tree)
  if [[ -n "$tip" && "$tree" == "$(git rev-parse "$tip^{tree}")" ]]; then
    return
  fi
  commit=$(git commit-tree "$tree" -m "$1")
  git push --force-with-lease="$ref:$tip" "$remote" "$commit:$ref"
  tip=$commit
}

# First add the new immutable files next to the old manifests, without deleting anything.
if [[ -n "$tip" ]]; then
  git read-tree "$tip"
else
  git read-tree --empty
fi
git add --force --ignore-removal -- ':(glob)**/*.bin' filters
publish 'Publish verified immutable filter files'

# Then switch the manifests, with their retention records, builder revisions and deletions.
git add --force --all -- .
publish 'Update verified filter manifests'
