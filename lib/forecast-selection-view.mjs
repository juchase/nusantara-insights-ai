export const STATIC_REGISTRY_EVALUATION_VERSION = "static-registry-v1";
export const ADAPTIVE_EVALUATION_VERSION = "adaptive-iso-week-v2";
const MIN_CONFIDENCE_PREDICTIONS = 2;

export function isCurrentSelectionVersion(frequency, strategy, evaluationVersion) {
  if (strategy === "static_registry") {
    return frequency === "D" && evaluationVersion === STATIC_REGISTRY_EVALUATION_VERSION;
  }
  if (strategy === "adaptive_selection") {
    return (frequency === "D" || frequency === "W") && evaluationVersion === ADAPTIVE_EVALUATION_VERSION;
  }
  return false;
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function unavailableConfidence(reason, message) {
  return { score: null, status: "unavailable", reason, label: "Belum tersedia", message, color: "gray" };
}

/** Project the persisted decision into the response used by Forecast page. */
export function buildForecastSelectionView(selection, latestPrediction, frequency) {
  const latestModel = latestPrediction?.modelVersion?.split(":").pop() || null;
  if (!selection) {
    return {
      status: "unavailable", evaluation_status: "unavailable", freq: frequency, model_selected: null,
      model_used: latestModel, strategy: "unavailable", fallback_used: false,
      selection_reason: null,
      data_points: 0, evaluation_version: null, evaluated_at: null, decision_recorded_at: null,
      validation: null,
      confidence: unavailableConfidence("selection_not_persisted", "Belum ada keputusan model yang tersimpan."),
    };
  }

  const current = isCurrentSelectionVersion(frequency, selection.strategy, selection.evaluationVersion);
  if (!current) {
    return {
      status: "stale", evaluation_status: "stale", freq: frequency, model_selected: null,
      model_used: latestModel, strategy: selection.strategy, fallback_used: true,
      selection_reason: selection.selectionReason,
      data_points: Number(selection.dataPoints ?? 0), evaluation_version: selection.evaluationVersion,
      evaluated_at: null, decision_recorded_at: iso(selection.updatedAt), validation: null,
      confidence: unavailableConfidence("selection_stale", "Keputusan lama perlu dihitung ulang dengan definisi periode saat ini."),
    };
  }

  const modelUsed = latestModel ?? selection.selectedModel;
  const evaluationStatus = selection.evaluationStatus;
  const fallbackUsed = evaluationStatus !== "success"
    || modelUsed.toLowerCase() !== selection.selectedModel.toLowerCase();
  const wape = selection.validationWape == null ? null : Number(selection.validationWape);
  const nPredictions = Number(selection.nPredictions ?? 0);
  let confidence;
  if (fallbackUsed) {
    confidence = unavailableConfidence("fallback_model_used", "Metrik model terpilih tidak mewakili model yang digunakan.");
  } else if (evaluationStatus !== "success" || nPredictions < MIN_CONFIDENCE_PREDICTIONS || wape == null || !Number.isFinite(wape) || wape < 0) {
    const reason = evaluationStatus !== "success" ? "evaluation_failed" : nPredictions < MIN_CONFIDENCE_PREDICTIONS ? "insufficient_validation_predictions" : "wape_undefined";
    confidence = unavailableConfidence(reason, "Confidence belum tersedia karena evaluasi atau data validasi belum memenuhi persyaratan.");
  } else {
    const score = Math.max(0, Math.min(100, 100 - wape));
    const quality = score >= 80
      ? { label: "Reliabilitas tinggi", message: "Kesalahan relatif pada data validasi tergolong rendah.", color: "green" }
      : score >= 60
        ? { label: "Reliabilitas sedang", message: "Kesalahan relatif pada data validasi masih perlu diperhatikan.", color: "yellow" }
        : { label: "Reliabilitas rendah", message: "Kesalahan relatif pada data validasi cukup tinggi.", color: "red" };
    confidence = { score: Number(score.toFixed(2)), status: "available", reason: null, ...quality };
  }

  return {
    status: evaluationStatus,
    evaluation_status: evaluationStatus,
    freq: frequency,
    model_selected: selection.selectedModel,
    model_used: modelUsed,
    strategy: selection.strategy,
    selection_reason: selection.selectionReason,
    fallback_used: fallbackUsed,
    data_points: Number(selection.dataPoints ?? 0),
    evaluation_version: selection.evaluationVersion,
    evaluated_at: selection.strategy === "adaptive_selection" ? iso(selection.evaluatedAt) : null,
    decision_recorded_at: iso(selection.updatedAt),
    validation: {
      mae: selection.validationMae == null ? null : Number(selection.validationMae),
      rmse: selection.validationRmse == null ? null : Number(selection.validationRmse),
      wape,
      n_predictions: nPredictions,
    },
    confidence,
  };
}
