# Docker Deploy

## Overview

One pipeline deploys every instance. The image is built **locally** (not on the
server), packaged with the deploy scripts, the compose file, the config files and
the secrets, and uploaded as a single archive. The server only loads the
pre-built image — no compiler, no npm, no build tools required.

```text
Local machine                    Server
------------                     ------
npm run build                    tar -xf tb-deploy-<project>.tar
docker build  -->  image.tar --> docker load
                  + compose   --> deploy.sh: dirs, secrets, config, DB, migrate
                  + config    --> docker compose up -d + wait for healthy
                  + .env
                  + scripts
```

The image contains only the runtime and the compiled application. Secrets
(`.env`), non-secret configuration (`config/*.config.jsonc`), uploads and logs
are host-side volumes.

**Production and test are the same deploy.** Same image build, same compose
file, same server script, same config mechanics. The single difference is
database initialization: a test instance whose database does not exist yet gets
one cloned from production (`--clone-from`) and anonymised, production never creates
a database implicitly.

## Setup (one time)

1. Copy the config template:

   ```batch
   copy docker\config\deploy.env.example docker\config\deploy.env
   ```

2. Fill in `docker\config\deploy.env`:

   | Variable | Description |
   | -------- | ----------- |
   | `PROJECT_NAME` | Production project: container, image tag and `/srv/*/<name>` |
   | `EXPOSE_PORT` | Port published on the host (the app listens on it too) |
   | `TEST_PROJECT` | Test project name (separate container and database) |
   | `TEST_PORT` | Port for the test instance |

3. Optional but recommended — set up key authentication so the deploy asks for
   nothing at all:

   ```batch
   type %USERPROFILE%\.ssh\id_rsa.pub | ssh vvlad1973@192.168.1.200 "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"
   ```

## Deploy

```batch
rem production
scripts\deploy\deploy-prod.bat vvlad1973@192.168.1.200

rem test instance (clones the production DB when the test one is missing)
scripts\deploy\deploy-test.bat vvlad1973@192.168.1.200

rem test instance with a fresh clone of the production DB
scripts\deploy\deploy-test.bat vvlad1973@192.168.1.200 --reset-db

rem test instance: anonymise the database it already has, without cloning
scripts\deploy\deploy-test.bat vvlad1973@192.168.1.200 --anonymize

rem redeploy without rebuilding (reuse dist/ and the saved image)
scripts\deploy\deploy-prod.bat vvlad1973@192.168.1.200 --no-build
```

Both wrappers call `scripts\deploy\deploy.bat <user@server> <prod|test>`, which
does the whole run:

1. `npm run build` — backend + frontend
2. `docker build` / `docker save` — image without `.env`, `config/` or `uploads/`
3. assembles the deploy package
4. **one `scp`** — uploads it (password prompt 1 of 2)
5. **one `ssh -tt`** — unpacks, deploys and cleans up (password prompt 2 of 2)

Two SSH connections is the minimum without key authentication: `scp` needs one,
and the deploy needs an interactive TTY so `sudo` can prompt on the server. With
a key installed there are no prompts at all.

### What deploy.sh does on the server

1. `docker load` + validates the image entrypoint. The image is named after its version,
   `<project>:<version>`; the version is the label `deploy.bat` sets from
   `git describe`
2. Creates the host layout:

   ```text
   /srv/app/<project>/
     docker-compose.yml     - copied verbatim from the repo template
     .env                   - COMPOSE variables (TB_*), generated
     env/.env               - application secrets, host-owned (:ro mount)
     config/*.config.jsonc  - non-secret config (:ro mount)
     config-backup/         - previous versions of replaced config files
     releases.log           - the last three versions that worked here
     rollback.sh            - returns the instance to one of them
   /srv/backup/<project>/   - the last three copies of the database (root only)
   /srv/logs/<project>/
   /srv/data/<project>/uploads/{media,scorm,templates}
   ```

