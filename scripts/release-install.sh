#!/usr/bin/env bash
# Lotus release → Atrium dir package → AppImage → install to ~/.local/share/atrium.
# Shows a step tracker for the full chain.
set -euo pipefail

die() {
  printf 'release-install: %s\n' "$1" >&2
  exit 1
}

usage() {
  cat <<'EOF'
usage: scripts/release-install.sh [--jobs N] [--prefix DIR] [--skip-lotus] [--force-lotus] [--help]

  Full chain: lotus release build → atrium SEA dir → AppImage → install.

  --jobs N       cargo/napi parallel jobs (default: 4)
  --prefix DIR   install prefix (default: ~/.local/share/atrium)
  --skip-lotus   reuse the existing lotus.linux-*.node; only package + install
  --force-lotus  always run lotus release build even when .node is newer than sources
  --help         this text
EOF
}

step_bar() {
  filled=$1
  total=$2
  bar=''
  i=1
  while [[ $i -le $total ]]; do
    if [[ $i -le $filled ]]; then
      bar+='█'
    else
      bar+='░'
    fi
    i=$((i + 1))
  done
  printf '%s' "$bar"
}

step_begin() {
  STEP_NUM=$1
  STEP_LABEL=$2
  STEP_STARTED=$(date +%s)
  printf '\n[%s/%s] %s\n' "$STEP_NUM" "$TOTAL_STEPS" "$STEP_LABEL"
  printf '──── %s\n' "$(step_bar "$STEP_NUM" "$TOTAL_STEPS")"
}

step_end() {
  now=$(date +%s)
  elapsed=$((now - STEP_STARTED))
  printf '[%s/%s] done (%ss)  %s\n' \
    "$STEP_NUM" "$TOTAL_STEPS" "$elapsed" "$(step_bar "$STEP_NUM" "$TOTAL_STEPS")"
}

ATRIUM_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOTUS_CORE="$(cd "${ATRIUM_ROOT}/../lotus/packages/lotus-core" && pwd)"
VERSION="$(node -p "require('${ATRIUM_ROOT}/package.json').version")"
PREFIX="${HOME}/.local/share/atrium"
JOBS=4
SKIP_LOTUS=0
FORCE_LOTUS=0
TOTAL_STEPS=4

while [[ $# -gt 0 ]]; do
  case "$1" in
    --jobs)
      [[ $# -ge 2 ]] || die "--jobs needs a number"
      JOBS="$2"
      shift 2
      ;;
    --jobs=*)
      JOBS="${1#--jobs=}"
      shift
      ;;
    --prefix)
      [[ $# -ge 2 ]] || die "--prefix needs a path"
      PREFIX="$2"
      shift 2
      ;;
    --prefix=*)
      PREFIX="${1#--prefix=}"
      shift
      ;;
    --skip-lotus)
      SKIP_LOTUS=1
      TOTAL_STEPS=3
      shift
      ;;
    --force-lotus)
      FORCE_LOTUS=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (try --help)"
      ;;
  esac
done

[[ -d "$LOTUS_CORE" ]] || die "lotus-core not found at ${LOTUS_CORE}"
[[ -f "${ATRIUM_ROOT}/bin/atrium-cli.js" ]] || die "missing atrium-cli.js"
command -v node >/dev/null || die "node is required"
command -v npm >/dev/null || die "npm is required"

APPIMAGE="${ATRIUM_ROOT}/dist/atrium-installer-${VERSION}-x86_64.AppImage"
CHAIN_STARTED=$(date +%s)
STEP_NUM=0
STEP_STARTED=$CHAIN_STARTED

printf 'release-install: atrium %s\n' "$VERSION"
printf '  lotus:  %s\n' "$LOTUS_CORE"
printf '  atrium: %s\n' "$ATRIUM_ROOT"
printf '  prefix: %s\n' "$PREFIX"
printf '  jobs:   %s\n' "$JOBS"
if [[ "$SKIP_LOTUS" -eq 1 ]]; then
  printf '  lotus:  skip (reuse existing .node)\n'
fi

