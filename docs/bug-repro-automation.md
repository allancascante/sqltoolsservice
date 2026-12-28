# SQL Tools Service functional bug automation

This opt-in pipeline uses the repository's NUnit unit/integration tests, service protocol harnesses, and fixtures. Test execution is the evidence; there are no UI tests, screenshots, or video. Intake, reporting, fix requests, and handoff run from trusted default-branch workflows. Pull request source is tested only in separate jobs with no PAT or release credentials. Do not enable this in the upstream repository as part of a pilot.

## One-time opt-in setup

1. Enable Copilot cloud agent for the **personal fork** where copied issues and PRs will live. Keep the pilot in `allancascante/sqltoolsservice`; the local clone branch alone cannot start agent sessions.
2. Add repository Actions secret `REPRO_COPILOT_TOKEN`, using an eligible user token restricted to this repository. GitHub currently requires a fine-grained token with **Metadata: read** and **Actions, Contents, Issues, Pull requests: read and write** to assign Copilot to an existing issue. A classic token requires the `repo` scope. This secret is used only by intake for the documented Issues API assignment; do not expose it to Copilot, test, build, or package jobs. Organization approval and Copilot cloud-agent availability may be required.
3. Create these repository Actions variables only when ready to opt in:
   - `REPRO_ENABLED=true` enables intake and validation dispatch.
   - `REPRO_INTAKE_AUTO_ENABLED=true` separately enables automatic issue-event and scheduled intake. Leave unset while piloting with manual `issue_number` dispatches; the backlog sweep must also be explicitly selected for a manual run.
   - `REPRO_FIX_AUTO=true` enables the optional daily fix-request sweep. Leave unset/false for manual-only fix requests.
   - `REPRO_HANDOFF_ENABLED=true` enables owner-review/artifact/reporter handoff.
   - `REPRO_BATCH_SIZE` (1–10, default 3) caps issue assignments per backlog sweep.
   - `REPRO_STALE_DAYS` (1–3650, default 30) controls when a previous verdict may be retried; age is measured from the verdict label event.
   - `REPRO_MAINTAINERS` is an optional comma/space-separated list of logins allowed to run independent validation.
   - `REPRO_REVIEWERS` is an optional comma/space-separated list of maintainers with write access to this fork. When set, it is the reviewer roster instead of upstream CODEOWNERS. Otherwise `.github/CODEOWNERS` supplies the roster; GitHub must be able to request their review on the fork.
   - `REPRO_CONSUMER_GUIDE_URL` must point to supported, maintained instructions for using the test package in a compatible consumer. Handoff holds reporter notification and adds `repro:maintainer-handoff` when this is absent or invalid.
4. Run **Actions → Copilot Setup Steps → Run workflow** on the default branch. It uses `global.json`, restores the checked-in Cake tools, runs `SRGen` and `CodeGen`, builds SQL Tools Service, and executes one database-free NUnit test. SQL Server is started only by the existing integration-test workflow when a selected integration test requires it.
5. Run **Actions → Bug Reproduction Policy Tests → Run workflow**. No API writes are made by this check. The workflows create required verdict labels when needed; `repro:skip` is an opt-out label and `repro:fixed` marks issues that should no longer be queued.

The repository must have the workflows and `.github/copilot-instructions.md` on its trusted default branch before Copilot sessions can use the instructions. The exact API for assignment is `POST /repos/{owner}/{repo}/issues/{issue_number}/assignees` with `copilot-swe-agent[bot]` and `agent_assignment`. Intake reserves `repro:requested` before calling the API, rechecks eligibility, serializes concurrent runs, and leaves the reservation on ambiguous failure rather than risking a duplicate session.

## Intake and manual dispatch

New issues and issues labeled `Bug` are considered. A daily backlog sweep handles unlabeled eligible bugs and verdicts at least `REPRO_STALE_DAYS` old. The workflow skips closed/non-bug issues, security reports, `repro:skip`, `repro:fixed`/`Fixed`, pending Copilot assignments, and explicitly linked active repro/fix PRs or merged PRs with a closing reference. It treats issue content only as data; it never executes commands or follows supplied links.

