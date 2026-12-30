import { blockedExecutions } from "./workflow-execution.js";
import { checkPageProblem, requiredContexts, evaluateContexts } from "./ruleset-checks.js";
import { bounded, unique } from "./utils.js";
import { PLUGIN_VERSION } from "./version.js";
import { createGithubAppClient } from "./github-app.js";

const MAX_TREE_ENTRIES = 20000;
// Keep repository, status and file fetches below Cloudflare's per-invocation subrequest ceiling.
const MAX_FILES = 30;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_MIGRATION_FILES = 12;
const MAX_MIGRATION_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_COVERAGE_PATHS = 100;
const MAX_GITHUB_API_BYTES = 16 * 1024 * 1024;
const MAX_ARCHIVE_COMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const decoder = new TextDecoder();
const TEXT_EXTENSIONS = new Set([
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "json", "jsonc", "md", "mdx", "yaml", "yml",
  "toml", "sql", "graphql", "gql", "html", "css", "scss", "txt", "sh", "py", "go", "rs",
]);

export function parseRepository(input) {
  const value = String(input || "").trim();
  let candidate = value.replace(/\/+$/, "");
  if (/^https?:\/\//i.test(candidate)) {
    let url;
    try {
      url = new URL(candidate);
    } catch {
      throw Object.assign(new Error("Repository URL is invalid"), { code: "REPOSITORY_INPUT_INVALID" });
    }
    if (url.protocol !== "https:" || url.host !== "github.com" || url.username || url.password
      || /\\|\/(?:\.|%2e){1,2}(?:\/|$)/i.test(value.split(/[?#]/)[0])) {
      throw Object.assign(new Error("Only public GitHub repositories are supported"), { code: "REPOSITORY_INPUT_INVALID" });
    }
    candidate = url.pathname.slice(1).replace(/\/+$/, "");
    if (candidate.split("/").length > 2) {
      throw Object.assign(new Error("Use the repository root. This check covers the default branch only."), { code: "REPOSITORY_INPUT_INVALID" });
    }
  }
  candidate = candidate.replace(/\.git$/, "");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(candidate) || candidate.includes("..") || candidate.endsWith("/.")) {
    throw Object.assign(new Error("Repository must be owner/name or a public GitHub URL"), { code: "REPOSITORY_INPUT_INVALID" });
  }
  const [owner, repo] = candidate.split("/");
  return { owner, repo, fullName: `${owner}/${repo}`, htmlUrl: `https://github.com/${owner}/${repo}` };
}

async function cachedFetch(request, ctx) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (cache) {
    const cached = await cache.match(request);
    if (cached) return cached;
  }
  const response = await fetch(request);
  if (cache && response.ok) {
    const headers = new Headers(response.headers);
    headers.set("cache-control", "public, max-age=300");
    const cacheable = new Response(response.clone().body, { status: response.status, headers });
    const write = cache.put(request, cacheable);
    if (ctx?.waitUntil) ctx.waitUntil(write);
    else await write;
  }
  return response;
}

function githubHeaders() {
  return {
    accept: "application/vnd.github+json",
    "user-agent": `opstruth-chatgpt-plugin/${PLUGIN_VERSION}`,
    "x-github-api-version": "2022-11-28",
  };
}

// Honour all provider lower bounds. Never shorten a long wait into an immediate retry.
function publicRetrySeconds(headers) {
  const now = Date.now();
  const raw = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-reset");
  const waits = [];
  if (raw !== null) {
    const delay = /^\d+$/.test(raw) ? Number(raw) : Math.ceil((Date.parse(raw) - now) / 1000);
    if (!Number.isSafeInteger(delay) || delay < 0) return null;
    waits.push(delay);
  }
  if (headers.get("x-ratelimit-remaining") === "0" && reset !== null) {
    if (!/^\d+$/.test(reset) || !Number.isSafeInteger(Number(reset))) return null;
    waits.push(Math.ceil(Number(reset) - now / 1000));
  }
  return waits.length ? Math.max(1, ...waits) : null;
}

async function githubApi(path, ctx, env = {}, options = {}) {
  const headers = githubHeaders();
  const request = new Request(`https://api.github.com${path}`, { headers, redirect: options.redirect ?? "follow" });
  const response = options.fresh ? await fetch(request) : await cachedFetch(request, ctx);
  if (!response.ok) {
    if (response.status === 404) throw Object.assign(new Error("Repository was not found or is not public"), { code: "REPOSITORY_UNAVAILABLE" });
    if (response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))) {
      const error = new Error("GitHub public rate limit reached");
      error.code = "GITHUB_RATE_LIMIT";
      error.retryAfterSeconds = publicRetrySeconds(response.headers);
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    throw new Error(`GitHub request failed with status ${response.status}`);
  }
  const bytes = await readBounded(response.body, MAX_GITHUB_API_BYTES, "GitHub API response");
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error("GitHub API returned invalid JSON");
  }
}

async function optionalGithubApi(path, ctx, env = {}, options = {}) {
  try {
    return { available: true, value: await githubApi(path, ctx, env, options), reason: null };
  } catch (error) {
    return { available: false, value: null, reason: error?.code === "GITHUB_RATE_LIMIT" ? "rate_limited" : error.message };
  }
}

function extension(path) {
  const name = path.split("/").at(-1) || "";
  return name.includes(".") ? name.split(".").at(-1).toLowerCase() : "";
}

function unsafeToRead(path) {
  const lower = path.toLowerCase();
  const base = lower.split("/").at(-1);
  return base === ".env" || base.startsWith(".env.") || /(?:^|\/)(?:id_rsa|id_ed25519|credentials|secrets?)(?:\.|$)/.test(lower)
    || /\.(?:pem|key|p12|pfx|keystore)$/i.test(lower);
}

