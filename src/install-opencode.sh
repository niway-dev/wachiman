#!/usr/bin/env bash
# Install a pinned OpenCode binary from its npm registry platform tarball and verify its integrity.
#
# Inputs (environment):
#   OPENCODE_VERSION      exact version, for example 2.6.6 (required)
#   OPENCODE_SHA256       optional expected SHA-256 of the tarball for this runner's platform;
#                         when set it is used instead of npm's dist.integrity (SHA-512)
#   OPENCODE_INSTALL_DIR  directory for the binary (default: $HOME/.local/bin)
#
# Without OPENCODE_SHA256 the script reads the package's dist.integrity from
# registry.npmjs.org and checks the tarball against it. That proves the download is intact and
# matches what npm published; pass OPENCODE_SHA256 from a source you control to pin it independently.
set -euo pipefail

version="${OPENCODE_VERSION:-}"
expected="${OPENCODE_SHA256:-}"
install_dir="${OPENCODE_INSTALL_DIR:-$HOME/.local/bin}"

if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$ ]]; then
  echo "OPENCODE_VERSION must be an exact version such as 2.6.6 (got '$version')." >&2
  exit 1
fi
if [ -n "$expected" ]; then
  if [[ ! "$expected" =~ ^[A-Fa-f0-9]{64}$ ]]; then
    echo "OPENCODE_SHA256 must be 64 hex characters." >&2
    exit 1
  fi
  expected="$(printf '%s' "$expected" | tr 'A-F' 'a-f')"
fi

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) echo "Unsupported operating system: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

is_musl() {
  [ "$os" = linux ] || return 1
  [ -f /etc/alpine-release ] && return 0
  local version
  version="$(ldd --version 2>&1 || true)"
  printf '%s' "$version" | grep -qi musl
}
supports_avx2() {
  [ "$arch" = x64 ] || return 1
  if [ "$os" = linux ]; then
    [ -r /proc/cpuinfo ] && grep -qiE '(^|[[:space:]])avx2([[:space:]]|$)' /proc/cpuinfo
  else
    [ "$(sysctl -n hw.optional.avx2_0 2>/dev/null || true)" = "1" ]
  fi
}

suffix=""
if [ "$arch" = x64 ] && ! supports_avx2; then
  suffix="-baseline"
fi
if is_musl; then
  suffix="${suffix}-musl"
fi
target="$os-$arch$suffix"
package="@opencode/cli-$target"
base="https://registry.npmjs.org/$package"
tarball_url="$base/-/cli-$target-$version.tgz"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if [ -n "$expected" ]; then
  echo "Using the pinned SHA-256 supplied by the caller."
else
  command -v jq >/dev/null 2>&1 || { echo "jq is required to read npm metadata." >&2; exit 1; }
  command -v openssl >/dev/null 2>&1 || { echo "openssl is required to verify npm dist.integrity." >&2; exit 1; }
  curl -fsSL --retry 3 -o "$work/meta.json" "$base/$version"
  expected_integrity="$(jq -r '.dist.integrity // empty' "$work/meta.json")"
  if [[ ! "$expected_integrity" =~ ^sha512-[A-Za-z0-9+/]+={0,2}$ ]]; then
    echo "No dist.integrity (sha512) for $package@$version in the npm registry metadata." >&2
    exit 1
  fi
fi

curl -fsSL --retry 3 -o "$work/opencode.tgz" "$tarball_url"

if [ -n "$expected" ]; then
  actual="$(sha256_of "$work/opencode.tgz")"
  if [ "$actual" != "$expected" ]; then
    echo "SHA-256 mismatch for OpenCode $version ($target tarball)." >&2
    echo "  expected: $expected" >&2
    echo "  actual:   $actual" >&2
    exit 1
  fi
  verified="SHA-256 $actual"
else
  actual_integrity="sha512-$(openssl dgst -sha512 -binary "$work/opencode.tgz" | openssl base64 -A)"
  if [ "$actual_integrity" != "$expected_integrity" ]; then
    echo "npm dist.integrity mismatch for OpenCode $version ($target tarball)." >&2
    echo "  expected: $expected_integrity" >&2
    echo "  actual:   $actual_integrity" >&2
    exit 1
  fi
  verified="dist.integrity $expected_integrity"
fi

mkdir -p "$work/extract"
tar -xzf "$work/opencode.tgz" -C "$work/extract" package/bin/opencode
binary="$work/extract/package/bin/opencode"
if [ ! -f "$binary" ] || [ -L "$binary" ]; then
  echo "OpenCode $version ($target tarball) does not contain a regular package/bin/opencode file." >&2
  exit 1
fi
mkdir -p "$install_dir"
install -m 0755 "$binary" "$install_dir/opencode"
echo "Installed OpenCode $version ($target), $verified, into $install_dir/opencode"