To request one specific issue on the fork:

```bash
gh workflow run repro-intake.yml --repo allancascante/sqltoolsservice --ref main -f issue_number=123
```

To sweep the backlog, run **Actions → SQL Tools Service bug reproduction intake → Run workflow** with `issue_number` empty and `run_backlog` set to `true`. A successful dispatch means the workflow ran; confirm the `repro:requested` label and Copilot assignment in the issue before expecting a PR.

## Reproduce and publish a verdict

Copilot creates one linked draft PR containing the smallest existing-code test for the reported path and the required report marker. Keep product changes out of the repro. The PR body must retain the existing template/checklist, use a nonclosing `Issue: #N` link, and identify the SHA, OS, exact SDK/runtime, SQL Server version where relevant, settings/fixture, test project/name, exact allowed `dotnet test` invocation and exit status, expected/actual values, and `reproduced`, `not-reproduced`, or `blocked`.

An authorized maintainer independently validates the report from the trusted default branch:

```bash
gh workflow run repro-validate.yml --repo allancascante/sqltoolsservice --ref main -f pr_number=42 -f phase=repro
```

The validator reads PR metadata and the report on the trusted branch, then runs only the safe project/test selection at the exact PR head in a separate tokenless job. `reproduced` requires exactly one failed selected test with an assertion exception and exit status 1. `not-reproduced` requires the selected test to pass with exit status 0. Setup errors, zero/multiple test results, unexpected exceptions, and mismatches publish `blocked`; a blocked report can be published without running a nonexistent test. The trusted publisher rechecks the PR head, moves verdict labels on both issue and PR, and posts one concise issue comment with sanitized expected/actual and CI evidence. It does not contact the issue author.

The focused automation tests use Node's built-in test runner and have no added package dependency:

```bash
node --test scripts/bug-repro/policy.test.mjs
```

The repository's product setup and representative test use the checked-in SDK and NUnit test project:

```bash
dotnet tool restore
dotnet tool run dotnet-cake -- build.cake --target=SRGen
dotnet tool run dotnet-cake -- build.cake --target=CodeGen
dotnet build src/Microsoft.SqlTools.ServiceLayer/Microsoft.SqlTools.ServiceLayer.csproj --configuration Release
dotnet test test/Microsoft.SqlTools.LanguageService.UnitTests/Microsoft.SqlTools.LanguageService.UnitTests.csproj --configuration Release --filter FullyQualifiedName=Microsoft.SqlTools.LanguageService.UnitTests.LanguageServices.Completion.SqlCompletionItemTests.InsertTextShouldIncludeBracketGivenNameWithSpace
```

For a SQL-backed repro, reuse the integration test setup from `.github/workflows/integration-tests.yml` and its `TestEnvConfig` fixtures. Generate a throwaway password and local SQL Server container as that workflow does; never use issue-provided credentials, customer databases, or external accounts. Do not commit test logs, TRX files, build output, or generated reports.

## Fix the same PR

By default, request a fix manually only after the red assertion is published:

```bash
gh workflow run repro-fix.yml --repo allancascante/sqltoolsservice --ref main -f pr_number=42
```

The workflow requires the same open draft, a published reproduced verdict, the exact red-tested SHA, Copilot work-started provenance, and a test-only/docs-only PR diff. It reserves `repro:fix-requested` before posting the fix prompt on that PR. Enable `REPRO_FIX_AUTO=true` only if a daily sweep requesting one fix per run is explicitly desired.

Copilot must rerun the original assertion red before editing product code, preserve the original regression test/report, implement the smallest architecture-consistent change, and append the `sqltoolsservice-fix:v1` report without rewriting the repro marker. Validate the green fix on the same PR:

```bash
gh workflow run repro-validate.yml --repo allancascante/sqltoolsservice --ref main -f pr_number=42 -f phase=fix
```

