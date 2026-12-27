// @vitest-environment node
/**
 * @module tests/deploy-scripts
 * @description Rehearsal of the server scripts of `scripts/deploy`: `deploy.sh`, `rollback.sh` and
 * `remove-instance.sh` really run, as root, inside a throw-away container of `node:24-slim` (the base
 * of our own image). `docker`, `sudo` and the PostgreSQL tools are replaced by stubs that keep their
 * state in files and write every call down, and `/srv` by a folder of the test (`SRV_ROOT`).
 *
 * Skipped where docker or the image is absent: the test never downloads anything.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const IMAGE = "node:24-slim";
const NAME = `tb-deploy-rehearsal-${process.pid}`;
const docker = (args: string[], input?: string) =>
  spawnSync("docker", args, { encoding: "utf8", input, timeout: 60_000 });
const available = docker(["image", "inspect", IMAGE]).status === 0;

/** Stubs of the programs the scripts call. `$FAKE` holds their state, `$FAKE/calls` — the log. */
const STUBS: Record<string, string> = {
  docker: `#!/bin/bash
echo "docker $*" >> "$FAKE/calls"
ref() { case "$1" in sha256:*) echo "$FAKE/ids/\${1#sha256:}" ;; *) echo "$FAKE/images/\${1//\\//_}" ;; esac; }
running() { cat "$FAKE/running" 2>/dev/null; }
case "$1" in
  load) printf '%s' "$(cat "$3")" > "$FAKE/images/$PROJECT:latest"; id="$(cut -d'|' -f1 "$3")"; cp "$3" "$FAKE/ids/$id" ;;
  tag) cp "$(ref "$2")" "$FAKE/images/$3" ;;
  rmi) shift; for r in "$@"; do rm -f "$FAKE/images/$r"; done ;;
  images) ls "$FAKE/images" | grep "^$PROJECT:" ;;
  image) # image inspect [-f format] ref
    r="\${@: -1}"; f="$(ref "$r")"; [ -f "$f" ] || exit 1
    case "$*" in *Labels*) cut -d'|' -f2 "$f" ;; *) echo "sha256:$(cut -d'|' -f1 "$f")" ;; esac ;;
  inspect)
    [ -n "$(running)" ] || exit 1
    case "$*" in
      *Health*) grep -qxF "$(running)" "$FAKE/sick" 2>/dev/null && echo unhealthy || echo healthy ;;
      *) echo "sha256:$(cut -d'|' -f1 "$(ref "$(running)")")" ;;
    esac ;;
  ps) [ -n "$(running)" ] && echo "$PROJECT"; true ;;
  network) echo "172.30.0.0/16" ;;
  run) case "$*" in
      *--pending-after*) cat "$FAKE/pending" 2>/dev/null ;;
      *--compare*) [ -f "$FAKE/compare-fails" ] && exit 1; cat "$FAKE/extra" 2>/dev/null ;;
      *_journal.json*) echo '{"entries":[]}' ;;
    esac; true ;;
  rm) rm -f "$FAKE/running" ;;
  compose) case "$2" in
      up) sed -n 's/^TB_IMAGE=//p' .env > "$FAKE/running" ;;
      down) rm -f "$FAKE/running" ;;
      run) case "$*" in
          *anonymize-clone*) echo "$OLD_ENCRYPTION_PASSWORD" > "$FAKE/old-key"; [ ! -f "$FAKE/anonymize-fails" ] ;;
          *migrate.cjs*) [ ! -f "$FAKE/migrate-fails" ] ;;
          *run-sql.cjs*) [ ! -f "$FAKE/connect-fails" ] ;;
        esac ;;
    esac ;;
esac`,
  sudo: `#!/bin/bash
[ "$1" = "-u" ] && shift 2
exec "$@"`,
  psql: `#!/bin/bash
echo "psql $*" >> "$FAKE/calls"
case "$*" in
  *"FROM pg_database WHERE"*) [ -f "$FAKE/no-db" ] || echo 1 ;;
  *pg_database_size*) echo 1000000 ;;
  *__drizzle_migrations*) echo 1700000000000 ;;
  *hba_file*) echo "$FAKE/pg_hba.conf" ;;
esac
[ -t 0 ] || cat >> "$FAKE/sql"
true`,
  createdb: `#!/bin/bash
echo "createdb $*" >> "$FAKE/calls"; rm -f "$FAKE/no-db"`,
  dropdb: `#!/bin/bash
echo "dropdb $*" >> "$FAKE/calls"; touch "$FAKE/no-db"`,
  pg_dump: `#!/bin/bash
echo "pg_dump $* running=[$(cat "$FAKE/running" 2>/dev/null)]" >> "$FAKE/calls"
echo "dump"; [ ! -f "$FAKE/dump-fails" ]`,
  nginx: "#!/bin/bash\ntrue",
  certbot: "#!/bin/bash\ntrue",
  df: `#!/bin/bash
echo Avail; cat "$FAKE/free" 2>/dev/null || echo 999999999999`,
  sleep: "#!/bin/bash\ntrue",
};

