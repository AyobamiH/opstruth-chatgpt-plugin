import { declaredEnvironmentNames, fileContents, fileMap, paths } from "./github.js";
import { bounded, unique } from "./utils.js";
import { PLUGIN_VERSION } from "./version.js";

const SOURCE_VERSION = PLUGIN_VERSION;

function report(snapshot, skill) {
  const warnings = [];
  if (snapshot.limits.treeTruncated) warnings.push("GitHub truncated the recursive tree response.");
  if (snapshot.limits.archiveFallback) warnings.push("Only a bounded archive was available. GitHub branch and CI details remain unverified.");
  if (snapshot.limits.unread?.length && !(skill === "migration-review" && snapshot.capabilityCoverage?.migrations)) warnings.push(`Selected files could not be read within limits: ${snapshot.limits.unread.join(", ")}.`);
  return {
    contractVersion: "1.0.0",
    skill: { name: skill, version: SOURCE_VERSION },
    repository: snapshot.repository,
    status: warnings.length ? "partial" : "complete",
    verdict: {
      code: "insufficient_evidence",
      label: "Insufficient evidence",
      summary: "This is read-only public evidence; it does not prove fresh execution, runtime correctness or deployment readiness.",
    },
    confidence: {
      level: warnings.length ? "medium" : "high",
      reason: warnings[0] || "Repository identity and the bounded public tree were inspected.",
    },
    verified: [],
    warnings,
    failures: [],
    skipped: [],
    notVerified: [
      "Local working-tree state",
      "Fresh build and test execution by OpsTruth",
      "Runtime behavior",
      "Private CI and provider configuration",
    ],
    evidence: [],
    changedState: { changed: false, summary: "Read-only public GitHub inspection only." },
  };
}