function priority(path) {
  const lower = path.toLowerCase();
  const base = lower.split("/").at(-1);
  let score = 10;
  if (["package.json", "pyproject.toml", "cargo.toml", "go.mod", "pom.xml", "composer.json"].includes(base)) score = lower.includes("/") ? 88 : 100;
  else if (["wrangler.json", "wrangler.jsonc", "wrangler.toml", "vercel.json", "netlify.toml", "dockerfile", "tsconfig.json", "openapi.json", "openapi.yaml", "openapi.yml"].includes(base)) score = 100;
  else if (lower.startsWith(".github/workflows/") || ["readme.md", "contributing.md", "security.md"].includes(base)) score = 95;
  else if (/(?:^|\/)migrations?\//.test(lower)) score = 90;
  else if (/(?:^|\/)(?:app|pages)\/.+\/(?:page|route)\.(?:js|jsx|ts|tsx)$/.test(lower)) score = 92;
  else if (/(?:^|\/)(?:orchestrator|server|backend|api|worker)\/src\/(?:index|app|server|router|routes|api|worker|openapi)\.(?:js|jsx|ts|tsx|mjs|cjs)$/.test(lower)) score = 99;
  else if (/(?:^|\/)src\/(?:index|app|server|router|routes|api|worker)\.(?:js|jsx|ts|tsx|mjs|cjs)$/.test(lower)) score = 96;
  else if (/(?:router|routes|api|server|worker|index)\.(?:js|jsx|ts|tsx|mjs|cjs)$/.test(base)) score = 84;
  else if (/(?:^|\/)(?:src|app|pages|api|server|worker)\//.test(lower)) score = 62;
  else if (/\.(?:md|json|ya?ml|toml)$/.test(lower)) score = 30;

  if (/(?:^|\/)(?:node_modules|dist|build|coverage|vendor|third[_-]?party|\.next|\.cache|fixtures?|__snapshots__)(?:\/|$)/.test(lower)) return -100;
  if (/(?:^|\/)(?:openai-cookbook|openclaw-docs|cookbook)(?:\/|$)/.test(lower)) score -= 90;
  else if (/(?:^|\/)(?:test|tests|examples?|docs)(?:\/|$)/.test(lower) && score < 90) score -= 70;
  return score;
}

function selectFiles(tree) {
  return tree
    .filter((entry) => entry.type === "blob" && Number(entry.size || 0) <= MAX_FILE_BYTES)
    .filter((entry) => TEXT_EXTENSIONS.has(extension(entry.path)) || priority(entry.path) >= 90)
    .filter((entry) => !unsafeToRead(entry.path))
    .filter((entry) => priority(entry.path) > 0)
    .sort((left, right) => priority(right.path) - priority(left.path) || left.path.localeCompare(right.path))
    .slice(0, MAX_FILES);
}

function isMigrationPath(path) {
  return /(?:^|\/)migrations?\//i.test(path) || /migration/i.test(path.split("/").at(-1) || "");
}

function coverageList(paths) {
  const sorted = [...paths].sort();
  return { count: sorted.length, paths: sorted.slice(0, MAX_COVERAGE_PATHS), pathsTruncated: sorted.length > MAX_COVERAGE_PATHS };
}

function migrationCoverage(tree, files, omissions, treeTruncated, limitations = []) {
  const discoveredPaths = tree.filter((entry) => entry.type === "blob" && isMigrationPath(entry.path)).map((entry) => entry.path);
  const inspectedPaths = files.map((file) => file.path);
  const sortedOmissions = [...omissions].sort((left, right) => left.path.localeCompare(right.path) || left.reason.localeCompare(right.reason));
  return {
    complete: !treeTruncated && sortedOmissions.length === 0 && inspectedPaths.length === discoveredPaths.length,
    treeComplete: !treeTruncated,
    limits: { maxFiles: MAX_MIGRATION_FILES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_MIGRATION_TOTAL_BYTES },
    discovered: coverageList(discoveredPaths),
    inspected: coverageList(inspectedPaths),
    omitted: {
      count: sortedOmissions.length,
      items: sortedOmissions.slice(0, MAX_COVERAGE_PATHS),
      itemsTruncated: sortedOmissions.length > MAX_COVERAGE_PATHS,
    },
    limitations: [...new Set([...(treeTruncated ? ["tree_truncated"] : []), ...limitations])].sort(),
  };
}

function tarString(bytes, start, length) {
  const field = bytes.subarray(start, start + length);
  const zero = field.indexOf(0);
  return decoder.decode(zero === -1 ? field : field.subarray(0, zero)).trim();
}

function tarNumber(bytes, start, length) {
  const value = tarString(bytes, start, length).replace(/\0/g, "").trim();
  if (!value) return 0;
  if (value.charCodeAt(0) & 0x80) {
    let result = BigInt(value.charCodeAt(0) & 0x7f);
    for (let index = 1; index < value.length; index += 1) result = (result << 8n) | BigInt(value.charCodeAt(index));
    return Number(result);
  }
  const parsed = Number.parseInt(value, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function cleanArchivePath(path) {
  const normalized = String(path || "").replace(/^\.\//, "").replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const clean = parts.slice(1).join("/");
  if (!clean || clean.startsWith("/") || clean.split("/").some((part) => part === "..")) return null;
  return clean;
}

function parsePaxPath(text) {
  let offset = 0;
  let path = null;
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space === -1) break;
    const length = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, offset + length).replace(/\n$/, "");
    const equals = record.indexOf("=");
    if (equals !== -1 && record.slice(0, equals) === "path") path = record.slice(equals + 1);
    offset += length;
  }
  return path;
}

function candidateOrder(left, right) {
  return priority(right.path) - priority(left.path) || left.path.localeCompare(right.path);
}

export function parseTarArchive(bytes) {
  const tree = [];
  const candidates = [];
  let offset = 0;
  let pendingPath = null;
  let treeTruncated = false;

  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = tarString(header, 0, 100);
    const prefix = tarString(header, 345, 155);
    const size = tarNumber(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (!Number.isSafeInteger(size) || size < 0 || dataEnd > bytes.length) throw new Error("GitHub archive was malformed");

    const body = bytes.subarray(dataStart, dataEnd);
    if (type === "x") pendingPath = parsePaxPath(decoder.decode(body)) || pendingPath;
    else if (type === "L") pendingPath = decoder.decode(body).replace(/\0.*$/s, "").trim();
    else {
      const archivePath = pendingPath || [prefix, name].filter(Boolean).join("/");
      pendingPath = null;
      const path = cleanArchivePath(archivePath);
      if (path && (type === "0" || type === "\0" || type === "5")) {
        if (tree.length >= MAX_TREE_ENTRIES) {
          treeTruncated = true;
          break;
        }
        const isFile = type !== "5";
        tree.push({ path, type: isFile ? "blob" : "tree", size: isFile ? size : 0, sha: null });
        if (isFile && size <= MAX_FILE_BYTES && !unsafeToRead(path) && priority(path) > 0
          && (TEXT_EXTENSIONS.has(extension(path)) || priority(path) >= 90)) {
          candidates.push({ path, text: decoder.decode(body), truncated: false });
          candidates.sort(candidateOrder);
          if (candidates.length > MAX_FILES) candidates.pop();
        }
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  const files = [];
  let total = 0;
  for (const candidate of candidates.sort(candidateOrder)) {
    if (total + candidate.text.length > MAX_TOTAL_BYTES) break;
    files.push(candidate);
    total += candidate.text.length;
  }
  return { tree, files, treeTruncated };
}

async function readBounded(stream, limit, label) {
  if (!stream) throw new Error(`${label} response had no body`);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`${label} exceeded the ${Math.floor(limit / (1024 * 1024))} MiB safety limit`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

// GitHub's public repository root includes server-generated route data.
// Accept only one unambiguous payload. Never parse README text as evidence.
async function publicPageIdentity(repository, metadata) {
  const response = await fetch(new Request(repository.htmlUrl, {
    redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(6000),
    headers: { accept: "text/html", "user-agent": `opstruth-chatgpt-plugin/${PLUGIN_VERSION}` },
  }));
  if (response.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get("content-type") || "")) return null;
  const html = decoder.decode(await readBounded(response.body, 4 * 1024 * 1024, "GitHub repository page"));
  const tag = '<script type="application/json" data-target="react-app.embeddedData">';
  const start = html.indexOf(tag);
  if (start < 0 || start !== html.lastIndexOf(tag)) return null;
  const end = html.indexOf("</script>", start);
  if (end < 0) return null;
  const payload = JSON.parse(html.slice(start + tag.length, end)).payload;
  const layout = payload?.codeViewLayoutRoute;
  const repo = layout?.repo;
  const ref = payload?.codeViewRepoRoute?.refInfo;
  if (!Number.isSafeInteger(repo?.id) || repo.id < 1 || repo.public !== true || repo.private !== false
    || repo.isEmpty !== false || typeof repo.isFork !== "boolean" || typeof repo.isArchived !== "boolean"
    || typeof repo.ownerLogin !== "string" || typeof repo.name !== "string"
    || repo.ownerLogin.toLowerCase() !== repository.owner.toLowerCase()
    || repo.name.toLowerCase() !== repository.repo.toLowerCase()
    || typeof repo.defaultBranch !== "string" || !repo.defaultBranch || ref?.refType !== "branch"
    || ref.name !== repo.defaultBranch || layout.refInfo?.name !== ref.name
    || typeof ref.currentOid !== "string" || !/^[a-f0-9]{40}$/.test(ref.currentOid)
    || layout.refInfo.currentOid !== ref.currentOid
    || (metadata && (String(metadata.id) !== String(repo.id) || metadata.default_branch !== ref.name))) return null;
  const source = "github-public-repository-page";
  return {
    repository: {
      fullName: repo.ownerLogin + "/" + repo.name, providerRepositoryId: String(repo.id),
      htmlUrl: repository.htmlUrl, defaultBranch: ref.name, headCommitSha: ref.currentOid,
      archived: repo.isArchived, fork: repo.isFork, visibility: "public", metadataSource: source,
    },
    githubStatus: { ...unavailableGithubStatus(ref.name, "rate_limited"), source },
  };
}

async function loadArchiveSnapshot(repository, ctx) {
  const headUrl = `https://github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/archive/HEAD.tar.gz`;
  const headResponse = await fetch(new Request(headUrl, {
    redirect: "manual",
    headers: { "user-agent": `opstruth-chatgpt-plugin/${PLUGIN_VERSION}` },
  }));
  if (headResponse.status === 404) throw Object.assign(new Error("Repository was not found or is not public"), { code: "REPOSITORY_UNAVAILABLE" });

  let archiveUrl = `https://codeload.github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/tar.gz/HEAD`;
  let headCommitSha = null;
  if (headResponse.status >= 300 && headResponse.status < 400) {
    const location = headResponse.headers.get("location");
    if (location) {
      const candidate = new URL(location);
      if (candidate.protocol === "https:" && candidate.hostname === "codeload.github.com") {
        archiveUrl = candidate.href;
        const ref = candidate.pathname.split("/").filter(Boolean).at(-1);
        if (/^[a-f0-9]{40,64}$/i.test(ref || "")) headCommitSha = ref;
      }
    }
  }

  const request = new Request(archiveUrl, { headers: { "user-agent": `opstruth-chatgpt-plugin/${PLUGIN_VERSION}` } });
  const response = await cachedFetch(request, ctx);
  if (response.status === 404) throw Object.assign(new Error("Repository was not found or is not public"), { code: "REPOSITORY_UNAVAILABLE" });
  if (!response.ok) throw new Error(`GitHub archive request failed with status ${response.status}`);
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > MAX_ARCHIVE_COMPRESSED_BYTES) throw new Error("GitHub archive exceeded the 64 MiB compressed safety limit");

  let decompressedStream;
  try {
    decompressedStream = response.body.pipeThrough(new DecompressionStream("gzip"));
  } catch {
    throw new Error("GitHub archive could not be decompressed");
  }
  const archive = await readBounded(decompressedStream, MAX_ARCHIVE_UNCOMPRESSED_BYTES, "GitHub archive contents");
  const parsed = parseTarArchive(archive);
  if (!parsed.tree.length) throw new Error("GitHub archive did not contain a readable public repository tree");

  const availableMigrationFiles = parsed.files.filter((file) => isMigrationPath(file.path)).sort((left, right) => left.path.localeCompare(right.path));
  const migrationFiles = [];
  const migrationOmissionReasons = new Map();
  let migrationBytes = 0;
  for (const file of availableMigrationFiles) {
    if (migrationFiles.length >= MAX_MIGRATION_FILES) migrationOmissionReasons.set(file.path, "file_count_limit");
    else {
      const bytes = new TextEncoder().encode(file.text).byteLength;
      if (migrationBytes + bytes > MAX_MIGRATION_TOTAL_BYTES) migrationOmissionReasons.set(file.path, "total_byte_limit");
      else {
        migrationFiles.push(file);
        migrationBytes += bytes;
      }
    }
  }
  const migrationFilePaths = new Set(migrationFiles.map((file) => file.path));
  const migrationOmissions = parsed.tree
    .filter((entry) => entry.type === "blob" && isMigrationPath(entry.path) && !migrationFilePaths.has(entry.path))
    .map((entry) => ({
      path: entry.path,
      reason: migrationOmissionReasons.get(entry.path)
        || (Number(entry.size || 0) > MAX_FILE_BYTES ? "file_byte_limit" : "archive_fallback_not_selected"),
    }));

  return {
    repository: {
      owner: repository.owner,
      name: repository.repo,
      fullName: repository.fullName,
      providerRepositoryId: null,
      htmlUrl: repository.htmlUrl,
      description: null,
      defaultBranch: "HEAD",
      headTreeSha: null,
      headCommitSha,
      visibility: "public",
      archived: null,
      fork: null,
      pushedAt: null,
      license: null,
      metadataSource: "public-archive-fallback",
    },
    tree: parsed.tree,
    files: parsed.files,
    capabilityFiles: { migrations: migrationFiles },
    capabilityCoverage: {
      migrations: migrationCoverage(parsed.tree, migrationFiles, migrationOmissions, parsed.treeTruncated, ["archive_fallback_bounded_selection"]),
    },
    limits: {
      treeEntriesObserved: parsed.tree.length,
      treeTruncated: parsed.treeTruncated,
      filesRead: parsed.files.length,
      maxFiles: MAX_FILES,
      maxFileBytes: MAX_FILE_BYTES,
      maxTotalBytes: MAX_TOTAL_BYTES,
      archiveFallback: true,
    },
  };
}

// Git hashes the byte length and original bytes, before any text decoding.
async function matchesGitBlob(entry, bytes) {
  if (entry.size !== bytes.byteLength || !/^[0-9a-f]{40}$/.test(entry.sha)) return false;
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const object = new Uint8Array(header.length + bytes.byteLength);
  object.set(header);
  object.set(bytes, header.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", object));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") === entry.sha;
}

async function fetchRawFile(repository, branch, entry) {
  const encodedPath = entry.path.split("/").map(encodeURIComponent).join("/");
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/${encodeURIComponent(branch)}/${encodedPath}`;
  const response = await fetch(new Request(url, { headers: { "user-agent": `opstruth-chatgpt-plugin/${PLUGIN_VERSION}` } }));
  if (!response.ok) return null;
  const bytes = await readBounded(response.body, MAX_FILE_BYTES, "GitHub raw file");
  if (entry.size > bytes.byteLength) return { path: entry.path, text: "", truncated: true };
  if (!await matchesGitBlob(entry, bytes)) return null;
  return { path: entry.path, text: decoder.decode(bytes), truncated: false };
}

async function fetchSelectedFiles(repository, branch, tree) {
  const selected = selectFiles(tree);
  const files = [];
  let total = 0;
  for (let index = 0; index < selected.length; index += 10) {
    // Optional blob failures are coverage gaps. Never substitute a different revision or use partial bytes.
    const batch = await Promise.allSettled(selected.slice(index, index + 10).map((entry) => fetchRawFile(repository, branch, entry)));
    for (const item of batch) {
      if (item.status === "rejected") {
        // fetch rejects network failures with TypeError. Keep hard safety and parsing errors fatal.
        if (item.reason instanceof TypeError || ["AbortError", "TimeoutError", "NetworkError"].includes(item.reason?.name)) continue;
        throw item.reason;
      }
      if (!item.value || item.value.truncated) continue;
      const file = item.value;
      const bytes = new TextEncoder().encode(file.text).byteLength;
      if (total + bytes > MAX_TOTAL_BYTES) return files;
      files.push(file);
      total += bytes;
    }
  }
  return files;
}

async function fetchMigrationCapability(repository, branch, tree, treeTruncated) {
  const discovered = tree.filter((entry) => entry.type === "blob" && isMigrationPath(entry.path))
    .sort((left, right) => left.path.localeCompare(right.path));
  const omissions = [];
  const eligible = [];
  for (const entry of discovered) {
    if (unsafeToRead(entry.path)) omissions.push({ path: entry.path, reason: "unsafe_path" });
    else if (Number(entry.size || 0) > MAX_FILE_BYTES) omissions.push({ path: entry.path, reason: "file_byte_limit" });
    else eligible.push(entry);
  }
  const selected = eligible.slice(0, MAX_MIGRATION_FILES);
  for (const entry of eligible.slice(MAX_MIGRATION_FILES)) omissions.push({ path: entry.path, reason: "file_count_limit" });

  const files = [];
  let totalBytes = 0;
  for (let index = 0; index < selected.length; index += 6) {
    const batchEntries = selected.slice(index, index + 6);
    const batch = await Promise.all(batchEntries.map(async (entry) => {
      try {
        return { entry, file: await fetchRawFile(repository, branch, entry), reason: null };
      } catch {
        return { entry, file: null, reason: "read_error" };
      }
    }));
    for (const item of batch) {
      if (!item.file || item.file.truncated) {
        omissions.push({ path: item.entry.path, reason: item.file?.truncated ? "truncated" : item.reason || "unreadable" });
        continue;
      }
      const bytes = new TextEncoder().encode(item.file.text).byteLength;
      if (totalBytes + bytes > MAX_MIGRATION_TOTAL_BYTES) {
        omissions.push({ path: item.entry.path, reason: "total_byte_limit" });
        continue;
      }
      files.push(item.file);
      totalBytes += bytes;
    }
  }
  return { files, coverage: migrationCoverage(tree, files, omissions, treeTruncated) };
}

function unavailableGithubStatus(defaultBranch, reason) {
  return {
    source: "github-public-api",
    available: false,
    reason,
    defaultBranch,
    headCommitSha: null,
    branchProtection: { available: false, protected: null, reason },
    workflowRuns: { available: false, totalObserved: 0, latest: [], reason },
    checkRuns: { available: false, totalObserved: 0, latest: [], reason },
    commitStatus: { available: false, state: null, contexts: [], reason },
  };
}

async function loadGithubStatus(repository, defaultBranch, branchInfo, ctx, env, { evidenceOnly = false } = {}) {
  const encodedBranch = encodeURIComponent(defaultBranch);
  const headCommitSha = branchInfo.commit.sha;
  const fresh = (path) => optionalGithubApi(path, ctx, env, { fresh: true });
  const prefix = `/repos/${repository.fullName}`;
  const readRules = evidenceOnly && branchInfo.protected === true;
  const workflow = fresh(`${prefix}/actions/runs?branch=${encodedBranch}&head_sha=${headCommitSha}&per_page=20&exclude_pull_requests=true`);
  const rules = readRules ? await fresh(`${prefix}/rules/branches/${encodedBranch}`) : null;
  const required = requiredContexts(rules?.value);
  const skip = evidenceOnly && !required?.length;
  const omitted = { available: false, reason: "not_requested" };
  const [workflowResult, checksResult, statusResult] = await Promise.all([
    workflow,
    skip ? omitted : fresh(`${prefix}/commits/${headCommitSha}/check-runs?per_page=100`),
    skip ? omitted : fresh(`${prefix}/commits/${headCommitSha}/status?per_page=100`),
  ]);
  const rulesetChecks = readRules && required?.length !== 0
    ? evaluateContexts(headCommitSha, required, checksResult.value, statusResult.value) : null;

  const blocked = await blockedExecutions({
    workflows: workflowResult.value, checks: checksResult.value, ruleset: rulesetChecks,
    head: headCommitSha, prefix, read: fresh,
  });
  const workflowRuns = Array.isArray(workflowResult.value?.workflow_runs)
    ? workflowResult.value.workflow_runs.slice(0, 20).map((run) => ({
      id: run.id,
      ...(blocked.has(run.id) ? { executionBlock: blocked.get(run.id) } : {}),
      name: run.name || run.display_title || "Unnamed workflow",
      event: run.event || null,
      status: run.status || null,
      conclusion: run.conclusion || null,
      headSha: run.head_sha || null,
      runNumber: run.run_number || null,
      startedAt: run.run_started_at || run.created_at || null,
      updatedAt: run.updated_at || null,
      htmlUrl: run.html_url || null,
    }))
    : [];
  const checkRuns = Array.isArray(checksResult.value?.check_runs)
    ? checksResult.value.check_runs.slice(0, 100).map((item) => item ?? {}).map((run) => ({
      id: run.id,
      name: run.name || "Unnamed check",
      headSha: run.head_sha ?? null,
      status: run.status || null,
      conclusion: run.conclusion || null,
      startedAt: run.started_at || null,
      completedAt: run.completed_at || null,
      htmlUrl: run.html_url || null,
    }))
    : [];
  const contexts = Array.isArray(statusResult.value?.statuses)
    ? statusResult.value.statuses.slice(0, 100).map((item) => item ?? {}).map((status) => ({
      context: status.context || null,
      state: status.state || null,
      updatedAt: status.updated_at || status.created_at || null,
      targetUrl: status.target_url || null,
    }))
    : [];
  const protectionObserved = typeof branchInfo.protected === "boolean";
  return {
    source: "github-public-api",
    available: true,
    reason: null,
    defaultBranch,
    headCommitSha,
    ...(rulesetChecks ? { rulesetChecks } : {}),
    branchProtection: {
      available: protectionObserved,
      protected: protectionObserved ? branchInfo.protected : null,
      reason: protectionObserved ? null : "protection_unknown",
    },
    workflowRuns: {
      available: workflowResult.available,
      totalObserved: Number(workflowResult.value?.total_count ?? null),
      latest: workflowRuns,
      reason: workflowResult.reason,
    },
    checkRuns: {
      available: checksResult.available,
      totalObserved: Number(checksResult.value?.total_count ?? null),
      latest: checkRuns,
      reason: checksResult.reason,
    },
    commitStatus: {
      available: statusResult.available,
      state: statusResult.value?.state || null,
      headSha: statusResult.value?.sha ?? null,
      totalObserved: Number(statusResult.value?.total_count ?? null),
      contexts,
      reason: statusResult.reason,
    },
  };
}

function repositoryDetails(repository, metadata, branch, ref, headTreeSha) {
  return {
    owner: repository.owner,
    name: repository.repo,
    fullName: metadata.full_name,
    providerRepositoryId: metadata.id === undefined || metadata.id === null ? null : String(metadata.id),
    htmlUrl: metadata.html_url,
    description: metadata.description,
    defaultBranch: branch,
    headTreeSha: headTreeSha,
    visibility: metadata.visibility,
    archived: Boolean(metadata.archived),
    fork: Boolean(metadata.fork),
    pushedAt: metadata.pushed_at,
    license: metadata.license?.spdx_id || null,
    headCommitSha: ref,
  };
}

export async function loadRepositorySnapshot(input, env = {}, ctx = {}, { mapOnly = false, evidenceOnly = false } = {}) {
  const repository = parseRepository(input);
  let metadata;
  let treePayload;
  let branchInfo;
  try {
    metadata = await githubApi(`/repos/${repository.owner}/${repository.repo}`, ctx, env, { fresh: true });
    if (metadata.private) throw new Error("Private repositories require a future authenticated lane");
    if (metadata.full_name?.toLowerCase() !== repository.fullName.toLowerCase() || !metadata.default_branch) {
      throw new Error("Repository identity changed or the default branch is unavailable");
    }
    // Resolve once per call. A cached branch name must never mix code and checks from different commits.
    branchInfo = await githubApi(`/repos/${repository.fullName}/branches/${encodeURIComponent(metadata.default_branch)}`, ctx, env, { fresh: true });
    const ref = branchInfo.commit?.sha;
    if (!/^[0-9a-f]{40}$/i.test(ref) || branchInfo.name !== metadata.default_branch) throw new Error("Unable to verify the default branch commit");
    // The trees endpoint can echo a commit SHA if a commit was supplied. Request the actual tree ID.
    const expectedTree = branchInfo.commit.commit?.tree?.sha;
    if (!/^[0-9a-f]{40}$/i.test(expectedTree)) throw new Error("Unable to resolve the commit tree");
    // Evidence graphs read identity, head, workflows and applicable ruleset checks without the file tree.
    // A later tree quota failure must not discard already verified metadata.
    if (evidenceOnly) {
      const branch = metadata.default_branch;
      return {
        repository: repositoryDetails(repository, metadata, branch, ref, expectedTree),
        githubStatus: await loadGithubStatus(repository, branch, branchInfo, ctx, env, { evidenceOnly: true }),
      };
    }
    treePayload = await githubApi(`/repos/${repository.fullName}/git/trees/${expectedTree}?recursive=1`, ctx, env);
    if (!Array.isArray(treePayload.tree) || expectedTree !== treePayload.sha) {
      throw new Error("Unable to verify the repository tree for this commit");
    }
  } catch (error) {
    if (error?.code === "GITHUB_RATE_LIMIT") {
      if (evidenceOnly) {
        const page = await publicPageIdentity(repository, metadata).catch(() => null);
        if (page) return page;
      }
      const snapshot = await loadArchiveSnapshot(repository, ctx);
      snapshot.githubStatus = unavailableGithubStatus(snapshot.repository.defaultBranch, "rate_limited");
      return snapshot;
    }
    throw error;
  }
  const branch = metadata.default_branch;
  const completeTree = treePayload.tree;
  const tree = bounded(completeTree, MAX_TREE_ENTRIES).map(({ path, type, size, sha }) => ({ path, type, size, sha }));
  const treeTruncated = Boolean(treePayload.truncated) || completeTree.length > MAX_TREE_ENTRIES;
  const ref = branchInfo.commit.sha;
  const selected = mapOnly ? tree.filter(entry => entry.path === "package.json") : tree;
  const [files, githubStatus, migrationCapability] = await Promise.all([
    fetchSelectedFiles(repository, ref, selected),
    mapOnly ? unavailableGithubStatus(branch, "not_requested") : loadGithubStatus(repository, branch, branchInfo, ctx, env),
    mapOnly ? null : fetchMigrationCapability(repository, ref, tree, treeTruncated),
  ]);
  const unread = selectFiles(selected).filter(entry => !files.some(file => file.path === entry.path && !file.truncated)).map(entry => entry.path);
  if (tree.some(entry => entry.path === "package.json") && !files.some(file => file.path === "package.json") && !unread.includes("package.json")) {
    unread.push("package.json");
  }
  return {
    repository: repositoryDetails(repository, metadata, branch, ref, treePayload.sha || null),
    tree,
    files,
    capabilityFiles: migrationCapability ? { migrations: migrationCapability.files } : {},
    capabilityCoverage: migrationCapability ? { migrations: migrationCapability.coverage } : {},
    githubStatus,
    limits: {
      treeEntriesObserved: tree.length,
      unread,
      treeTruncated,
      filesRead: files.length,
      maxFiles: MAX_FILES,
      maxFileBytes: MAX_FILE_BYTES,
      maxTotalBytes: MAX_TOTAL_BYTES,
    },
  };
}

export function fileMap(snapshot) {
  return new Map(snapshot.files.map((file) => [file.path, file.text]));
}

export function paths(snapshot) {
  return snapshot.tree.map((entry) => entry.path);
}

export function fileContents(snapshot) {
  return snapshot.files.map((file) => ({ path: file.path, text: file.text }));
}

export function declaredEnvironmentNames(snapshot) {
  const names = [];
  const patterns = [
    /process\.env\.([A-Z][A-Z0-9_]*)/g,
    /import\.meta\.env\.([A-Z][A-Z0-9_]*)/g,
    /env\.([A-Z][A-Z0-9_]*)/g,
  ];
  for (const file of snapshot.files) {
    for (const pattern of patterns) {
      for (const match of file.text.matchAll(pattern)) names.push(match[1]);
    }
  }
  return unique(names).sort();
}

function assertCommitSha(value, label) {
  if (!/^[a-f0-9]{40}$/i.test(String(value || ""))) throw new Error(`${label}_invalid`);
}

function assertVerificationPath(value) {
  const path = String(value || "");
  if (!path || path.length > 500 || path.startsWith("/") || path.includes("\\")
    || path.split("/").some((part) => !part || part === "..")) throw new Error("verification_path_invalid");
  return path;
}

function githubAppObservationReason(error) {
  if (error?.code === "GITHUB_APP_RATE_LIMIT") return "rate_limited";
  if (["GITHUB_APP_AUTH_FAILED", "GITHUB_APP_NOT_CONFIGURED", "GITHUB_APP_CONFIGURATION_INVALID", "GITHUB_APP_TOKEN_INVALID"].includes(error?.code)) {
    return "authentication_unavailable";
  }
  if (error?.code === "GITHUB_APP_PERMISSION_DENIED" || error?.code === "GITHUB_APP_SCOPE_INVALID") return "permission_denied";
  if (error?.code === "GITHUB_APP_NOT_FOUND") return "not_found";
  if (error?.code === "GITHUB_APP_RESPONSE_INVALID") return "provider_response_invalid";
  return "github_verification_unavailable";
}

async function optionalGithubAppApi(client, path, options = {}) {
  try {
    return { available: true, value: await client.json(path, options), reason: null };
  } catch (error) {
    return { available: false, value: null, reason: githubAppObservationReason(error) };
  }
}

function invalidGithubEvidence() {
  return Object.assign(new Error("GitHub verification response did not match the requested revision"), {
    code: "GITHUB_APP_RESPONSE_INVALID",
  });
}

async function decodeContentsFile(payload, entry) {
  if (payload === null) return null;
  if (!payload || Array.isArray(payload) || payload.type !== "file" || payload.path !== entry.path
    || payload.sha !== entry.sha || payload.encoding !== "base64" || Number(payload.size) > MAX_FILE_BYTES) {
    const error = new Error("GitHub verification file response was invalid");
    error.code = "GITHUB_APP_RESPONSE_INVALID";
    throw error;
  }
  const encoded = typeof payload.content === "string" ? payload.content.replace(/\s+/g, "") : "";
  if (typeof payload.content !== "string" || encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    const error = new Error("GitHub verification file response was invalid");
    error.code = "GITHUB_APP_RESPONSE_INVALID";
    throw error;
  }
  let binary;
  try {
    binary = atob(encoded);
  } catch {
    const error = new Error("GitHub verification file response was invalid");
    error.code = "GITHUB_APP_RESPONSE_INVALID";
    throw error;
  }
  if (binary.length > MAX_FILE_BYTES || Number(payload.size) !== binary.length) {
    const error = new Error("GitHub verification file response exceeded its bound");
    error.code = "GITHUB_APP_RESPONSE_INVALID";
    throw error;
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (!await matchesGitBlob(entry, bytes)) throw invalidGithubEvidence();
  return { path: entry.path, text: decoder.decode(bytes), truncated: false };
}

async function fetchVerificationFile(client, repository, headSha, entry) {
  const encodedPath = entry.path.split("/").map(encodeURIComponent).join("/");
  const payload = await client.json(
    `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(headSha)}`,
    { allowNotFound: true },
  );
  return decodeContentsFile(payload, entry);
}

// The brokered App path below stays closed to unselected repositories. This
// separate public PR observation uses no App credentials, cache or redirects.
export function isCustomerPull(handoff, env) {
  const { subject } = handoff;
  const pinned = [env.OPSTRUTH_GITHUB_APP_ALLOWED_REPOSITORY, env.OPSTRUTH_GITHUB_APP_REVIEW_REPOSITORY,
    "AyobamiH/donestate", "AyobamiH/donestate-review-fixture"];
  return subject.publication === "pull_request" && subject.branchName === `donestate/${handoff.runId}`
    && !pinned.some((name) => name?.toLowerCase() === subject.repository.toLowerCase());
}

export async function loadCustomerPullEvidence(handoff, ctx) {
  const { subject, verificationRequirements } = handoff;
  const { repository, baseRef, baseHeadSha, branchName, headSha, pullRequestNumber, pullRequestUrl } = subject;
  const { owner, fullName, htmlUrl } = parseRepository(repository);
  const value = verificationRequirements.find((item) => item.kind === "json_equals");
  const boundary = verificationRequirements.find((item) => item.kind === "changed_files");
  const path = value?.path;
  if (fullName !== repository || !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1
    || pullRequestUrl !== `${htmlUrl}/pull/${pullRequestNumber}` || baseHeadSha === headSha
    || verificationRequirements.length !== 2 || !path || path.length > 180
    || !/^\/[A-Za-z0-9_-]{1,64}$/.test(value.pointer) || /^\/(?:__proto__|constructor|prototype)$/.test(value.pointer)
    || !(typeof value.expected === "string" || typeof value.expected === "boolean" || Number.isSafeInteger(value.expected))
    || JSON.stringify(value.expected).length > 256
    || !/^(?:data|examples|fixtures|locales)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.json$/.test(path)
    || /\/(?:package|package-lock|tsconfig|composer|credentials|secrets)\.json$/i.test(path)
    || unsafeToRead(path) || boundary?.max !== 1 || boundary.allowedPaths.length !== 1 || boundary.allowedPaths[0] !== path) {
    throw new Error("donestate_public_pull_scope_invalid");
  }
  // One retry budget across the entire handoff, including the final mutable PR check.
  let retried = false;
  const read = async (suffix) => {
    const get = () => githubApi(`/repos/${fullName}/${suffix}`, ctx, {}, { fresh: true, redirect: "manual" });
    try { return await get(); } catch (error) {
      if (retried || error?.code !== "GITHUB_RATE_LIMIT" || !(error.retryAfterSeconds > 0 && error.retryAfterSeconds <= 2)) throw error;
      retried = true;
      await new Promise(resolve => setTimeout(resolve, error.retryAfterSeconds * 1000));
      return get();
    }
  };
  const initial = await read(`pulls/${pullRequestNumber}`);
  const repo = initial?.base?.repo;
  const samePublicRepository = (candidate) => candidate?.full_name === fullName && candidate.id === repo.id
    && candidate.private === false && candidate.visibility === "public"
    && candidate.owner?.type === "User" && candidate.owner.login === owner && candidate.owner.id === repo.owner.id;
  // GitHub App 4761698 has a stable bot account ID even when its slug changes.
  // Names alone cannot prove publisher identity.
  const doneStateBotId = 322516351;
  function validatePull(pr) {
    const author = pr?.user;
    const ownerPublished = author?.type === "User" && author.id === repo?.owner?.id && author.login === owner;
    const appPublished = author?.type === "Bot" && author.id === doneStateBotId
      && typeof author.login === "string" && /^[a-z0-9-]+\[bot\]$/i.test(author.login);
    if (!Number.isSafeInteger(repo?.id) || repo.id < 1 || !Number.isSafeInteger(repo.owner?.id) || repo.owner.id < 1
      || !samePublicRepository(pr?.base?.repo) || !samePublicRepository(pr.head?.repo)
      || (!ownerPublished && !appPublished) || author.id !== initial.user.id || author.login !== initial.user.login
      || pr.number !== pullRequestNumber || pr.html_url !== pullRequestUrl || pr.state !== "open" || pr.merged !== false
      || pr.base.repo.default_branch !== baseRef || pr.base.sha !== baseHeadSha || pr.base.ref !== baseRef || pr.head.sha !== headSha || pr.head.ref !== branchName
      || pr.commits !== 1 || pr.changed_files !== 1) throw invalidGithubEvidence();
  }
  validatePull(initial);

  // With exactly one parent equal to the sealed base, the commit's file list
  // is the complete base-to-head delta. Reject renames, additions and deletions.
  const commit = await read(`commits/${headSha}`);
  const change = commit?.files?.[0];
  if (commit?.sha !== headSha || commit.html_url !== `${htmlUrl}/commit/${headSha}`
    || commit.parents?.length !== 1 || commit.parents[0]?.sha !== baseHeadSha
    || commit.files?.length !== 1 || change?.filename !== path || change.status !== "modified"
    || !/^[a-f0-9]{40}$/.test(change.sha)) throw invalidGithubEvidence();
  // Contents can follow a symlink. Establish type and identity independently
  // on both sealed commits before accepting either Contents response.
  async function entryAt(treeSha) {
    if (typeof treeSha !== "string" || !/^[a-f0-9]{40}$/.test(treeSha)) throw invalidGithubEvidence();
    const snapshot = await read(`git/trees/${treeSha}?recursive=1`);
    if (snapshot?.sha !== treeSha || snapshot.truncated !== false || !Array.isArray(snapshot.tree)
      || snapshot.tree.length > MAX_TREE_ENTRIES) throw invalidGithubEvidence();
    const matches = snapshot.tree.filter((item) => item?.path === path);
    const entry = matches[0];
    if (matches.length !== 1 || entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)
      || typeof entry.sha !== "string" || !/^[a-f0-9]{40}$/.test(entry.sha)
      || !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > 65536) throw invalidGithubEvidence();
    return entry;
  }
  const base = await read(`git/commits/${baseHeadSha}`);
  if (base?.sha !== baseHeadSha) throw invalidGithubEvidence();
  const prior = await entryAt(base.tree?.sha);
  const next = await entryAt(commit.commit?.tree?.sha);
  if (prior.mode !== next.mode || next.sha !== change.sha) throw invalidGithubEvidence();
  async function documentAt(sha, entry) {
    const payload = await read(`contents/${path}?ref=${sha}`);
    if (payload?.size !== entry.size || payload.sha !== entry.sha
      || Object.hasOwn(payload, "submodule_git_url") || Object.hasOwn(payload, "target")) throw invalidGithubEvidence();
    const file = await decodeContentsFile(payload, entry);
    const document = JSON.parse(file.text);
    if (!document || Array.isArray(document) || typeof document !== "object"
      || !Object.hasOwn(document, value.pointer.slice(1))) throw invalidGithubEvidence();
    // Only accept a lossless round trip, including duplicate-key rejection.
    const ending = file.text.endsWith("\n") ? "\n" : "";
    const indent = [0, 2, 4, "\t"].find((space) => JSON.stringify(document, null, space) + ending === file.text);
    if (indent === undefined || file.text.includes("\uFFFD")) throw invalidGithubEvidence();
    return { file, document, indent, ending };
  }
  const { file, document: after } = await documentAt(headSha, next);
  const { document: before, indent, ending } = await documentAt(baseHeadSha, prior);
  const key = value.pointer.slice(1);
  if (typeof before[key] !== typeof value.expected || typeof after[key] !== typeof before[key]
    || before[key] === after[key]) throw invalidGithubEvidence();
  before[key] = after[key];
  if (JSON.stringify(before, null, indent) + ending !== file.text) throw invalidGithubEvidence();
  // Recheck mutable refs and ownership after reading both immutable snapshots.
  validatePull(await read(`pulls/${pullRequestNumber}`));
  return {
    repository: { fullName, providerRepositoryId: repo.id },
    subject: { commitAvailable: true, observedHeadSha: commit.sha, commitUrl: commit.html_url, pullRequestUrl },
    tree: { available: true, complete: false, paths: [path] },
    files: [file],
    compare: { available: true, complete: true, status: "ahead", behindBy: 0, files: [{ path }],
      htmlUrl: `${htmlUrl}/compare/${baseHeadSha}...${headSha}` },
  };
}

export async function loadCommitVerificationEvidence({ repository: input, baseSha, headSha, paths: requestedPaths = [] }, env = {}, ctx = {}, options = {}) {
  const repository = parseRepository(input);
  assertCommitSha(baseSha, "base_sha");
  assertCommitSha(headSha, "head_sha");
  const paths = [...new Set(requestedPaths.map(assertVerificationPath))].sort();
  if (paths.length > 20) throw new Error("verification_path_limit_exceeded");
  const client = createGithubAppClient(env, repository.fullName, { expectedVisibility: options.privateRepository === true ? "private" : "public" });
  const repositoryPrefix = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  const metadata = await client.json(repositoryPrefix);
  client.assertSelectedRepository(metadata);
  const encodedHead = encodeURIComponent(headSha);
  const encodedBase = encodeURIComponent(baseSha);
  const commitResult = await optionalGithubAppApi(client, `${repositoryPrefix}/commits/${encodedHead}`);
  const treeSha = commitResult.value?.commit?.tree?.sha;
  if (commitResult.available && (commitResult.value?.sha !== headSha.toLowerCase() || !/^[0-9a-f]{40}$/.test(treeSha))) {
    throw invalidGithubEvidence();
  }
  const treeResult = commitResult.available
    ? await optionalGithubAppApi(client, `${repositoryPrefix}/git/trees/${treeSha}?recursive=1`)
    : { available: false, reason: commitResult.reason };
  if (treeResult.available && (treeResult.value?.sha !== treeSha || !Array.isArray(treeResult.value.tree))) {
    throw invalidGithubEvidence();
  }
  const compareResult = await optionalGithubAppApi(client, `${repositoryPrefix}/compare/${encodedBase}...${encodedHead}`);
  const checksResult = await optionalGithubAppApi(client, `${repositoryPrefix}/commits/${encodedHead}/check-runs?per_page=100`);
  const statusResult = await optionalGithubAppApi(client, `${repositoryPrefix}/commits/${encodedHead}/status`);
  const tree = Array.isArray(treeResult.value?.tree)
    ? bounded(treeResult.value.tree, MAX_TREE_ENTRIES).map(({ path, type, size, sha }) => ({ path, type, size, sha }))
    : [];
  const byPath = new Map(tree.map((entry) => [entry.path, entry]));
  const files = [];
  let totalBytes = 0;
  for (const path of paths) {
    const entry = byPath.get(path);
    if (!entry || entry.type !== "blob" || Number(entry.size || 0) > MAX_FILE_BYTES || unsafeToRead(path)) continue;
    const file = await fetchVerificationFile(client, repository, headSha, entry);
    if (!file) continue;
    const bytes = new TextEncoder().encode(file.text).byteLength;
    if (totalBytes + bytes > MAX_TOTAL_BYTES) break;
    files.push(file);
    totalBytes += bytes;
  }
  const changedFiles = Array.isArray(compareResult.value?.files)
    ? compareResult.value.files.slice(0, 300).map((file) => ({
      path: file.filename,
      status: file.status || null,
      additions: Number(file.additions || 0),
      deletions: Number(file.deletions || 0),
      changes: Number(file.changes || 0),
      blobUrl: file.blob_url || null,
    }))
    : [];
  const checkRuns = Array.isArray(checksResult.value?.check_runs)
    ? checksResult.value.check_runs.slice(0, 100).map((item) => item ?? {}).map((run) => ({
      name: run.name || "Unnamed check",
      status: run.status || null,
      conclusion: run.conclusion || null,
      htmlUrl: run.html_url || null,
    }))
    : [];
  const contexts = Array.isArray(statusResult.value?.statuses)
    ? statusResult.value.statuses.slice(0, 100).map((item) => item ?? {}).map((status) => ({
      name: status.context || "Unnamed status",
      state: status.state || null,
      targetUrl: status.target_url || null,
    }))
    : [];
  return {
    repository: {
      fullName: metadata.full_name,
      providerRepositoryId: metadata.id === undefined || metadata.id === null ? null : Number(metadata.id),
      htmlUrl: metadata.html_url,
      visibility: metadata.visibility,
      evidenceAuthority: client.authority,
    },
    subject: {
      baseSha: baseSha.toLowerCase(),
      headSha: headSha.toLowerCase(),
      commitAvailable: commitResult.available,
      observedHeadSha: commitResult.value?.sha?.toLowerCase() || null,
      commitUrl: commitResult.value?.html_url || `https://github.com/${repository.fullName}/commit/${headSha}`,
    },
    tree: {
      available: treeResult.available,
      complete: treeResult.available && !treeResult.value?.truncated && tree.length < MAX_TREE_ENTRIES,
      paths: tree.map((entry) => entry.path),
      reason: treeResult.reason,
    },
    files,
    compare: {
      available: compareResult.available,
      status: compareResult.value?.status || null,
      aheadBy: Number(compareResult.value?.ahead_by ?? -1),
      behindBy: Number(compareResult.value?.behind_by ?? -1),
      files: changedFiles,
      complete: compareResult.available && changedFiles.length < 300,
      htmlUrl: `https://github.com/${repository.fullName}/compare/${baseSha}...${headSha}`,
      reason: compareResult.reason,
    },
    checks: {
      available: checksResult.available || statusResult.available,
      checkRuns,
      contexts,
      // A partial page can hide a second check with the same required name.
      complete: !checkPageProblem(headSha, checksResult.value, statusResult.value),
      combinedState: statusResult.value?.state || null,
      reason: checksResult.reason || statusResult.reason,
    },
  };
}