3. Secrets — deployed only when missing; an existing `env/.env` is never
   overwritten (a differing shipped copy is saved as `env/.env.incoming`)
4. Config — refreshed from the package on **every** deploy, previous content
   kept under `config-backup/` and the diff printed
5. Database — the only instance-specific step (see below). When there are migrations to
   apply, a copy of the database is taken after the stop and before the first of them.
   Free space is checked while the previous version is still running; if the copy fails,
   that version is started again
6. `node dist/migrate.cjs` (the migrator built into drizzle-orm; drizzle-kit is not
   in the image) in a one-off container, before the app boots
7. `docker compose up -d`, then waits until the container reports **healthy**. Only then
   is the version written to `releases.log`; images of versions that are not on the list
   are removed

### Who can reach the port

The port is published on every address of the server unless told otherwise:

```batch
scripts\deploy\deploy-prod.bat vvlad1973@192.168.1.200 --bind 127.0.0.1
```

`127.0.0.1` leaves the application to nginx on the same server; do not choose it when the
proxy stands on another machine or people open the port directly. The address is kept in
`TB_BIND_IP`, so later deploys need no option. A deploy with `--domain`, which sets nginx up
on this server, chooses `127.0.0.1` itself; `--bind` has the last word.

### Who can reach the database

When PostgreSQL runs on the server itself, the deploy lets the containers of the instance
into **its** database under **its** role, and nowhere else:

```text
host  "<database>"  "<role>"  <subnet of the instance>  md5
```

Earlier deploys wrote `host all all <subnet> md5`; that line is replaced in place, lines of
other subnets are not touched. `pg_hba.conf` is copied beside itself first, as
`pg_hba.conf.before-<project>-<time>`. If the database does not answer with the narrow line,
the file is put back and the deploy goes on with a warning.

### Health check

The container is healthy while `GET /api/health` answers `200`, which means that the database
answers too; otherwise the answer is `503`. Docker does not restart an unhealthy container.

### Database initialization

| Case | What happens |
| ---- | ------------ |
| Production, DB exists | migrations only |
| Production, DB missing | deploy stops with the `createdb` command to run |
| Test, DB exists | migrations only (data preserved) |
| Test, DB missing | created, cloned from the production DB, migrations, anonymised |
| Test, `--reset-db` | dropped, then cloned as above |
| Test, `--anonymize` | migrations, then the existing data is anonymised in place |

A test instance shares no secret with production. Its database role, encryption keys and
session secret are created together with the database and stay the same afterwards; an
ordinary deploy takes nothing from the production secrets. If `SESSION_SECRET` is found
equal to the production one, it is replaced, and people signed in to the test instance
sign in again.

### Anonymising a test instance

`node dist/anonymize-clone.cjs` runs after the migrations and before the application
starts, in one transaction:

| Data | What it becomes |
| ---- | --------------- |
| Name, email, password of an account | «Участник 001», `user-001@example.invalid`, a password nobody knows |
| Accounts from `email.allowedRecipients` | name, email and password stay |
| Personnel key, LMS learner id | `K-001`; equal values stay equal |
| Organisation, unit, position | «Организация 1», «Подразделение 3»; equal values stay equal |
| Name and email in LMS passages | the same stand-in as the person's account |
| File name and warnings of LMS uploads | «Выгрузка 1.xlsx», empty |
| Assignment links, password reset tokens | removed |
| Telemetry package secrets | new ones: packages exported before stop reporting to this instance |
| Answers, comments, scenario traces, `participant_key` | not changed |

Titles people typed themselves — groups, saved slices, comments — are not changed: check
them if they may contain names.

**Before the run** put the accounts you use on the test instance into
`email.allowedRecipients` of `config/test.config.jsonc`: addresses or whole domains
(`"@example.com"`). The same list limits whom the instance may write to, and a deploy with
`--clone-from` stops when it is missing. Copies of the database taken before the run are
deleted with it: they hold the same people.

