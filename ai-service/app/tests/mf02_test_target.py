"""Single approved target contract for the seven MF-02 PostgreSQL suites."""

import json
import ipaddress
import os
from pathlib import Path

_TARGET_PATH = Path(__file__).resolve().parents[3] / "mf02-integration-target.json"
_TARGET = json.loads(_TARGET_PATH.read_text(encoding="utf-8"))
_SERVER_ADDRESS = os.environ.get("MF02_POSTGRES_SERVER_ADDRESS", _TARGET["serverAddress"])
try:
    _SERVER_ADDRESS = str(ipaddress.IPv4Address(_SERVER_ADDRESS))
except ipaddress.AddressValueError as error:
    raise RuntimeError("MF-02 PostgreSQL server address is invalid") from error
if os.environ.get("MF02_POSTGRES_SERVER_ADDRESS") is not None and os.environ.get("GITHUB_ACTIONS") != "true":
    raise RuntimeError("MF-02 disposable server address override is allowed only in GitHub Actions")
EXPECTED = {
    "host": _TARGET["host"],
    "port": _TARGET["port"],
    "database": _TARGET["database"],
    "role": _TARGET["role"],
    "schema": _TARGET["schema"],
    "server_version_num": _TARGET["serverVersionNum"],
    "server_address": _SERVER_ADDRESS,
}
