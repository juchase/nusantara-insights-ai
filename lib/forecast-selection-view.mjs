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

function unavailableView(frequency, latestModel, reason, message) {
  return {
    status: "unavailable",
    evaluation_status: "unavailable",
    freq: frequency,
    model_selected: null,
    model_used: latestModel,
    strategy: "unavailable",
    fallback_used: false,
    selection_reason: null,
    data_points: 0,
    evaluation_version: null,
    evaluated_at: null,
    decision_recorded_at: null,
    validation: null,
    confidence: unavailableConfidence(reason, message),
  };
}

function staleView(selection, frequency, latestModel, reason, message) {
  return {
    status: "stale",
    evaluation_status: "stale",
    freq: frequency,
    model_selected: null,
    model_used: latestModel,
    strategy: selection.strategy,
    fallback_used: true,
    selection_reason: selection.selectionReason,
    data_points: Number(selection.dataPoints ?? 0),
    evaluation_version: selection.evaluationVersion,
    evaluated_at: null,
    decision_recorded_at: iso(selection.updatedAt),
    validation: null,
    confidence: unavailableConfidence(reason, message),
  };
}

function buildConfidence({ fallbackUsed, evaluationStatus, nPredictions, wape, metricsAvailable }) {
  if (fallbackUsed) {
    return unavailableConfidence(
      "fallback_model_used",
      "Metrik model terpilih tidak mewakili model yang digunakan.",
    );
  }
  if (evaluationStatus !== "success") {
    return unavailableConfidence(
      "evaluation_failed",
      "Confidence belum tersedia karena evaluasi atau data validasi belum memenuhi persyaratan.",
    );
  }
  if (!metricsAvailable) {
    return unavailableConfidence(
      "validation_metrics_unavailable",
      "Metadata validasi tidak tersedia untuk generasi prediksi ini.",
    );
  }
  if (nPredictions < MIN_CONFIDENCE_PREDICTIONS) {
    return unavailableConfidence(
      "insufficient_validation_predictions",
      "Confidence belum tersedia karena evaluasi atau data validasi belum memenuhi persyaratan.",
    );
  }
  if (wape == null || !Number.isFinite(wape) || wape < 0) {
    return unavailableConfidence(
      "wape_undefined",
      "Confidence belum tersedia karena evaluasi atau data validasi belum memenuhi persyaratan.",
    );
  }
  const score = Math.max(0, Math.min(100, 100 - wape));
  const quality = score >= 80
    ? { label: "Reliabilitas tinggi", message: "Kesalahan relatif pada data validasi tergolong rendah.", color: "green" }
    : score >= 60
      ? { label: "Reliabilitas sedang", message: "Kesalahan relatif pada data validasi masih perlu diperhatikan.", color: "yellow" }
      : { label: "Reliabilitas rendah", message: "Kesalahan relatif pada data validasi cukup tinggi.", color: "red" };
  return { score: Number(score.toFixed(2)), status: "available", reason: null, ...quality };
}

function selectionMatchesSnapshot(selection, snapshot) {
  if (!selection) return false;
  return selection.selectedModel === snapshot.selectedModel
    && selection.strategy === snapshot.strategy
    && selection.evaluationVersion === snapshot.evaluationVersion
    && selection.evaluationStatus === snapshot.evaluationStatus;
}

