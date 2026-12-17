"""Application factory."""

from __future__ import annotations

import logging
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response

from . import localtime
from .adapters.demo import DemoAdapter
from .automations import Automations
from .adapters.zeekr_cloud import ZeekrCloudAdapter
from .api import routes_auth, routes_settings, routes_vehicle
from .api.deps import Ctx
from .config import Settings, load_settings
from .crypto import Crypto, SecretStore
from .db import Database
from .logging_setup import setup_logging
from .notify import Notifier
from .security import RateLimiter, SessionManager, hash_password
from .twofactor import TwoFactor
from .service import VehicleService
from .updates import Updates
from .version import VERSION

log = logging.getLogger("app")

CSP = (
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; "
    "connect-src 'self'; worker-src 'self'; manifest-src 'self'; font-src 'self' data:; "
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
)


def _bootstrap_demo(c: Ctx) -> None:
    from .demo_seed import seed_demo

    if not c.db.one("SELECT id FROM users WHERE email = ?", (routes_auth.DEMO_EMAIL,)):
        c.db.insert("users", {"email": routes_auth.DEMO_EMAIL, "name": "Demo owner",
                              "password_hash": hash_password(secrets.token_urlsafe(24)), "role": "admin",
                              "created_at": time.time()})
    vehicles = c.service.sync_vehicles()
    seed_demo(c.db, vehicles[0]["id"])
    c.service.sync_trips(vehicles[0]["id"], days=60)


def _import_secrets_file(c: Ctx) -> None:
    """Optionally load the six app secrets from a mounted JSON file on start."""
    path = c.settings.zeekr_secrets_file
    if not path or not path.exists() or c.store.exists("zeekr_app_secrets"):
        return
    import json

    from .adapters.zeekr_cloud import SECRET_KEYS

    try:
        data = json.loads(path.read_text())
        if all(data.get(k) for k in SECRET_KEYS):
            c.store.set("zeekr_app_secrets", {k: str(data[k]) for k in SECRET_KEYS})
            log.info("Imported app secrets from ZEEKR_SECRETS_FILE. You can remove the file now.")
    except (OSError, ValueError):
        log.warning("Could not read ZEEKR_SECRETS_FILE")


def create_app(settings: Settings | None = None, adapter=None, start_poller: bool | None = None) -> FastAPI:
    settings = settings or load_settings()
    setup_logging(settings.log_level)
    db = Database(settings.db_path)
    localtime.load(db)
    crypto = Crypto(settings.secret_key)
    store = SecretStore(db, crypto)
    if adapter is None:
        adapter = DemoAdapter() if settings.is_demo else ZeekrCloudAdapter(store)
    notifier = Notifier(db, store, settings.public_url, synthetic=adapter.synthetic)
    service = VehicleService(db, store, crypto, adapter, notifier)
    service.automations = Automations(service)
    setup_token = settings.setup_token or secrets.token_urlsafe(9)
    c = Ctx(settings=settings, db=db, crypto=crypto, store=store,
            sessions=SessionManager(db, settings.session_days, settings.session_idle_hours),
            notifier=notifier, service=service, login_limiter=RateLimiter(10, 900), setup_token=setup_token,
            twofactor=TwoFactor(db, crypto), updates=Updates(db, auto=not settings.is_demo))

    run_poller = (not settings.disable_poller) if start_poller is None else start_poller

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if settings.is_demo:
            _bootstrap_demo(c)
            log.warning("DEMO MODE: all vehicle data is synthetic and stored in %s", settings.db_path.name)
        else:
            _import_secrets_file(c)
            if not db.scalar("SELECT COUNT(*) FROM users"):
                log.warning("First run. Open the app and create the admin account with setup token %s", setup_token,
                            extra={"no_redact": True})
        c.sessions.purge_expired()
        if run_poller:
            service.start()
        yield
        service.stop()

    app = FastAPI(title="ZZZKR", version=VERSION, lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url="/api/openapi.json")
    app.state.ctx = c

    @app.middleware("http")
    async def headers(request: Request, call_next):
        response: Response = await call_next(request)
        response.headers.setdefault("Content-Security-Policy", CSP)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)")
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        if settings.cookie_secure:
            response.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
        return response

    @app.exception_handler(Exception)
    async def unhandled(request: Request, exc: Exception):
        log.exception("unhandled error on %s", request.url.path)
        return JSONResponse({"detail": "Something went wrong on the server. Check the server log."}, status_code=500)

    app.include_router(routes_auth.router)
    app.include_router(routes_vehicle.router)
    app.include_router(routes_settings.router)

    static_dir = settings.static_dir or (Path(__file__).resolve().parents[2] / "frontend" / "dist")
    if static_dir.exists():
        index = static_dir / "index.html"

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            if path.startswith("api/"):
                return JSONResponse({"detail": "Not found"}, status_code=404)
            target = (static_dir / path).resolve()
            if path and target.is_file() and static_dir.resolve() in target.parents:
                resp = FileResponse(target)
                if path in ("sw.js", "manifest.webmanifest") or path.endswith(".html"):
                    resp.headers["Cache-Control"] = "no-cache"
                elif path.startswith("assets/"):
                    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
                return resp
            resp = FileResponse(index)
            resp.headers["Cache-Control"] = "no-cache"
            return resp

    return app


def run() -> None:
    import uvicorn

    settings = load_settings()
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, log_config=None,
                proxy_headers=bool(settings.trusted_proxies),
                forwarded_allow_ips=",".join(settings.trusted_proxies) or None)


if __name__ == "__main__":
    run()