If the step fails, the application is not started, and `rollback.sh` refuses to start it
too. Fix the cause and deploy again: the step is repeated. The file
`/srv/app/<project>/.anonymize-pending` marks that state and keeps the keys the data is
encrypted with; do not delete it.

An LMS export uploaded before the anonymising and uploaded again after it creates new
participants: stand-ins are computed with another key.

## Configuration

Nothing configurable is baked into the image:

| What | Where on the host | Mount | Deploy behaviour |
| ---- | ----------------- | ----- | ---------------- |
| Secrets | `/srv/app/<project>/env/.env` | `/app/.env` (ro) | host-owned, never overwritten |
| Non-secret settings | `/srv/app/<project>/config/*.config.jsonc` | `/app/config` (ro) | refreshed from the repo every deploy |

Which file the app loads is set explicitly by compose (`CONFIG_FILE`):
`config/production.config.jsonc` for production, `config/test.config.jsonc` for
the test instance, both falling back to `config/config.jsonc`.

`NODE_ENV` alone cannot select it: the server bundle is built with `NODE_ENV`
folded to `"production"` (`scripts/build/build.ts`), which is what keeps the built app
in production mode wherever it runs. `CONFIG_FILE` is read at runtime, so it
always wins.

### The repo is the source of truth

Every deploy writes the shipped config files to the host, so a setting changed
upstream reaches the server without manual steps. Before replacing a host file
that differs, the deploy copies it to
`/srv/app/<project>/config-backup/<name>.<timestamp>` (five most recent kept) and
prints the diff.

Consequence: an ad-hoc edit made on the server survives only until the next
deploy. Carry a lasting change into `config/*.config.jsonc` in the repository.

Apply a settings change immediately, without a rebuild or a deploy:

```bash
cd /srv/app/test_builder
nano config/production.config.jsonc
docker compose restart
```

The entrypoint refuses to start when `/app/config` holds no config file — that
means the volume is missing or empty, not that the image is broken.

## Container management (on server)

```bash
cd /srv/app/test_builder

docker compose ps
docker compose logs -f
docker compose stop
docker compose start
docker compose restart
```

The compose service is named `app` in every instance; the container keeps the
project name (`docker exec test_builder ...` still works).

## Return to a previous version

```bash
# versions saved on this server, the current one is marked
sudo bash /srv/app/<project>/rollback.sh <project>

# switch
sudo bash /srv/app/<project>/rollback.sh <project> <version>
```

Only the image changes; uploads, secrets, settings and the database stay. The script waits
until the version reports healthy and puts the current one back when it does not.

Migrations have no way back. When the version does not know a migration that breaks older
code (a dropped or renamed column, a new required one), the script refuses, lists such
migrations and names the latest copy of the database.

The first deploy with this mechanism also saves the version it replaces, under the name
`unversioned-<image id>`.

## Restore the database from a copy

Everything entered after the copy was taken is lost. The name of a copy says which version
was about to be installed: `<database>-<time>-before-<version>.dump`.

```bash
cd /srv/app/<project>
sudo docker compose down

# keep the present state: it is the only way to undo this
sudo sh -c 'sudo -u postgres pg_dump -Fc <database> > /srv/backup/<project>/before-restore.bak'

sudo -u postgres dropdb <database>
sudo -u postgres createdb -O <role> <database>    # the role from DATABASE_URL
sudo sh -c 'sudo -u postgres pg_restore -d <database> < /srv/backup/<project>/<copy>.dump'

# the version that worked with that database, from releases.log
sudo sed -i 's|^TB_IMAGE=.*|TB_IMAGE=<project>:<version>|' .env
sudo docker compose up -d
```

## Remove an instance

```bash
sudo bash remove-instance.sh <project>
```

Removes the container, all its images and all host directories, **uploaded files
included**: the script shows how many there are and asks to type the name of the instance.
The database and its copies in `/srv/backup/<project>` are kept.

