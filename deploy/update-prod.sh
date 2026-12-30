#!/usr/bin/env bash
# Sync foundry-wanderersguide-import into the vps-unwh Foundry user data tree.
# Run on the host from the git clone:
#   bash deploy/update-prod.sh
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DST="${DST:-/srv/foundry/data/Data/modules/foundry-wanderersguide-import}"

cd "$SRC"
git pull --ff-only origin main

# Strip UTF-8 BOM if present (Foundry JSON.parse rejects it).
if test -f "$SRC/module.json"; then
  sed -i '1s/^\xEF\xBB\xBF//' "$SRC/module.json"
fi

mkdir -p "$DST"
rsync -a --delete --delete-excluded \
  --exclude '.git/' \
  --exclude '.gitignore' \
  --exclude '.github/' \
  --exclude 'deploy/' \
  --exclude 'db/' \
  --exclude 'docs/' \
  --exclude 'manifests/' \
  --exclude 'modules/' \
  --exclude 'release-source/' \
  --exclude 'test/' \
  --exclude 'tools/' \
  --exclude 'node_modules/' \
  --exclude 'capture-*.json' \
  --exclude 'package.json' \
  --exclude 'package-lock.json' \
  "$SRC/" "$DST/"

test -f "$DST/module.json"
grep -q '"foundry-wanderersguide-import"' "$DST/module.json"

docker restart foundry-vtt
sleep 8
docker ps --filter name=foundry-vtt --format '{{.Names}} {{.Status}}'