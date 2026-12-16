"""Read a ZZZKR backup and, optionally, load it into a new (empty) Worker.

Two kinds of backup:

  --run R2-FOLDER-NAME        a daily backup in R2 (needs --private-key and the
                              cryptography package). It is a folder in the bucket:
                              manifest.json plus part-NNNN.enc files, each gzip +
                              AES-256-GCM with its own key wrapped with your RSA
                              public key, so only your private key can read it.
  --file backup.json          the file from Settings > Data and privacy > Download backup.

The Zeekr account and app keys inside stay encrypted with the Worker's DATA_KEY,
so the target Worker must use the same DATA_KEY (setup.mjs does that when you
point it at the same keys folder).

Examples (from the cloudflare folder):

  # decrypt a daily backup to a file
  python3 -I tools/restore_backup.py --run zzzkr-20261129-0753 --bucket zzzkr-backups \\
      --private-key ~/zzzkr-keys/zzzkr/r2-backup-private.pem --out backup.json

  # load a backup into a new Worker that has no data yet and no Access in front
  python3 -I tools/restore_backup.py --file backup.json \\
      --upload https://zzzkr2.example.workers.dev --worker zzzkr2

With --worker, the tool sets a one-time IMPORT_TOKEN on that Worker, uploads,
reloads, and deletes the token again (also when something fails).
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

SHELL = sys.platform == "win32"  # npx is a .cmd file on Windows; arguments are validated below
UA = "zzzkr-restore/1.2"
# Wrangler must never write secret request bodies to its logs.
ENV = {**os.environ, "WRANGLER_LOG_SANITIZE": "true", "NO_COLOR": "1", "FORCE_COLOR": "0"}
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$")
RUN_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,60}-\d{8}-\d{4}(?:\d{5}-[a-f0-9]{32})?$")
# Every table a ZZZKR Cloudflare backup holds (DATA_TABLES in src/db.ts); a backup missing one is incomplete.
BACKUP_TABLES = ["users", "settings", "secrets", "vehicles", "latest_state", "telemetry", "events", "commands",
                 "charge_sessions", "trips", "places", "notification_rules", "notification_log", "push_subscriptions",
                 "capabilities", "recovery_codes"]
PART_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,60}-\d{8}-\d{4}(?:\d{5}-[a-f0-9]{32})?/part-\d{4}\.enc$")


def wrangler(args: list[str], stdin: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["npx", "wrangler", *args], input=stdin, text=True, capture_output=True, shell=SHELL, env=ENV)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # never follow a redirect with the import token
        return None


OPENER = urllib.request.build_opener(_NoRedirect)


HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # the cloudflare folder


def fetch(bucket: str, key: str, dest: str) -> None:
    # Wrangler runs in the cloudflare folder and gets a short relative path (no shell-special
    # characters from the system temp path reach cmd.exe on Windows).
    r = subprocess.run(["npx", "wrangler", "r2", "object", "get", f"{bucket}/{key}", "--remote", "--file",
                        os.path.relpath(dest, HERE)], cwd=HERE, text=True, capture_output=True, shell=SHELL, env=ENV)
    if r.returncode != 0:
        raise SystemExit(f"could not download {bucket}/{key} from R2:\n{r.stdout}{r.stderr}")


def open_part(text: str, private_key) -> dict:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    env = json.loads(text)
    if env.get("format") != "zzzkr-encrypted-backup":
        raise SystemExit("not a ZZZKR encrypted backup part")
    dek = private_key.decrypt(base64.b64decode(env["key"]),
                              padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None))
    return json.loads(gzip.decompress(AESGCM(dek).decrypt(base64.b64decode(env["iv"]), base64.b64decode(env["data"]), None)))


def read_run(run: str, bucket: str, private_key_path: str) -> dict:
    try:
        from cryptography.hazmat.primitives import serialization
    except ImportError:
        raise SystemExit("reading an R2 backup needs the 'cryptography' package: pip install cryptography (see docs/BACKUP_RESTORE.md)")
    key = serialization.load_pem_private_key(open(os.path.expanduser(private_key_path), "rb").read(), password=None)
    os.makedirs(os.path.join(HERE, ".restore-tmp"), exist_ok=True)
    with tempfile.TemporaryDirectory(dir=os.path.join(HERE, ".restore-tmp")) as tmp:
        fetch(bucket, f"{run}/manifest.json", f"{tmp}/manifest.json")
        manifest = json.load(open(f"{tmp}/manifest.json", encoding="utf-8"))
        tables: dict[str, list] = {}
        for i, part in enumerate(manifest["parts"]):
            if not isinstance(part, str) or not PART_RE.match(part) or not part.startswith(run + "/"):
                raise SystemExit(f"unexpected part name in the manifest: {part!r}")
            fetch(bucket, part, f"{tmp}/p{i}")
            p = open_part(open(f"{tmp}/p{i}", encoding="utf-8").read(), key)
            tables.setdefault(p["table"], []).extend(p["rows"])
    counts = {t: len(r) for t, r in tables.items()}
    m = manifest.get("counts")
    if not isinstance(m, dict) or any(type(n) is not int for n in m.values()) or counts != m:
        raise SystemExit(f"row counts do not match the manifest: {counts} vs {manifest['counts']}")
    return {"format": "zzzkr-cf-backup", "schema_version": manifest["schema_version"],
            "created_at": manifest["created_at"], "tables": tables}


def call(url: str, token: str, path: str, body: dict | None = None, method: str = "POST") -> tuple[int, str]:
    req = urllib.request.Request(url + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": UA})
    try:
        with OPENER.open(req, timeout=60) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")


def status(url: str, token: str) -> dict | None:
    code, body = call(url, token, "/internal/status", method="GET")
    if code in (301, 302, 303, 307, 308):
        raise SystemExit("the target address redirects (probably to the Cloudflare Access sign-in); restore into a Worker "
                         "before turning Access on for it")
    if code != 200:
        return None
    try:
        d = json.loads(body)
    except ValueError:
        return None
    return d if isinstance(d.get("counts"), dict) else None


def make_consistent(tables: dict) -> None:
    """A daily backup copies tables one after another while the car keeps reporting, so a car or user
    added during the run can be referenced by later tables without appearing in the earlier ones. Drop
    such rows (or clear an optional reference) so the import's foreign keys hold."""
    vids = {r.get("id") for r in tables.get("vehicles", [])}
    uids = {r.get("id") for r in tables.get("users", [])}
    dropped: dict[str, int] = {}
    for t, rows in tables.items():
        keep = []
        for r in rows:
            v, u = r.get("vehicle_id"), r.get("user_id")
            if v is not None and v not in vids:
                if t == "events":
                    r["vehicle_id"] = None  # an account-wide event can stay without its car
                else:
                    dropped[t] = dropped.get(t, 0) + 1
                    continue
            if u is not None and u not in uids:
                if t == "commands":
                    r["user_id"] = None  # the command stays; its user_label still names who sent it
                else:
                    dropped[t] = dropped.get(t, 0) + 1
                    continue
            keep.append(r)
        tables[t] = keep
    if dropped:
        print(f"note: left out rows for a car or user added while the backup was running: {dropped}")


