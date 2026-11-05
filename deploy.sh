#!/bin/bash
# Test-gated deploy: engine/unit tests MUST pass before any wrangler deploy.
# Usage: ./deploy.sh [--staging]
set -e
cd "$(dirname "$0")"
FAIL=0
for t in app/*.test.js app/*.test.mjs; do
  out=$(node "$t" 2>&1) || { echo "TEST FAILURE in $t:"; echo "$out" | tail -15; FAIL=1; break; }
done
[ "$FAIL" = "1" ] && { echo "DEPLOY ABORTED - tests must pass first"; exit 1; }
for js in app/*.js; do node --check "$js" || exit 1; done
# parity guard: canonical JS lives in app/ and deploy copies app/* over public/*.
# A post-copy manifest (.sync-manifest) records what public/ held after the last
# deploy; a public JS that changed since then AND differs from app/ means someone
# edited the deploy copy - abort instead of silently losing the change.
MANIFEST=.sync-manifest
if [ -f "$MANIFEST" ]; then
  for js in app/*.js; do
    base=$(basename "$js")
    if [ -f "public/$base" ]; then
      recorded=$(awk -v b="$base" '$2==b {print $1}' "$MANIFEST")
      actual=$(sha256sum "public/$base" | cut -d' ' -f1)
      if [ -n "$recorded" ] && [ "$actual" != "$recorded" ] && ! cmp -s "$js" "public/$base"; then
        echo "DEPLOY ABORTED - public/$base was edited outside app/; merge the change into app/ first"
        exit 1
      fi
    fi
  done
fi
for f in app/*; do
  case "$f" in *.test.js|*.test.mjs) continue;; esac
  cp -r "$f" public/
done
# test files are never deploy assets; drop any already-copied ones from prior deploys
rm -f public/*.test.js public/*.test.mjs
# cache-bust static assets on every deploy: browsers and the service worker
# always pick up the current JS/CSS (placeholder in live.html is replaced)
ASSET_V=$(date +%s)
sed -i "s/v=__ASSET_V__/v=$ASSET_V/g; s/v=[0-9]\{9,\}/v=$ASSET_V/g" public/live.html public/index.html public/admin.html public/reset.html public/forgot.html public/recovery.html
# service worker cache name carries the deploy version (fresh cache per deploy)
# repeatable: replaces the __ASSET_V__ placeholder OR any previously baked version
sed -i "s/bijaycup-shell-[0-9A-Za-z_]*/bijaycup-shell-$ASSET_V/g" public/sw.js
: > "$MANIFEST.tmp"
for js in app/*.js; do
  base=$(basename "$js")
  case "$base" in *.test.js) continue;; esac
  echo "$(sha256sum "public/$base" | cut -d' ' -f1) $base" >> "$MANIFEST.tmp"
done
mv "$MANIFEST.tmp" "$MANIFEST"

# fail-closed target selection: an unknown/missing argument must NEVER deploy anywhere.
# Prod deploys additionally require Main's batch acceptance - the script refuses without --prod.
if [ "$1" = "--staging" ]; then
  echo "DEPLOY TARGET: staging (bijaycup-live-staging)"; npx wrangler deploy --env staging
elif [ "$1" = "--prod" ]; then
  echo "DEPLOY TARGET: PRODUCTION (bijaycup-live) - requires Main batch acceptance"; npx wrangler deploy
elif [ $# -eq 0 ]; then
  echo "DEPLOY REFUSED: no target given. Use ./deploy.sh --staging (or --prod only with Main batch acceptance)."; exit 1
else
  echo "DEPLOY REFUSED: unknown argument '$1'. Use --staging or --prod."; exit 1
fi
