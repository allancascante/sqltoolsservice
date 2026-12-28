import assert from "node:assert/strict";
import test from "node:test";
import {
    artifactMatches,
    boundedSetting,
    canRequestFix,
    canValidateRepro,
    canValidateFix,
    cleanEvidence,
    evaluateIntake,
    explicitlyClosesIssue,
    hasCurrentOwnerApproval,
    parseFixReport,
    parseReproReport,
    reportDigest,
    verdictLabel,
} from "./policy.mjs";

const sha = "a".repeat(40);
const project = "test/Microsoft.SqlTools.LanguageService.UnitTests/Microsoft.SqlTools.LanguageService.UnitTests.csproj";
const testName = "Microsoft.SqlTools.LanguageService.UnitTests.SampleTests.Repro";
const command = `dotnet test ${project} --configuration Release --filter "FullyQualifiedName=${testName}" --logger "trx;LogFileName=Repro.trx" --results-directory TestResults`;
const report = overrides => ({
    issueNumber: 17,
    testedSha: sha,
    os: "ubuntu-latest",
    sdk: "10.0.401",
    sqlServer: "not required",
    settings: "none",
    fixture: "unit test",
    project,
    testName,
    command,
    exitCode: 1,
    testsRun: 1,
    failureKind: "assertion",
    expected: "expected",
    actual: "actual",
    verdict: "reproduced",
    ...overrides,
});
const marker = value => `## Description\n<!-- sqltoolsservice-repro:v1 ${JSON.stringify(value)} -->`;
const baseIssue = overrides => ({
    state: "open",
    title: "Bug",
    type: { name: "Bug" },
    labels: [],
    ...overrides,
});

test("intake suppresses duplicate requests, linked work, fixed and security issues", () => {
    assert.equal(evaluateIntake(baseIssue({ labels: ["repro:requested"] })).eligible, false);
    assert.equal(evaluateIntake(baseIssue({ labels: ["repro:fix-requested"] })).eligible, false);
    assert.equal(evaluateIntake(baseIssue(), { copilotAssigned: true }).eligible, false);
    assert.equal(evaluateIntake(baseIssue(), {
        linkedPullRequests: [{ state: "open", labels: ["repro:fix-requested"] }],
    }).eligible, false);
    assert.equal(evaluateIntake(baseIssue({ labels: ["repro:fixed"] })).eligible, false);
    assert.equal(evaluateIntake(baseIssue({ labels: ["Security"] })).eligible, false);
    assert.equal(evaluateIntake(baseIssue({ body: "This report concerns a security vulnerability." })).eligible, false);
    assert.equal(evaluateIntake(baseIssue(), {
        linkedPullRequests: [{ state: "open", explicitlyClosesIssue: true, labels: [] }],
    }).eligible, false);
    assert.equal(evaluateIntake(baseIssue(), {
        linkedPullRequests: [{ state: "closed", merged: true, explicitlyClosesIssue: true, labels: [] }],
    }).eligible, false);
    assert.equal(evaluateIntake(baseIssue(), {
        linkedPullRequests: [{ state: "closed", merged: true, isFix: true, explicitlyClosesIssue: false, labels: [] }],
    }).eligible, false);
});

test("only verdicts at least the configured age can be retried", () => {
    const issue = baseIssue({ labels: ["repro:blocked"] });
    const now = Date.parse("2026-01-31T00:00:00Z");
    assert.equal(evaluateIntake(issue, { now, verdictAt: "2026-01-15T00:00:00Z" }).eligible, false);
    assert.equal(evaluateIntake(issue, { now, verdictAt: "2026-01-01T00:00:00Z" }).eligible, true);
});

test("issue links are nonclosing by default and recognize only explicit closing keywords", () => {
    assert.equal(explicitlyClosesIssue("Issue: #17", "owner", "repo", 17), false);
    assert.equal(explicitlyClosesIssue("Related to owner/repo#17", "owner", "repo", 17), false);
    assert.equal(explicitlyClosesIssue("Fixes #17", "owner", "repo", 17), true);
    assert.equal(explicitlyClosesIssue("Closes owner/repo#17", "owner", "repo", 17), true);
});

