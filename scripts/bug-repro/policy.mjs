import { createHash } from "node:crypto";

const REPORT_PATTERN = /<!-- sqltoolsservice-repro:v1 (\{[^\r\n]{1,12000}\}) -->/g;
const FIX_PATTERN = /<!-- sqltoolsservice-fix:v1 (\{[^\r\n]{1,12000}\}) -->/g;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const PROJECT_PATTERN = /^test\/[A-Za-z0-9._/-]+\.csproj$/;
const TEST_PATTERN = /^[A-Za-z_][A-Za-z0-9_.+`]*$/;

export function boundedSetting(value, fallback, min, max) {
    if (value === undefined || value === null || value === "") return fallback;
    if (!/^\d+$/.test(String(value))) throw new Error(`Expected an integer between ${min} and ${max}.`);
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        throw new Error(`Expected an integer between ${min} and ${max}.`);
    }
    return parsed;
}

export function isSecurityIssue(issue) {
    const labels = new Set((issue.labels ?? []).map(label => (typeof label === "string" ? label : label.name).toLowerCase()));
    return ["security", "area - security", "type: security", "security vulnerability"].some(label => labels.has(label))
        || /\b(?:security vulnerability|security report|CVE-\d{4}-\d{4,})\b/i.test(`${issue.title ?? ""}\n${issue.body ?? ""}`);
}

export function isBugIssue(issue) {
    const labels = (issue.labels ?? []).map(label => typeof label === "string" ? label : label.name);
    return (issue.type?.name ?? "").toLowerCase() === "bug"
        || labels.some(label => label.toLowerCase() === "bug");
}

export function evaluateIntake(issue, {
    staleDays = 30,
    now = Date.now(),
    verdictAt,
    linkedPullRequests = [],
    copilotAssigned = false,
} = {}) {
    const labels = new Set((issue.labels ?? []).map(label => (typeof label === "string" ? label : label.name).toLowerCase()));
    const skip = reason => ({ eligible: false, reason });
    if (issue.state !== "open") return skip("issue is not open");
    if (isSecurityIssue(issue)) return skip("security issues are not handled by this workflow");
    if (labels.has("repro:skip")) return skip("issue opted out with repro:skip");
    if (labels.has("repro:fixed") || labels.has("fixed")) return skip("issue is marked fixed");
    if (!isBugIssue(issue)) return skip("issue is not labeled or typed as a bug");
    if (labels.has("repro:requested") || labels.has("repro:fix-requested") || copilotAssigned) return skip("a reproduction or fix request is already pending");
    if (linkedPullRequests.some(pr => pr.state === "open"
        && (pr.isRepro
            || pr.explicitlyClosesIssue
            || (pr.labels ?? []).some(label => /^repro:/i.test(typeof label === "string" ? label : label.name))))) {
        return skip("an open linked reproduction or fix pull request exists");
    }
    if (linkedPullRequests.some(pr => pr.merged && (pr.isFix || pr.explicitlyClosesIssue))) {
        return skip("a linked pull request explicitly closed this issue");
    }
    const verdict = ["repro:reproduced", "repro:not-reproduced", "repro:blocked"]
        .find(label => labels.has(label));
    if (verdict) {
        const timestamp = verdictAt ? Date.parse(verdictAt) : NaN;
        if (!Number.isFinite(timestamp) || now - timestamp < staleDays * 86400000) {
            return skip("the latest verdict is not old enough to retry");
        }
    }
    return { eligible: true, reason: verdict ? "stale verdict" : "new bug" };
}

function extractJson(body, pattern) {
    if (typeof body !== "string" || body.length > 30000) return { error: "report body is missing or too large" };
    const matches = [...body.matchAll(pattern)];
    if (matches.length !== 1) return { error: matches.length ? "report marker must appear exactly once" : "report marker is missing" };
    try {
        return { value: JSON.parse(matches[0][1]) };
    } catch {
        return { error: "report marker contains invalid JSON" };
    }
}

export function reportDigest(report) {
    const canonical = value => {
        if (Array.isArray(value)) return value.map(canonical);
        if (value && typeof value === "object") {
            return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
        }
        return value;
    };
    return createHash("sha256").update(JSON.stringify(canonical(report))).digest("hex");
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function explicitlyClosesIssue(body, owner, repo, issueNumber) {
    const reference = `(?:${escapeRegExp(owner)}\\/${escapeRegExp(repo)})?#${issueNumber}`;
    return new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+${reference}\\b`, "i").test(body ?? "");
}

function validTestDetails(report) {
    return typeof report.project === "string"
        && PROJECT_PATTERN.test(report.project)
        && !report.project.split("/").includes("..")
        && typeof report.testName === "string"
        && TEST_PATTERN.test(report.testName)
        && report.testName.includes(".");
}

export function parseReproReport(body) {
    const { value, error } = extractJson(body, REPORT_PATTERN);
    if (error) return { valid: false, error };
    const report = value;
    if (!Number.isSafeInteger(report.issueNumber) || report.issueNumber < 1) return { valid: false, error: "issue number is invalid" };
    if (!SHA_PATTERN.test(report.testedSha ?? "")) return { valid: false, error: "tested SHA is invalid" };
    if (!["reproduced", "not-reproduced", "blocked"].includes(report.verdict)) return { valid: false, error: "verdict is invalid" };
    for (const field of ["os", "sdk", "sqlServer", "settings", "fixture", "command", "expected", "actual"]) {
        if (typeof report[field] !== "string" || report[field].length > 1000) {
            return { valid: false, error: `${field} must be a string of at most 1000 characters` };
        }
    }
    if (report.verdict === "blocked") {
        return typeof report.blockReason === "string" && report.blockReason.trim().length > 0
            ? { valid: true, report }
            : { valid: false, error: "blocked report must explain the missing prerequisite" };
    }
    if (!validTestDetails(report)) return { valid: false, error: "test project or fully qualified test name is invalid" };
    if (report.command !== `dotnet test ${report.project} --configuration Release --filter "FullyQualifiedName=${report.testName}" --logger "trx;LogFileName=Repro.trx" --results-directory TestResults`) {
        return { valid: false, error: "test command does not match the allowlisted NUnit invocation" };
    }
    if (!Number.isSafeInteger(report.testsRun) || report.testsRun < 1 || !Number.isInteger(report.exitCode)) {
        return { valid: false, error: "test count or exit status is invalid" };
    }
    if (report.verdict === "reproduced" && (report.exitCode !== 1 || report.failureKind !== "assertion")) {
        return { valid: false, error: "reproduced requires a failing assertion in the selected test" };
    }
    if (report.verdict === "not-reproduced" && (report.exitCode !== 0 || report.failureKind !== "none")) {
        return { valid: false, error: "not-reproduced requires the selected test to pass" };
    }
    return { valid: true, report };
}

export function parseFixReport(body) {
    const { value, error } = extractJson(body, FIX_PATTERN);
    if (error) return { valid: false, error };
    const report = value;
    if (!Number.isSafeInteger(report.issueNumber) || report.issueNumber < 1) return { valid: false, error: "issue number is invalid" };
    if (!SHA_PATTERN.test(report.preFixSha ?? "") || !SHA_PATTERN.test(report.passingSha ?? "")) {
        return { valid: false, error: "fix report SHA is invalid" };
    }
    if (report.preFixSha === report.passingSha) return { valid: false, error: "fix must be validated at a new SHA" };
    if (report.verdict !== "fixed" || !validTestDetails(report)) return { valid: false, error: "fix report is incomplete" };
    if (!Number.isSafeInteger(report.testsRun) || report.exitCode !== 0 || report.testsRun < 1 || report.failureKind !== "none") {
        return { valid: false, error: "fix report must contain a passing test result" };
    }
    for (const field of ["rootCause", "beforeCommand", "afterCommand", "beforeResult", "afterResult"]) {
        if (typeof report[field] !== "string" || report[field].length > 1000) {
            return { valid: false, error: `${field} is missing or too long` };
        }
    }
    const expectedCommand = `dotnet test ${report.project} --configuration Release --filter "FullyQualifiedName=${report.testName}" --logger "trx;LogFileName=Repro.trx" --results-directory TestResults`;
    if (report.beforeCommand !== expectedCommand || report.afterCommand !== expectedCommand) {
        return { valid: false, error: "fix report commands do not match the allowlisted test invocation" };
    }
    return { valid: true, report };
}

export function canRequestFix({ issue, pull, report, baselineValidated, changedFiles }) {
    if (!issue || issue.state !== "open" || isSecurityIssue(issue)) return false;
    if (pull?.state !== "open" || !pull.draft || pull.head?.repo?.full_name !== pull.base?.repo?.full_name) return false;
    if (report?.verdict !== "reproduced" || !baselineValidated) return false;
    if (!Array.isArray(changedFiles) || changedFiles.length === 0) return false;
    return changedFiles.every(file => file.startsWith("test/") || file.startsWith("docs/bug-repro"));
}

export function canValidateRepro(changedFiles) {
    return Array.isArray(changedFiles)
        && changedFiles.length > 0
        && changedFiles.every(file => file.startsWith("test/") || file.startsWith("docs/bug-repro"));
}

export function canValidateFix({ changedFiles, changedSinceRed }) {
    if (!Array.isArray(changedFiles) || !Array.isArray(changedSinceRed)) return false;
    if (!changedFiles.some(file => file.startsWith("src/")) || !changedFiles.some(file => file.startsWith("test/"))) return false;
    if (!changedFiles.every(file => file.startsWith("src/") || file.startsWith("test/") || file.startsWith("docs/bug-repro"))) return false;
    return changedSinceRed.length > 0 && changedSinceRed.every(file => file.startsWith("src/") || file.startsWith("docs/bug-repro"));
}

export function hasCurrentOwnerApproval(reviews, { headSha, pullAuthor, owners }) {
    const allowed = new Set(owners.map(name => name.toLowerCase()).filter(name => name !== pullAuthor.toLowerCase()));
    const latest = new Map();
    for (const review of reviews) {
        const login = review.user?.login?.toLowerCase();
        if (!login || !allowed.has(login) || !review.submitted_at || review.state === "PENDING") continue;
        const previous = latest.get(login);
        if (!previous || Date.parse(review.submitted_at) > Date.parse(previous.submitted_at)) latest.set(login, review);
    }
    const approvals = [...latest.values()].filter(review => review.state === "APPROVED" && review.commit_id === headSha);
    const changesRequested = [...latest.values()].some(review => review.state === "CHANGES_REQUESTED");
    return approvals.length > 0 && !changesRequested;
}

export function verdictLabel(verdict, phase) {
    if (phase === "repro" && ["reproduced", "not-reproduced", "blocked"].includes(verdict)) return `repro:${verdict}`;
    if (phase === "fix") return verdict === "fixed" ? "repro:fixed" : "repro:fix-blocked";
    throw new Error("Unsupported reproduction phase or verdict.");
}

export function artifactMatches({ sha, run, artifact, workflowId, defaultBranch, now = Date.now() }) {
    if (!SHA_PATTERN.test(sha ?? "") || !run || !artifact) return false;
    return run.workflow_id === workflowId
        && run.event === "workflow_dispatch"
        && run.head_branch === defaultBranch
        && run.status === "completed"
        && run.conclusion === "success"
        && artifact.name === `sqltoolsservice-${sha}`
        && artifact.expired === false
        && artifact.size_in_bytes > 0
        && Date.parse(artifact.expires_at) > now;
}

export function cleanEvidence(value, maxLength = 700) {
    return String(value ?? "")
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\b(password|pwd|token|access[_ -]?key)\s*[:=]\s*[^\s;,]+/gi, "$1=[redacted]")
        .replace(/@/g, "[at]")
        .replace(/[<>]/g, "")
        .replace(/([\\`*_{}\[\]()#+.!|])/g, "\\$1")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength);
}
