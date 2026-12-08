# adc-001 Checkpoint Transfer Lab

Local run

```bash
npm ci
npm run dev
```

Container run

```bash
docker compose up --build
```

The workbench runs deterministic checkpoint migration scenarios in the browser.
Tensor and optimizer digests are sample data.

## Integrity verification workbench

The `核验与修复` area implements fault-isolated checkpoint verification:

- **Per-shard scanning continues after failure.** A corrupted tensor summary on
  `S2` and a missing optimizer state on `S4` are recorded as findings while the
  other four shards (`S0, S1, S3, S5`) are verified independently.
- **Hard recovery gate.** A shard with a bad tensor digest or missing optimizer
  state is never marked confirmed / recovery-eligible; the overall conclusion is
  `PARTIAL` (or `BLOCKED`), never a false full recovery.
- **Parameter-group rollup.** Groups depending on a failed shard
  (`PG-DEC-LOW` → `S1+S2`, `PG-DEC-HIGH` → `S3+S4`) are marked 不完整, while the
  healthy sibling shard inside each group stays 已确认.
- **Repair list with substitution guard.** Each repair action references only the
  same-numbered authoritative source (`source://checkpoint-48200/.../shards/S2/...`
  or the AdamW optimizer replica for `S4`). Adjacent shards (`S1/S3` for `S2`,
  `S3/S5` for `S4`) are probed: their digests never match the target expectation,
  so every adjacent-substitution probe is rejected and the plan guard reports zero
  violations. An interactive probe lets you try any target/candidate pair.
- **Append-only run records.** Every verification appends a `RunRecord`
  (`RUN-0001`, `RUN-0002`, …) frozen with the source and target topology versions
  (`SRC-TOPO-v3` / `DST-TOPO-rN` + fingerprint), the input checkpoint summary
  (manifest/observed aggregates + fault signature), confirmed and blocked shards,
  capacity checks, the failed stages with codes/messages, the repair plan and the
  cross-validation verdict. Records persist in `localStorage`; new runs never
  overwrite history, and any past record can be opened as a read-only snapshot.
- **Re-verify after parameter changes.** Changing node count, sharding mode or
  per-node capacity bumps the target topology revision and raises a
  “重新验证” prompt; the next run recomputes capacity
  (`CAPACITY_OVERFLOW` when a node is over), state digests and the recovery
  conclusion. Executing an authoritative repair clears the corresponding fault and
  appends a `repair` run that upgrades the conclusion (4/6 → 5/6 → 6/6).

Scenario presets (`混合故障交叉验证`, `仅张量摘要损坏`, `仅优化器状态缺失`,
`完整对照`) and the two fault checkboxes drive the next run's input summary.

## Checks

```bash
npm run typecheck   # tsc --noEmit (strict)
npm test            # deterministic engine invariants (14 assertions groups)
npm run ssr-smoke   # server-render smoke: key Chinese labels and test hooks
npm run build       # vite production build
```

The pure engine lives in `src/checkpoint.ts` (no React dependency); the original
scaffold helpers remain in `src/domain.ts`.
