"""Adapter interface between the app core and a vehicle data source.

The core (poller, commands, history) only talks to this interface. The Zeekr
cloud adapter and the demo simulator implement it.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol

ENDPOINTS = ("status", "charging", "limit", "charge_plan", "travel_plan", "modes")


class AdapterError(Exception):
    """A call failed. `code` is the cloud error code when there is one."""

    def __init__(self, message: str, code: str = "", retryable: bool = True):
        super().__init__(message)
        self.code = code
        self.retryable = retryable


class AdapterAuthError(AdapterError):
    """Credentials rejected or session could not be refreshed."""

    def __init__(self, message: str, code: str = ""):
        super().__init__(message, code, retryable=False)


class NotConfigured(AdapterError):
    def __init__(self, message: str = "Cloud account is not configured"):
        super().__init__(message, "not_configured", retryable=False)


@dataclass
class VehicleInfo:
    vin: str
    model: str = ""
    colour: str = ""
    name: str = ""
    shared: bool | None = None
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class SendResult:
    accepted: bool
    code: str = ""
    message: str = ""


class VehicleAdapter(Protocol):
    name: str
    synthetic: bool

    def connect(self) -> None: ...

    def list_vehicles(self) -> list[VehicleInfo]: ...

    def fetch(self, vin: str, endpoint: str) -> dict[str, Any]: ...

    def send_remote(self, vin: str, service_id: str, command: str, setting: dict) -> SendResult: ...

    def set_charge_plan(self, vin: str, command: str, start_time: str, end_time: str) -> SendResult: ...

    def set_travel_plan(self, vin: str, command: str, scheduled_time: str, ac: bool, steering_heat: bool) -> SendResult: ...

    def journey_log(self, vin: str, days: int = 30, page_size: int = 50, end_time_ms: int = 0) -> dict[str, Any]: ...

    def trackpoints(self, vin: str, report_time: int, trip_id: str) -> list[dict[str, Any]]: ...

    def connection_info(self) -> dict[str, Any]: ...
