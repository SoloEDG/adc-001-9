// 引擎不变量自测：node --experimental-strip-types scripts/selftest.mjs
// 覆盖：故障隔离继续扫描、损坏分片不得恢复、参数组不完整、
// 三方交叉验证与相邻分片替代拦截、运行记录字段与 append-only、参数变更重验。
import assert from 'node:assert/strict'
import {
  buildCheckpoint,
  runVerification,
  createRunRecord,
  appendRun,
  nextRunSeq,
  CANONICAL_FAULTS,
  NO_FAULTS,
  DEFAULT_TARGET_CONFIG,
  SOURCE_TOPOLOGY,
  probeSubstitution,
  topologyFingerprint,
} from '../src/checkpoint.ts'

const now = '2026-12-08T09:41:08.000Z'
let passed = 0
function test(name, fn) {
  fn()
  passed += 1
  console.log(`  ✓ ${name}`)
}

function canonicalRun(overrides = {}) {
  const bundle = buildCheckpoint(CANONICAL_FAULTS)
  return runVerification({
    seq: 1,
    createdAt: now,
    runKind: 'baseline',
    bundle,
    targetConfig: overrides.config ?? DEFAULT_TARGET_CONFIG,
    targetRevision: overrides.revision ?? 1,
  })
}

console.log('checkpoint engine selftest')

test(' canonical scenario: S2 tensor-corrupt, S4 optimizer-missing, S0/S1/S3/S5 verified', () => {
  const r = canonicalRun()
  const byId = Object.fromEntries(r.shardResults.map((s) => [s.shardId, s]))
  assert.equal(byId.S2.status, 'tensor-corrupt')
  assert.equal(byId.S2.confirmed, false)
  assert.equal(byId.S2.recoveryEligible, false)
  assert.equal(byId.S4.status, 'optimizer-missing')
  assert.equal(byId.S4.confirmed, false)
  assert.equal(byId.S4.recoveryEligible, false)
  for (const id of ['S0', 'S1', 'S3', 'S5']) {
    assert.equal(byId[id].status, 'verified', `${id} should verify`)
    assert.equal(byId[id].confirmed, true)
    assert.equal(byId[id].recoveryEligible, true)
  }
  assert.deepEqual(r.confirmedShards, ['S0', 'S1', 'S3', 'S5'])
  assert.deepEqual(r.blockedShards, ['S2', 'S4'])
})

test(' scanning continues after faults: all 6 shards and 7 stages present', () => {
  const r = canonicalRun()
  assert.equal(r.shardResults.length, 6)
  assert.equal(r.stageResults.length, 7)
  assert.equal(r.scanContinued, true)
  const codes = r.failedStages.map((s) => s.code)
  assert.ok(codes.includes('shard-tensor-summary'))
  assert.ok(codes.includes('optimizer-state'))
  assert.ok(codes.includes('parameter-group-rollup'))
  const tensorFailure = r.failedStages.find((s) => s.code === 'shard-tensor-summary')
  assert.ok(tensorFailure.findings.some((f) => f.shardId === 'S2' && f.code === 'TENSOR_SUMMARY_CORRUPT'))
  const optFailure = r.failedStages.find((s) => s.code === 'optimizer-state')
  assert.ok(optFailure.findings.some((f) => f.shardId === 'S4' && f.code === 'OPTIMIZER_STATE_MISSING'))
})

test(' parameter groups depending on faulty shards are incomplete; healthy siblings stay verified', () => {
  const r = canonicalRun()
  const g = Object.fromEntries(r.groupResults.map((g) => [g.group.id, g]))
  assert.equal(g['PG-DEC-LOW'].status, 'incomplete')
  assert.deepEqual(g['PG-DEC-LOW'].failedShardIds, ['S2'])
  assert.equal(g['PG-DEC-LOW'].shardStatuses.S1, 'verified')
  assert.equal(g['PG-DEC-HIGH'].status, 'incomplete')
  assert.deepEqual(g['PG-DEC-HIGH'].failedShardIds, ['S4'])
  assert.equal(g['PG-DEC-HIGH'].shardStatuses.S3, 'verified')
  assert.equal(g['PG-EMBED'].status, 'complete')
  assert.equal(g['PG-HEAD'].status, 'complete')
  assert.deepEqual(r.incompleteGroups, ['PG-DEC-LOW', 'PG-DEC-HIGH'])
})