function packageJson(snapshot) {
  const text = fileMap(snapshot).get("package.json");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function packageScripts(snapshot) {
  const pkg = packageJson(snapshot);
  return pkg && pkg.scripts && typeof pkg.scripts === "object" ? Object.keys(pkg.scripts).sort() : [];
}

function evidencePath(summary, evidence) {
  return { summary, evidence: Array.isArray(evidence) ? evidence : [evidence] };
}

function signalAssessment(verdict, reason, observations = []) {
  return { verdict, reason, observations };
}

function assessWorkflowRuns(githubStatus) {
  if (!githubStatus?.workflowRuns?.available) return signalAssessment("UNPROVEN", githubStatus?.workflowRuns?.reason || "workflow_api_unavailable");
  const head = githubStatus.headCommitSha;
  if (!head) return signalAssessment("UNPROVEN", "head_commit_unavailable");
  const exactHead = (githubStatus.workflowRuns.latest || []).filter((run) => run.headSha === head);
  if (!exactHead.length) return signalAssessment("UNPROVEN", "no_exact_head_workflow_runs");
  const terminalNonSuccess = exactHead.filter((run) => run.status === "completed" && run.conclusion !== "success");
  if (terminalNonSuccess.length) return signalAssessment("RISKY", "exact_head_workflow_not_successful", terminalNonSuccess);
  const incomplete = exactHead.filter((run) => run.status !== "completed" || !run.conclusion);
  if (incomplete.length) return signalAssessment("UNPROVEN", "exact_head_workflow_incomplete", incomplete);
  if (githubStatus.workflowRuns.totalObserved !== exactHead.length) return signalAssessment("UNPROVEN", "incomplete_workflowRuns_page");
  return signalAssessment("VERIFIED", "all_observed_exact_head_workflows_succeeded", exactHead);
}

function assessCheckRuns(githubStatus) {
  if (!githubStatus?.checkRuns?.available) return signalAssessment("UNPROVEN", githubStatus?.checkRuns?.reason || "check_runs_api_unavailable");
  const checks = githubStatus.checkRuns.latest || [];
  if (!githubStatus.headCommitSha) return signalAssessment("UNPROVEN", "head_commit_unavailable");
  if (!checks.length) return signalAssessment("UNPROVEN", "no_exact_head_check_runs");
  if (checks.some(run => run.headSha !== githubStatus.headCommitSha)) return signalAssessment("UNPROVEN", "check_run_head_unconfirmed");
  const terminalNonSuccess = checks.filter((run) => run.status === "completed" && run.conclusion !== "success");
  if (terminalNonSuccess.length) return signalAssessment("RISKY", "exact_head_check_run_not_successful", terminalNonSuccess);
  const incomplete = checks.filter((run) => run.status !== "completed" || !run.conclusion);
  if (incomplete.length) return signalAssessment("UNPROVEN", "exact_head_check_run_incomplete", incomplete);
  if (githubStatus.checkRuns.totalObserved !== checks.length) return signalAssessment("UNPROVEN", "incomplete_checkRuns_page");
  return signalAssessment("VERIFIED", "all_observed_exact_head_checks_succeeded", checks);
}

function assessCommitStatus(githubStatus) {
  if (!githubStatus?.commitStatus?.available) return signalAssessment("UNPROVEN", githubStatus?.commitStatus?.reason || "commit_status_api_unavailable");
  if (!githubStatus.headCommitSha) return signalAssessment("UNPROVEN", "head_commit_unavailable");
  const contexts = githubStatus.commitStatus.contexts || [];
  if (!contexts.length) return signalAssessment("UNPROVEN", "combined_status_has_no_contexts");
  if (githubStatus.commitStatus.headSha !== githubStatus.headCommitSha) return signalAssessment("UNPROVEN", "commit_status_head_unconfirmed");
  const risky = contexts.filter((status) => ["failure", "error"].includes(status.state));
  if (["failure", "error"].includes(githubStatus.commitStatus.state) || risky.length) {
    return signalAssessment("RISKY", "exact_head_commit_status_failed", risky.length ? risky : contexts);
  }
  const incomplete = contexts.filter((status) => status.state !== "success");
  if (githubStatus.commitStatus.state !== "success" || incomplete.length) {
    return signalAssessment("UNPROVEN", "exact_head_commit_status_incomplete", incomplete.length ? incomplete : contexts);
  }
  if (githubStatus.commitStatus.totalObserved !== contexts.length) return signalAssessment("UNPROVEN", "incomplete_commitStatus_page");
  return signalAssessment("VERIFIED", "all_exact_head_commit_status_contexts_succeeded", contexts);
}

function applySignalAssessment(result, label, assessment) {
  if (assessment.verdict === "VERIFIED") result.verified.push(label);
  else if (assessment.verdict === "RISKY") result.failures.push(`${label}: ${assessment.reason}.`);
  else result.notVerified.push(`${label}: ${assessment.reason}.`);
}

export function inspectRepository(snapshot) {
  const result = report(snapshot, "repo-map");
  const allPaths = paths(snapshot);
  if (fileMap(snapshot).has("package.json") && !packageJson(snapshot)) {
    result.status = "partial";
    result.warnings.push("Could not parse the root package.json. Package scripts are unverified.");
  }
  const topLevel = unique(allPaths.map((path) => path.split("/")[0])).sort();
  const manifests = allPaths.filter((path) => /(?:^|\/)(?:package\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|composer\.json)$/i.test(path));
  const workflows = allPaths.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path));
  const migrations = allPaths.filter((path) => /(?:^|\/)migrations?\//i.test(path));
  const tests = allPaths.filter((path) => /(?:^|\/)(?:test|tests|__tests__)\//i.test(path) || /\.(?:test|spec)\.[^.]+$/i.test(path));
  result.map = {
    topLevel: bounded(topLevel, 100),
    manifests: bounded(manifests, 100),
    workflows: bounded(workflows, 100),
    migrations: bounded(migrations, 100),
    tests: bounded(tests, 100),
    packageScriptNames: packageScripts(snapshot),
  };
  result.verified.push("Public repository identity", "Bounded repository tree", "Visible manifests and workflow paths");
  if (snapshot.limits.archiveFallback) result.notVerified.push("Default branch");
  else result.verified.push("Default branch");
  result.nextStep = result.status === "partial"
    ? { tool: "opstruth_inspect_repository", reason: "Resolve the reported coverage gap before relying on the map." }
    : { tool: "opstruth_audit_repository", reason: "Review this public repository for risks and missing evidence before handoff." };
  result.evidence.push(evidencePath("Repository metadata", snapshot.repository.htmlUrl));
  result.evidence.push(evidencePath("Tree identity", snapshot.repository.headTreeSha || "GitHub tree response"));
  return result;
}

export function auditEnvironment(snapshot) {
  const result = report(snapshot, "env-audit");
  const allPaths = paths(snapshot);
  const envFiles = allPaths.filter((path) => /(?:^|\/)\.env(?:\.|$)/i.test(path));
  const configs = allPaths.filter((path) => /(?:^|\/)(?:wrangler\.(?:toml|jsonc?)|vercel\.json|netlify\.toml|dockerfile|compose\.ya?ml|tsconfig\.json)$/i.test(path));
  result.environment = {
    referencedVariableNames: declaredEnvironmentNames(snapshot),
    visibleEnvironmentFilePaths: bounded(envFiles, 100),
    configurationFiles: bounded(configs, 100),
    packageScriptNames: packageScripts(snapshot),
  };
  result.verified.push("Environment variable names referenced in inspected source", "Visible environment and platform configuration paths");
  if (envFiles.length) result.warnings.push("Environment-style files are tracked. Their contents were deliberately not read.");
  result.skipped.push("Environment file contents and all environment values");
  result.evidence.push(evidencePath("Inspected source files", snapshot.files.map((file) => file.path)));
  return result;
}

const SECRET_PATTERNS = [
  ["private-key-material", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g],
  ["github-token-shape", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g],
  ["aws-access-key-shape", /\bAKIA[A-Z0-9]{16}\b/g],
  ["slack-token-shape", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g],
  ["generic-secret-assignment", /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*["'][^"'${\n]{12,}["']/gi],
];

export function auditSecrets(snapshot) {
  const result = report(snapshot, "secret-audit");
  const allPaths = paths(snapshot);
  const excludedSecretFiles = allPaths.filter((path) => /(?:^|\/)\.env(?:\.|$)|\.(?:pem|key|p12|pfx|keystore)$/i.test(path));
  const findings = [];
  for (const file of fileContents(snapshot)) {
    for (const [kind, pattern] of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of file.text.matchAll(pattern)) {
        const line = file.text.slice(0, match.index).split("\n").length;
        findings.push({ kind, path: file.path, line, preview: "[REDACTED]" });
        if (findings.length >= 100) break;
      }
      if (findings.length >= 100) break;
    }
  }
  const deduplicated = [...new Map(findings.map((finding) => [`${finding.path}:${finding.line}`, finding])).values()];
  result.secretRisk = { findings: deduplicated, excludedSecretFilePaths: bounded(excludedSecretFiles, 100), valuesReturned: false };
  result.verified.push("Bounded inspected source was checked for selected secret shapes", "Matched values were not returned");
  if (deduplicated.length) result.warnings.push(`${deduplicated.length} secret-like location(s) require human review.`);
  if (excludedSecretFiles.length) result.warnings.push("Secret-bearing file paths are visible in the tree and were not opened.");
  result.notVerified.push("Whether a pattern match is an active credential", "Repository history outside the inspected default-branch tree");
  result.evidence.push(evidencePath("Redacted secret-risk locations", deduplicated.map((item) => `${item.path}:${item.line}:${item.kind}`)));
  return result;
}