The validation requires the published red marker for the pre-fix SHA and independently reruns the same fully qualified test at the current PR head. Setup failures or nonpassing results are not fix success. The original `repro:reproduced` evidence remains on the issue and PR; a fixed result adds `repro:fixed`.

## Owner review and reporter validation

Set `REPRO_HANDOFF_ENABLED=true` only after verifying owner and consumer configuration. The handoff is scheduled hourly and can be run for one PR:

```bash
gh workflow run repro-handoff.yml --repo allancascante/sqltoolsservice --ref main -f pr_number=42
```

It requires matching red and green validation markers for the exact fix report/head, marks that same PR ready, requests review from the configured/access-authorized owners, and waits for an approval whose commit SHA equals the current head. The PR author does not count. A later owner changes-request or new push blocks the handoff until the SHA is approved and no owner change request remains.

Only after those checks does it dispatch `repro-package.yml`. That trusted workflow rechecks approval and report metadata, then uses the existing `LocalPublish` Cake target and portable ZIP archive convention from `azure-pipelines/build.yml`. It derives the framework from the service project's single configured `build.json` framework; it does not assume a framework version. Its build/test job checks out the exact approved SHA, has read-only contents access, no PAT/release credentials, reruns exactly one instance of the original regression test green, and uploads a 30-day Actions artifact named for that full SHA. Download and extract the Actions artifact to obtain the portable package ZIP. No release, publication, merge, or issue close occurs.

The handoff verifies the package workflow ID, successful workflow dispatch, default-branch workflow ref, exact SHA-derived artifact name, nonzero size, and expiration. The reporter instructions must have a supported consumer procedure; for example, vscode-mssql documents the `MSSQL_SQLTOOLSSERVICE` local service override at [its development guide](https://github.com/microsoft/vscode-mssql/blob/main/DEVELOPMENT.md#using-mssql_sqltoolsservice-environment-variable). Set `REPRO_CONSUMER_GUIDE_URL` to the maintained instructions that explain downloading/extracting this artifact, selecting that compatible consumer, and repeating the original steps. The workflow links the GitHub Actions run where the signed-in issue author can download the artifact; it does not send a release or install it for them.

The final issue comment mentions only the **local issue author returned by GitHub for the fork's copied issue**, once per approved SHA. It includes the artifact, consumer instructions, PR, and request to repeat the original steps. Missing access, owner approval, a supported consumer guide, a valid artifact, or a safe local issue author results in a maintainer handoff without reporter notification. Never infer the upstream reporter from copied issue text.

## Recovery and pause

- **Intake reservation remains:** inspect the issue assignment and Copilot work-started timeline. Do not remove `repro:requested` while a session is active. If assignment definitely failed and no session exists, remove the pending label and rerun intake.
- **Fix reservation remains:** inspect the PR comment and Copilot session before clearing `repro:fix-requested` from both issue and PR. Do not create a second PR or issue. Retry the same PR after an incomplete session is stopped.
- **Validation says blocked:** read the linked run summary. Restore/setup failures, missing fixtures, test discovery errors, timeout, and assertion mismatches are blocked—not reproduced. Repair the environment or report missing prerequisites, then dispatch again for the current SHA.
- **Handoff is waiting:** verify current head approval and outstanding owner reviews. `repro:artifact-requested` prevents duplicate package runs; check the package workflow before removing it. If the artifact is expired, missing, wrong-name/SHA/workflow, or package validation failed, resolve the exact-head issue before clearing the reservation and dispatching again.
- **Consumer guide missing or artifact cannot be used:** keep `repro:maintainer-handoff`, do not mention the issue author, and document a supported test path before retrying.
- **Pause everything:** unset `REPRO_ENABLED`. To pause only fixes or reporter handoff, unset `REPRO_FIX_AUTO` or `REPRO_HANDOFF_ENABLED`. This does not cancel a running Copilot session; inspect it before clearing any reservation.

The new bug-repro privileged workflows use trusted default-branch code and do not use `pull_request_target`. Never approve or execute issue/PR-provided commands, never run PR code in a job with the assignment token, and never push this pilot branch to upstream.
