/**
 * @typedef {"missing_secret" | "unsafe_service_url" | "redirect_rejected" | "timeout" | "service_unavailable"} InternalRequestFailure
 * @typedef {{ ok: true, response: Response } | { ok: false, category: InternalRequestFailure, upstreamStatus?: number }} InternalRequestResult
 */

function normalizedHost(hostname) {
  return hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
}

function isIpv4Loopback(hostname) {
  const parts = hostname.split(".");
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) && Number(parts[0]) === 127;
}

async function cancelResponseBody(response) {
  if (!response?.body || response.body.locked) return;
  try {
    await response.body.cancel();
  } catch {
    // The body may already have been consumed or canceled by the transport.
  }
}

/** @param {unknown} rawUrl @returns {string | null} */
export function resolveInternalServiceBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  const host = normalizedHost(url.hostname);
  if (!host || url.username || url.password || url.search || url.hash || url.href.includes("?") || url.href.includes("#")) {
    return null;
  }

  if (url.protocol === "https:") return url.toString().replace(/\/+$/, "");
  const loopback = host === "localhost" || host === "::1" || isIpv4Loopback(host);
  if (url.protocol !== "http:" || !loopback) return null;
  return url.toString().replace(/\/+$/, "");
}

/**
 * Dispatches an authenticated request only after validating the configured service URL.
 * Redirects are returned as a rejection without following Location.
 * @param {{ serviceUrl: unknown, secret: unknown, path: string, method?: string, headers?: HeadersInit, body?: BodyInit | null, timeoutMs?: number, fetchImpl?: typeof fetch, signal?: AbortSignal }} options
 * @returns {Promise<InternalRequestResult>}
 */
export async function requestInternalService({
  serviceUrl,
  secret,
  path,
  method = "POST",
  headers = {},
  body,
  timeoutMs = 15000,
  fetchImpl = fetch,
  signal,
}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000) {
    throw new TypeError("timeoutMs must be an integer between 1 and 300000 milliseconds");
  }
  if (typeof secret !== "string" || !secret) return { ok: false, category: "missing_secret" };
  const baseUrl = resolveInternalServiceBaseUrl(serviceUrl);
  if (!baseUrl) return { ok: false, category: "unsafe_service_url" };
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    return { ok: false, category: "unsafe_service_url" };
  }

  let targetUrl;
  try {
    targetUrl = new URL(`${baseUrl}${path}`);
  } catch {
    return { ok: false, category: "unsafe_service_url" };
  }
  if (targetUrl.origin !== new URL(baseUrl).origin || targetUrl.username || targetUrl.password || targetUrl.hash) {
    return { ok: false, category: "unsafe_service_url" };
  }

  const requestHeaders = new Headers(headers);
  requestHeaders.set("x-internal-api-secret", secret);
  try {
    const response = await fetchImpl(targetUrl.toString(), {
      method,
      headers: requestHeaders,
      body,
      cache: "no-store",
      redirect: "manual",
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
        : AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      await cancelResponseBody(response);
      return { ok: false, category: "redirect_rejected", upstreamStatus: response.status };
    }
    return { ok: true, response };
  } catch (error) {
    const errorName = error && typeof error === "object" && "name" in error ? String(error.name) : "";
    return {
      ok: false,
      category: errorName === "TimeoutError" || errorName === "AbortError" ? "timeout" : "service_unavailable",
    };
  }
}
