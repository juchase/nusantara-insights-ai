export function hasFiniteNumber(value) {
  if (value === null || value === undefined || value === "") return false;
  if (typeof value === "boolean") return false;
  return Number.isFinite(Number(value));
}

export function deriveInsightGrowthMetrics(demandGrowthPct, averageForecast) {
  const rawGrowth = hasFiniteNumber(demandGrowthPct) ? Number(demandGrowthPct) : 0;
  const average = hasFiniteNumber(averageForecast) ? Number(averageForecast) : 0;
  return {
    growthPercentage: rawGrowth,
    forecastTrend: rawGrowth > 0 ? "up" : rawGrowth < 0 ? "down" : "stable",
    lowVolume: average < 10 && Math.abs(rawGrowth) > 50,
  };
}

export function getLatestActual(data) {
  if (!Array.isArray(data)) return null;
  for (let index = data.length - 1; index >= 0; index -= 1) {
    const value = data[index]?.actual;
    if (hasFiniteNumber(value)) return Number(value);
  }
  return null;
}

export function getAveragePredicted(data, forecastSummary) {
  if (forecastSummary && hasFiniteNumber(forecastSummary.avg)) {
    return Number(forecastSummary.avg);
  }
  if (!Array.isArray(data)) return null;
  const values = data
    .map((point) => point?.predicted)
    .filter((value) => hasFiniteNumber(value))
    .map((value) => Number(value));
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function getDemandAlert(growth) {
  if (growth > 20) {
    return {
      text: "Permintaan diprediksi meningkat signifikan",
      className: "bg-secondary/20 text-secondary",
    };
  }
  if (growth > 5) {
    return {
      text: "Pertumbuhan permintaan moderat",
      className: "bg-secondary/20 text-secondary",
    };
  }
  if (growth < -10) {
    return {
      text: "Permintaan diprediksi menurun",
      className: "bg-danger/20 text-danger",
    };
  }
  return {
    text: "Permintaan diprediksi stabil",
    className: "bg-tertiary/20 text-tertiary",
  };
}

export function getUnitDemandAlert(unitDifference) {
  if (unitDifference > 0) {
    return {
      text: "Permintaan diprediksi meningkat",
      className: "bg-secondary/20 text-secondary",
    };
  }
  if (unitDifference < 0) {
    return {
      text: "Permintaan diprediksi menurun",
      className: "bg-danger/20 text-danger",
    };
  }
  return {
    text: "Permintaan diprediksi stabil",
    className: "bg-tertiary/20 text-tertiary",
  };
}

export function buildForecastChartMetrics({ data, growth, forecastSummary }) {
  const latestActual = getLatestActual(data);
  const avgPredicted = getAveragePredicted(data, forecastSummary);
  const finiteGrowth = hasFiniteNumber(growth) ? Number(growth) : 0;
  const hasUnitComparison = latestActual !== null && avgPredicted !== null;
  const shouldShowAbsUnit =
    hasUnitComparison && (latestActual < 10 || avgPredicted < 10);

  if (shouldShowAbsUnit) {
    const unitDifference = Math.round(avgPredicted - latestActual);
    let growthDisplay = "0 unit";
    let growthColor = "var(--color-tertiary)";
    if (unitDifference > 0) {
      growthDisplay = `+${unitDifference} unit`;
      growthColor = "var(--color-secondary)";
    } else if (unitDifference < 0) {
      growthDisplay = `${unitDifference} unit`;
      growthColor = "var(--color-danger)";
    }
    return {
      latestActual,
      avgPredicted,
      shouldShowAbsUnit,
      unitDifference,
      growthDisplay,
      growthColor,
      alert: getUnitDemandAlert(unitDifference),
    };
  }

  let growthDisplay = "0%";
  let growthColor = "var(--color-tertiary)";
  if (finiteGrowth > 0) {
    growthDisplay = `+${finiteGrowth}%`;
    growthColor = "var(--color-secondary)";
  } else if (finiteGrowth < 0) {
    growthDisplay = `${finiteGrowth}%`;
    growthColor = "var(--color-danger)";
  }
  return {
    latestActual,
    avgPredicted,
    shouldShowAbsUnit,
    unitDifference: null,
    growthDisplay,
    growthColor,
    alert: getDemandAlert(finiteGrowth),
  };
}
