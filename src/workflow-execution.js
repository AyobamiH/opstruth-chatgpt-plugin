// A failed workflow conclusion is retained even when GitHub never assigned a
// runner. Only provider evidence can distinguish this from an executed failure.
const billingMessage = "The job was not started because your account is locked due to a billing issue.";
const positive = n => Number.isSafeInteger(n) && n > 0;

export async function blockedExecutions({ workflows, checks, ruleset, head, prefix, read }) {
  const runs = workflows?.workflow_runs;
  const none = new Map();
  if (ruleset?.verdict !== "VERIFIED" || ruleset.head !== head
    || !Array.isArray(runs) || runs.length > 20 || workflows.total_count !== runs.length
    || !Array.isArray(checks?.check_runs) || checks.total_count !== checks.check_runs.length
    || runs.some(run => run?.head_sha !== head || run.status !== "completed"
      || !["success", "failure", "skipped"].includes(run.conclusion))) return none;

  // Bound extra reads to four attempt pages and six annotation pages. Never
  // follow supplied URLs or accept workflow output as a provider diagnostic.
  const failures = runs.filter(run => run.conclusion === "failure");
  if (!failures.length || failures.length > 4
    || new Set(runs.map(run => run.id)).size !== runs.length
    || failures.some(run => !positive(run.id) || !positive(run.run_attempt) || !positive(run.check_suite_id))) return none;
  const pages = await Promise.all(failures.map(run =>
    read(prefix + "/actions/runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs?per_page=100")));
  const evidence = new Map();
  const failedIds = new Set();
  for (const [index, run] of failures.entries()) {
    const page = pages[index]?.value;
    const jobs = page?.jobs;
    if (!Array.isArray(jobs) || !jobs.length || jobs.length > 100 || page.total_count !== jobs.length
      || new Set(jobs.map(job => job?.id)).size !== jobs.length) return none;
    const suite = checks.check_runs.filter(check => check?.check_suite?.id === run.check_suite_id);
    if (suite.length !== jobs.length) return none;
    const failed = [];
    const cancelled = [];
    for (const job of jobs) {
      if (!positive(job?.id) || job.run_id !== run.id || job.run_attempt !== run.run_attempt
        || job.head_sha !== head || job.status !== "completed" || job.runner_id !== 0
        || !Array.isArray(job.steps) || job.steps.length !== 0) return none;
      const check = suite.find(item => item.id === job.id);
      if (check?.app?.id !== 15368 || check.app.slug !== "github-actions" || check.head_sha !== head
        || check.status !== "completed" || check.conclusion !== job.conclusion) return none;
      if (job.conclusion === "cancelled") cancelled.push(job.id);
      else if (job.conclusion === "failure" && check.output?.annotations_count === 1) {
        failed.push(job.id);
        failedIds.add(job.id);
      } else return none;
    }
    if (!failed.length || failedIds.size > 6) return none;
    evidence.set(run.id, { reason: "github_billing_block", attempt: run.run_attempt,
      checkSuiteId: run.check_suite_id, failed, cancelled, executedSteps: 0 });
  }
  const annotations = await Promise.all([...failedIds].map(id => read(prefix + "/check-runs/" + id + "/annotations")));
  for (const result of annotations) {
    const items = result?.value;
    if (!Array.isArray(items) || items.length !== 1 || items[0]?.path !== ".github"
      || items[0].annotation_level !== "failure" || items[0].message !== billingMessage) return none;
  }
  return evidence;
}
