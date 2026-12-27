#!/bin/bash
# =============================================================================
# rollback.sh - return an instance to a version that has already worked here.
#
# Usage (deploy.sh keeps a copy of this script in the instance folder):
#   sudo bash /srv/app/<project>/rollback.sh <project>             list the versions
#   sudo bash /srv/app/<project>/rollback.sh <project> <version>   switch to one
#
# Only the image changes. Uploaded files, secrets, settings and the DATABASE stay
# as they are: migrations have no way back. So a version that does not know a
# migration which broke older code (a dropped or renamed column and the like) is
# refused, and the copy of the database taken before that deploy is named instead.
# =============================================================================

set -euo pipefail

PROJECT_NAME="${1:?Usage: sudo bash rollback.sh <project> [version]}"
VERSION="${2:-}"

[[ "${PROJECT_NAME}" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || { echo "Not an instance name: ${PROJECT_NAME}"; exit 1; }
[ "$EUID" -ne 0 ] && { echo "Run with root privileges: sudo bash $0 $*"; exit 1; }

SRV_ROOT="${SRV_ROOT:-/srv}"
APP_DIR="${SRV_ROOT}/app/${PROJECT_NAME}"
BACKUP_DIR="${SRV_ROOT}/backup/${PROJECT_NAME}"
COMPOSE_ENV="${APP_DIR}/.env"
RELEASES="${APP_DIR}/releases.log"

error() { echo "[rollback] $*" >&2; exit 1; }
info()  { echo "[rollback] $*"; }

[ -f "${COMPOSE_ENV}" ] || error "No instance ${PROJECT_NAME} on this server: ${COMPOSE_ENV} not found."
[ -s "${RELEASES}" ] || error "No saved versions: ${RELEASES} is missing or empty."

CURRENT_IMAGE="$(sed -n 's/^TB_IMAGE=//p' "${COMPOSE_ENV}" | tr -d '\r')"
CURRENT="${CURRENT_IMAGE#"${PROJECT_NAME}:"}"

if [ -z "${VERSION}" ]; then
    echo "Versions of ${PROJECT_NAME} saved on this server:"
    while IFS=$'\t' read -r version deployed; do
        mark=""
        [ "${version}" = "${CURRENT}" ] && mark="   <- current"
        echo "  ${version}   ${deployed}${mark}"
    done < "${RELEASES}"
    echo "To switch: sudo bash $0 ${PROJECT_NAME} <version>"
    exit 0
fi

[ ! -f "${APP_DIR}/.anonymize-pending" ] || \
    error "The database of ${PROJECT_NAME} still holds real people: the anonymising has not finished. Deploy again."
TARGET_IMAGE="${PROJECT_NAME}:${VERSION}"
cut -f1 "${RELEASES}" | grep -qxF -- "${VERSION}" || error "No saved version ${VERSION}. Run without a version to see the list."
[ "${VERSION}" != "${CURRENT}" ] || error "${VERSION} is already the current version."
docker image inspect "${TARGET_IMAGE}" > /dev/null 2>&1 || error "The image ${TARGET_IMAGE} is no longer on this server."

# ---------------------------------------------------------------------------
# Which migrations does the current version have that the target does not know?
# ---------------------------------------------------------------------------
JOURNAL="$(mktemp)"
trap 'rm -f "${JOURNAL}"' EXIT
docker run --rm --entrypoint cat "${TARGET_IMAGE}" /app/drizzle/meta/_journal.json > "${JOURNAL}" || \
    error "Cannot read the migration journal of ${VERSION}. Nothing was changed."
chmod 644 "${JOURNAL}"
EXTRA="$(docker run --rm -v "${JOURNAL}:/tmp/journal.json:ro" --entrypoint node "${CURRENT_IMAGE}" \
         dist/migrate.cjs --compare /tmp/journal.json)" || \
    error "Cannot compare the migrations of ${CURRENT} and ${VERSION}. Nothing was changed."

if grep -q '^destructive' <<< "${EXTRA}"; then
    LAST_DUMP="$(ls -1t "${BACKUP_DIR}"/*.dump 2>/dev/null | head -n1 || true)"
    {
        echo "[rollback] ${VERSION} cannot work on the present database. Migrations it does not know:"
        grep '^destructive' <<< "${EXTRA}" | while IFS=$'\t' read -r _ tag reasons; do echo "  ${tag}: ${reasons}"; done
        echo "Nothing was changed. The latest copy of the database: ${LAST_DUMP:-none, look in ${BACKUP_DIR}}"
        echo "Restoring it loses everything entered since; the steps are in docker/README.md."
    } >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# Switch and wait for health; on failure put the current version back.
# ---------------------------------------------------------------------------
cd "${APP_DIR}"

# Write through the file, never replace it: the owner and the mode must survive.
start_image() {
    local text
    text="$(sed "s|^TB_IMAGE=.*|TB_IMAGE=$1|" "${COMPOSE_ENV}")"
    printf '%s\n' "${text}" > "${COMPOSE_ENV}"
    docker compose up -d
}
healthy() {
    local status
    for _ in $(seq 1 60); do
        status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${PROJECT_NAME}" 2>/dev/null || true)"
        case "${status}" in healthy|none) return 0 ;; esac
        sleep 5
    done
    return 1
}

info "Switching ${PROJECT_NAME}: ${CURRENT} -> ${VERSION}"
if ! { start_image "${TARGET_IMAGE}" && healthy; }; then
    docker compose logs --tail 30 || true
    info "${VERSION} did not start. Returning ${CURRENT}..."
    start_image "${CURRENT_IMAGE}" && healthy || error "${CURRENT} did not start either: the instance is DOWN."
    error "${VERSION} did not start; ${CURRENT} is running again."
fi

# The version in use goes last: a deploy keeps the last three.
LINES="$(awk -F'\t' -v v="${VERSION}" '$1 != v' "${RELEASES}")"
{ [ -z "${LINES}" ] || printf '%s\n' "${LINES}"; printf '%s\t%s\n' "${VERSION}" "$(date -Iseconds)"; } > "${RELEASES}"
info "${VERSION} is running. The database was not changed."
