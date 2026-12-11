# ONE JARVIS AI Agent Instructions

## Roles
- **Fixer (Codex):** inspect requirements and code, make the smallest safe change, run relevant tests, and report exact commit/CI evidence.
- **Independent auditor:** use a separate AI session/provider identity where available. Read-only only. It must inspect the original task, changed diff, tests, and CI evidence; it must not rely on the fixer’s self-assessment.
- **Orchestrator:** track task scope, approvals, retry count, findings, CI, and final human approval.

## Mandatory execution gates
1. Read the task and this file before touching code.
2. Confirm the target branch and base SHA. Work only on a task-specific branch.
3. Do not modify `integration/one-jarvis-command-center-ui` (PR #78), the PR #77 branch `integration/one-jarvis-stage5-dispatcher-state-machine`, or any Worker branch unless the task explicitly names it and the owner separately approves it.
4. If a long-running workflow (including SSE soak/Chaos) is active on a branch, do not modify that branch, cancel it, or rerun it.
5. Run normal CI before requesting independent review. Long-running soak and Chaos tests are separate gates.
6. The auditor returns PASS, FAIL, or BLOCKED. Missing CI, missing evidence, or unavailable reviewer means BLOCKED, never PASS.
7. Maximum repair cycles: 3. Stop immediately on a Critical finding, repeated identical finding, scope violation, secret exposure, or production-safety concern.
8. Only a human may approve a merge or production action. Keep the PR Draft until the owner explicitly requests otherwise.

## Prohibited actions
- No production Neon DDL/DML, migrations, data migration, or privilege changes.
- No Render configuration changes or deployments.
- No LINE production sends or Google Sheets production data changes.
- No production Owner Token, Agent Token, or IdP changes.
- No secret, token, connection string, credential hash, or private key in source, logs, comments, reports, or artifacts.
- No paid API, subscription, billing, or usage-limit purchase without explicit owner approval.
- No PR merge, force-push, rebase, or unapproved Worker-branch modification.
- No Binance orders, cancellations, transfers, withdrawals, tax filing, or tax payment.

## Required evidence
Every task report must include task ID, base/head SHA, changed paths, commands/tests, CI run IDs and conclusions, audit report, repair-cycle count, blockers, and explicit confirmation that prohibited production actions were not performed.

## Audit contract
The independent reviewer must produce a JSON report conforming to `docs/ai/audit-report.schema.json`. Store only redacted evidence. Do not include raw credentials, tokens, hashes, or connection strings.
