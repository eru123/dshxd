#!/bin/sh
# dshxd entrypoint.
#
# Arguments replace the default startup, so `docker run <image> dsh --version` and
# `docker run -it <image> bash` behave as expected.
#
# Without arguments the image starts in the mode matching its variant: the admin variant runs
# the admin console (which also manages the dsh process), every other variant runs the
# standalone supervisor. DSHXD_MODE overrides that choice.
set -eu

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

mode="${DSHXD_MODE:-}"
if [ -z "$mode" ]; then
  if [ "${DSHXD_VARIANT:-slim}" = "admin" ]; then
    mode="admin"
  else
    mode="standalone"
  fi
fi

case "$mode" in
  standalone)
    exec node /app/standalone.js
    ;;
  admin)
    exec node /app/admin/server.js
    ;;
  *)
    echo "dshxd: unknown DSHXD_MODE \"${mode}\" (expected standalone or admin)" >&2
    exit 1
    ;;
esac