function buildGenerationView(selection, latestPrediction, generation, frequency, latestModel) {
  const snapshot = generation?.selectionSnapshot;
  const frequencyMatches = !generation?.frequency || generation.frequency === frequency;
  const productMatches = !latestPrediction?.productId
    || !generation?.productId
    || latestPrediction.productId === generation.productId;
  const requiredStrings = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
    ? ["selectedModel", "strategy", "evaluationVersion", "evaluationStatus"].map((key) => snapshot[key])
    : [];
  if (
    !generation
    || !frequencyMatches
    || !productMatches
    || requiredStrings.length !== 4
    || !requiredStrings.every((value) => typeof value === "string" && value.trim())
  ) {
    return unavailableView(
      frequency,
      latestModel,
      "generation_snapshot_unavailable",
      "Metadata selectionSnapshot untuk generasi prediksi ini tidak tersedia.",
    );
  }

  const generationTime = generation.createdAt ? new Date(generation.createdAt).getTime() : Number.NaN;
  const selectionTime = selection?.updatedAt ? new Date(selection.updatedAt).getTime() : Number.NaN;
  const selectionNotNewer = !Number.isFinite(generationTime)
    || !Number.isFinite(selectionTime)
    || selectionTime <= generationTime;
  const metricsAvailable = selectionMatchesSnapshot(selection, snapshot) && selectionNotNewer;
  const modelSelected = snapshot.selectedModel;
  const modelUsed = latestModel ?? modelSelected;
  const evaluationStatus = snapshot.evaluationStatus;
  const fallbackUsed = evaluationStatus !== "success"
    || modelUsed.toLowerCase() !== modelSelected.toLowerCase();
  const wape = metricsAvailable && selection.validationWape != null
    ? Number(selection.validationWape)
    : null;
  const nPredictions = metricsAvailable ? Number(selection.nPredictions ?? 0) : 0;
  const validation = metricsAvailable
    ? {
        mae: selection.validationMae == null ? null : Number(selection.validationMae),
        rmse: selection.validationRmse == null ? null : Number(selection.validationRmse),
        wape,
        n_predictions: nPredictions,
      }
    : null;

  return {
    status: evaluationStatus,
    evaluation_status: evaluationStatus,
    freq: frequency,
    model_selected: modelSelected,
    model_used: modelUsed,
    strategy: snapshot.strategy,
    selection_reason: metricsAvailable ? selection.selectionReason : null,
    fallback_used: fallbackUsed,
    data_points: metricsAvailable ? Number(selection.dataPoints ?? 0) : 0,
    evaluation_version: snapshot.evaluationVersion,
    evaluated_at: metricsAvailable && snapshot.strategy === "adaptive_selection"
      ? iso(selection.evaluatedAt)
      : null,
    decision_recorded_at: iso(generation.createdAt ?? (metricsAvailable ? selection.updatedAt : null)),
    validation,
    confidence: buildConfidence({
      fallbackUsed,
      evaluationStatus,
      nPredictions,
      wape,
      metricsAvailable,
    }),
    metadata_source: "forecast_generation",
  };
}

/** Project the persisted decision into the response used by Forecast page. */
export function buildForecastSelectionView(
  selection,
  latestPrediction,
  frequency,
  generation = null,
) {
  const latestModel = latestPrediction?.modelVersion?.split(":").pop() || null;

  if (latestPrediction?.forecastGenerationId) {
    return buildGenerationView(selection, latestPrediction, generation, frequency, latestModel);
  }

  if (!selection) {
    return unavailableView(
      frequency,
      latestModel,
      "selection_not_persisted",
      "Belum ada keputusan model yang tersimpan.",
    );
  }

  const current = isCurrentSelectionVersion(
    frequency,
    selection.strategy,
    selection.evaluationVersion,
  );
  if (!current) {
    return staleView(
      selection,
      frequency,
      latestModel,
      "selection_stale",
      "Keputusan lama perlu dihitung ulang dengan definisi periode saat ini.",
    );
  }

  if (latestPrediction?.createdAt && selection.updatedAt) {
    const predictionTime = new Date(latestPrediction.createdAt).getTime();
    const selectionTime = new Date(selection.updatedAt).getTime();
    if (Number.isFinite(predictionTime) && Number.isFinite(selectionTime) && selectionTime > predictionTime) {
      return staleView(
        selection,
        frequency,
        latestModel,
        "selection_newer_than_prediction",
        "Metadata evaluasi lebih baru daripada prediksi yang ditampilkan dan tidak digunakan.",
      );
    }
  }

  const modelUsed = latestModel ?? selection.selectedModel;
  const evaluationStatus = selection.evaluationStatus;
  const fallbackUsed = evaluationStatus !== "success"
    || modelUsed.toLowerCase() !== selection.selectedModel.toLowerCase();
  const wape = selection.validationWape == null ? null : Number(selection.validationWape);
  const nPredictions = Number(selection.nPredictions ?? 0);
  const confidence = buildConfidence({
    fallbackUsed,
    evaluationStatus,
    nPredictions,
    wape,
    metricsAvailable: true,
  });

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
    metadata_source: "forecast_model_selection",
  };
}
