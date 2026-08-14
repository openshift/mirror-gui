#!/bin/bash
set -e

APP_DATA="${STORAGE_DIR:-/app/data}"
for directory in configs operations logs cache mirrors/default catalog-data run; do
    mkdir -p "$APP_DATA/$directory"
done

# Podman forwards the published host port onto the container network,
# not onto 127.0.0.1 inside the container. Listen on all container interfaces
# unless the user set BIND_HOST. The host publish address is the isolation
# boundary.
if [ -z "${BIND_HOST:-}" ]; then
    export BIND_HOST=0.0.0.0
fi

exec "$@"
