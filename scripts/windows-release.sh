#!/usr/bin/env bash
# Meshrooms for Windows x64, from an immutable commit in a private worktree (docs/desktop-updates.md):
# - by default, the NSIS installer installed apps update from;
# - with --store, the Microsoft Store's installer: the same app with WebView2 inside, so it installs offline.
#
# Code signing: MESHROOMS_WINDOWS_SIGN_COMMAND is a JSON object {"cmd": "...", "args": [..., "%1"]} naming a program
# that signs the file given in place of %1 (signtool with the certificate's thumbprint, or a cloud signing tool's
# client). Tauri runs it on the app and on the installer. --store refuses to build without it, and checks that every
# executable the Store sees carries a valid signature. Without it, the build is unsigned, for the team only.
#
# MESHROOMS_CARGO_TARGET_DIR reuses a Rust build cache; by default the build is private to this run, so no other
# build in the same folder can replace the app before it is checked.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
ref="HEAD"
store=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) ref="${2:?missing value for --ref}"; shift 2 ;;
    --store) store=1; shift ;;
    *) printf '%s\n' "Unknown argument: $1" "Usage: scripts/windows-release.sh [--ref COMMIT] [--store]"; exit 1 ;;
  esac
done
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) ;; *) printf '%s\n' "Run this release on Windows (Git Bash)."; exit 1 ;; esac
sign_command="${MESHROOMS_WINDOWS_SIGN_COMMAND:-}"
if [[ -n "$sign_command" ]]; then
  bun -e '
const c = JSON.parse(process.argv[1]);
if (!c || typeof c.cmd !== "string" || !c.cmd || !Array.isArray(c.args) || !c.args.every(a => typeof a === "string") || !c.args.includes("%1"))
  throw Error("MESHROOMS_WINDOWS_SIGN_COMMAND must be {\"cmd\": \"...\", \"args\": [..., \"%1\"]}");
' "$sign_command"
elif [[ "$store" -eq 1 ]]; then
  printf '%s\n' "The Microsoft Store takes only signed installers: set MESHROOMS_WINDOWS_SIGN_COMMAND."; exit 1
else
  printf '%s\n' "warning: MESHROOMS_WINDOWS_SIGN_COMMAND is not set, so this build is unsigned (for the team only)."
fi
commit="$(git rev-parse --verify "$ref^{commit}")"
move_aside() { [[ ! -e "$1" ]] || mv "$1" "$1.$(date +%Y%m%d%H%M%S).$$"; }
work="$(mktemp -d "${TMPDIR:-/tmp}/meshrooms-release.XXXXXXXX")"
source_dir="$work/source"
cleanup() { git -C "$ROOT_DIR" worktree remove --force "$source_dir" 2>/dev/null || true; rm -rf "$work"; }
trap cleanup EXIT
git worktree add --detach --quiet "$source_dir" "$commit"
version="$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).version)' "$source_dir/desktop/src-tauri/tauri.conf.json")"
export CARGO_TARGET_DIR="${MESHROOMS_CARGO_TARGET_DIR:-$work/target}"
suffix=$([[ "$store" -eq 1 ]] && printf 'x64-store-setup' || printf 'x64-setup')
out="$ROOT_DIR/.release/Meshrooms_${version}_${suffix}.exe"
printf '%s\n' "==> Bridge runtime from ${commit:0:12}"
(
  cd "$source_dir"
  bun install --frozen-lockfile
  # The bridge carries the Angular UI it builds from web/ (scripts/build-ui.ts), as publish-bridge.yml does.
  bun run web:install
  bun run build:bridge
  bun run scripts/package-runtime.ts --bridge --out .local/packages/desktop-bridge
)
bridge_dir="$source_dir/.local/packages/desktop-bridge"
bun -e '
const m=await Bun.file(process.argv[1]).json(), expected=process.argv[2], g=m?.git;
if (!m || typeof m!=="object" || Array.isArray(m) || !g || typeof g!=="object" || Array.isArray(g)
    || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expected)
    || g.dirty!==false || g.commit!==expected || g.releaseCommit!==expected)
  throw Error("Bridge manifest does not pin the clean release commit");
' "$bridge_dir/manifest.json" "$commit"
configs=(--config src-tauri/tauri.release.conf.json)
[[ "$store" -eq 1 ]] && configs+=(--config src-tauri/tauri.microsoftstore.conf.json)
if [[ -n "$sign_command" ]]; then
  bun -e 'await Bun.write(process.argv[2], JSON.stringify({ bundle: { windows: { signCommand: JSON.parse(process.argv[1]) } } }))' "$sign_command" "$work/sign.conf.json"
  configs+=(--config "$(cygpath -w "$work/sign.conf.json")")
fi
printf '%s\n' "==> Installer$([[ "$store" -eq 1 ]] && printf ' (Microsoft Store, WebView2 included)')"
(
  cd "$source_dir/desktop"
  bun ../node_modules/@tauri-apps/cli/tauri.js build --bundles nsis "${configs[@]}"
)
installer="$CARGO_TARGET_DIR/release/bundle/nsis/Meshrooms_${version}_x64-setup.exe"
app_exe="$CARGO_TARGET_DIR/release/meshrooms-desktop.exe"
[[ -f "$installer" && -f "$app_exe" ]] || { printf '%s\n' "The build left no installer at $installer."; exit 1; }
if [[ -n "$sign_command" ]]; then
  # The Store checks every executable: ours, signed just now, and the bundled Bun, signed by its publisher.
  for file in "$installer" "$app_exe" "$bridge_dir/bun.exe"; do
    status="$(powershell -NoProfile -Command "(Get-AuthenticodeSignature -LiteralPath '$(cygpath -w "$file")').Status" | tr -d '\r')"
    [[ "$status" == "Valid" ]] || { printf '%s\n' "$(basename "$file") is not validly signed ($status)."; exit 1; }
  done
fi
mkdir -p "$ROOT_DIR/.release"
move_aside "$out"
cp "$installer" "$out"
printf '%s\n' "==> Done"
sha256sum "$out"