## Host directory permissions

The container runs as `nodejs` (UID/GID 1500). The `botadmins` group
gets read/write access to logs and data directories so that operators
can manage files without sudo:

```bash
sudo usermod -aG botadmins <your-username>
```

`env/.env` is the one file whose OWNER matters: it is mounted read-only at
`/app/.env` and read by the app, which runs as UID 1500 and belongs to neither
`root` nor `botadmins` inside the container. It must be `1500:botadmins 0640` —
with a root owner the read fails with `EACCES`, the entrypoint refuses to start
and the container restarts in a loop. The deploy seals ownership after every step
that writes the file, so a re-deploy repairs a file someone edited as root; the
manual fix is:

```bash
sudo chown 1500:botadmins /srv/app/<project>/env/.env
cd /srv/app/<project> && sudo docker compose up -d --force-recreate
```

Editing it in place (`nano`, `sed -i`) is safe only if the owner survives — a tool
that writes a temp file and renames it over the original leaves a root-owned file
behind.

## File structure

```text
docker/
  Dockerfile                  - image definition (nodejs user, gosu, entrypoint)
  Dockerfile.dockerignore     - excludes .env, config/ and uploads/ from the image; the build
                                context is the repository root, and docker reads this name
                                only when it stands beside the Dockerfile
  entrypoint.sh               - privilege drop + config check + app start
  config/
    deploy.env.example        - deploy config template
    deploy.env                - actual deploy config (NOT in git)
  templates/
    docker-compose.yml        - THE compose file, identical for every instance
    .env.example              - application secrets template

scripts/deploy/                 - deploy tooling (moved out of docker/, see below)
  deploy.bat                - build + upload + deploy (Windows), any instance
  deploy-prod.bat           - wrapper: production
  deploy-test.bat           - wrapper: test instance (DB cloned when missing)
  deploy.sh                 - server-side deploy, any instance
  run-deploy.sh             - CRLF fix + sudo wrapper (entry point on server)
  rollback.sh               - return to a previous version (copied to the server)
  remove-instance.sh        - remove an instance with its files
  create-admin.bat/.mjs     - create an administrator in a running container
  set-password.bat/.mjs     - reset a password in a running container
  backup/                   - superseded scripts, kept for reference only
```

## Environment variables

### deploy.env (deploy config, Windows side)

| Variable | Description |
| -------- | ----------- |
| `PROJECT_NAME` | Production project identifier |
| `EXPOSE_PORT` | Production port |
| `TEST_PROJECT` | Test project identifier |
| `TEST_PORT` | Test port |

### /srv/app/&lt;project&gt;/.env (compose variables, generated)

| Variable | Description |
| -------- | ----------- |
| `TB_PROJECT` | Container and hostname |
| `TB_IMAGE` | Image to run, `<project>:<version>`; changed by `rollback.sh` |
| `TB_PORT` | Published and internal port |
| `TB_BIND_IP` | Address the port is published on; empty means every address of the server |
| `TB_NODE_ENV` | `production` or `test` |
| `TB_CONFIG_FILE` | Config file the app loads |
| `TB_LOG_DIR`, `TB_DATA_DIR` | Host paths for logs and uploads |

### env/.env (application secrets)

| Variable | Description |
| -------- | ----------- |
| `DATABASE_URL` | PostgreSQL connection string |
| `SESSION_SECRET` | Session secret, random, 32 characters or more. The app does not start on an empty or template value; the deploy checks it before stopping the running version |
| `ENCRYPTION_PASSWORD` | Email encryption password |
| `ENCRYPTION_SALT` | Email encryption salt |
| `SUPERADMIN_EMAILS` | Superadmin accounts (comma-separated) |
| `SMTP_*` | Mail settings (optional) |

`PORT` and `NODE_ENV` are infra-controlled: compose sets them, and the deploy
strips them from this file so a stray value cannot move the listener.