class NothingWritten(SystemExit):
    """Raised before the first row is written: the target is unchanged."""


class NotReadBack(SystemExit):
    """Everything was uploaded, but the Worker could not be read back to check it (network)."""


def counts_match(st: dict | None, tables: dict) -> bool:
    return bool(st) and all(type(st["counts"].get(t)) is int and st["counts"].get(t) == len(r) for t, r in tables.items())


def read_counts(url: str, token: str, tries: int = 10) -> dict | None:
    """Used only after rows were written: any failure (network, redirect) means "could not read", never "failed"."""
    for _ in range(tries):
        try:
            st = status(url, token)
        except (SystemExit, Exception):
            st = None
        if st:
            return st
        time.sleep(3)
    return None


def upload(data: dict, url: str, token: str) -> None:
    # Wait until the Worker accepts the token (a new secret takes a few seconds to go live).
    st = None
    for _ in range(30):
        try:
            st = status(url, token)
        except SystemExit as e:  # e.g. the address redirects to an Access sign-in: nothing written yet
            raise NothingWritten(str(e))
        except Exception:  # network trouble: try again; nothing is written before this loop ends
            st = None
        if st:
            break
        time.sleep(3)
    if not st:
        raise NothingWritten("the Worker did not accept the import token or could not be reached; is this the right address and Worker?")
    counts = st["counts"]
    if any(type(counts.get(t)) is not int for t in ("users", "vehicles", "telemetry")):
        raise NothingWritten("the target did not report its table counts; is this a ZZZKR Worker? Nothing was changed.")
    if counts["users"] or counts["vehicles"] or counts["telemetry"]:
        raise NothingWritten(f"the target Worker already has data ({counts.get('users')} user(s), {counts.get('vehicles')} vehicle(s)); "
                         "restore only into a new, empty Worker. Nothing was changed.")
    tables = data["tables"]
    make_consistent(tables)
    tables["push_subscriptions"] = []  # phone alerts belong to the old address: turn them on again on each device
    # The encrypted values (Zeekr account, keys, session, VINs) are copied as they are, so the new Worker's
    # DATA_KEY must be the one that wrote them. Check that before writing anything.
    values = [r.get("ciphertext") for r in tables["secrets"]] + [r.get("vin_enc") for r in tables["vehicles"]]
    values = [v for v in values if v]
    for i in range(0, len(values), 500):
        batch = values[i:i + 500]
        try:
            code, body = call(url, token, "/internal/check-key", {"values": batch})
            res = json.loads(body) if code == 200 else None
        except Exception as e:
            raise NothingWritten(f"could not check the new Worker's DATA_KEY ({type(e).__name__}); is it deployed from this version?")
        if not isinstance(res, dict) or type(res.get("ok")) is not int or type(res.get("failed")) is not int \
                or res["ok"] + res["failed"] != len(batch):
            raise NothingWritten(f"could not check the new Worker's DATA_KEY (HTTP {code}); deploy it from this version of the code first")
        if res["failed"] or res["ok"] != len(batch):
            raise NothingWritten(f"the new Worker's DATA_KEY can not read this backup ({res['failed']} encrypted value(s) "
                                 f"failed). The backup comes from an install with another DATA_KEY: create the new "
                                 f"Worker with a copy of THAT install's keys folder.")
    if values:
        print(f"DATA_KEY check: the new Worker can read all {len(values)} encrypted values")
    order = ["users"] + [t for t in tables if t != "users"]  # users first: the Worker refuses a target that already has data
    for table in [t for t in order if t in tables]:
        rows = tables[table]
        for i in range(0, max(len(rows), 1), 60):
            code, body = call(url, token, "/internal/import", {"table": table, "rows": rows[i:i + 60], "first": i == 0})
            if code != 200:
                raise SystemExit(f"import of {table} failed (HTTP {code}): {body[:300]}\n"
                                 "The new Worker now holds part of the backup: delete it (npx wrangler delete --name <worker>) "
                                 "and start the restore again.")
        print(f"  {table}: {len(rows)} rows")
    st = read_counts(url, token)  # the upload is done; a network hiccup here must not look like a failed restore
    if not st:
        raise NotReadBack("everything was uploaded, but the Worker could not be read back to check it")
    wrong = {t: (st["counts"].get(t), len(r)) for t, r in tables.items()
             if type(st["counts"].get(t)) is not int or st["counts"].get(t) != len(r)}
    if wrong:
        raise SystemExit(f"row counts after upload do not match the backup: {wrong}. Delete the new Worker and start again.")
    print("upload verified: every table has the backup's row count")
    # Reload restarts the Worker's storage object so it picks up the data; that ends the request,
    # so an error answer or a dropped connection is normal here. Confirm by reading the counts again.
    try:
        code, _ = call(url, token, "/internal/reload")
        print(f"reload requested (answer: HTTP {code})")
    except Exception as e:
        print(f"reload requested (connection ended: {type(e).__name__})")
    time.sleep(3)
    again = read_counts(url, token)
    if not again:
        raise NotReadBack("the data was uploaded and checked, but the Worker could not be read back after the reload")
    if not counts_match(again, tables):
        raise SystemExit("the restored data does not match the backup after the reload")
    print("restored data confirmed readable. The Worker uses it from its next start; to be sure it has "
          "restarted, run `npm run deploy` once after this tool finishes.")