test("batch and stale-day overrides reject out-of-range and nonnumeric values", () => {
    assert.equal(boundedSetting(undefined, 3, 1, 10), 3);
    assert.equal(boundedSetting("10", 3, 1, 10), 10);
    assert.throws(() => boundedSetting("11", 3, 1, 10));
    assert.throws(() => boundedSetting("1.5", 3, 1, 10));
});

test("verdict parsing requires the expected assertion outcome and a safe test selection", () => {
    assert.equal(parseReproReport(marker(report())).valid, true);
    assert.equal(parseReproReport(`${marker(report())}\n${marker(report())}`).valid, false);
    assert.equal(parseReproReport(marker(report({ exitCode: 0 }))).valid, false);
    assert.equal(parseReproReport(marker(report({ failureKind: "timeout" }))).valid, false);
    assert.equal(parseReproReport(marker(report({ project: "../../outside.csproj" }))).valid, false);
    assert.equal(parseReproReport(marker(report({
        verdict: "not-reproduced",
        exitCode: 0,
        failureKind: "none",
    }))).valid, true);
    assert.equal(parseReproReport(marker(report({
        verdict: "blocked",
        blockReason: "Required test fixture is unavailable.",
    }))).valid, true);
    assert.equal(parseReproReport(marker(report({ verdict: "blocked" }))).valid, false);
});

test("fix eligibility requires a confirmed red test on the same open draft PR", () => {
    const valid = {
        issue: { state: "open", labels: [] },
        pull: { state: "open", draft: true, head: { repo: { full_name: "owner/repo" } }, base: { repo: { full_name: "owner/repo" } } },
        report: { verdict: "reproduced" },
        baselineValidated: true,
        changedFiles: ["test/Regression.cs"],
    };
    assert.equal(canRequestFix(valid), true);
    assert.equal(canRequestFix({ ...valid, baselineValidated: false }), false);
    assert.equal(canRequestFix({ ...valid, pull: { ...valid.pull, draft: false } }), false);
    assert.equal(canRequestFix({ ...valid, changedFiles: ["src/Product.cs"] }), false);
    assert.equal(canRequestFix({ ...valid, pull: { ...valid.pull, head: { repo: { full_name: "fork/repo" } } } }), false);
});

test("reproduction validation rejects product and trusted automation changes", () => {
    assert.equal(canValidateRepro(["test/ParserTests.cs", "docs/bug-repro-automation.md"]), true);
    assert.equal(canValidateRepro(["src/Parser.cs", "test/ParserTests.cs"]), false);
    assert.equal(canValidateRepro([".github/workflows/repro.yml"]), false);
    assert.equal(canValidateRepro([]), false);
});

test("fix validation requires a product change and preserves the regression test from the red SHA", () => {
    assert.equal(canValidateFix({
        changedFiles: ["src/Parser.cs", "test/ParserTests.cs"],
        changedSinceRed: ["src/Parser.cs"],
    }), true);
    assert.equal(canValidateFix({
        changedFiles: ["src/Parser.cs", "test/ParserTests.cs"],
        changedSinceRed: ["src/Parser.cs", "test/ParserTests.cs"],
    }), false);
    assert.equal(canValidateFix({
        changedFiles: ["src/Parser.cs", "test/ParserTests.cs", ".github/workflows/repro.yml"],
        changedSinceRed: ["src/Parser.cs"],
    }), false);
    assert.equal(canValidateFix({
        changedFiles: ["src/Parser.cs", "test/ParserTests.cs", "docs/bug-repro-automation.md"],
        changedSinceRed: ["src/Parser.cs", "docs/bug-repro-automation.md"],
    }), true);
    assert.equal(canValidateFix({
        changedFiles: ["test/ParserTests.cs"],
        changedSinceRed: [],
    }), false);
});