/** Run a script in the container; the case has its own `/srv` and its own state of the stubs. */
function bash(script: string, input?: string) {
  const r = docker(["exec", "-i", NAME, "bash", "-c", script], input);
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

let caseNo = 0;
/** A server with one instance `app`; helpers read and change its state. */
function server(options: { testConfig?: string } = {}) {
  const root = `/case${++caseNo}`;
  const env = `export FAKE=${root}/fake SRV_ROOT=${root}/srv PROJECT=app PATH=/stubs:$PATH; `;
  const sh = (script: string, input?: string) => bash(env + script, input);
  const config = options.testConfig ?? '{ "email": { "allowedRecipients": ["a@x.test"] } }';
  sh(`mkdir -p $FAKE/images $FAKE/ids $SRV_ROOT ${root}/pkg/config ${root}/pkg/env; touch $FAKE/calls
    cp /deploy/*.sh ${root}/pkg/; cp /compose.yml ${root}/pkg/docker-compose.yml
    echo '{}' > ${root}/pkg/config/production.config.jsonc
    cat > ${root}/pkg/config/test.config.jsonc
    printf 'DATABASE_URL=postgresql://u:p@h:5432/app\\nSESSION_SECRET=prod-secret-value\\n' > ${root}/pkg/env/.env`, config);
  return {
    sh,
    /** Deploy a build: id and version of the image. */
    deploy: (id: string, version: string, args = "", nodeEnv = "production") =>
      sh(`printf '%s' '${id}|${version}' > ${root}/pkg/image.tar; : > $FAKE/calls
        bash ${root}/pkg/deploy.sh app 8081 ${root}/pkg/image.tar ${nodeEnv} ${args}`),
    rollback: (args = "app") => sh(`: > $FAKE/calls; bash $SRV_ROOT/app/app/rollback.sh ${args}`),
    read: (file: string) => sh(`cat ${file} 2>/dev/null`).out,
    running: () => sh("cat $FAKE/running 2>/dev/null").out.trim(),
    calls: () => sh("cat $FAKE/calls").out.split("\n"),
    releases: () => sh("cut -f1 $SRV_ROOT/app/app/releases.log 2>/dev/null").out.split("\n").filter(Boolean),
    images: () => sh("ls $FAKE/images").out.split("\n").filter(Boolean),
    dumps: () => sh("ls $SRV_ROOT/backup/app 2>/dev/null").out.split("\n").filter(Boolean),
  };
}

// Every step is a call into a container; next to other runs one test takes well over the default 5 s.
describe.skipIf(!available)("скрипты выкатки", { timeout: 60_000 }, () => {
  beforeAll(() => {
    const dir = mkdtempSync(path.join(tmpdir(), "deploy-"));
    for (const sub of ["deploy", "stubs"]) mkdirSync(path.join(dir, sub));
    const lf = (text: string) => text.replace(/\r\n/g, "\n");
    for (const file of readdirSync("scripts/deploy").filter((f) => f.endsWith(".sh"))) {
      writeFileSync(path.join(dir, "deploy", file), lf(readFileSync(path.join("scripts/deploy", file), "utf8")));
    }
    for (const [name, text] of Object.entries(STUBS)) writeFileSync(path.join(dir, "stubs", name), `${lf(text)}\n`);
    writeFileSync(path.join(dir, "compose.yml"), lf(readFileSync("docker/templates/docker-compose.yml", "utf8")));
    docker(["run", "-d", "--rm", "--network", "none", "--name", NAME, IMAGE, "sleep", "900"]);
    docker(["cp", `${dir}/.`, `${NAME}:/`]);
    bash("chmod +x /stubs/*");
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
  afterAll(() => { docker(["rm", "-f", NAME]); });

  it("все скрипты разбираются bash", () => {
    expect(bash("for f in /deploy/*.sh; do bash -n $f || exit 1; done")).toEqual({ code: 0, out: "" });
  });

  describe("выкладка", () => {
    it("образ получает имя с версией, хранятся три последних рабочих", () => {
      const s = server();
      for (const n of [1, 2, 3, 4]) expect(s.deploy(`id${n}`, `v1.0.${n}`).code).toBe(0);
      expect(s.running()).toBe("app:v1.0.4");
      expect(s.releases()).toEqual(["v1.0.2", "v1.0.3", "v1.0.4"]);
      expect(s.images()).toEqual(["app:latest", "app:v1.0.2", "app:v1.0.3", "app:v1.0.4"]);
    });

    it("другая сборка той же версии не затирает прежний образ", () => {
      const s = server();
      s.deploy("idaaa", "v1.0.0");
      s.deploy("idbbb", "v1.0.0");
      expect(s.releases()).toEqual(["v1.0.0", "v1.0.0-idbbb"]);
    });

    it("версия, работавшая до появления списка, попадает в него: к ней есть куда вернуться", () => {
      const s = server();
      s.sh("echo -n 'old|' | tee $FAKE/images/app:latest > $FAKE/ids/old; echo app:latest > $FAKE/running");
      s.deploy("id2", "v2.0.0");
      expect(s.releases()).toEqual(["unversioned-old", "v2.0.0"]);
      expect(s.rollback("app unversioned-old").code).toBe(0);
      expect(s.running()).toBe("app:unversioned-old");
    });

    it("первая же выкладка со списком не поднялась — к работавшей версии всё равно есть возврат", () => {
      const s = server();
      s.sh("echo -n 'old|' | tee $FAKE/images/app:latest > $FAKE/ids/old; echo app:latest > $FAKE/running; echo app:v2.0.0 > $FAKE/sick");
      expect(s.deploy("id2", "v2.0.0").code).not.toBe(0);
      expect(s.rollback("app unversioned-old").code).toBe(0);
      expect(s.running()).toBe("app:unversioned-old");
    });

    it("образ, который не поднялся, в список не попадает", () => {
      const s = server();
      s.deploy("id1", "v1.0.1");
      s.sh("echo app:v1.0.2 > $FAKE/sick");
      expect(s.deploy("id2", "v1.0.2").code).not.toBe(0);
      expect(s.releases()).toEqual(["v1.0.1"]);
    });

    it("без новых миграций база не копируется", () => {
      const s = server();
      s.deploy("id1", "v1.0.1");
      expect(s.dumps()).toEqual([]);
    });

    it("перед миграциями снята копия: после остановки, с правами 600, хранятся три", () => {
      const s = server();
      s.sh("printf 'additive\\t0002_b\\t\\n' > $FAKE/pending");
      for (const n of [1, 2, 3, 4]) s.deploy(`id${n}`, `v1.0.${n}`);
      const calls = s.calls();
      const at = (part: string) => calls.findIndex((c) => c.includes(part));
      expect(calls[at("pg_dump")]).toBe("pg_dump -Fc app running=[]");
      expect(at("compose down")).toBeLessThan(at("pg_dump"));
      expect(at("pg_dump")).toBeLessThan(at("node dist/migrate.cjs >"));
      expect(s.dumps()).toHaveLength(3);
      expect(s.dumps().at(-1)).toContain("before-v1.0.4");
      expect(s.sh("stat -c %a $SRV_ROOT/backup/app/*").out).toBe("600\n600\n600\n");
    });

    it("нет места под копию — отказ, рабочая версия не остановлена", () => {
      const s = server();
      s.deploy("id1", "v1.0.1");
      s.sh("printf 'additive\\t0002_b\\t\\n' > $FAKE/pending; echo 10 > $FAKE/free");
      expect(s.deploy("id2", "v1.0.2").code).not.toBe(0);
      expect(s.running()).toBe("app:v1.0.1");
      expect(s.calls().some((c) => c.includes("compose down"))).toBe(false);
      expect(s.read("$SRV_ROOT/app/app/.env")).toContain("TB_IMAGE=app:v1.0.1");
    });

    it("копия не снялась — прежняя версия снова работает, миграций не было", () => {
      const s = server();
      s.deploy("id1", "v1.0.1");
      s.sh("printf 'additive\\t0002_b\\t\\n' > $FAKE/pending; touch $FAKE/dump-fails");
      expect(s.deploy("id2", "v1.0.2").code).not.toBe(0);
      expect(s.running()).toBe("app:v1.0.1");
      expect(s.dumps()).toEqual([]);
      expect(s.calls().some((c) => c.includes("node dist/migrate.cjs >"))).toBe(false);
    });
  });

  describe("кому виден порт приложения", () => {
    const bindIp = (s: ReturnType<typeof server>) => /^TB_BIND_IP=(.*)$/m.exec(s.read("$SRV_ROOT/app/app/.env"))?.[1];
    /** The host already has nginx and the certificate of the domain. */
    const published = () => {
      const s = server();
      s.sh(`mkdir -p /etc/nginx/conf.d /etc/letsencrypt/live/a.x.test $(dirname $FAKE)/pkg/nginx
        touch /etc/letsencrypt/live/a.x.test/fullchain.pem
        for n in http tls; do echo __PROXY_PORT__ > $(dirname $FAKE)/pkg/nginx/nginx-site-$n.conf; done`);
      return s;
    };
    const DOMAIN = "--domain a.x.test --certbot-email a@x.test";

    it("без домена порт открыт как раньше: в настройках ничего не появляется", () => {
      const s = server();
      expect(s.deploy("id1", "v1.0.1").code).toBe(0);
      expect(bindIp(s)).toBeUndefined();
    });

    it("с доменом порт виден только nginx на том же сервере", () => {
      const s = published();
      expect(s.deploy("id1", "v1.0.1", DOMAIN).code).toBe(0);
      expect(bindIp(s)).toBe("127.0.0.1");
    });

    it("адрес, записанный на сервере, следующая выкладка сохраняет", () => {
      const s = server();
      s.deploy("id1", "v1.0.1");
      s.sh("echo TB_BIND_IP=10.0.0.5 >> $SRV_ROOT/app/app/.env");
      expect(s.deploy("id2", "v1.0.2").code).toBe(0);
      expect(bindIp(s)).toBe("10.0.0.5");
    });

    it("--bind сильнее домена и записанного; не адрес — отказ до остановки", () => {
      const s = published();
      expect(s.deploy("id1", "v1.0.1", `${DOMAIN} --bind 0.0.0.0`).code).toBe(0);
      expect(bindIp(s)).toBe("0.0.0.0");
      expect(s.deploy("id2", "v1.0.2", "--bind everybody").code).not.toBe(0);
      expect(s.running()).toBe("app:v1.0.1");
    });
  });

  describe("доступ контейнера к базе: pg_hba.conf", () => {
    const OWN = 'host  "app"  "u"  172.30.0.0/16  md5';
    const OTHERS = [
      "local   all   postgres   peer",
      "host all all 127.0.0.1/32 scram-sha-256",
      "# host all all 172.30.0.0/16 md5",
      "host  all  all  172.31.0.0/16  md5",
      "host  all  all  172.30.0.0/24  md5",
      "host  other  other_role  172.30.0.0/16  md5",
    ];
    const withHba = (lines: string[]) => {
      const s = server();
      s.sh("cat > $FAKE/pg_hba.conf; chmod 640 $FAKE/pg_hba.conf", `${lines.join("\n")}\n`);
      return s;
    };
    const hba = (s: ReturnType<typeof server>) => s.read("$FAKE/pg_hba.conf").split("\n").filter(Boolean);
    const copies = (s: ReturnType<typeof server>) =>
      s.sh("ls $FAKE | grep '^pg_hba.conf.'").out.split("\n").filter(Boolean);

    it("новая строка называет свою базу и свою роль, чужие строки на месте", () => {
      const s = withHba(OTHERS);
      expect(s.deploy("id1", "v1.0.1").code).toBe(0);
      expect(hba(s)).toEqual([...OTHERS, OWN]);
    });

    it("прежняя широкая строка этой подсети заменена на том же месте; снята копия, права файла прежние", () => {
      const wide = "host  all  all  172.30.0.0/16  md5";
      const s = withHba([OTHERS[0], wide, ...OTHERS.slice(1)]);
      expect(s.deploy("id1", "v1.0.1").code).toBe(0);
      expect(hba(s)).toEqual([OTHERS[0], OWN, ...OTHERS.slice(1)]);
      expect(copies(s)).toHaveLength(1);
      expect(s.read(`$FAKE/${copies(s)[0]}`)).toContain(wide);
      expect(s.sh("stat -c %a $FAKE/pg_hba.conf").out.trim()).toBe("640");
    });

    it("повторная выкладка файл не трогает и копий не прибавляет", () => {
      const s = withHba(OTHERS);
      s.deploy("id1", "v1.0.1");
      const before = [hba(s), copies(s)];
      expect(s.deploy("id2", "v1.0.2").code).toBe(0);
      expect([hba(s), copies(s)]).toEqual(before);
      expect(s.calls().some((c) => c.includes("pg_reload_conf"))).toBe(false);
    });

    it("с новой строкой база не ответила — прежний файл возвращён, выкладка продолжается", () => {
      const wide = "host  all  all  172.30.0.0/16  md5";
      const s = withHba([...OTHERS, wide]);
      s.sh("touch $FAKE/connect-fails");
      const r = s.deploy("id1", "v1.0.1");
      expect(r.code).toBe(0);
      expect(r.out).toContain("pg_hba.conf");
      expect(hba(s)).toEqual([...OTHERS, wide]);
      expect(s.running()).toBe("app:v1.0.1");
    });
  });

  describe("стенд, копия рабочей базы", () => {
    const stand = (testConfig?: string) => {
      const s = server({ testConfig });
      s.sh(`mkdir -p $SRV_ROOT/app/prod/env
        printf 'DATABASE_URL=postgresql://u:p@h:5432/prod\\nSESSION_SECRET="prod-secret-value"\\nENCRYPTION_PASSWORD=pp\\nENCRYPTION_SALT=ss\\n' > $SRV_ROOT/app/prod/env/.env`);
      return s;
    };
    const secret = (s: ReturnType<typeof server>) => /^SESSION_SECRET=(.*)$/m.exec(s.read("$SRV_ROOT/app/app/env/.env"))![1];

    it.each([
      ["нет списка", "{}"],
      ["null", '{ "email": { "allowedRecipients": null } }'],
      ["список закомментирован", '{ "email": {\n // "allowedRecipients": ["a@x.test"]\n } }'],
    ])("получатели писем не ограничены (%s) — отказ, рабочая версия не остановлена", (_case, config) => {
      const s = stand(config);
      const r = s.deploy("id1", "v1.0.1", "--clone-from prod", "test");
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("allowedRecipients");
      expect(s.calls().some((c) => c.includes("compose down"))).toBe(false);
    });

    it("секрет сессии, общий с источником, заменяется своим и дальше не меняется", () => {
      const s = stand();
      expect(s.deploy("id1", "v1.0.1", "--clone-from prod", "test").code).toBe(0);
      const own = secret(s);
      expect(own).toMatch(/^[0-9a-f]{64}$/);
      s.deploy("id2", "v1.0.2", "--clone-from prod", "test");
      expect(secret(s)).toBe(own);
    });

    it("временная копия при клонировании удаляется и при сбое", () => {
      const s = stand();
      s.sh("touch $FAKE/no-db $FAKE/dump-fails");
      expect(s.deploy("id1", "v1.0.1", "--clone-from prod", "test").code).not.toBe(0);
      expect(s.sh("ls /tmp | grep pg_dump").out).toBe("");
      // Half a copy must not pass for the stand's database next time.
      expect(s.calls()).toContain("dropdb --if-exists app");
    });

    const env = (s: ReturnType<typeof server>) => s.read("$SRV_ROOT/app/app/env/.env");
    const at = (s: ReturnType<typeof server>, part: string) => s.calls().findIndex((c) => c.includes(part));
    const pending = (s: ReturnType<typeof server>) => s.sh("ls $SRV_ROOT/app/app/.anonymize-pending 2>/dev/null").out !== "";
    const clone = () => {
      const s = stand();
      s.sh("touch $FAKE/no-db");
      return s;
    };

    it("новая копия: свои ключи и своя роль базы, обезличивание после миграций и до запуска", () => {
      const s = clone();
      expect(s.deploy("id1", "v1.0.1", "--clone-from prod", "test").code).toBe(0);
      expect(env(s)).toMatch(/^DATABASE_URL=postgresql:\/\/app:[0-9a-f]{64}@h:5432\/app$/m);
      expect(env(s)).toMatch(/^ENCRYPTION_PASSWORD=[0-9a-f]{64}$/m);
      expect(env(s)).toMatch(/^ENCRYPTION_SALT=[0-9a-f]{64}$/m);
      expect(s.read("$FAKE/old-key").trim()).toBe("pp");
      expect(s.read("$FAKE/sql")).toContain('CREATE ROLE "app"');
      expect(at(s, "node dist/migrate.cjs >")).toBeLessThan(at(s, "dist/anonymize-clone.cjs --database app --source-database prod"));
      expect(at(s, "dist/anonymize-clone.cjs")).toBeLessThan(at(s, "compose up"));
      expect(s.running()).toBe("app:v1.0.1");
      expect(pending(s)).toBe(false);
    });

    it("обычная выкладка стенда ключи не меняет, из рабочего экземпляра ничего не берёт и не обезличивает", () => {
      const s = clone();
      s.deploy("id1", "v1.0.1", "--clone-from prod", "test");
      const before = env(s);
      expect(s.deploy("id2", "v1.0.2", "--clone-from prod", "test").code).toBe(0);
      expect(env(s)).toBe(before);
      expect(at(s, "anonymize-clone")).toBe(-1);
    });

    it("обезличивание не прошло — приложение не запущено; следующая выкладка повторяет его с теми же ключами", () => {
      const s = clone();
      s.sh("touch $FAKE/anonymize-fails");
      expect(s.deploy("id1", "v1.0.1", "--clone-from prod", "test").code).not.toBe(0);
      expect(s.running()).toBe("");
      expect(pending(s)).toBe(true);
      const key = /^ENCRYPTION_PASSWORD=.*$/m.exec(env(s))![0];

      s.sh("rm $FAKE/anonymize-fails $FAKE/old-key");
      expect(s.deploy("id2", "v1.0.2", "--clone-from prod", "test").code).toBe(0);
      expect(s.read("$FAKE/old-key").trim()).toBe("pp");
      expect(env(s)).toContain(key);
      expect(s.running()).toBe("app:v1.0.2");
      expect(pending(s)).toBe(false);
    });

    it("--anonymize: существующий стенд обезличен на месте, прежние копии базы удалены", () => {
      const s = stand();
      // Secrets derived from the production instance, as on the stand that exists today.
      s.sh("rm $(dirname $FAKE)/pkg/env/.env");
      s.deploy("id1", "v1.0.1", "--clone-from prod", "test");
      expect(env(s)).toContain("ENCRYPTION_PASSWORD=pp");
      expect(at(s, "anonymize-clone")).toBe(-1);

      s.sh("printf 'additive\\t0002_b\\t\\n' > $FAKE/pending");
      expect(s.deploy("id2", "v1.0.2", "--clone-from prod --anonymize", "test").code).toBe(0);
      expect(s.read("$FAKE/old-key").trim()).toBe("pp");
      expect(env(s)).not.toContain("ENCRYPTION_PASSWORD=pp");
      expect(env(s)).toMatch(/^DATABASE_URL=postgresql:\/\/app:[0-9a-f]{64}@h:5432\/app$/m);
      expect(at(s, "createdb")).toBe(-1);
      expect(at(s, "dropdb")).toBe(-1);
      expect(s.dumps()).toEqual([]);
      expect(s.running()).toBe("app:v1.0.2");
    });

    it("--anonymize без --clone-from отклонён: рабочий экземпляр обезличить нельзя", () => {
      const s = server();
      s.deploy("id1", "v1.0.1");
      expect(s.deploy("id2", "v1.0.2", "--anonymize").code).not.toBe(0);
      expect(s.running()).toBe("app:v1.0.1");
    });

    it("пока стенд не обезличен, возврат версии его не запускает", () => {
      const s = clone();
      s.deploy("id1", "v1.0.1", "--clone-from prod", "test");
      s.sh("touch $FAKE/anonymize-fails");
      s.deploy("id2", "v1.0.2", "--clone-from prod --anonymize", "test");
      expect(s.rollback("app v1.0.1").code).not.toBe(0);
      expect(s.running()).toBe("");
    });
  });

  describe("возврат версии", () => {
    const three = () => {
      const s = server();
      for (const n of [1, 2, 3]) s.deploy(`id${n}`, `v1.0.${n}`);
      return s;
    };

    it("без версии — список и текущая", () => {
      const s = three();
      const r = s.rollback();
      expect(r.code).toBe(0);
      for (const v of ["v1.0.1", "v1.0.2", "v1.0.3"]) expect(r.out).toContain(v);
      expect(r.out).toMatch(/v1\.0\.3.*current/);
      expect(s.running()).toBe("app:v1.0.3");
    });

    it("нет такой версии — отказ, ничего не тронуто", () => {
      const s = three();
      expect(s.rollback("app v9.9.9").code).not.toBe(0);
      expect(s.running()).toBe("app:v1.0.3");
      expect(s.calls().some((c) => c.includes("compose"))).toBe(false);
    });

    it("необратимая миграция — отказ, названы миграции и копия базы", () => {
      const s = server();
      s.deploy("id1", "v1.0.1");
      s.sh("printf 'additive\\t0002_b\\t\\n' > $FAKE/pending");
      s.deploy("id2", "v1.0.2");
      s.sh("printf 'additive\\t0002_b\\t\\ndestructive\\t0003_c\\tDROP COLUMN\\n' > $FAKE/extra");
      const r = s.rollback("app v1.0.1");
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("0003_c");
      expect(r.out).toContain("before-v1.0.2.dump");
      expect(s.running()).toBe("app:v1.0.2");
    });

    it("список миграций не прочитался — отказ", () => {
      const s = three();
      s.sh("touch $FAKE/compare-fails");
      expect(s.rollback("app v1.0.2").code).not.toBe(0);
      expect(s.running()).toBe("app:v1.0.3");
    });

    it("переключает образ; секреты, настройки и базу не трогает", () => {
      const s = three();
      const before = s.sh("cat $SRV_ROOT/app/app/env/.env $SRV_ROOT/app/app/config/*").out;
      s.sh("printf 'additive\\t0002_b\\t\\n' > $FAKE/extra");
      expect(s.rollback("app v1.0.2").code).toBe(0);
      expect(s.running()).toBe("app:v1.0.2");
      expect(s.sh("cat $SRV_ROOT/app/app/env/.env $SRV_ROOT/app/app/config/*").out).toBe(before);
      expect(s.calls().some((c) => /psql|dropdb|pg_dump/.test(c))).toBe(false);
      // The version in use is the newest of the working ones: the next deploy must not discard it.
      expect(s.releases()).toEqual(["v1.0.1", "v1.0.3", "v1.0.2"]);
    });

    it("прежняя версия не поднялась — возвращается текущая", () => {
      const s = three();
      s.sh("echo app:v1.0.1 > $FAKE/sick");
      expect(s.rollback("app v1.0.1").code).not.toBe(0);
      expect(s.running()).toBe("app:v1.0.3");
      expect(s.read("$SRV_ROOT/app/app/.env")).toContain("TB_IMAGE=app:v1.0.3");
    });
  });

  describe("удаление экземпляра", () => {
    const remove = (s: ReturnType<typeof server>, typed: string, name = "app") =>
      s.sh(`bash /deploy/remove-instance.sh ${name}`, `${typed}\n`);

    it("неверное имя — ничего не удалено; число загруженных файлов показано", () => {
      const s = server();
      s.deploy("id1", "v1.0.1");
      s.sh("touch $SRV_ROOT/data/app/uploads/media/{a,b,c}");
      const r = remove(s, "y");
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/3 uploaded file/);
      expect(s.running()).toBe("app:v1.0.1");
      expect(s.sh("ls $SRV_ROOT/data/app/uploads/media | wc -l").out.trim()).toBe("3");
    });

    it("имя введено целиком — удалены контейнер, все образы и папки; база и копии остались", () => {
      const s = server();
      s.sh("printf 'additive\\t0002_b\\t\\n' > $FAKE/pending");
      s.deploy("id1", "v1.0.1");
      expect(remove(s, "app").code).toBe(0);
      expect(s.running()).toBe("");
      expect(s.images()).toEqual([]);
      expect(s.sh("ls $SRV_ROOT/app $SRV_ROOT/data $SRV_ROOT/logs | grep -c '^app$'").out.trim()).toBe("0");
      expect(s.dumps()).toHaveLength(1);
    });

    it("имя, уводящее в другую папку, отклонено", () => {
      const s = server();
      expect(remove(s, "../app", "../app").code).not.toBe(0);
    });
  });
});