function routeFromFile(path) {
  const normalized = path.replace(/^src\//, "");
  let match = normalized.match(/^app\/(?:(.*)\/)?(page|route)\.(?:js|jsx|ts|tsx)$/);
  if (match) {
    const clean = String(match[1] || "").split("/").filter((part) => part && !/^\(.+\)$/.test(part) && !part.startsWith("@")).join("/");
    return { path: `/${clean}`.replace(/\/+/g, "/"), kind: match[2] === "route" ? "api-handler" : "page", source: path };
  }
  match = normalized.match(/^pages\/(.*)\.(?:js|jsx|ts|tsx)$/);
  if (match && !/^_(?:app|document|error)$/.test(match[1])) {
    const clean = match[1].replace(/(^|\/)index$/, "");
    return { path: `/${clean}`.replace(/\/+/g, "/"), kind: clean === "api" || clean.startsWith("api/") ? "api-handler" : "page", source: path };
  }
  return null;
}

function normalizedRoute(value) {
  const route = String(value || "").trim();
  if (!route.startsWith("/") || route.startsWith("//") || route.length > 240) return null;
  return route.replace(/\/{2,}/g, "/");
}

function extractedRoutes(file) {
  const routes = [];
  const add = (path, kind, method = null) => {
    const normalized = normalizedRoute(path);
    if (normalized) routes.push({ path: normalized, kind, ...(method ? { method } : {}), source: file.path });
  };

  if (!/\.(?:[cm]?[jt]sx?|json|ya?ml)$/i.test(file.path)) return routes;
  // A literal Worker guard describes a static path, without establishing reachability.
  const pathGuard = /^\s*(?:else\s+)?if\s*\(\s*(?:url|new URL\(request\.url\))\.pathname\s*===\s*(["'])(\/[^"'\r\n]*)\1/gm;
  for (const match of file.text.matchAll(pathGuard)) add(match[2], "pathname-guard");

  const methodPattern = /\b(?:app|router|server|api|fastify|hono)\s*\.\s*(get|post|put|patch|delete|options|head|all|use)\s*\(\s*(["'`])([^"'`\r\n]+)\2/g;
  for (const match of file.text.matchAll(methodPattern)) add(match[3], "http-handler", match[1].toUpperCase());

  const chainedPattern = /\b(?:app|router|server|api|fastify|hono)\s*\.\s*route\s*\(\s*(["'`])([^"'`\r\n]+)\1\s*\)\s*\.\s*(get|post|put|patch|delete|options|head|all)/g;
  for (const match of file.text.matchAll(chainedPattern)) add(match[2], "http-handler", match[3].toUpperCase());

  for (const match of file.text.matchAll(/<Route\b[^>]*\bpath\s*=\s*(["'])([^"']+)\1/g)) add(match[2], "declared-route");
  for (const match of file.text.matchAll(/\bpath\s*=\s*(["'])([^"']+)\1/g)) add(match[2], "declared-route");

  if (/(?:openapi|swagger)/i.test(file.path)) {
    for (const match of file.text.matchAll(/(["'])(\/[^"'\r\n]+)\1\s*:/g)) add(match[2], "contract-route");
  }
  return routes;
}

export function staticRoutes(snapshot) {
  const fileRoutes = paths(snapshot).map(routeFromFile).filter(Boolean);
  const declaredRoutes = fileContents(snapshot).flatMap(extractedRoutes);
  return [...new Map([...fileRoutes, ...declaredRoutes].map((route) => [
    `${route.method || "ANY"}:${route.path}:${route.source}`,
    route,
  ])).values()];
}

export function traceRoutes(snapshot) {
  const result = report(snapshot, "route-trace");
  result.routes = bounded(staticRoutes(snapshot), 250);
  if (result.routes.length) result.verified.push("Static route patterns in the bounded selection");
  if (!result.routes.length) result.warnings.push("No route patterns were found in the bounded source selection.");
  result.notVerified.push("Route reachability", "Middleware effects", "Authentication behavior", "Live responses");
  result.evidence.push(evidencePath("Route sources", result.routes.map((route) => route.source)));
  return result;
}

export function reviewApiContracts(snapshot) {
  const result = report(snapshot, "api-contract-audit");
  const allPaths = paths(snapshot);
  const contracts = allPaths.filter((path) => /(?:openapi|swagger|graphql|schema|contract)/i.test(path) && /\.(?:json|ya?ml|graphql|gql|ts|js)$/i.test(path));
  const routeSources = staticRoutes(snapshot).filter((route) => route.kind === "http-handler" || route.kind === "api-handler")
    .map((route) => route.source);
  const handlers = unique([
    ...allPaths.filter((path) => /(?:^|\/)(?:api\/|route\.(?:js|jsx|ts|tsx)$)/i.test(path)),
    ...routeSources,
  ]);
  result.apiContracts = { contracts: bounded(contracts, 150), handlers: bounded(handlers, 200) };
  result.verified.push("Visible API contract and handler paths");
  if (handlers.length && !contracts.length) result.warnings.push("API handlers are visible but no explicit contract artifact was detected.");
  result.notVerified.push("Deployed API behavior", "Backward compatibility", "Consumer conformance");
  result.evidence.push(evidencePath("Contract paths", contracts));
  result.evidence.push(evidencePath("Handler paths", handlers));
  return result;
}

export function reviewMigrations(snapshot) {
  const result = report(snapshot, "migration-review");
  const migrationPattern = /(?:^|\/)migrations?\//i;
  const migrationNamePattern = /migration/i;
  const migrationFiles = (snapshot.capabilityFiles?.migrations || fileContents(snapshot).filter((file) => migrationPattern.test(file.path) || migrationNamePattern.test(file.path.split("/").at(-1) || "")))
    .map((file) => ({ path: file.path, text: file.text }));
  const discoveredPaths = paths(snapshot).filter((path) => migrationPattern.test(path) || migrationNamePattern.test(path.split("/").at(-1) || "")).sort();
  const fallbackOmitted = discoveredPaths.filter((path) => !migrationFiles.some((file) => file.path === path))
    .map((path) => ({ path, reason: "not_in_capability_read_set" }));
  const coverage = snapshot.capabilityCoverage?.migrations || {
    complete: !snapshot.limits.treeTruncated && fallbackOmitted.length === 0,
    treeComplete: !snapshot.limits.treeTruncated,
    limits: { maxFiles: snapshot.limits.maxFiles, maxFileBytes: snapshot.limits.maxFileBytes, maxTotalBytes: snapshot.limits.maxTotalBytes },
    discovered: { count: discoveredPaths.length, paths: discoveredPaths, pathsTruncated: false },
    inspected: { count: migrationFiles.length, paths: migrationFiles.map((file) => file.path).sort(), pathsTruncated: false },
    omitted: { count: fallbackOmitted.length, items: fallbackOmitted, itemsTruncated: false },
    limitations: snapshot.limits.treeTruncated ? ["tree_truncated"] : [],
  };
  const riskPatterns = [
    ["drop-operation", /\bDROP\s+(?:TABLE|COLUMN|DATABASE|SCHEMA)\b/i],
    ["row-security-disabled", /\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i],
    ["security-definer", /\bSECURITY\s+DEFINER\b/i],
    ["alter-operation", /\bALTER\s+TABLE\b/i],
  ];
  const indicators = [];
  for (const file of migrationFiles) {
    for (const [kind, pattern] of riskPatterns) if (pattern.test(file.text)) indicators.push({ kind, path: file.path });
  }
  result.migrations = {
    files: migrationFiles.map((file) => file.path),
    riskIndicators: indicators,
    coverage,
  };
  if (coverage.complete) {
    result.verified.push("Capability-specific migration coverage and selected static risk indicators");
  } else {
    result.status = "partial";
    result.confidence = {
      level: "low",
      reason: "One or more migration paths were omitted, unreadable, or outside the complete observed tree.",
    };
    result.warnings.push(`Migration review coverage is incomplete: ${coverage.inspected.count} of ${coverage.discovered.count} discovered path(s) inspected; ${coverage.omitted.count} omitted.`);
    if (coverage.limitations?.length) result.warnings.push(`Migration coverage limitations: ${coverage.limitations.join(", ")}.`);
    result.notVerified.push("Complete migration contents and risk scan");
  }
  if (indicators.length) result.warnings.push("Migration risk indicators require ordering, backup and compatibility review.");
  result.notVerified.push("Applied migration state", "Database backup", "Rollback viability", "Production data compatibility");
  result.evidence.push(evidencePath("Migration files", result.migrations.files));
  return result;
}

export function checkGithubHandoff(snapshot) {
  const result = report(snapshot, "github-handoff");
  const allPaths = paths(snapshot);
  const workflows = allPaths.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path));
  const licenceFiles = allPaths.filter((path) => /(?:^|\/)licen[cs]e(?:\.|$)/i.test(path));
  const externalLicenceFiles = licenceFiles.filter((path) => /(?:^|\/)(?:node_modules|vendor|third[_-]?party|openai-cookbook|openclaw-docs|cookbook)(?:\/|$)/i.test(path));
  const projectLicenceFiles = licenceFiles.filter((path) => !externalLicenceFiles.includes(path));
  const githubSpdx = snapshot.repository.license === "NOASSERTION" ? null : snapshot.repository.license || null;
  const licenceStatus = githubSpdx && projectLicenceFiles.length ? "consistent"
    : githubSpdx ? "metadata_only"
      : projectLicenceFiles.length ? "tree_only" : "absent";
  const githubStatus = snapshot.githubStatus || null;
  const signals = {
    workflows,
    contributing: allPaths.some((path) => /(?:^|\/)contributing\.md$/i.test(path)),
    pullRequestTemplate: allPaths.some((path) => /pull_request_template/i.test(path)),
    securityPolicy: allPaths.some((path) => /(?:^|\/)security\.md$/i.test(path)),
    licence: {
      present: Boolean(githubSpdx || projectLicenceFiles.length),
      githubSpdx,
      detectedFiles: bounded(projectLicenceFiles, 20),
      ignoredExternalFiles: bounded(externalLicenceFiles, 20),
      status: licenceStatus,
    },
    packageScriptNames: packageScripts(snapshot),
    publicGithubStatus: githubStatus,
    signalAssessments: {
      workflowRuns: assessWorkflowRuns(githubStatus),
      checkRuns: assessCheckRuns(githubStatus),
      commitStatus: assessCommitStatus(githubStatus),
    },
  };
  result.githubHandoff = signals;
  if (workflows.length) result.verified.push("Visible GitHub workflow files");
  if (signals.packageScriptNames.length) result.verified.push("Package script names");
  if (!workflows.length) result.warnings.push("No GitHub Actions workflow was visible.");
  if (!signals.pullRequestTemplate) result.warnings.push("No pull request template was visible.");
  if (licenceStatus === "tree_only") result.warnings.push("A licence file is visible, but GitHub did not report a recognised SPDX licence.");
  if (licenceStatus === "metadata_only") result.warnings.push("GitHub reports a licence, but no licence file was visible in the bounded tree.");

  applySignalAssessment(result, "Exact-head public GitHub Actions success", signals.signalAssessments.workflowRuns);
  applySignalAssessment(result, "Exact-head check-run success", signals.signalAssessments.checkRuns);
  applySignalAssessment(result, "Exact-head combined commit-status success", signals.signalAssessments.commitStatus);
  for (const [name, assessment] of Object.entries(signals.signalAssessments)) {
    if (assessment.verdict !== "VERIFIED") result.warnings.push(`${name}: ${assessment.verdict.toLowerCase()} (${assessment.reason}).`);
  }

  if (githubStatus?.branchProtection?.available) {
    result.verified.push("Default-branch protection flag");
    if (!githubStatus.branchProtection.protected) result.warnings.push("GitHub reports that the default branch is not protected.");
  } else {
    result.status = "partial";
    result.notVerified.push("Branch protection");
  }
  if (Object.values(signals.signalAssessments).some(s => s.verdict === "UNPROVEN")) result.status = "partial";
  result.notVerified.push("Review approvals", "Unpushed local commits");
  result.evidence.push(evidencePath("Workflow paths", workflows));
  if (githubStatus?.workflowRuns?.latest?.length) {
    result.evidence.push(evidencePath("Recent public workflow runs", githubStatus.workflowRuns.latest.map((run) => run.htmlUrl || `${run.name}:${run.conclusion || run.status}`)));
  }
  return result;
}

export function checkDeployment(snapshot) {
  const result = report(snapshot, "deployment-preflight");
  const allPaths = paths(snapshot);
  const configs = allPaths.filter((path) => /(?:^|\/)(?:wrangler\.(?:toml|jsonc?)|vercel\.json|netlify\.toml|fly\.toml|render\.ya?ml|dockerfile|compose\.ya?ml|railway\.json)$/i.test(path));
  const platforms = [];
  for (const path of configs) {
    if (/wrangler/i.test(path)) platforms.push("Cloudflare");
    if (/vercel/i.test(path)) platforms.push("Vercel");
    if (/netlify/i.test(path)) platforms.push("Netlify");
    if (/docker|compose/i.test(path)) platforms.push("Container");
    if (/fly/i.test(path)) platforms.push("Fly.io");
    if (/render/i.test(path)) platforms.push("Render");
    if (/railway/i.test(path)) platforms.push("Railway");
  }
  const scripts = packageScripts(snapshot).filter((name) => /deploy|release|publish|build|preview/i.test(name));
  result.deployment = { configurationFiles: bounded(configs, 100), platforms: unique(platforms), packageScriptNames: scripts };
  result.verified.push("Visible deployment configuration paths, platform indicators and script names");
  if (!configs.length) result.warnings.push("No recognised deployment configuration was visible in the bounded tree.");
  result.notVerified.push("Credential availability", "Provider project binding", "Build success", "Live deployment health");
  result.evidence.push(evidencePath("Deployment configuration", configs));
  return result;
}

export function fullAudit(snapshot) {
  const result = report(snapshot, "audit");
  const sections = {
    repository: inspectRepository(snapshot),
    environment: auditEnvironment(snapshot),
    secrets: auditSecrets(snapshot),
    routes: traceRoutes(snapshot),
    apiContracts: reviewApiContracts(snapshot),
    migrations: reviewMigrations(snapshot),
    githubHandoff: checkGithubHandoff(snapshot),
    deployment: checkDeployment(snapshot),
  };
  result.sections = Object.fromEntries(Object.entries(sections).map(([key, value]) => [key, {
    status: value.status,
    verified: value.verified,
    failures: value.failures,
    notVerified: value.notVerified,
    warnings: value.warnings,
  }]));
  result.verified = unique(Object.values(sections).flatMap((section) => section.verified));
  result.warnings = unique(Object.values(sections).flatMap((section) => section.warnings));
  result.failures = unique(Object.values(sections).flatMap((section) => section.failures));
  result.skipped = unique(Object.values(sections).flatMap((section) => section.skipped));
  result.notVerified = unique(Object.values(sections).flatMap((section) => section.notVerified));
  result.details = {
    map: sections.repository.map,
    environment: sections.environment.environment,
    secretRisk: sections.secrets.secretRisk,
    routes: sections.routes.routes,
    apiContracts: sections.apiContracts.apiContracts,
    migrations: sections.migrations.migrations,
    githubHandoff: sections.githubHandoff.githubHandoff,
    deployment: sections.deployment.deployment,
  };
  result.evidence = unique(Object.values(sections).flatMap((section) => section.evidence).map((entry) => JSON.stringify(entry)))
    .map((entry) => JSON.parse(entry));
  if (Object.values(sections).some((section) => section.status !== "complete")) result.status = "partial";
  result.nextStep = snapshot.limits.archiveFallback || sections.githubHandoff.failures.length || sections.githubHandoff.status === "partial"
    ? { tool: "opstruth_check_github_handoff", reason: "Review missing or unsuccessful GitHub signals on this exact commit before relying on CI." }
    : result.status === "partial" || result.warnings.length || result.failures.length
      ? { tool: "opstruth_audit_repository", reason: "Resolve the reported evidence gaps and repeat the audit on the next revision." }
      : { tool: "opstruth_snapshot_evidence", reason: "Keep a signed baseline for comparison with the next revision." };
  result.verdict = result.failures.length
    ? { code: "not_ready", label: "Not ready", summary: "Blocking evidence failures remain." }
    : result.warnings.length || result.status === "partial"
      ? { code: "insufficient_evidence", label: "Insufficient evidence", summary: "Warnings or proof gaps remain; validate them before release." }
      : { code: "ready_for_live_validation", label: "Ready for live validation", summary: "Public evidence is internally consistent enough for the next approved validation step; it is not a production approval." };
  return result;
}
