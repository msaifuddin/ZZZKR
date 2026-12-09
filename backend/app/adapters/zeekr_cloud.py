"""Zeekr cloud adapter built on zeekr_ev_api (MIT, Fryyyyy).

Region: zeekr_ev_api defaults to the SEA gateway with country code AU, which
is the path Australian accounts use (zeekr-dash runs against it from
Australia). EU hosts are not used.

Secrets handling:
- Account email/password and the six app secrets are kept encrypted in the
  SecretStore, never in the environment of the running process after setup.
- The exported client session (which includes tokens and, by the library's
  design, the password for re-login) is also stored encrypted.
- The library logger is pinned to WARNING (see logging_setup) because at
  DEBUG it prints request headers including the bearer token.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from typing import Any

from .base import AdapterAuthError, AdapterError, NotConfigured, SendResult, VehicleInfo

log = logging.getLogger(__name__)

SECRET_KEYS = ("hmac_access_key", "hmac_secret_key", "password_public_key", "prod_secret", "vin_key", "vin_iv")
MODEL_SERIES = {"BX1E": "Zeekr X", "CX1E": "Zeekr 7X", "EF1E": "Zeekr 009", "EF2": "Zeekr 009"}

# Cloud error codes seen in the community projects.
ERROR_HINTS = {
    "079001": "Zeekr denied access to this feature.",
    "037000": "Parameter rejected. For boot power-open this means the account is not the owner account.",
    "9300": "Country or region does not match the app keys.",
    "0001": "Invalid access key: the HMAC keys are wrong for this region.",
}



# Since December 2026 Zeekr refuses sign-in (auth/checkUserV2, code 1001) when these two
# headers carry the emulator values that zeekr_ev_api 0.1.15 sends. Same values as
# zeekr_ev_api PR #49. The library reads const.DEFAULT_HEADERS on every request, so
# updating that dict in place is enough.
ACCEPTED_LOGIN_HEADERS = {
    "device-name": "SM-A525F",
    "user-agent": "Device/samsungAppName/com.zeekr.overseasAppVersion/3.0.6Platform/androidOSVersion/14Ditto/true",
}


def _use_accepted_login_headers() -> None:
    from zeekr_ev_api import const

    const.DEFAULT_HEADERS.update(ACCEPTED_LOGIN_HEADERS)


class ZeekrCloudAdapter:
    name = "zeekr-cloud"
    synthetic = False

    def __init__(self, secrets_store, timeout: tuple[float, float] = (10, 30)):
        self.store = secrets_store
        self.timeout = timeout
        self._client = None
        self._lock = threading.RLock()
        self.last_error: str = ""
        self.last_error_code: str = ""
        self.last_ok_at: float | None = None
        self.logged_in_at: float | None = None
        self._session_token_seen: str | None = None

    # -- configuration ------------------------------------------------------
    def configured(self) -> bool:
        creds = self.store.get("zeekr_credentials") or {}
        app = self.store.get("zeekr_app_secrets") or {}
        return bool(creds.get("email") and creds.get("password")) and all(app.get(k) for k in SECRET_KEYS)

    def _build(self):
        from zeekr_ev_api import ZeekrClient  # imported lazily so demo mode never needs it

        _use_accepted_login_headers()

        creds = self.store.get("zeekr_credentials") or {}
        app = self.store.get("zeekr_app_secrets") or {}
        if not self.configured():
            raise NotConfigured()
        kwargs = {k: app[k] for k in SECRET_KEYS}
        session = self.store.get("zeekr_session")
        if session and session.get("username") == creds["email"]:
            client = ZeekrClient(
                username=creds["email"], password=creds["password"], session_data=session,
                timeout=self.timeout, **kwargs,
            )
        else:
            client = ZeekrClient(
                username=creds["email"], password=creds["password"],
                country_code=creds.get("country_code") or "AU", timeout=self.timeout, **kwargs,
            )
        return client

    def reset(self) -> None:
        with self._lock:
            self._client = None
            self._session_token_seen = None

    def _persist_session(self, client) -> None:
        token = getattr(client, "bearer_token", None)
        if token and token != self._session_token_seen:
            exported = client.export_session()
            if exported:
                self.store.set("zeekr_session", exported)
                self._session_token_seen = token
                self.logged_in_at = time.time()

    def connect(self) -> None:
        from zeekr_ev_api.exceptions import AuthException, ZeekrException

        with self._lock:
            if self._client is None:
                self._client = self._build()
            try:
                if not self._client.logged_in:
                    self._client.login()
                self._persist_session(self._client)
            except AuthException as exc:
                self._client = None
                self._fail(str(exc), "auth")
                raise AdapterAuthError(_clean(str(exc))) from exc
            except ZeekrException as exc:
                self._client = None
                self._fail(str(exc), "")
                raise AdapterError(_clean(str(exc))) from exc
            except Exception as exc:  # network errors from requests
                self._client = None
                self._fail(str(exc), "network")
                raise AdapterError(f"Could not reach the Zeekr cloud: {type(exc).__name__}") from exc

    def _ensure(self):
        if self._client is None or not self._client.logged_in:
            self.connect()
        return self._client

    def _fail(self, msg: str, code: str) -> None:
        self.last_error = _clean(msg)
        self.last_error_code = code

    def _call(self, fn, *args, **kwargs):
        from zeekr_ev_api.exceptions import AuthException, ZeekrException

        with self._lock:
            client = self._ensure()
            try:
                result = fn(client, *args, **kwargs)
            except AuthException as exc:
                # The library already tried one re-login. Drop the stored session
                # so the next attempt starts from the credentials.
                self.store.delete("zeekr_session")
                self._client = None
                self._fail(str(exc), "auth")
                raise AdapterAuthError(_clean(str(exc))) from exc
            except ZeekrException as exc:
                code = _extract_code(str(exc))
                self._fail(str(exc), code)
                raise AdapterError(_clean(str(exc)), code) from exc
            except _RefusedError:
                # The cloud answered and refused one feature (e.g. 079001 for the
                # journey log on a shared account). The connection itself is fine,
                # so this is not recorded as the connection's last error.
                self.last_ok_at = time.time()
                raise
            except Exception as exc:
                self._fail(str(exc), "network")
                raise AdapterError(f"Zeekr cloud request failed: {type(exc).__name__}") from exc
            self._persist_session(client)  # token may have been refreshed
            self.last_ok_at = time.time()
            self.last_error = ""
            self.last_error_code = ""
            return result

    # -- reads ----------------------------------------------------------------
    def list_vehicles(self) -> list[VehicleInfo]:
        def f(c):
            out = []
            for v in c.get_vehicle_list():
                data = getattr(v, "data", {}) or {}
                out.append(
                    VehicleInfo(
                        vin=v.vin,
                        model=_vehicle_model(data),
                        colour=str(data.get("colorName") or data.get("exteriorColor") or ""),
                        name=str(data.get("nickName") or data.get("plateNo") or ""),
                        shared=_shared_flag(data),
                        extra={k: data.get(k) for k in ("modelCode", "seriesCode", "modelYear") if k in data},
                    )
                )
            return out

        return self._call(f)

    def fetch(self, vin: str, endpoint: str) -> dict[str, Any]:
        methods = {
            "status": lambda c: c.get_vehicle_status(vin),
            "charging": lambda c: c.get_vehicle_charging_status(vin),
            "limit": lambda c: c.get_vehicle_charging_limit(vin),
            "charge_plan": lambda c: c.get_charge_plan(vin),
            "travel_plan": lambda c: c.get_travel_plan(vin),
            "modes": lambda c: c.get_remote_control_state(vin),
        }
        if endpoint not in methods:
            raise AdapterError(f"unknown endpoint {endpoint}", retryable=False)
        return self._call(methods[endpoint]) or {}

    def journey_log(self, vin: str, days: int = 30, page_size: int = 50, end_time_ms: int = 0) -> dict[str, Any]:
        # Issued directly so a refusal keeps its code instead of turning into an
        # empty result (same approach as zeekr-dash fetch_trips).
        def f(c):
            from zeekr_ev_api import const, network

            headers = c.logged_in_headers.copy()
            headers["X-VIN"] = c._get_encrypted_vin(vin)
            end_ms = end_time_ms if end_time_ms > 0 else int(time.time() * 1000)
            body = {"currentPage": 1, "endTime": end_ms, "lastId": -1, "pageSize": page_size,
                    "startTime": end_ms - days * 86_400_000}
            resp = network.appSignedPost(c, f"{c.region_login_server}{const.JOURNEY_LOG_URL}",
                                         json.dumps(body, separators=(",", ":")), extra_headers=headers)
            if resp.get("success"):
                return resp.get("data") or {}
            code = str(resp.get("code", ""))
            raise _RefusedError(code, resp.get("msg") or "")

        try:
            return self._call(f)
        except _RefusedError as cause:
            raise AdapterError(f"Trip log refused ({cause.code}). {ERROR_HINTS.get(cause.code, '')}".strip(),
                               cause.code, retryable=False) from cause

    def trackpoints(self, vin: str, report_time: int, trip_id: str) -> list[dict[str, Any]]:
        data = self._call(lambda c: c.get_trip_trackpoints(vin, int(report_time), int(trip_id)))
        if isinstance(data, dict):
            return data.get("trackPoints") or data.get("list") or data.get("data") or []
        return data or []

    # -- commands -------------------------------------------------------------
    def send_remote(self, vin: str, service_id: str, command: str, setting: dict) -> SendResult:
        def f(c):
            from zeekr_ev_api import const, network

            endpoint = const.CHARGE_CONTROL_URL if service_id == "RCS" else const.REMOTECONTROL_URL
            body = {"command": command, "serviceId": service_id, "setting": setting}
            resp = network.appSignedPost(c, f"{c.region_login_server}{endpoint}",
                                         json.dumps(body, separators=(",", ":")),
                                         extra_headers={"X-VIN": c._get_encrypted_vin(vin)})
            return resp

        resp = self._call(f)
        return _send_result(resp)

    def set_charge_plan(self, vin: str, command: str, start_time: str, end_time: str) -> SendResult:
        ok = self._call(lambda c: c.set_charge_plan(vin, start_time=start_time, end_time=end_time, command=command))
        return SendResult(bool(ok), "", "" if ok else "The cloud did not accept the schedule.")

    def set_travel_plan(self, vin: str, command: str, scheduled_time: str, ac: bool, steering_heat: bool) -> SendResult:
        ok = self._call(lambda c: c.set_travel_plan(vin, command=command, scheduled_time=scheduled_time,
                                                    ac_preconditioning=ac, steering_wheel_heating=steering_heat))
        return SendResult(bool(ok), "", "" if ok else "The cloud did not accept the departure plan.")

    def connection_info(self) -> dict[str, Any]:
        creds = self.store.get("zeekr_credentials") or {}
        client = self._client
        return {
            "adapter": self.name,
            "configured": self.configured(),
            "logged_in": bool(client and client.logged_in),
            "region": getattr(client, "region_code", None) if client else None,
            "country_code": creds.get("country_code") or "AU",
            "account": _mask_email(creds.get("email", "")),
            "last_ok_at": self.last_ok_at,
            "last_error": self.last_error,
            "last_error_code": self.last_error_code,
            "session_saved_at": self.store.updated_at("zeekr_session"),
        }


class _RefusedError(Exception):
    def __init__(self, code: str, msg: str):
        super().__init__(f"{code} {msg}")
        self.code = code


def _send_result(resp: dict) -> SendResult:
    if resp.get("success"):
        return SendResult(True, str(resp.get("code", "")), "")
    code = str(resp.get("code", ""))
    msg = ERROR_HINTS.get(code) or _clean(str(resp.get("msg") or "The cloud rejected the command."))
    return SendResult(False, code, msg)


def _extract_code(msg: str) -> str:
    for code in ERROR_HINTS:
        if code in msg:
            return code
    return ""


def _clean(msg: str) -> str:
    """Strip payload dumps from library exception text (they can include tokens or VINs)."""
    msg = msg.split("{", 1)[0].strip().rstrip(":")
    return msg[:200] or "Zeekr cloud error"


def _mask_email(email: str) -> str:
    if "@" not in email:
        return ""
    user, domain = email.split("@", 1)
    return (user[:2] + "***@" + domain) if user else "***@" + domain


def _vehicle_model(data: dict) -> str:
    for key in ("modelName", "seriesName", "vehicleModel"):
        name = str(data.get(key) or "").strip()
        if name:
            return MODEL_SERIES.get(name.upper().partition("-")[0], name)
    for key in ("appModelCode", "modelCode", "seriesCode"):
        series = str(data.get(key) or "").strip().upper().partition("-")[0]
        if series in MODEL_SERIES:
            return MODEL_SERIES[series]
    return ""


def _shared_flag(data: dict) -> bool | None:
    for key in ("isShared", "shared", "sharedCar", "isShareCar"):
        if key in data:
            v = data[key]
            return v if isinstance(v, bool) else str(v).lower() in ("1", "true")
    if "ownerType" in data:
        return str(data["ownerType"]) not in ("0", "owner", "OWNER")
    return None
