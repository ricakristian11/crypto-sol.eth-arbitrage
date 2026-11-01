# Agent playbooks

Step-by-step guides for recurring changes. Each playbook lists the files to touch, the tests to add,
and the docs to update. Follow them in order; they encode the invariants in `AGENTS.md`.

| Playbook                   | Use when                                                        |
| -------------------------- | --------------------------------------------------------------- |
| `add-venue-adapter.md`     | adding an exchange or DEX price source                          |
| `add-feature-or-signal.md` | adding a feature to `FeatureVector` or changing the regression  |
| `llm-pattern-miner.md`     | changing prompts, the rule DSL, model allow-list, or cost rules |
| `api-endpoint.md`          | adding or changing a REST/WS contract                           |
| `testing-checklist.md`     | the acceptance steps mapped to tests; what to run before a PR   |
| `deploy.md`                | building images, running `cdk synth/deploy`, rotating secrets   |
