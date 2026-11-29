#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP is not set}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
work="$RUNNER_TEMP/desktop-smoke"
mkdir -p "$work"

pnpm --filter @cairn/web build
pnpm --filter @xiechimon/cairn build
pnpm --filter @xiechimon/cairn-cli build
node apps/server/scripts/stage-web.mjs
mkdir -p apps/tsnet-sidecar/dist
(cd apps/tsnet-sidecar && CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags '-s -w' -o dist/tsnet-sidecar-darwin-arm64 .)
pnpm --filter @cairn/desktop stage-server
pnpm --filter @cairn/desktop stage-runner
pnpm --filter @cairn/desktop stage-agent-desktop
pnpm --filter @cairn/desktop stage-agent-browser
test -f apps/desktop/server/tsnet-sidecar-darwin-arm64

apps/desktop/scripts/new-signing-certificate.sh "$work/throwaway" 'Cairn CI Throwaway' 2
GITHUB_ENV="$work/signing.env" apps/desktop/scripts/import-signing-identity.sh \
  "$work/throwaway/signing.p12" "$work/throwaway/p12-password" "$work/throwaway/signing.cert.pem"
set -a
. "$work/signing.env"
set +a

(cd apps/desktop && node build.mjs && CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --mac zip --arm64)
mkdir -p "$work/app"
ditto -x -k apps/desktop/release/Cairn-*-mac-arm64.zip "$work/app"
(cd apps/desktop && node scripts/check-signature.mjs "$work/throwaway/signing.cert.pem" "$work/app/Cairn.app")

(cd apps/desktop && node scripts/smoke-mac.mjs "$work/app/Cairn.app" "$work/smoke.png")

prev_tag=$(node scripts/ops/last-desktop-release.mjs "$GITHUB_REPOSITORY")
test -n "$prev_tag"
gh release download "$prev_tag" -p 'Cairn-*-arm64.zip' --dir "$work/prev" --clobber
mkdir -p "$work/prev-app"
ditto -x -k "$work"/prev/Cairn-*-arm64.zip "$work/prev-app"
node scripts/smoke/post-install.mjs --app "$work/app/Cairn.app" --prev-app "$work/prev-app/Cairn.app" --evidence "$work/evidence"