test("owner approval must be current, from a non-author owner, with no newer change request", () => {
    const base = {
        headSha: sha,
        pullAuthor: "copilot",
        owners: ["maintainer"],
    };
    const approval = { user: { login: "maintainer" }, state: "APPROVED", commit_id: sha, submitted_at: "2026-01-02T00:00:00Z" };
    assert.equal(hasCurrentOwnerApproval([approval], base), true);
    assert.equal(hasCurrentOwnerApproval([{ ...approval, commit_id: "b".repeat(40) }], base), false);
    assert.equal(hasCurrentOwnerApproval([{ ...approval, user: { login: "copilot" } }], base), false);
    assert.equal(hasCurrentOwnerApproval([
        approval,
        { ...approval, state: "CHANGES_REQUESTED", submitted_at: "2026-01-03T00:00:00Z" },
    ], base), false);
});

test("artifact validation fails closed for missing, expired, wrong-workflow and wrong-SHA artifacts", () => {
    const run = {
        workflow_id: 12,
        event: "workflow_dispatch",
        head_branch: "main",
        status: "completed",
        conclusion: "success",
    };
    const artifact = {
        name: `sqltoolsservice-${sha}`,
        expired: false,
        size_in_bytes: 100,
        expires_at: "2027-01-01T00:00:00Z",
    };
    const base = { sha, run, artifact, workflowId: 12, defaultBranch: "main", now: Date.parse("2026-12-01T00:00:00Z") };
    assert.equal(artifactMatches(base), true);
    assert.equal(artifactMatches({ ...base, artifact: undefined }), false);
    assert.equal(artifactMatches({ ...base, artifact: { ...artifact, name: `sqltoolsservice-${"b".repeat(40)}` } }), false);
    assert.equal(artifactMatches({ ...base, run: { ...run, workflow_id: 13 } }), false);
    assert.equal(artifactMatches({ ...base, artifact: { ...artifact, expired: true } }), false);
});

test("fix report requires a distinct tested SHA and passing test", () => {
    const value = {
        issueNumber: 17,
        preFixSha: sha,
        passingSha: "b".repeat(40),
        project,
        testName,
        verdict: "fixed",
        exitCode: 0,
        testsRun: 1,
        failureKind: "none",
        rootCause: "The parser selected the wrong definition.",
        beforeCommand: command,
        afterCommand: command,
        beforeResult: "Assertion failed.",
        afterResult: "Passed.",
    };
    assert.equal(parseFixReport(`<!-- sqltoolsservice-fix:v1 ${JSON.stringify(value)} -->`).valid, true);
    assert.equal(parseFixReport(`<!-- sqltoolsservice-fix:v1 ${JSON.stringify({ ...value, passingSha: sha })} -->`).valid, false);
    assert.equal(parseFixReport(`<!-- sqltoolsservice-fix:v1 ${JSON.stringify({ ...value, exitCode: 1 })} -->`).valid, false);
});

test("repro and fix outcomes map to the expected labels and reject unsupported verdicts", () => {
    assert.equal(verdictLabel("reproduced", "repro"), "repro:reproduced");
    assert.equal(verdictLabel("not-reproduced", "repro"), "repro:not-reproduced");
    assert.equal(verdictLabel("blocked", "repro"), "repro:blocked");
    assert.equal(verdictLabel("fixed", "fix"), "repro:fixed");
    assert.equal(verdictLabel("blocked", "fix"), "repro:fix-blocked");
    assert.throws(() => verdictLabel("fixed", "repro"));
});

test("report digests preserve semantic repro and fix report identity independent of key order", () => {
    assert.equal(reportDigest({ verdict: "reproduced", issueNumber: 17 }), reportDigest({ issueNumber: 17, verdict: "reproduced" }));
    assert.notEqual(reportDigest({ verdict: "reproduced", issueNumber: 17 }), reportDigest({ verdict: "blocked", issueNumber: 17 }));
});

test("evidence sanitation removes control characters, secrets and mention triggers", () => {
    assert.equal(cleanEvidence("Password=abc @everyone\nfailed [click](example)"), "Password=\\[redacted\\] \\[at\\]everyone failed \\[click\\]\\(example\\)");
});
