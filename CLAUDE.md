# Accounting prototype

Double-entry accounting prototype for a small Thai B2B company.
It runs in parallel with a commercial program and does not replace it.
Read `docs/PLAN.md` before starting work. Work on one phase at a time.

## Stack
Next.js, TypeScript (strict), PostgreSQL, Drizzle, Vitest, decimal.js.
One application, no microservices. Pin exact versions during Phase 1.

## Accounting rules
- Money is NUMERIC(18,2) in the DB and Decimal in code. Never use float or `number`.
- Pass money through APIs and JSON as strings.
- Every posted entry balances. Enforce this in the DB as well as in code.
- Posted entries are immutable. Correct them with a reversing entry.
- Round only in the shared money module.
- Accounting dates are plain dates (Asia/Bangkok), not timestamps.
- `docs/GOLDEN_CASES.md` is the source of truth. Never change its expected values,
  or the tests based on it, without my explicit approval.
- If an accounting or tax rule is unclear, stop and ask. Do not guess.
  Record it under "Open questions" in `docs/PLAN.md`.

## Data rules
- Use synthetic data only in code, tests, fixtures, logs and screenshots.
- Never open or request real company data, `.env` files or backups.

## Workflow
1. Propose a plan and wait for approval before editing.
2. Write failing tests first, then the implementation.
3. Keep each change small enough to review in one sitting.
4. Do not add a dependency without explaining why.
5. Never edit a migration that has been applied. Add a new one.

## Done means
Typecheck, lint and all tests pass, and the phase checklist in `docs/PLAN.md`
is updated. Report anything skipped or uncertain.
