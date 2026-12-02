#!/bin/sh
set -eu

runner_base=https://github.com/xiechimon/cairn/releases/download/runner-artifacts
legacy_base=https://github.com/xiechimon/cairn/releases/latest/download
target="$HOME/.cairn-runner"
bin_dir="$HOME/.local/bin"

command -v node >/dev/null 2>&1 || { echo "Node.js 22.19 or newer is required." >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "curl is required." >&2; exit 1; }

os=$(uname -s)
case "$os" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) os=$(printf '%s' "$os" | tr '[:upper:]' '[:lower:]') ;;
esac
case $(uname -m) in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) arch=$(uname -m) ;;
esac
platform="$os-$arch"

base="$runner_base"
manifest=$(curl -fsSL "$base/runner-latest.json" 2>/dev/null || true)
if [ -z "$manifest" ]; then
  base="$legacy_base"
  manifest=$(curl -fsSL "$base/runner-latest.json")
fi

name=$(printf '%s' "$manifest" | grep -o "cairn-runner-[0-9][0-9.]*-$platform\.tar\.gz" | head -n 1 || true)
if [ -z "$name" ]; then
  echo "No Cairn Runner release for $platform." >&2
  exit 1
fi

staging=$(mktemp -d "$HOME/.cairn-runner.XXXXXX")
trap 'rm -rf "$staging"' EXIT
curl -fSL "$base/$name" | tar -xz -C "$staging"
rm -rf "$target"
mv "$staging" "$target"
trap - EXIT

mkdir -p "$bin_dir"
printf '#!/bin/sh\nexec node "$HOME/.cairn-runner/dist/cli.mjs" "$@"\n' > "$bin_dir/cairn"
chmod +x "$bin_dir/cairn"

echo "Installed $name into $target"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) echo "Add $bin_dir to your PATH to use the cairn command." ;;
esac