test(' recovery conclusion is PARTIAL with partial recovery allowed for confirmed shards', () => {
  const r = canonicalRun()
  assert.equal(r.recoveryConclusion.level, 'PARTIAL')
  assert.equal(r.recoveryConclusion.confirmedCount, 4)
  assert.equal(r.recoveryConclusion.partialRecoveryAllowed, true)
  assert.ok(r.recoveryConclusion.blockers.some((b) => b.includes('S2')))
  assert.ok(r.recoveryConclusion.blockers.some((b) => b.includes('PG-DEC-LOW')))
})

test(' repair plan only references same-id authoritative sources, never adjacent shards', () => {
  const r = canonicalRun()
  assert.equal(r.repairPlan.length, 2)
  const tensorAction = r.repairPlan.find((a) => a.id === 'R-S2-TENSOR')
  const optAction = r.repairPlan.find((a) => a.id === 'R-S4-OPTIMIZER')
  assert.ok(tensorAction && optAction)
  assert.equal(tensorAction.source.shardId, 'S2')
  assert.equal(tensorAction.targetShardId, 'S2')
  assert.equal(tensorAction.source.kind, 'source-checkpoint')
  assert.deepEqual(tensorAction.forbiddenAdjacentShardIds, ['S1', 'S3'])
  assert.equal(optAction.source.shardId, 'S4')
  assert.equal(optAction.source.kind, 'optimizer-replica')
  assert.deepEqual(optAction.forbiddenAdjacentShardIds, ['S3', 'S5'])
  assert.equal(r.crossValidation.planGuardPassed, true)
  assert.deepEqual(r.crossValidation.guardViolations, [])
  assert.equal(r.crossValidation.noAdjacentSubstitution, true)
  // 4 adjacent probes (S2->S1,S3 ; S4->S3,S5) all rejected by digest mismatch
  assert.equal(r.crossValidation.probes.length, 4)
  for (const probe of r.crossValidation.probes) {
    assert.equal(probe.verdict, 'REJECTED_ADJACENT_SUBSTITUTION')
    assert.equal(probe.digestMatch, false)
    assert.equal(probe.allowed, false)
  }
  // evidence triple is present
  assert.equal(r.crossValidation.corruptedTensorEvidence.shardId, 'S2')
  assert.equal(r.crossValidation.missingOptimizerEvidence.shardId, 'S4')
  assert.deepEqual(r.crossValidation.completeShardIds, ['S0', 'S1', 'S3', 'S5'])
})

test(' explicit adjacent substitution probe rejects S1 content as S2 replacement', () => {
  const bundle = buildCheckpoint(CANONICAL_FAULTS)
  const s2 = bundle.shards.find((s) => s.id === 'S2')
  const s1 = bundle.shards.find((s) => s.id === 'S1')
  const probe = probeSubstitution(s2.expectedTensorDigest, { shardId: 'S1', digest: s1.expectedTensorDigest })
  assert.equal(probe.digestMatch, false)
  assert.equal(probe.verdict, 'REJECTED_ADJACENT_SUBSTITUTION')
  // same id authoritative digest matches
  const same = probeSubstitution(s2.expectedTensorDigest, { shardId: 'S2', digest: s2.expectedTensorDigest })
  assert.equal(same.digestMatch, true)
})