def backup_id(data: dict) -> str:
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def pending_path(worker: str) -> str:
    return os.path.join(HERE, ".restore-tmp", f"pending-{worker}.txt")


def verify_only(data: dict, url: str, worker: str) -> None:
    """Check a finished upload that could not be read back, then remove the pause if it matches."""
    try:
        pending = open(pending_path(worker), encoding="utf-8").read().strip()
    except OSError:
        raise SystemExit(f"no unfinished restore into {worker} is recorded on this computer; nothing was changed. "
                         f"If an earlier restore stopped half-way, delete {worker}, run setup again and restore again.")
    if pending != backup_id(data):
        raise SystemExit("this is not the backup file that was uploaded; nothing was changed. Use the same --file as before.")
    tables = data["tables"]
    make_consistent(tables)
    tables["push_subscriptions"] = []
    listed = wrangler(["secret", "list", "--name", worker])
    if listed.returncode != 0:
        raise SystemExit(f"could not list {worker}'s secrets; nothing was changed. Check `npx wrangler whoami`.")
    if '"IMPORT_TOKEN"' not in listed.stdout:
        raise SystemExit(f"{worker} has no IMPORT_TOKEN, so no restore is waiting to be checked; nothing was changed.")
    token = secrets.token_urlsafe(32)  # replaces the token the earlier run left (its value is not kept anywhere)
    if wrangler(["secret", "put", "IMPORT_TOKEN", "--name", worker], stdin=token).returncode != 0:
        raise SystemExit(f"could not set a check token on {worker}; it stays paused. Try again later.")
    st = read_counts(url, token)
    if not st:
        raise SystemExit(f"{worker} still can not be read; it stays paused. Try --verify-only again later.")
    if not counts_match(st, tables):
        raise SystemExit(f"{worker} does not hold this backup (row counts differ); it stays paused. Delete it "
                         f"(npx wrangler delete --name {worker}), run `node scripts/setup.mjs` again, and restore again.")
    d = wrangler(["secret", "delete", "IMPORT_TOKEN", "--name", worker])
    if d.returncode != 0:
        raise SystemExit(f"verified, but could NOT remove IMPORT_TOKEN. Remove it now:\n  npx wrangler secret delete IMPORT_TOKEN --name {worker}")
    try:
        os.remove(pending_path(worker))
    except OSError:
        pass
    print("verified: the Worker holds the backup; IMPORT_TOKEN removed. Now run `npm run deploy`.")


