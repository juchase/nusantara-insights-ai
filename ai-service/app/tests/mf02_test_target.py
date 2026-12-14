"""Single approved target contract for the seven MF-02 PostgreSQL suites."""

import json
import ipaddress
import os
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit, urlunsplit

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


def normalize_database_url(raw_url: str | None) -> str:
    """Validate the approved test endpoint and select SQLAlchemy's psycopg2 driver."""
    if not raw_url:
        raise RuntimeError("DATABASE_URL is required for MF-02 PostgreSQL integration")
    parsed = urlsplit(raw_url)
    if parsed.scheme not in ("postgres", "postgresql", "postgresql+psycopg2"):
        raise RuntimeError("DATABASE_URL must use PostgreSQL")
    query = dict(parse_qsl(parsed.query, keep_blank_values=True))
    target = {
        "host": parsed.hostname,
        "port": parsed.port,
        "database": unquote(parsed.path.lstrip("/")),
        "role": unquote(parsed.username or ""),
        "schema": unquote(query.get("schema", "public")),
    }
    if any(target[key] != EXPECTED[key] for key in target):
        raise RuntimeError("DATABASE_URL does not match the approved MF-02 test target")
    clean_query = [(key, value) for key, value in parse_qsl(parsed.query, keep_blank_values=True)
                   if key.lower() != "schema"]
    return urlunsplit(("postgresql+psycopg2", parsed.netloc, parsed.path, urlencode(clean_query), parsed.fragment))
