#!/bin/sh
set -eu
cd "$(dirname "$0")"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
node install.js "$@"
