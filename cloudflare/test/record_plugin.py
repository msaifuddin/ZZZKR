"""pytest plugin: record inputs/outputs of pure functions for the TypeScript parity test."""
import atexit, copy, dataclasses, json, os
from datetime import datetime

OUT = os.environ["RECORD_OUT"]
records = []

def _add(rec):
    records.append({**rec, "tz": L.tz().key})  # the replay works in the same time zone

def _clean(v):
    return json.loads(json.dumps(v, default=lambda o: o.as_dict() if hasattr(o, "as_dict") else list(o) if isinstance(o, (tuple, set)) else str(o)))

def wrap(mod, name, label=None, conv=None):
    fn = getattr(mod, name)
    def w(*a, **k):
        args = copy.deepcopy(a); kw = copy.deepcopy(k)
        r = fn(*a, **k)
        try:
            _add({"fn": label or name, "args": _clean(list(args)), "kwargs": _clean(kw), "out": _clean(conv(r) if conv else r)})
        except Exception:
            pass
        return r
    setattr(mod, name, w)
    return w

import app.localtime as L
import app.normalize as N, app.events as E, app.analytics as A, app.notify as NO, app.precondition as P, app.commands as C
wrap(N, "normalise"); wrap(N, "telemetry_row")
wrap(E, "detect", conv=lambda evs: [e.as_dict() for e in evs]); wrap(E, "stopped_by_schedule")
wrap(A, "estimate_cost"); wrap(A, "grid_energy"); wrap(A, "rate_at")
wrap(NO, "in_quiet_hours"); wrap(P, "next_runs"); wrap(P, "validate")
# Modules that imported the functions by name get the wrapped versions too.
import app.service as S
S.normalise = N.normalise; S.telemetry_row = N.telemetry_row; S.detect = E.detect
A.stopped_by_schedule = E.stopped_by_schedule

for cid, spec in list(C.CATALOG.items()):
    changes = {}
    if spec.verify:
        v = spec.verify
        def vw(state, p, _v=v, _id=cid):
            r = _v(state, p)
            _add({"fn": "verify", "id": _id, "args": _clean([state, p]), "out": r})
            return r
        changes["verify"] = vw
    if spec.build:
        b = spec.build
        def bw(p, _b=b, _id=cid):
            before = copy.deepcopy(p)
            try:
                r = _b(p)
            except C.CommandError as e:
                _add({"fn": "build", "id": _id, "args": _clean([before]), "error": str(e)})
                raise
            _add({"fn": "build", "id": _id, "args": _clean([before]), "out": _clean(r), "params_after": _clean(p)})
            return r
        changes["build"] = bw
    if changes:
        C.CATALOG[cid] = dataclasses.replace(spec, **changes)

@atexit.register
def dump():
    os.makedirs(os.path.dirname(os.path.abspath(OUT)), exist_ok=True)
    json.dump(records, open(OUT, "w"))
