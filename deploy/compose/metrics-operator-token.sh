#!/bin/sh
# Write the `/metrics` operator bearer that the base compose suite shares
# between cognia-server and Prometheus (`--profile observability`). Run it once
# before `docker compose --profile server --profile observability up`; an
# existing token is kept unless `--rotate` is given. The production overlay
# reads its own file from COGNIA_SECRET_ROOT instead.
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
dir=${COGNIA_OPERATOR_SECRETS_DIR:-./secrets}
# Compose resolves a relative path against this directory; so does this script.
case $dir in
  /*) ;;
  *) dir=$here/$dir ;;
esac
file=$dir/metrics-operator-token

case ${1:-} in
  '') ;;
  --rotate) rm -f "$file" ;;
  *)
    echo "usage: $0 [--rotate]" >&2
    exit 2
    ;;
esac

if [ -s "$file" ]; then
  echo "kept $file"
  exit 0
fi

mkdir -p "$dir"
tmp=$(mktemp "$dir/.metrics-operator-token.XXXXXX")
trap 'rm -f "$tmp"' EXIT
openssl rand -hex 32 >"$tmp"
# Prometheus runs as `nobody` and cognia-server as its own user; both read it.
chmod 0644 "$tmp"
mv "$tmp" "$file"
trap - EXIT
echo "wrote $file"
# cognia-server reads the file on every scrape; Prometheus's secret stays bound
# to the file it started with.
echo "after --rotate, recreate Prometheus: docker compose --profile observability up -d --force-recreate prometheus"