test(' run record preserves topology versions, checkpoint summary, confirmed shards, failed stages', () => {
  const r = canonicalRun()
  assert.equal(r.sourceTopology.version, 'SRC-TOPO-v3')
  assert.equal(r.sourceTopology.role, 'source')
  assert.equal(r.targetTopology.version, 'DST-TOPO-r1')
  assert.equal(r.targetTopology.role, 'target')
  assert.match(r.inputCheckpointSummary.manifestTensorDigest, /^MANIFEST-[0-9a-f]{8}$/)
  assert.match(r.inputCheckpointSummary.observedTensorDigest, /^OBSERVED-[0-9a-f]{8}$/)
  assert.equal(r.inputCheckpointSummary.totalGb, 324)
  assert.equal(r.inputCheckpointSummary.faultSignature, 'S2:TENSOR_SUMMARY_CORRUPT;S4:OPTIMIZER_STATE_MISSING')
  assert.deepEqual(r.confirmedShards, ['S0', 'S1', 'S3', 'S5'])
  assert.ok(Array.isArray(r.failedStages) && r.failedStages.length >= 3)
  assert.equal(r.id, 'RUN-0001')
})

test(' append-only history: new parameter re-verification adds record, old record untouched', () => {
  const first = createRunRecord({ history: [], createdAt: now, faults: CANONICAL_FAULTS, targetConfig: DEFAULT_TARGET_CONFIG, targetRevision: 1 })
  let history = appendRun([], first)
  assert.equal(nextRunSeq(history), 2)
  // 参数修改：节点 4 -> 6（每个节点一个分片，容量全部满足）
  const newConfig = { nodeCount: 6, partitioned: true, capacityPerNode: 128 }
  const second = createRunRecord({ history, createdAt: '2026-12-08T09:46:00.000Z', faults: CANONICAL_FAULTS, targetConfig: newConfig, targetRevision: 2, runKind: 'parameter-reverify' })
  history = appendRun(history, second)
  assert.equal(history.length, 2)
  assert.equal(history[0].id, 'RUN-0001')
  assert.equal(history[0].targetTopology.version, 'DST-TOPO-r1')
  assert.equal(history[0].targetTopology.nodeCount, 4)
  assert.equal(history[0].capacityOk, true)
  assert.equal(history[1].id, 'RUN-0002')
  assert.equal(history[1].targetTopology.version, 'DST-TOPO-r2')
  assert.equal(history[1].targetTopology.nodeCount, 6)
  assert.equal(history[1].capacityOk, true)
  assert.notEqual(history[0].targetTopology.fingerprint, history[1].targetTopology.fingerprint)
  // 旧记录的故障结论仍冻结为 PARTIAL / 4 confirmed
  assert.equal(history[0].recoveryConclusion.level, 'PARTIAL')
  assert.equal(history[0].confirmedShards.length, 4)
})

test(' capacity re-verification catches overflow at low capacity and clears at larger topology', () => {
  const tight = canonicalRun({ config: { nodeCount: 4, partitioned: true, capacityPerNode: 96 }, revision: 3 })
  assert.equal(tight.capacityOk, false)
  const over = tight.capacityChecks.find((n) => n.status === 'over')
  assert.ok(over, 'worker-02 (S1+S5=114) must overflow 96GB')
  assert.equal(over.nodeId, 'worker-02')
  assert.equal(over.overageGb, 18)
  const stage = tight.stageResults.find((s) => s.code === 'topology-capacity')
  assert.equal(stage.status, 'failed')
  const roomy = canonicalRun({ config: { nodeCount: 6, partitioned: true, capacityPerNode: 96 }, revision: 4 })
  assert.equal(roomy.capacityOk, true)
  assert.ok(roomy.capacityChecks.every((n) => n.usedGb <= 96))
})

