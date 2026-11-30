"""Logging with redaction.

Generic logs must never carry credentials, tokens, VINs or exact GPS. A filter
on the root handler rewrites messages before they are emitted, and the
zeekr_ev_api logger is pinned to WARNING because at DEBUG it prints signed
request headers including the bearer token.
"""

from __future__ import annotations

import logging
import re

_VIN = re.compile(r"\b[A-HJ-NPR-Z0-9]{17}\b")
_BEARER = re.compile(r"(?i)(bearer\s+|authorization['\"]?\s*[:=]\s*['\"]?)[A-Za-z0-9._\-+/=]{8,}")
_TOKENISH = re.compile(r"(?i)((?:token|password|secret|key|jwt)['\"]?\s*[:=]\s*['\"]?)[^\s'\",}]{4,}")
# Decimal degrees with 4+ decimals (about 11 m precision) inside lat/lon context.
_COORD = re.compile(r"(?i)((?:lat|lon|lng|latitude|longitude)['\"]?\s*[:=]\s*['\"]?)-?\d{1,3}\.\d{3,}")


def redact(text: str) -> str:
    text = _BEARER.sub(lambda m: m.group(1) + "[redacted]", text)
    text = _TOKENISH.sub(lambda m: m.group(1) + "[redacted]", text)
    text = _COORD.sub(lambda m: m.group(1) + "[redacted]", text)
    text = _VIN.sub(lambda m: "VIN..." + m.group(0)[-4:], text)
    return text


class RedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if getattr(record, "no_redact", False):
            return True  # deliberate, reviewed messages only (first-run setup token)
        try:
            msg = record.getMessage()
        except Exception:  # pragma: no cover - malformed log call
            return True
        record.msg = redact(msg)
        record.args = ()
        return True


def setup_logging(level: str = "INFO") -> None:
    root = logging.getLogger()
    root.setLevel(level)
    for h in list(root.handlers):
        root.removeHandler(h)
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    handler.addFilter(RedactingFilter())
    root.addHandler(handler)
    # Never let the upstream client log at DEBUG: it prints auth headers.
    logging.getLogger("zeekr_ev_api").setLevel(logging.WARNING)
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        lg = logging.getLogger(name)
        lg.handlers = []
        lg.propagate = True
    logging.getLogger("uvicorn.access").addFilter(RedactingFilter())
    logging.getLogger("httpx").setLevel(logging.WARNING)
