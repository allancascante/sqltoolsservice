## Description

*Provide a clear, concise summary of the changes in this PR. What problem does it solve? Why is it needed? Link any related issues using [issue closing keywords](https://docs.github.com/en/issues/tracking-your-work-with-issues/linking-a-pull-request-to-an-issue).*

### Functional bug reproduction

For an opt-in reproduction PR, use a plain nonclosing `Issue: #N` reference. Include tested SHA, OS, .NET SDK/runtime, SQL Server version if relevant, settings/fixture, test project and fully qualified name, exact command and exit status, expected versus actual values, and verdict. Keep the machine-readable `sqltoolsservice-repro:v1` JSON HTML-comment marker and any later `sqltoolsservice-fix:v1` marker under this section; see `.github/copilot-instructions.md`.

## Code Changes Checklist

- [ ] New or updated **unit tests** added
- [ ] All existing tests pass (`dotnet test`)
- [ ] Code follows [contributing guidelines](https://github.com/microsoft/sqltoolsservice/blob/main/CONTRIBUTING.md)
- [ ] Logging/telemetry updated if relevant
- [ ] No protocol or behavioral regressions

## Reviewers: [Please read our reviewer guidelines](https://github.com/microsoft/sqltoolsservice/blob/main/.github/REVIEW_GUIDELINES.md)
