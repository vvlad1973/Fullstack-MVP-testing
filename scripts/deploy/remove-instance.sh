#!/bin/bash
# =============================================================================
# remove-instance.sh - remove an instance from the server: container, images and
# all of its host directories, UPLOADED FILES INCLUDED. Works for any instance
# (production, test, mirror) — the layout is identical, so the project name is the
# only input. To go back to a previous version use rollback.sh instead.
#
# Usage: sudo bash remove-instance.sh <project>
#
# The DATABASE and its copies (/srv/backup/<project>) ARE NOT TOUCHED: dropping
# them is a separate, deliberate act
#   sudo -u postgres dropdb <db>
# =============================================================================

set -euo pipefail

PROJECT_NAME="${1:?Usage: sudo bash remove-instance.sh <project>}"

# The name becomes a path for `rm -rf`: nothing but a plain name is accepted.
[[ "${PROJECT_NAME}" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || { echo "Not an instance name: ${PROJECT_NAME}"; exit 1; }
[ "$EUID" -ne 0 ] && { echo "Run with root privileges: sudo bash $0 $*"; exit 1; }

SRV_ROOT="${SRV_ROOT:-/srv}"
APP_DIR="${SRV_ROOT}/app/${PROJECT_NAME}"
LOG_DIR="${SRV_ROOT}/logs/${PROJECT_NAME}"
DATA_DIR="${SRV_ROOT}/data/${PROJECT_NAME}"

UPLOADED=0
[ -d "${DATA_DIR}" ] && UPLOADED="$(find "${DATA_DIR}" -type f | wc -l | tr -d '[:space:]')"

echo "=== Removing the instance ${PROJECT_NAME} ==="
echo ""
echo "Will be deleted, with no way back:"
echo "  - Container and all images of ${PROJECT_NAME}"
echo "  - App directory:  ${APP_DIR}   (compose, secrets, config)"
echo "  - Log directory:  ${LOG_DIR}"
echo "  - Data directory: ${DATA_DIR}  (${UPLOADED} uploaded file(s))"
echo ""
echo "The database and its copies in ${SRV_ROOT}/backup/${PROJECT_NAME} are kept."
echo ""
read -r -p "Type the name of the instance to confirm: " TYPED || TYPED=""
if [ "${TYPED}" != "${PROJECT_NAME}" ]; then
    echo "The name does not match. Nothing was deleted."
    exit 1
fi

# Prefer compose so the network and any one-off containers go too.
if [ -f "${APP_DIR}/docker-compose.yml" ]; then
    echo "Stopping compose project..."
    (cd "${APP_DIR}" && docker compose down --remove-orphans) || true
fi

if docker ps -a --format '{{.Names}}' | grep -qxF "${PROJECT_NAME}"; then
    echo "Removing container..."
    docker rm -f "${PROJECT_NAME}" || true
fi

echo "Removing images..."
docker images --format '{{.Repository}}:{{.Tag}}' "${PROJECT_NAME}" | while read -r image; do
    docker rmi "${image}" < /dev/null || true
done

for dir in "${APP_DIR}" "${LOG_DIR}" "${DATA_DIR}"; do
    if [ -d "${dir}" ]; then
        echo "Removing ${dir}..."
        rm -rf "${dir}"
    fi
done

echo ""
echo "=== ${PROJECT_NAME} removed ==="
echo "Database left intact. To drop it as well:"
echo "  sudo -u postgres dropdb <database>"
