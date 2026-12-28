function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function identified(row) {
  return Number.isSafeInteger(row?.pid) && row.pid > 0 && nonempty(row.start);
}

/**
 * Offline evidence only. Both records must name the expected run and root
 * process. The census is of the entire owned population, not argv matches.
 * Even agreement on zero does not establish prevention or authorize launch.
 */
export function evaluateContainment(run, verdict, census) {
  const unknown = { residual: "unknown", quarantine: true };
  const keys = ["nonce", "job", "candidate", "pid", "start"];
  if (!identified(run) || ![run.nonce, run.job, run.candidate].every(nonempty) ||
      !keys.every((key) => verdict?.[key] === run[key] && census?.[key] === run[key])) {
    return unknown;
  }
  if (census.complete !== true || !Array.isArray(census.owned) ||
      census.count !== census.owned.length || !["zero", "present"].includes(verdict.residual)) {
    return unknown;
  }
  const seen = new Set();
  for (const row of census.owned) {
    if (!identified(row) || seen.has(row.pid) || (row.pid === run.pid && row.start !== run.start)) {
      return unknown;
    }
    seen.add(row.pid);
  }
  if (seen.size > 0 || verdict.residual === "present") {
    return { residual: "present", quarantine: true };
  }
  return { residual: "zero", quarantine: false };
}
