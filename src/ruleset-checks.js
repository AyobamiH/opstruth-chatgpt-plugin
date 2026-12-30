// Only evaluate status contexts returned by GitHub's active branch rules.
// This is separate from Actions outcomes, classic protection and merge authority.
export function requiredContexts(rules) {
  if (!Array.isArray(rules) || rules.some(rule => typeof rule?.type !== "string")) return null;
  const required = [];
  for (const rule of rules.filter(item => item.type === "required_status_checks")) {
    const checks = rule.parameters?.required_status_checks;
    if (!Array.isArray(checks) || !checks.length) return null;
    for (const { context, integration_id: appId } of checks.map(item => item ?? {})) {
      if (typeof context !== "string" || !context.trim() || context.length > 255
        || (appId != null && (!Number.isSafeInteger(appId) || appId < 1))) return null;
      if (!required.some(item => item.context === context && item.appId === (appId ?? null))) {
        required.push({ context, appId: appId ?? null });
      }
      if (required.length > 100) return null;
    }
  }
  return required;
}

function complete(page, items) {
  return Array.isArray(items) && items.length <= 100 && page.total_count === items.length;
}

export function checkPageProblem(head, checks, combined) {
  const runs = checks?.check_runs;
  const statuses = combined?.statuses;
  if (!complete(checks, runs) || !complete(combined, statuses)) return "incomplete_page";
  if (!/^[a-f0-9]{40}$/.test(head) || combined.sha !== head || runs.some(run => run?.head_sha !== head)) {
    return "head_mismatch";
  }
  if (statuses.some(s => typeof s?.context !== "string" || !s.context)
    || runs.some(r => typeof r.name !== "string" || !r.name)) return "invalid_context";
  return null;
}

export function evaluateContexts(head, required, checks, combined) {
  const issue = required?.length ? checkPageProblem(head, checks, combined) : "rules_unavailable";
  if (issue) return { head, verdict: "UNPROVEN", reason: issue, required, observations: [] };
  const runs = checks.check_runs;
  const statuses = combined.statuses;
  const names = new Set(required.map(item => item.context));
  const observations = [
    ...runs.filter(run => names.has(run.name)).map(run => ({
      context: run.name, appId: Number.isSafeInteger(run.app?.id) ? run.app.id : null, source: "check_run",
      state: run.status !== "completed" ? "pending" : typeof run.conclusion === "string" ? run.conclusion.slice(0, 64) : null,
    })),
    ...statuses.filter(s => names.has(s.context)).map(s => ({
      context: s.context, appId: null, source: "commit_status", state: typeof s.state === "string" ? s.state.slice(0, 64) : null,
    })),
  ];
  // A status cannot substitute for an app-bound check. Retain every matching
  // observation, including duplicates, so ordering cannot hide failures.
  const missing = required.some(r => !observations.some(o => o.context === r.context
    && (r.appId === null || r.appId === o.appId)));
  const failed = observations.some(o => ["failure", "error", "cancelled", "timed_out", "action_required", "startup_failure", "stale"].includes(o.state));
  const pending = observations.some(o => o.state !== "success");
  const verdict = failed ? "CONTRADICTED" : missing || pending ? "UNPROVEN" : "VERIFIED";
  const reason = failed ? "required_failure" : missing ? "missing_context_or_app" : pending ? "unfinished_or_unknown" : "all_required_succeeded";
  return { head, verdict, reason, required, observations };
}