test(' replicated layout capacity is evaluated against every-node-full placement', () => {
  const r = canonicalRun({ config: { nodeCount: 3, partitioned: false, capacityPerNode: 384 }, revision: 5 })
  assert.equal(r.capacityOk, true)
  assert.equal(r.capacityChecks.length, 3)
  assert.ok(r.capacityChecks.every((n) => n.shardIds.length === 6 && n.usedGb === 324))
  const tooSmall = canonicalRun({ config: { nodeCount: 3, partitioned: false, capacityPerNode: 128 }, revision: 6 })
  assert.equal(tooSmall.capacityOk, false)
})

test(' fully healthy checkpoint yields RECOVERABLE with empty repair plan and all confirmed', () => {
  const bundle = buildCheckpoint(NO_FAULTS)
  const r = runVerification({ seq: 1, createdAt: now, bundle, targetConfig: DEFAULT_TARGET_CONFIG, targetRevision: 7 })
  assert.equal(r.recoveryConclusion.level, 'RECOVERABLE')
  assert.equal(r.confirmedShards.length, 6)
  assert.deepEqual(r.blockedShards, [])
  assert.deepEqual(r.incompleteGroups, [])
  assert.equal(r.repairPlan.length, 0)
  assert.equal(r.crossValidation.completeShardIds.length, 6)
  assert.equal(r.crossValidation.noAdjacentSubstitution, true)
  const failedCodes = r.failedStages.map((s) => s.code)
  assert.ok(!failedCodes.includes('shard-tensor-summary'))
  assert.ok(!failedCodes.includes('optimizer-state'))
  assert.equal(r.stageResults.find((s) => s.code === 'recovery-decision').status, 'passed')
  assert.equal(r.stageResults.find((s) => s.code === 'topology-capacity').status, 'passed')
})

test(' repaired scenario (faults cleared) re-verifies to RECOVERABLE as a new record', () => {
  let history = appendRun([], createRunRecord({ history: [], createdAt: now, faults: CANONICAL_FAULTS, targetConfig: DEFAULT_TARGET_CONFIG, targetRevision: 1 }))
  const repaired = createRunRecord({ history, createdAt: '2026-12-08T09:52:00.000Z', faults: NO_FAULTS, targetConfig: DEFAULT_TARGET_CONFIG, targetRevision: 1, runKind: 'repair' })
  history = appendRun(history, repaired)
  assert.equal(history.length, 2)
  assert.equal(history[0].recoveryConclusion.level, 'PARTIAL') // 历史不被覆盖
  assert.equal(history[1].recoveryConclusion.level, 'RECOVERABLE')
  assert.equal(history[1].runKind, 'repair')
})

test(' single-fault scenarios isolate evidence correctly', () => {
  const tensorOnly = runVerification({ seq: 1, createdAt: now, bundle: buildCheckpoint({ tensorCorruptShardId: 'S2', optimizerMissingShardId: null }), targetConfig: DEFAULT_TARGET_CONFIG, targetRevision: 1 })
  assert.equal(tensorOnly.shardResults[2].status, 'tensor-corrupt')
  assert.equal(tensorOnly.shardResults[4].status, 'verified') // S4 optimizer present
  assert.equal(tensorOnly.repairPlan.filter((a) => a.targetShardId === 'S4').length, 0)
  const optOnly = runVerification({ seq: 1, createdAt: now, bundle: buildCheckpoint({ tensorCorruptShardId: null, optimizerMissingShardId: 'S4' }), targetConfig: DEFAULT_TARGET_CONFIG, targetRevision: 1 })
  assert.equal(optOnly.shardResults[2].status, 'verified')
  assert.equal(optOnly.shardResults[4].status, 'optimizer-missing')
})

test(' source topology snapshot is fixed and fingerprint stable', () => {
  assert.equal(SOURCE_TOPOLOGY.version, 'SRC-TOPO-v3')
  assert.equal(topologyFingerprint(DEFAULT_TARGET_CONFIG), topologyFingerprint({ ...DEFAULT_TARGET_CONFIG }))
})

console.log(`\n${passed} tests passed`)
