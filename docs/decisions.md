# Decisions made without the owner

The owner has said that nothing in this project waits on him. These are the questions that were
once put to him (ledger section E), each decided by the coordinator, with the reason. One line
per decision: `- YYYY-MM-DD <row id>: <the decision>. Reason: <why>.` The ledger
(`docs/ledger.json`, check kind `coordinator-decision`) reads this file; a row there closes when
its line is here and committed. A recorded decision is not the owner's agreement.

- 2026-12-05 E1: The orphan RBS volume on the dev stacker is left in place. Reason: removing it is irreversible and nothing depends on it; it costs 5.6 GiB on a dev stacker; revisit only if the stacker runs short of space.
- 2026-12-05 E2: The raw footage (3.8 GB that no film uses) is left in place. Reason: deleting it was denied by the session's permission system and nothing depends on it.
- 2026-12-05 E3: Nothing is pushed off the machine. Reason: pushing is outward-facing and was not asked for; both repositories are committed locally; the risk accepted is loss of the machine.
- 2026-12-05 E4: The owner's first name is masked on published pages by default. Reason: the pages are being redone on the corrected model, and the redone pages are built with the name masked.
- 2026-12-05 E5: The platform design questions (host freeze; drain and failover; RBS forks product-wide and unmetered) are not decided here. Reason: they are outside what this project may change (orchestrator, stacker); they are recorded for the platform's owners in `docs/platform-review-2.md`.
- 2026-12-05 E6: `railway login` is dropped. Reason: nothing in this project needs it; raildev uses its own credentials.