def main() -> None:
    ap = argparse.ArgumentParser(description="Read a ZZZKR backup and optionally load it into a new Worker.")
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--run", help="full daily R2 backup folder name, including any suffix")
    src.add_argument("--file", help="a backup downloaded from Settings > Data and privacy")
    ap.add_argument("--bucket", default="zzzkr-backups", help="R2 bucket (default zzzkr-backups; it is <worker name>-backups)")
    ap.add_argument("--private-key", help="r2-backup-private.pem (needed with --run)")
    ap.add_argument("--out", help="write the decrypted backup to this file (readable only by you)")
    ap.add_argument("--upload", help="https:// address of the new Worker to load the backup into")
    ap.add_argument("--worker", help="that Worker's name: the tool sets and removes a one-time IMPORT_TOKEN itself")
    ap.add_argument("--keys", help="instead of --worker: a JSON file with an IMPORT_TOKEN you set yourself")
    ap.add_argument("--verify-only", action="store_true",
                    help="with --upload and --worker: check an upload that could not be read back, and finish it if it matches")
    a = ap.parse_args()
    if a.verify_only and (a.keys or not a.worker or not a.upload):
        raise SystemExit("--verify-only needs --upload and --worker (and not --keys)")
    if a.run and not RUN_RE.match(a.run):
        ap.error("--run needs the full backup folder name without a trailing slash")
    if not NAME_RE.match(a.bucket):
        ap.error("--bucket must be a bucket name (lowercase letters, digits, dashes)")
    if a.worker and not NAME_RE.match(a.worker):
        ap.error("--worker must be a Worker name (lowercase letters, digits, dashes)")
    if a.upload:
        u = urllib.parse.urlparse(a.upload)
        if u.scheme != "https" or not u.hostname:
            ap.error("--upload must be an https:// address")
        # The one-time token is only sent to the workers.dev address of the named Worker (by name; the
        # account's subdomain can not be checked from here).
        if a.worker and not (u.hostname.startswith(a.worker + ".") and u.hostname.endswith(".workers.dev")):
            ap.error(f"--upload must be the workers.dev address of --worker {a.worker} (https://{a.worker}.YOURSUBDOMAIN.workers.dev)")

    if a.run:
        if not a.private_key:
            ap.error("--run needs --private-key")
        data = read_run(a.run, a.bucket, a.private_key)
    else:
        data = json.load(open(os.path.expanduser(a.file), encoding="utf-8"))
        if data.get("format") != "zzzkr-cf-backup" or "tables" not in data:
            raise SystemExit("not a ZZZKR Cloudflare backup file")
    missing = [t for t in BACKUP_TABLES if not isinstance(data["tables"].get(t), list)]
    if missing:
        raise SystemExit(f"the backup is incomplete (missing tables: {', '.join(missing)}); not restoring it")
    print("backup schema", data.get("schema_version"), "rows:", {t: len(r) for t, r in data["tables"].items()})

    if a.out:
        # Write a new private file next to the target, then replace it: an existing copy survives a failure.
        tmp = f"{a.out}.tmp-{os.getpid()}"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, a.out)
        print("written to", a.out)

    if a.upload:
        url = a.upload.rstrip("/")
        if a.keys:
            upload(data, url, json.load(open(os.path.expanduser(a.keys), encoding="utf-8"))["IMPORT_TOKEN"])
        elif a.worker:
            if a.verify_only:
                verify_only(data, url, a.worker)
                return
            listed = wrangler(["secret", "list", "--name", a.worker])
            if listed.returncode != 0:
                raise SystemExit(f"could not read the secrets of Worker {a.worker}; is the name right and are you signed in?")
            if '"IMPORT_TOKEN"' in listed.stdout:
                raise SystemExit(f"Worker {a.worker} already has an IMPORT_TOKEN, so it is paused. Nothing was changed.\n"
                                 f"- If {a.worker} is your OLD Worker (paused in step 3 of the guide), you gave the wrong name: "
                                 f"use the new Worker's name and address.\n"
                                 f"- If {a.worker} is the NEW Worker and an earlier restore stopped half-way, delete it "
                                 f"(npx wrangler delete --name {a.worker}), run `node scripts/setup.mjs` again, then run this again.")
            try:
                os.remove(pending_path(a.worker))  # a note from an earlier attempt never applies to this one
            except FileNotFoundError:
                pass
            except OSError as e:
                raise SystemExit(f"could not clear an old note ({e}); nothing was changed")
            token = secrets.token_urlsafe(32)
            r = wrangler(["secret", "put", "IMPORT_TOKEN", "--name", a.worker], stdin=token)
            if r.returncode != 0:
                d = wrangler(["secret", "delete", "IMPORT_TOKEN", "--name", a.worker])  # in case Cloudflare stored it anyway
                msg = f"could not set IMPORT_TOKEN on {a.worker} (Wrangler exit code {r.returncode}); nothing was uploaded"
                still = wrangler(["secret", "list", "--name", a.worker]) if d.returncode != 0 else None
                if still is not None and (still.returncode != 0 or "IMPORT_TOKEN" in still.stdout):
                    msg += (f"\n{a.worker} may still be paused; remove the token:\n"
                            f"  npx wrangler secret delete IMPORT_TOKEN --name {a.worker}")
                raise SystemExit(msg)
            bid = backup_id(data)  # before upload() adjusts the tables
            try:
                upload(data, url, token)
            except NotReadBack as e:
                # Every batch was accepted; only the read-back failed. Record which backup it was, for --verify-only.
                try:
                    os.makedirs(os.path.dirname(pending_path(a.worker)), exist_ok=True)
                    with open(pending_path(a.worker), "w", encoding="utf-8") as f:
                        f.write(bid)
                    hint = "run the same command again with --verify-only to check it and finish."
                except OSError:
                    hint = (f"could not save a note for --verify-only, so delete it (npx wrangler delete --name {a.worker}), "
                            f"run setup again and restore again.")
                print(f"\nNOTE: {e}. {a.worker} stays paused (nothing is lost). When it is reachable, {hint}", file=sys.stderr)
                sys.exit(1)
            except NothingWritten as e:
                d = wrangler(["secret", "delete", "IMPORT_TOKEN", "--name", a.worker])  # nothing changed: un-pause it again
                print(f"\nERROR: {e}\nNothing was written to {a.worker}.", file=sys.stderr)
                if d.returncode != 0:
                    print(f"Removing this run's IMPORT_TOKEN failed, so {a.worker} may still be paused. Remove it:\n"
                          f"  npx wrangler secret delete IMPORT_TOKEN --name {a.worker}", file=sys.stderr)
                sys.exit(1)
            except (SystemExit, Exception) as e:
                # Keep the token: while it is set, the half-restored Worker stays paused (no polling,
                # automations or alerts). It is deleted with the Worker on the retry.
                print(f"\nERROR: the restore did not finish: {e}\n{a.worker} is left paused (its IMPORT_TOKEN is kept). "
                      f"Delete it (npx wrangler delete --name {a.worker}) and start the restore again.", file=sys.stderr)
                sys.exit(1)
            d = wrangler(["secret", "delete", "IMPORT_TOKEN", "--name", a.worker])
            if d.returncode == 0:
                try:
                    os.remove(pending_path(a.worker))
                except OSError:
                    pass
                print("IMPORT_TOKEN removed")
            else:
                print(f"\nERROR: could NOT remove IMPORT_TOKEN. Remove it now:\n  npx wrangler secret delete IMPORT_TOKEN --name {a.worker}",
                      file=sys.stderr)
                sys.exit(1)
        else:
            ap.error("--upload needs --worker (or --keys)")


if __name__ == "__main__":
    main()
