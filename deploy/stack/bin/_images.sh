# shellcheck shell=bash
# Image transport helpers; source after _lib.sh.
set -o pipefail
stack_images() { dc --profile '*' config --images | sort -u; }

verify_images() {
  local refs ref failed=0
  refs="$(stack_images)" || return 1
  [[ -n "$refs" ]] || { echo 'compose returned no images' >&2; return 1; }
  while IFS= read -r ref; do
    if ! docker image inspect "$ref" >/dev/null 2>&1; then
      echo "missing local image: $ref" >&2
      failed=1
    fi
  done <<<"$refs"
  return "$failed"
}

prepull_images() {
  local refs ref upstream registry mirror mirror_ref source available failed=0
  refs="$(stack_images)" || return 1
  [[ -n "$refs" ]] || { echo 'compose returned no images' >&2; return 1; }
  registry="${AEEIS_IMAGE_REGISTRY:-}"
  mirror="${AEEIS_IMAGE_MIRROR-m.daocloud.io}"
  while IFS= read -r ref; do
    upstream="$ref"
    [[ -n "$registry" ]] && upstream="${ref#"$registry/"}"
    if docker image inspect "$ref" >/dev/null 2>&1; then continue; fi
    # Preloaded upstream tags work offline even when Compose uses a TCR prefix.
    if [[ "$upstream" != "$ref" ]] && docker image inspect "$upstream" >/dev/null 2>&1; then
      docker tag "$upstream" "$ref" || return 1
      continue
    fi
    mirror_ref="$upstream"
    if [[ "$upstream" != */* ]]; then
      mirror_ref="docker.io/library/$upstream"
    elif [[ "${upstream%%/*}" != *.* && "${upstream%%/*}" != *:* && "${upstream%%/*}" != localhost ]]; then
      mirror_ref="docker.io/$upstream"
    fi
    available=0
    # Registry prefix first, mirror second, upstream last. Pull/tag failures
    # never count as success; each canonical ref must pass a final inspect.
    local sources=()
    [[ -n "$registry" ]] && sources+=("$ref")
    [[ -n "$mirror" ]] && sources+=("${mirror%/}/$mirror_ref")
    sources+=("$upstream")
    for source in "${sources[@]}"; do
      echo "pulling $source for $ref" >&2
      if docker pull "$source"; then
        if [[ "$source" != "$ref" ]]; then docker tag "$source" "$ref" || return 1; fi
        if docker image inspect "$ref" >/dev/null 2>&1; then available=1; break; fi
      fi
    done
    if (( ! available )); then echo "unable to preload $ref; refusing deployment" >&2; failed=1; fi
  done <<<"$refs"
  (( ! failed )) || return 1
  verify_images
}

retag_loaded_images() {
  local refs ref upstream registry="${AEEIS_IMAGE_REGISTRY:-}"
  refs="$(stack_images)" || return 1
  while IFS= read -r ref; do
    if docker image inspect "$ref" >/dev/null 2>&1; then continue; fi
    upstream="$ref"
    [[ -n "$registry" ]] && upstream="${ref#"$registry/"}"
    if [[ "$upstream" != "$ref" ]] && docker image inspect "$upstream" >/dev/null 2>&1; then
      docker tag "$upstream" "$ref" || return 1
    fi
  done <<<"$refs"
  verify_images
}

# Disk housekeeping. Every build adds an image of about 1 GB plus BuildKit cache, and nothing else removes them:
# on 2026-12-04 a build filled the production disk and both Postgres servers stopped. Before building or pulling,
# remove this release repository's older commit tags that no stack records and no container uses, dangling layers,
# build cache older than three days, and the least recently used cache above a size cap (several deploys in one day
# are all newer than three days); then refuse to deploy without enough free space.
# Never fails the deploy itself: anything it cannot work out is left alone.
prune_release_images() { # release-ref
  local release="$1" repo keep ref file image registry="${AEEIS_IMAGE_REGISTRY:-}" removed=0
  [[ "$release" != *@* && "$release" == *:* && "${release##*:}" != */* ]] || { echo "image cleanup: skipped for $release" >&2; return 0; }
  repo="${release%:*}"
  keep="$release"$'\n'
  # Every release any stack in this checkout records (current and rollback), whatever the stack.
  for file in "$CURRENT_FILE" "$PREVIOUS_FILE" "$STACK_DIR"/.current.env "$STACK_DIR"/.current.*.env "$STACK_DIR"/.previous.*.env; do
    [[ -r "$file" ]] || continue
    # shellcheck source=/dev/null
    image="$( ( unset AEEIS_IMAGE; . "$file" >/dev/null 2>&1; printf '%s' "${AEEIS_IMAGE:-}" ) )"
    [[ -n "$image" ]] && keep+="${registry:+$registry/}$image"$'\n'"$image"$'\n'
  done
  # Anything a container (running or stopped, any project) was created from.
  if ! image="$(docker ps -a --no-trunc --format '{{.Image}}')"; then
    echo "image cleanup: cannot list containers; nothing removed" >&2; return 0
  fi
  keep+="$image"$'\n'
  local tags
  tags="$(docker image ls "$repo" --format '{{.Repository}}:{{.Tag}}')" || { echo "image cleanup: cannot list $repo; nothing removed" >&2; return 0; }
  while IFS= read -r ref; do
    [[ -n "$ref" && "${ref#"$repo:"}" =~ ^[a-f0-9]{7,40}(-dirty[0-9]+)?$ ]] || continue
    grep -Fxq -- "$ref" <<<"$keep" && continue
    if docker image rm "$ref" >/dev/null 2>&1; then removed=$((removed + 1)); fi
  done <<<"$tags"
  echo "image cleanup: removed $removed old $repo tag(s)"
  docker image prune -f >/dev/null 2>&1 || echo "image cleanup: dangling image prune failed" >&2
  docker builder prune -f --filter "until=${AEEIS_BUILD_CACHE_KEEP:-72h}" >/dev/null 2>&1 || echo "image cleanup: build cache prune failed" >&2
  docker builder prune -f --max-used-space "${AEEIS_BUILD_CACHE_MAX:-4GB}" >/dev/null 2>&1 || echo "image cleanup: build cache size cap failed" >&2
  return 0
}

# Free space, in GB, on the filesystems Docker writes images and container data to.
require_free_space() {
  local need="${AEEIS_DEPLOY_MIN_FREE_GB:-5}" root dir kb low=
  [[ "$need" =~ ^[0-9]+$ ]] || { echo "AEEIS_DEPLOY_MIN_FREE_GB must be a whole number" >&2; return 2; }
  (( need > 0 )) || return 0
  root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)" || root=
  for dir in "$root" /var/lib/containerd; do
    [[ -n "$dir" && -d "$dir" ]] || continue
    kb="$(df -Pk "$dir" 2>/dev/null | awk 'NR==2 {print $4}')" || kb=
    [[ "$kb" =~ ^[0-9]+$ ]] || { echo "free space: cannot read $dir; not checked" >&2; continue; }
    echo "free space: $((kb / 1048576)) GB on $dir"
    if (( kb < need * 1048576 )); then low+=" $dir"; fi
  done
  if [[ -n "$low" ]]; then
    echo "less than $need GB free on$low; refusing to deploy (a full disk stops Postgres). Free space first, or set AEEIS_DEPLOY_MIN_FREE_GB." >&2
    return 3
  fi
}
