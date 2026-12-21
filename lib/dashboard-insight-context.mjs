const FREQUENCIES = new Set(["D", "W"]);
const SCOPES = new Set(["SALES_ONLY", "MAPPED_COMBINED"]);

const SELECTED_CONTEXT_STORAGE_PREFIX = "nusantara-insight:selected-context:";

/** Build a product-scoped key for restoring the reader choice after reload. */
export function getInsightContextStorageKey(productId) {
  if (typeof productId !== "string" || !productId.trim()) return null;
  return `${SELECTED_CONTEXT_STORAGE_PREFIX}${productId}`;
}

/** Read the last explicit reader choice; storage may be unavailable. */
export function getStoredInsightContextKey(productId) {
  const storageKey = getInsightContextStorageKey(productId);
  if (!storageKey || typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

/** Persist only the selected context key, never Insight content or credentials. */
export function setStoredInsightContextKey(productId, contextKey) {
  const storageKey = getInsightContextStorageKey(productId);
  if (!storageKey || typeof window === "undefined") return;
  try {
    if (typeof contextKey === "string" && contextKey) {
      window.localStorage.setItem(storageKey, contextKey);
    } else {
      window.localStorage.removeItem(storageKey);
    }
  } catch {
    // Storage can be unavailable; the in-memory selection still works.
  }
}

export function normalizeInsightContext(context) {
  if (!context || typeof context !== "object") return null;
  const frequency = context.frequency ?? context.freq;
  const scope = context.scope;
  const productMappingId = context.productMappingId ?? null;
  if (!FREQUENCIES.has(frequency) || !SCOPES.has(scope)) return null;
  if (scope === "MAPPED_COMBINED" && (typeof productMappingId !== "string" || !productMappingId.trim())) return null;
  if (scope === "SALES_ONLY" && productMappingId !== null) return null;
  return { ...context, frequency, scope, productMappingId };
}

export function getInsightContextKey(productId, context) {
  const normalized = normalizeInsightContext(context);
  if (!productId || !normalized) return null;
  return JSON.stringify([productId, normalized.frequency, normalized.scope, normalized.productMappingId]);
}

/** Return true only for a persisted Insight row, not a synthetic generation option. */
export function hasPersistedInsightContext(productId, contexts, targetContext) {
  const targetKey = getInsightContextKey(productId, targetContext);
  if (!targetKey || !Array.isArray(contexts)) return false;
  return contexts.some((context) =>
    typeof context?.generationId === "string" && context.generationId.length > 0 &&
    getInsightContextKey(productId, context) === targetKey
  );
}

function contextSortKey(context) {
  return `${context.frequency}\u0000${context.scope}\u0000${context.productMappingId ?? ""}`;
}

export function resolveDashboardInsightContext(productId, contexts, selectedKey) {
  const normalizedContexts = (Array.isArray(contexts) ? contexts : [])
    .map(normalizeInsightContext)
    .filter(Boolean);
  if (normalizedContexts.length === 0) return { kind: "none" };

  if (selectedKey) {
    const selected = normalizedContexts.find((context) => getInsightContextKey(productId, context) === selectedKey);
    if (selected) return { kind: "selected", context: selected };
    return { kind: "invalid" };
  }
  if (normalizedContexts.length === 1) return { kind: "selected", context: normalizedContexts[0] };
  const sortedContexts = normalizedContexts.sort((a, b) => contextSortKey(a).localeCompare(contextSortKey(b)));
  return { kind: "required", contexts: sortedContexts };
}

export function buildInsightReadUrl(productId, context) {
  const normalized = normalizeInsightContext(context);
  if (!productId || !normalized) throw new TypeError("A valid Insight context is required.");
  const query = new URLSearchParams({ frequency: normalized.frequency, scope: normalized.scope });
  if (normalized.scope === "MAPPED_COMBINED") query.set("productMappingId", normalized.productMappingId);
  return `/api/insights/${encodeURIComponent(productId)}?${query.toString()}`;
}

export function buildInsightDiscoveryUrl(productId) {
  if (!productId) throw new TypeError("A Product ID is required.");
  return `/api/insights/${encodeURIComponent(productId)}`;
}

export function insightResponseMatchesContext(payload, context) {
  const normalized = normalizeInsightContext(context);
  if (!normalized || !payload || typeof payload !== "object") return false;
  return payload.freq === normalized.frequency &&
    payload.scope === normalized.scope &&
    (payload.productMappingId ?? null) === normalized.productMappingId;
}

export function insightContextLabel(context) {
  const normalized = normalizeInsightContext(context);
  if (!normalized) return "Konteks tidak valid";
  const period = normalized.frequency === "D" ? "Harian" : "Mingguan";
  if (normalized.scope === "SALES_ONLY") return `${period} · Penjualan saja`;
  const mappingShortId = normalized.productMappingId.slice(0, 8);
  const reviewDataset = context.provenance?.reviewDatasetId;
  const reviewLabel = reviewDataset ? ` · Dataset ulasan ${reviewDataset.slice(0, 8)}` : "";
  return `${period} · Penjualan + ulasan · mapping ${mappingShortId}${reviewLabel}`;
}
