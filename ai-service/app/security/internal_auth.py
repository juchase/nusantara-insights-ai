import hmac
import ipaddress
import os
from urllib.parse import urlsplit, urlunsplit

from fastapi import Header, HTTPException


def require_internal_api_secret(
    x_internal_api_secret: str | None = Header(default=None),
) -> None:
    expected = os.getenv("INTERNAL_API_SECRET")
    if not expected or not x_internal_api_secret or not hmac.compare_digest(
        expected, x_internal_api_secret
    ):
        raise HTTPException(status_code=401, detail="Unauthorized internal request")


def build_internal_callback_url(raw_base_url: str | None, path: str) -> str | None:
    """Validate an internal callback destination before attaching a shared secret."""
    if not raw_base_url or not path.startswith("/") or path.startswith("//"):
        return None
    try:
        parsed = urlsplit(raw_base_url.strip())
        hostname = parsed.hostname
        _ = parsed.port  # Force malformed ports to fail closed.
        if not hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            return None
        if "?" in raw_base_url or "#" in raw_base_url:
            return None
        if parsed.scheme == "https":
            pass
        elif parsed.scheme == "http":
            host = hostname.lower().strip("[]")
            is_loopback = host == "localhost"
            try:
                is_loopback = is_loopback or ipaddress.ip_address(host).is_loopback
            except ValueError:
                pass
            if not is_loopback:
                return None
        else:
            return None
        return urlunsplit((parsed.scheme, parsed.netloc, f"{parsed.path.rstrip('/')}{path}", "", ""))
    except (TypeError, ValueError):
        return None