NODE_MOD="$(ls -1 "${LOTUS_CORE}"/lotus.linux-*.node 2>/dev/null | head -1 || true)"
if [[ "$SKIP_LOTUS" -eq 0 && "$FORCE_LOTUS" -eq 0 && -n "$NODE_MOD" && -f "$NODE_MOD" ]]; then
  if [[ -z "$(find "${LOTUS_CORE}/src" "${LOTUS_CORE}/vendor" "${LOTUS_CORE}/Cargo.toml" "${LOTUS_CORE}/Cargo.lock" "${LOTUS_CORE}/build.rs" -type f -newer "$NODE_MOD" 2>/dev/null | head -1)" ]]; then
    printf '  lotus:  up to date (%s; pass --force-lotus to rebuild)\n' "$(basename "$NODE_MOD")"
    SKIP_LOTUS=1
    TOTAL_STEPS=3
  fi
fi

if [[ "$SKIP_LOTUS" -eq 0 ]]; then
  step_begin 1 "Lotus release build (napi --release, ${JOBS} jobs)"
  (
    cd "$LOTUS_CORE"
    export CARGO_BUILD_JOBS="$JOBS"
    npm run build
  )
  NODE_MOD="$(ls -1 "${LOTUS_CORE}"/lotus.linux-*.node 2>/dev/null | head -1 || true)"
  [[ -n "$NODE_MOD" && -f "$NODE_MOD" ]] || die "lotus release did not produce lotus.linux-*.node"
  printf '  module: %s (%s)\n' "$NODE_MOD" "$(du -h "$NODE_MOD" | awk '{print $1}')"
  step_end
  ATRIUM_STEP=2
  INSTALLER_STEP=3
  INSTALL_STEP=4
else
  NODE_MOD="$(ls -1 "${LOTUS_CORE}"/lotus.linux-*.node 2>/dev/null | head -1 || true)"
  [[ -n "$NODE_MOD" && -f "$NODE_MOD" ]] || die "no lotus.linux-*.node to reuse; drop --skip-lotus"
  ATRIUM_STEP=1
  INSTALLER_STEP=2
  INSTALL_STEP=3
fi

step_begin "$ATRIUM_STEP" "Atrium SEA dir package (lotus-dev build --target dir)"
(
  cd "$ATRIUM_ROOT"
  node bin/atrium-cli.js build
)
[[ -d "${ATRIUM_ROOT}/dist/app" ]] || die "dist/app missing after atrium build"
step_end

step_begin "$INSTALLER_STEP" "Mint AppImage"
(
  cd "$ATRIUM_ROOT"
  node bin/atrium-cli.js installer
)
[[ -x "$APPIMAGE" ]] || die "AppImage not created: ${APPIMAGE}"
printf '  appimage: %s (%s)\n' "$APPIMAGE" "$(du -h "$APPIMAGE" | awk '{print $1}')"
step_end

step_begin "$INSTALL_STEP" "Install to ${PREFIX}"
"$APPIMAGE" --prefix "$PREFIX"
[[ -f "${PREFIX}/VERSION" ]] || die "install did not write ${PREFIX}/VERSION"
INSTALLED_NODE="$(ls -1 "${PREFIX}"/lotus.linux-*.node 2>/dev/null | head -1 || true)"
if [[ -n "$INSTALLED_NODE" && -f "${ATRIUM_ROOT}/dist/app/$(basename "$INSTALLED_NODE")" ]]; then
  if cmp -s "$INSTALLED_NODE" "${ATRIUM_ROOT}/dist/app/$(basename "$INSTALLED_NODE")"; then
    printf '  installed node matches package\n'
  else
    die "installed node does not match dist/app"
  fi
fi
printf '  version: %s\n' "$(cat "${PREFIX}/VERSION")"
if [[ -L "${HOME}/.local/bin/atrium" ]]; then
  printf '  link:    %s\n' "$(readlink -f "${HOME}/.local/bin/atrium")"
fi
step_end

CHAIN_ELAPSED=$(( $(date +%s) - CHAIN_STARTED ))
printf '\nrelease-install: complete in %ss\n' "$CHAIN_ELAPSED"
printf '  run: atrium\n'
