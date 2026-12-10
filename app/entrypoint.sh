#!/bin/sh
# dshxd entrypoint.
#
# Arguments replace the default startup, so `docker run <image> dsh --version` and
# `docker run -it <image> bash` behave as expected.
#
# Without arguments the image starts the console, which runs dsh behind the reverse proxy and
# serves its own page at /__admin/.
set -eu

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

exec node /app/admin/server.js
