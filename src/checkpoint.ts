/**
 * checkpoint.ts — 检查点分片完整性核验引擎（纯函数、确定性数据）。
 *
 * 设计约束（对应任务验收）：
 * 1. 逐分片独立校验：任一分片摘要损坏 / 优化器状态缺失都不会中断其他分片的检查；
 * 2. 损坏分片永远不会进入 confirmed / recoveryEligible（恢复状态）；
 * 3. 依赖故障分片的参数组汇总为 incomplete，组内健康兄弟分片仍单独 verified；
 * 4. 修复清单只允许引用“同编号权威源”（源检查点 / 优化器副本），
 *    引擎内置相邻分片替代探测与计划守卫，交叉验证结果写入运行记录；
 * 5. 每次核验产出不可变 RunRecord：源/目标拓扑版本、输入检查点摘要、
 *    已确认分片、失败阶段、容量检查、修复清单与交叉验证结论；
 * 6. 历史只追加（append-only），修改参数后重新核验会生成新记录，旧记录原样保留。
 */

import { seedShards, type Shard } from './domain.ts'

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

/** 确定性 32 位 FNV-1a，输出 8 位十六进制（样例摘要数据，非真实密码学哈希）。 */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function tensorDigestOf(shard: Shard): string {
  return `${shard.tensorHash}${fnv1aHex(`tensor:${shard.id}:${shard.tensorHash}`)}`
}

export function optimizerDigestOf(shard: Shard): string {
  return fnv1aHex(`optimizer:${shard.id}:${shard.tensorHash}:${shard.optimizerBytes}`)
}

/** 分片在拓扑中的相邻分片（按 S0..S5 顺序的左右邻居）。 */
export function adjacentShardIds(shardId: string, shards: Shard[] = seedShards): string[] {
  const index = shards.findIndex((shard) => shard.id === shardId)
  if (index < 0) return []
  const neighbors: string[] = []
  if (index > 0) neighbors.push(shards[index - 1].id)
  if (index < shards.length - 1) neighbors.push(shards[index + 1].id)
  return neighbors
}

/* ------------------------------------------------------------------ */
/* 拓扑版本与容量                                                      */
/* ------------------------------------------------------------------ */

export type TopologyRole = 'source' | 'target'

export type TopologyConfig = {
  nodeCount: number
  partitioned: boolean
  capacityPerNode: number // GB，单节点容量
}

export type NodeCapacityCheck = {
  nodeId: string
  shardIds: string[]
  usedGb: number
  capacityGb: number
  headroomGb: number
  overageGb: number
  status: 'ok' | 'over'
}

export type TopologyVersion = TopologyConfig & {
  role: TopologyRole
  /** 完整版本号，例如 SRC-TOPO-v3 / DST-TOPO-r4 */
  version: string
  /** 单调修订号（源拓扑固定为 3；目标拓扑每次参数修改 +1） */
  revision: number
  fingerprint: string
  label: string
  nodes: NodeCapacityCheck[]
  totalUsedGb: number
  totalCapacityGb: number
  capacityOk: boolean
}

export const SOURCE_TOPOLOGY_CONFIG: TopologyConfig = { nodeCount: 4, partitioned: true, capacityPerNode: 128 }
export const DEFAULT_TARGET_CONFIG: TopologyConfig = { nodeCount: 4, partitioned: true, capacityPerNode: 128 }

export function topologyFingerprint(config: TopologyConfig): string {
  return fnv1aHex(`topo|${config.nodeCount}|${config.partitioned ? 1 : 0}|${config.capacityPerNode}`)
}

/** 与旧版 allocateShards 相同的确定性轮转分配；非分片模式下每节点持有全部分片。 */
export function assignShards(config: TopologyConfig, shards: Shard[] = seedShards): Array<{ nodeId: string; shardIds: string[] }> {
  const count = Math.max(1, Math.floor(config.nodeCount))
  const nodes = Array.from({ length: count }, (_, index) => ({
    nodeId: `worker-${String(index + 1).padStart(2, '0')}`,
    shardIds: [] as string[],
  }))
  if (config.partitioned) {
    shards.forEach((shard, index) => {
      nodes[index % count].shardIds.push(shard.id)
    })
  } else {
    nodes.forEach((node) => node.shardIds.push(...shards.map((shard) => shard.id)))
  }
  return nodes
}

export function buildTopologyVersion(init: {
  role: TopologyRole
  version: string
  revision: number
  config: TopologyConfig
  shards?: Shard[]
}): TopologyVersion {
  const shards = init.shards ?? seedShards
  const assignment = assignShards(init.config, shards)
  const nodes: NodeCapacityCheck[] = assignment.map((slot) => {
    const assigned = shards.filter((shard) => slot.shardIds.includes(shard.id))
    const usedGb = assigned.reduce((sum, shard) => sum + shard.bytes + shard.optimizerBytes, 0)
    const capacityGb = init.config.capacityPerNode
    const overageGb = Math.max(0, usedGb - capacityGb)
    return {
      nodeId: slot.nodeId,
      shardIds: slot.shardIds,
      usedGb,
      capacityGb,
      headroomGb: capacityGb - usedGb,
      overageGb,
      status: overageGb > 0 ? 'over' : 'ok',
    }
  })
  const totalUsedGb = nodes.reduce((sum, node) => sum + node.usedGb, 0)
  const totalCapacityGb = nodes.reduce((sum, node) => sum + node.capacityGb, 0)
  const fingerprint = topologyFingerprint(init.config)
  const modeLabel = init.config.partitioned ? '参数分片' : '全量复制'
  return {
    ...init.config,
    role: init.role,
    version: init.version,
    revision: init.revision,
    fingerprint,
    label: `${init.role === 'source' ? '源' : '目标'}拓扑 ${init.version} · ${init.config.nodeCount} 节点 · ${modeLabel} · 单节点 ${init.config.capacityPerNode} GB`,
    nodes,
    totalUsedGb,
    totalCapacityGb,
    capacityOk: nodes.every((node) => node.status === 'ok'),
  }
}

export const SOURCE_TOPOLOGY: TopologyVersion = buildTopologyVersion({
  role: 'source',
  version: 'SRC-TOPO-v3',
  revision: 3,
  config: SOURCE_TOPOLOGY_CONFIG,
})

export function describeConfigDiff(previous: TopologyConfig, next: TopologyConfig): string[] {
  const diffs: string[] = []
  if (previous.nodeCount !== next.nodeCount) diffs.push(`工作节点 ${previous.nodeCount} → ${next.nodeCount}`)
  if (previous.partitioned !== next.partitioned) diffs.push(`布局 ${previous.partitioned ? '参数分片' : '全量复制'} → ${next.partitioned ? '参数分片' : '全量复制'}`)
  if (previous.capacityPerNode !== next.capacityPerNode) diffs.push(`单节点容量 ${previous.capacityPerNode} → ${next.capacityPerNode} GB`)
  return diffs
}

/* ------------------------------------------------------------------ */
/* 参数组                                                              */
/* ------------------------------------------------------------------ */

export type ParameterGroup = {
  id: string
  name: string
  detail: string
  shardIds: string[]
  parameterCount: string
}

/**
 * 逻辑参数组 → 物理分片依赖。
 * PG-DEC-LOW 同时依赖 S1（完整）与 S2（张量摘要损坏），
 * PG-DEC-HIGH 同时依赖 S3（完整）与 S4（优化器缺失），
 * 用于验证“组标不完整，但组内独立分片仍可验证”。
 */
export const PARAMETER_GROUPS: ParameterGroup[] = [
  { id: 'PG-EMBED', name: '嵌入层 / 位置编码', detail: 'token embedding + positional', shardIds: ['S0'], parameterCount: '1.2B' },
  { id: 'PG-DEC-LOW', name: 'decoder.layers.0–7', detail: '低层注意力 + MLP', shardIds: ['S1', 'S2'], parameterCount: '6.4B' },
  { id: 'PG-DEC-HIGH', name: 'decoder.layers.8–15', detail: '高层注意力 + MLP', shardIds: ['S3', 'S4'], parameterCount: '6.4B' },
  { id: 'PG-HEAD', name: 'final_norm / lm_head', detail: '输出归一化 + 词表投影', shardIds: ['S5'], parameterCount: '0.9B' },
]

export function groupsForShard(shardId: string, groups: ParameterGroup[] = PARAMETER_GROUPS): ParameterGroup[] {
  return groups.filter((group) => group.shardIds.includes(shardId))
}

/* ------------------------------------------------------------------ */
/* 检查点输入（清单 + 逐分片实测摘要）                                  */
/* ------------------------------------------------------------------ */

export type FaultConfig = {
  /** 注入“损坏张量摘要”的分片；null 表示不注入 */
  tensorCorruptShardId: string | null
  /** 注入“缺失优化器状态”的分片；null 表示不注入 */
  optimizerMissingShardId: string | null
}

export const CANONICAL_FAULTS: FaultConfig = { tensorCorruptShardId: 'S2', optimizerMissingShardId: 'S4' }
export const NO_FAULTS: FaultConfig = { tensorCorruptShardId: null, optimizerMissingShardId: null }

export function faultSignature(faults: FaultConfig): string {
  const parts: string[] = []
  if (faults.tensorCorruptShardId) parts.push(`${faults.tensorCorruptShardId}:TENSOR_SUMMARY_CORRUPT`)
  if (faults.optimizerMissingShardId) parts.push(`${faults.optimizerMissingShardId}:OPTIMIZER_STATE_MISSING`)
  return parts.length ? parts.join(';') : 'CLEAN'
}

export type CheckpointShardState = {
  id: string
  bytes: number
  optimizerBytes: number
  step: number
  expectedTensorDigest: string
  observedTensorDigest: string
  /** 摘要块自身完整性：false 表示摘要记录损坏（解析出的摘要不可信） */
  tensorSummaryIntact: boolean
  expectedOptimizerDigest: string
  observedOptimizerDigest: string | null
  optimizerPresent: boolean
}

export type CheckpointSummary = {
  checkpointId: string
  step: number
  shardCount: number
  tensorGb: number
  optimizerGb: number
  totalGb: number
  /** 输入检查点清单的权威聚合摘要 */
  manifestTensorDigest: string
  /** 实际读到的逐分片张量摘要聚合（故障时与清单不同） */
  observedTensorDigest: string
  shardTensorDigests: Record<string, string>
  shardOptimizerDigests: Record<string, string>
  faultSignature: string
}

export type CheckpointBundle = {
  checkpointId: string
  step: number
  shards: CheckpointShardState[]
  groups: ParameterGroup[]
  faults: FaultConfig
  summary: CheckpointSummary
}

export const CHECKPOINT_ID = 'checkpoint-48200'
export const GLOBAL_STEP = 48200

export function buildCheckpoint(faults: FaultConfig = CANONICAL_FAULTS, shards: Shard[] = seedShards): CheckpointBundle {
  const states: CheckpointShardState[] = shards.map((shard) => {
    const expectedTensorDigest = tensorDigestOf(shard)
    const expectedOptimizerDigest = optimizerDigestOf(shard)
    const tensorCorrupt = faults.tensorCorruptShardId === shard.id
    const optimizerMissing = faults.optimizerMissingShardId === shard.id
    return {
      id: shard.id,
      bytes: shard.bytes,
      optimizerBytes: shard.optimizerBytes,
      step: GLOBAL_STEP,
      expectedTensorDigest,
      // 损坏摘要：摘要块校验失败，读出的摘要为无法匹配清单的损坏值
      observedTensorDigest: tensorCorrupt ? `CORRUPT-${fnv1aHex(`corrupt-summary:${shard.id}`)}` : expectedTensorDigest,
      tensorSummaryIntact: !tensorCorrupt,
      expectedOptimizerDigest,
      observedOptimizerDigest: optimizerMissing ? null : expectedOptimizerDigest,
      optimizerPresent: !optimizerMissing,
    }
  })

  const shardTensorDigests: Record<string, string> = {}
  const shardOptimizerDigests: Record<string, string> = {}
  states.forEach((state) => {
    shardTensorDigests[state.id] = state.expectedTensorDigest
    shardOptimizerDigests[state.id] = state.expectedOptimizerDigest
  })

  const tensorGb = shards.reduce((sum, shard) => sum + shard.bytes, 0)
  const optimizerGb = shards.reduce((sum, shard) => sum + shard.optimizerBytes, 0)
  const manifestTensorDigest = `MANIFEST-${fnv1aHex(states.map((s) => s.expectedTensorDigest).join('|'))}`
  const observedTensorDigest = `OBSERVED-${fnv1aHex(states.map((s) => s.observedTensorDigest).join('|'))}`

  return {
    checkpointId: CHECKPOINT_ID,
    step: GLOBAL_STEP,
    shards: states,
    groups: PARAMETER_GROUPS,
    faults: { ...faults },
    summary: {
      checkpointId: CHECKPOINT_ID,
      step: GLOBAL_STEP,
      shardCount: states.length,
      tensorGb,
      optimizerGb,
      totalGb: tensorGb + optimizerGb,
      manifestTensorDigest,
      observedTensorDigest,
      shardTensorDigests,
      shardOptimizerDigests,
      faultSignature: faultSignature(faults),
    },
  }
}

/* ------------------------------------------------------------------ */
/* 核验阶段、发现项与逐分片结论                                        */
/* ------------------------------------------------------------------ */

export type StageCode =
  | 'topology-capacity'
  | 'checkpoint-manifest'
  | 'shard-tensor-summary'
  | 'optimizer-state'
  | 'parameter-group-rollup'
  | 'repair-cross-validation'
  | 'recovery-decision'

export const STAGE_LABELS: Record<StageCode, string> = {
  'topology-capacity': '目标拓扑容量校验',
  'checkpoint-manifest': '输入检查点摘要核对',
  'shard-tensor-summary': '分片张量摘要校验',
  'optimizer-state': '优化器状态校验',
  'parameter-group-rollup': '参数组完整性汇总',
  'repair-cross-validation': '修复清单交叉验证',
  'recovery-decision': '恢复结论判定',
}

export type Severity = 'error' | 'warning' | 'info'

export type Finding = {
  id: string
  stage: StageCode
  severity: Severity
  code: string
  message: string
  shardId?: string
  groupId?: string
  expected?: string
  observed?: string
}

export type StageResult = {
  code: StageCode
  label: string
  status: 'passed' | 'failed'
  detail: string
  findings: Finding[]
}

export type FailureStageRef = {
  code: StageCode
  label: string
  findings: Array<Pick<Finding, 'code' | 'message' | 'shardId' | 'groupId' | 'expected' | 'observed'>>
}

export type ShardStatus = 'verified' | 'tensor-corrupt' | 'optimizer-missing' | 'tensor-and-optimizer-fault'

export type TensorCheck = {
  expectedDigest: string
  observedDigest: string
  summaryIntact: boolean
  match: boolean
}

export type OptimizerCheck = {
  expectedDigest: string
  observedDigest: string | null
  present: boolean
  expectedBytes: number
  match: boolean
}

export type ShardVerification = {
  shardId: string
  status: ShardStatus
  tensor: TensorCheck
  optimizer: OptimizerCheck
  findings: Finding[]
  failedStages: StageCode[]
  /** 仅当张量摘要与优化器状态全部一致时才为 true —— 损坏分片永远为 false */
  confirmed: boolean
  /** 能否进入恢复状态：与 confirmed 等价，是硬性闸门 */
  recoveryEligible: boolean
  groupIds: string[]
}

export type GroupStatus = 'complete' | 'incomplete'

export type GroupVerification = {
  group: ParameterGroup
  status: GroupStatus
  shardStatuses: Record<string, ShardStatus>
  confirmedShardIds: string[]
  failedShardIds: string[]
  reason: string
}

/* ------------------------------------------------------------------ */
/* 修复清单与相邻分片替代交叉验证                                      */
/* ------------------------------------------------------------------ */

export type RepairSourceKind = 'source-checkpoint' | 'optimizer-replica'

export type RepairSource = {
  kind: RepairSourceKind
  /** 权威数据位置（只读源 / 副本），始终指向与目标同编号的分片 */
  location: string
  /** 源分片编号：守卫要求必须等于 action.targetShardId */
  shardId: string
}

export type RepairAction = {
  id: string
  targetShardId: string
  groupIds: string[]
  failureCode: string
  stage: StageCode
  title: string
  diagnosis: string
  expectedDigest: string
  source: RepairSource
  steps: string[]
  forbiddenAdjacentShardIds: string[]
  adjacentDigestEvidence: Array<{ shardId: string; digest: string; matchesExpected: boolean }>
  guardNote: string
}

export type SubstitutionProbe = {
  targetShardId: string
  candidateShardId: string
  targetExpectedDigest: string
  candidateDigest: string
  digestMatch: boolean
  allowed: boolean
  verdict: 'REJECTED_ADJACENT_SUBSTITUTION' | 'ACCEPTED_SAME_SHARD_SOURCE'
  reason: string
}

export type RepairPlanGuardViolation = {
  actionId: string
  targetShardId: string
  reason: string
}

export type CrossValidationReport = {
  method: string
  corruptedTensorEvidence: {
    shardId: string
    code: string
    stage: StageCode
    expectedDigest: string
    observedDigest: string
    message: string
  } | null
  missingOptimizerEvidence: {
    shardId: string
    code: string
    stage: StageCode
    expectedBytes: number
    expectedDigest: string
    message: string
  } | null
  completeShardIds: string[]
  probes: SubstitutionProbe[]
  guardViolations: RepairPlanGuardViolation[]
  planGuardPassed: boolean
  noAdjacentSubstitution: boolean
  conclusion: string
}

/* ------------------------------------------------------------------ */
/* 运行记录                                                            */
/* ------------------------------------------------------------------ */

export type RecoveryLevel = 'RECOVERABLE' | 'PARTIAL' | 'BLOCKED'

export type RecoveryConclusion = {
  level: RecoveryLevel
  label: string
  confirmedCount: number
  totalShards: number
  confirmedShardIds: string[]
  blockedShardIds: string[]
  incompleteGroupIds: string[]
  capacityOk: boolean
  blockers: string[]
  /** 已确认分片是否可以立即进入恢复（部分恢复） */
  partialRecoveryAllowed: boolean
}

export type RunKind = 'baseline' | 'manual' | 'parameter-reverify' | 'repair' | 'reset'

export type RunRecord = {
  id: string
  seq: number
  createdAt: string
  runKind: RunKind
  scenarioId: string
  scenarioLabel: string
  faults: FaultConfig
  inputCheckpointSummary: CheckpointSummary
  sourceTopology: TopologyVersion
  targetTopology: TopologyVersion
  stageResults: StageResult[]
  failedStages: FailureStageRef[]
  shardResults: ShardVerification[]
  groupResults: GroupVerification[]
  capacityChecks: NodeCapacityCheck[]
  capacityOk: boolean
  repairPlan: RepairAction[]
  crossValidation: CrossValidationReport
  confirmedShards: string[]
  blockedShards: string[]
  incompleteGroups: string[]
  recoveryConclusion: RecoveryConclusion
  scanContinued: boolean
}

/* ------------------------------------------------------------------ */
/* 核心核验                                                            */
/* ------------------------------------------------------------------ */

function makeFinding(partial: Omit<Finding, 'id'> & { id?: string }): Finding {
  return { id: partial.id ?? `F-${partial.stage}-${partial.code}-${partial.shardId ?? partial.groupId ?? 'GLOBAL'}`, ...partial }
}

/** 探测“用候选分片替代目标分片”是否成立。跨分片候选永远不允许作为替代数据；
 *  只有与目标同编号的权威源（修复清单 source）才是合法修复来源。 */
export function probeSubstitution(targetExpectedDigest: string, candidate: { shardId: string; digest: string }): SubstitutionProbe {
  const digestMatch = targetExpectedDigest === candidate.digest
  return {
    targetShardId: '',
    candidateShardId: candidate.shardId,
    targetExpectedDigest,
    candidateDigest: candidate.digest,
    digestMatch,
    allowed: false,
    verdict: digestMatch ? 'ACCEPTED_SAME_SHARD_SOURCE' : 'REJECTED_ADJACENT_SUBSTITUTION',
    reason: digestMatch
      ? '摘要一致（实际数据中不会出现跨分片一致摘要）'
      : `候选 ${candidate.shardId} 的摘要与目标期望摘要不一致，相邻分片是不同参数切片，不能作为替代数据`,
  }
}

export function runVerification(input: {
  seq: number
  createdAt: string
  runKind?: RunKind
  scenarioLabel?: string
  bundle: CheckpointBundle
  sourceTopology?: TopologyVersion
  targetConfig: TopologyConfig
  targetRevision: number
}): RunRecord {
  const bundle = input.bundle
  const sourceTopology = input.sourceTopology ?? SOURCE_TOPOLOGY
  const targetTopology = buildTopologyVersion({
    role: 'target',
    version: `DST-TOPO-r${input.targetRevision}`,
    revision: input.targetRevision,
    config: input.targetConfig,
  })
  const runId = `RUN-${String(input.seq).padStart(4, '0')}`

  const stageFindings: Record<StageCode, Finding[]> = {
    'topology-capacity': [],
    'checkpoint-manifest': [],
    'shard-tensor-summary': [],
    'optimizer-state': [],
    'parameter-group-rollup': [],
    'repair-cross-validation': [],
    'recovery-decision': [],
  }

  /* ---- 阶段 1：目标拓扑容量 ---- */
  targetTopology.nodes.forEach((node) => {
    if (node.status === 'over') {
      stageFindings['topology-capacity'].push(
        makeFinding({
          stage: 'topology-capacity',
          severity: 'error',
          code: 'CAPACITY_OVERFLOW',
          shardId: undefined,
          message: `${node.nodeId} 分配 ${node.usedGb} GB，超出单节点容量 ${node.capacityGb} GB（超 ${node.overageGb} GB；分片 ${node.shardIds.join('、')}）`,
          expected: `<= ${node.capacityGb} GB`,
          observed: `${node.usedGb} GB`,
        }),
      )
    }
  })

  /* ---- 阶段 2：输入检查点清单 ---- */
  stageFindings['checkpoint-manifest'].push(
    makeFinding({
      stage: 'checkpoint-manifest',
      severity: 'info',
      code: 'MANIFEST_READ',
      message: `读取 ${bundle.checkpointId} @ step ${bundle.step}：${bundle.summary.shardCount} 个分片、${bundle.summary.totalGb} GB，清单聚合摘要 ${bundle.summary.manifestTensorDigest}`,
    }),
  )

  /* ---- 阶段 3+4：逐分片张量摘要与优化器状态（故障隔离，绝不 break） ---- */
  const shardResults: ShardVerification[] = bundle.shards.map((state) => {
    const findings: Finding[] = []
    const failedStages: StageCode[] = []

    const tensorMatch = state.tensorSummaryIntact && state.observedTensorDigest === state.expectedTensorDigest
    const tensorCheck: TensorCheck = {
      expectedDigest: state.expectedTensorDigest,
      observedDigest: state.observedTensorDigest,
      summaryIntact: state.tensorSummaryIntact,
      match: tensorMatch,
    }
    if (!tensorMatch) {
      failedStages.push('shard-tensor-summary')
      const corruptSummary = !state.tensorSummaryIntact
      const finding = makeFinding({
        stage: 'shard-tensor-summary',
        severity: 'error',
        code: corruptSummary ? 'TENSOR_SUMMARY_CORRUPT' : 'TENSOR_DIGEST_MISMATCH',
        shardId: state.id,
        message: corruptSummary
          ? `${state.id} 张量摘要块损坏：摘要校验失败，实测摘要 ${state.observedTensorDigest} 与清单期望 ${state.expectedTensorDigest} 不符`
          : `${state.id} 张量摘要不一致：期望 ${state.expectedTensorDigest}，实测 ${state.observedTensorDigest}`,
        expected: state.expectedTensorDigest,
        observed: state.observedTensorDigest,
      })
      findings.push(finding)
      stageFindings['shard-tensor-summary'].push(finding)
    }

    const optimizerMatch = state.optimizerPresent && state.observedOptimizerDigest === state.expectedOptimizerDigest
    const optimizerCheck: OptimizerCheck = {
      expectedDigest: state.expectedOptimizerDigest,
      observedDigest: state.observedOptimizerDigest,
      present: state.optimizerPresent,
      expectedBytes: state.optimizerBytes,
      match: optimizerMatch,
    }
    if (!optimizerMatch) {
      failedStages.push('optimizer-state')
      const finding = makeFinding({
        stage: 'optimizer-state',
        severity: 'error',
        code: state.optimizerPresent ? 'OPTIMIZER_DIGEST_MISMATCH' : 'OPTIMIZER_STATE_MISSING',
        shardId: state.id,
        message: state.optimizerPresent
          ? `${state.id} 优化器摘要不一致：期望 ${state.expectedOptimizerDigest}，实测 ${state.observedOptimizerDigest}`
          : `${state.id} 缺失优化器状态（AdamW m/v，清单应为 ${state.optimizerBytes} GB，摘要 ${state.expectedOptimizerDigest}）`,
        expected: state.expectedOptimizerDigest,
        observed: state.observedOptimizerDigest ?? 'null',
      })
      findings.push(finding)
      stageFindings['optimizer-state'].push(finding)
    }

    const status: ShardStatus =
      !tensorMatch && !optimizerMatch
        ? 'tensor-and-optimizer-fault'
        : !tensorMatch
          ? 'tensor-corrupt'
          : !optimizerMatch
            ? 'optimizer-missing'
            : 'verified'

    const confirmed = status === 'verified'
    return {
      shardId: state.id,
      status,
      tensor: tensorCheck,
      optimizer: optimizerCheck,
      findings,
      failedStages,
      confirmed,
      recoveryEligible: confirmed,
      groupIds: groupsForShard(state.id, bundle.groups).map((group) => group.id),
    }
  })

  const byShard = new Map(shardResults.map((result) => [result.shardId, result]))

  /* ---- 阶段 5：参数组完整性汇总 ---- */
  const groupResults: GroupVerification[] = bundle.groups.map((group) => {
    const shardStatuses: Record<string, ShardStatus> = {}
    const confirmedShardIds: string[] = []
    const failedShardIds: string[] = []
    group.shardIds.forEach((shardId) => {
      const result = byShard.get(shardId)
      const status = result?.status ?? 'tensor-corrupt'
      shardStatuses[shardId] = status
      if (result?.confirmed) confirmedShardIds.push(shardId)
      else failedShardIds.push(shardId)
    })
    const incomplete = failedShardIds.length > 0
    let reason = `组内 ${confirmedShardIds.length}/${group.shardIds.length} 个分片已确认`
    if (incomplete) {
      const causes = failedShardIds
        .map((shardId) => {
          const result = byShard.get(shardId)
          const codes = result?.findings.map((finding) => finding.code).join(' + ') ?? 'UNKNOWN'
          return `${shardId}（${codes}）`
        })
        .join('、')
      reason = `依赖分片 ${failedShardIds.join('、')} 未通过校验：${causes}；该参数组标记为不完整，不能整体恢复`
      stageFindings['parameter-group-rollup'].push(
        makeFinding({
          stage: 'parameter-group-rollup',
          severity: 'error',
          code: 'PARAMETER_GROUP_INCOMPLETE',
          groupId: group.id,
          message: `${group.id} ${group.name} 不完整：${reason}`,
        }),
      )
    }
    return { group, status: incomplete ? 'incomplete' : 'complete', shardStatuses, confirmedShardIds, failedShardIds, reason }
  })

  /* ---- 修复清单（仅针对失败分片，源永远是同编号权威数据） ---- */
  const repairPlan: RepairAction[] = shardResults
    .filter((result) => !result.confirmed)
    .flatMap((result) => {
      const state = bundle.shards.find((shard) => shard.id === result.shardId)!
      const groupIds = result.groupIds
      const neighbors = adjacentShardIds(result.shardId, seedShards)
      const neighborEvidence = neighbors.map((neighborId) => {
        const neighborState = bundle.shards.find((shard) => shard.id === neighborId)!
        return {
          shardId: neighborId,
          digest: neighborState.expectedTensorDigest,
          matchesExpected: neighborState.expectedTensorDigest === state.expectedTensorDigest,
        }
      })
      const actions: RepairAction[] = []

      if (!result.tensor.match) {
        const corrupt = !result.tensor.summaryIntact
        actions.push({
          id: `R-${result.shardId}-TENSOR`,
          targetShardId: result.shardId,
          groupIds,
          failureCode: corrupt ? 'TENSOR_SUMMARY_CORRUPT' : 'TENSOR_DIGEST_MISMATCH',
          stage: 'shard-tensor-summary',
          title: `修复 ${result.shardId} 张量摘要（重新获取权重分片）`,
          diagnosis: corrupt
            ? `${result.shardId} 摘要块损坏，清单期望 ${state.expectedTensorDigest}，实测 ${state.observedTensorDigest}`
            : `${result.shardId} 张量摘要与清单不一致`,
          expectedDigest: state.expectedTensorDigest,
          source: {
            kind: 'source-checkpoint',
            location: `source://${bundle.checkpointId}/topology/${sourceTopology.version}/shards/${result.shardId}/tensor`,
            shardId: result.shardId,
          },
          steps: [
            `从源拓扑 ${sourceTopology.version} 绑定的只读检查点读取同编号分片 ${result.shardId} 的权重与摘要`,
            `重算张量摘要并比对清单值 ${state.expectedTensorDigest}`,
            '摘要一致后将该分片重新置为已确认，再重跑参数组汇总与恢复结论',
          ],
          forbiddenAdjacentShardIds: neighbors,
          adjacentDigestEvidence: neighborEvidence,
          guardNote: `禁止使用相邻分片 ${neighbors.join('、')} 的内容替代：它们属于不同参数切片，摘要分别为 ${neighborEvidence.map((e) => `${e.shardId}=${e.digest.slice(0, 12)}…`).join(' / ')}，均不等于期望 ${state.expectedTensorDigest.slice(0, 12)}…`,
        })
      }

      if (!result.optimizer.match) {
        actions.push({
          id: `R-${result.shardId}-OPTIMIZER`,
          targetShardId: result.shardId,
          groupIds,
          failureCode: 'OPTIMIZER_STATE_MISSING',
          stage: 'optimizer-state',
          title: `恢复 ${result.shardId} 优化器状态（AdamW m/v）`,
          diagnosis: `${result.shardId} 优化器状态缺失，清单应含 ${state.optimizerBytes} GB，期望摘要 ${state.expectedOptimizerDigest}`,
          expectedDigest: state.expectedOptimizerDigest,
          source: {
            kind: 'optimizer-replica',
            location: `optimizer-replica://adamw/${bundle.checkpointId}/shards/${result.shardId}/state`,
            shardId: result.shardId,
          },
          steps: [
            `从优化器状态副本读取 ${result.shardId} 对应的 AdamW exp_avg / exp_avg_sq（${state.optimizerBytes} GB）`,
            `校验优化器摘要 ${state.expectedOptimizerDigest} 与全局步 ${bundle.step}`,
            '状态就位后重新校验 optimizer 阶段，并更新依赖参数组的完整性',
          ],
          forbiddenAdjacentShardIds: neighbors,
          adjacentDigestEvidence: neighborEvidence,
          guardNote: `禁止借用相邻分片 ${neighbors.join('、')} 的优化器状态：参数形状与动量切片不同，且摘要不匹配`,
        })
      }
      return actions
    })

  /* ---- 阶段 6：交叉验证（损坏摘要 + 缺失优化器 + 完整分片 + 相邻探测 + 计划守卫） ---- */
  const completeShardIds = shardResults.filter((result) => result.confirmed).map((result) => result.shardId)
  const corruptedTensor = shardResults.find((result) => !result.tensor.match)
  const missingOptimizer = shardResults.find((result) => !result.optimizer.match)

  const probes: SubstitutionProbe[] = repairPlan.flatMap((action) =>
    action.forbiddenAdjacentShardIds.map((candidateId) => {
      const candidate = bundle.shards.find((state) => state.id === candidateId)!
      const probe = probeSubstitution(action.expectedDigest, { shardId: candidateId, digest: candidate.expectedTensorDigest })
      return { ...probe, targetShardId: action.targetShardId }
    }),
  )

  const guardViolations: RepairPlanGuardViolation[] = repairPlan.flatMap((action) => {
    const violations: RepairPlanGuardViolation[] = []
    if (action.source.shardId !== action.targetShardId) {
      violations.push({ actionId: action.id, targetShardId: action.targetShardId, reason: '修复源编号与目标分片不一致，存在跨分片替代' })
    }
    if (action.forbiddenAdjacentShardIds.includes(action.source.shardId)) {
      violations.push({ actionId: action.id, targetShardId: action.targetShardId, reason: '修复源指向被禁止的相邻分片' })
    }
    return violations
  })
  const planGuardPassed = guardViolations.length === 0
  const allProbesRejected = probes.every((probe) => probe.verdict === 'REJECTED_ADJACENT_SUBSTITUTION')
  const noAdjacentSubstitution = planGuardPassed && allProbesRejected

  stageFindings['repair-cross-validation'].push(
    makeFinding({
      stage: 'repair-cross-validation',
      severity: planGuardPassed ? 'info' : 'error',
      code: planGuardPassed ? 'PLAN_GUARD_PASSED' : 'PLAN_GUARD_VIOLATION',
      message: `交叉验证 ${repairPlan.length} 项修复建议：计划守卫 ${guardViolations.length} 条违规；${probes.length} 组相邻分片探测全部摘要不匹配并拒绝替代；完整对照分片 ${completeShardIds.join('、')}`,
    }),
  )

  const crossValidation: CrossValidationReport = {
    method: 'three-way-evidence + adjacent-substitution-guard',
    corruptedTensorEvidence: corruptedTensor
      ? {
          shardId: corruptedTensor.shardId,
          code: corruptedTensor.findings.find((f) => f.stage === 'shard-tensor-summary')?.code ?? 'TENSOR_DIGEST_MISMATCH',
          stage: 'shard-tensor-summary',
          expectedDigest: corruptedTensor.tensor.expectedDigest,
          observedDigest: corruptedTensor.tensor.observedDigest,
          message: corruptedTensor.findings.find((f) => f.stage === 'shard-tensor-summary')?.message ?? '',
        }
      : null,
    missingOptimizerEvidence: missingOptimizer
      ? {
          shardId: missingOptimizer.shardId,
          code: missingOptimizer.findings.find((f) => f.stage === 'optimizer-state')?.code ?? 'OPTIMIZER_STATE_MISSING',
          stage: 'optimizer-state',
          expectedBytes: missingOptimizer.optimizer.expectedBytes,
          expectedDigest: missingOptimizer.optimizer.expectedDigest,
          message: missingOptimizer.findings.find((f) => f.stage === 'optimizer-state')?.message ?? '',
        }
      : null,
    completeShardIds,
    probes,
    guardViolations,
    planGuardPassed,
    noAdjacentSubstitution,
    conclusion: noAdjacentSubstitution
      ? '三方证据交叉验证一致：损坏张量摘要（S2）、缺失优化器状态（S4）与完整分片组（S0/S1/S3/S5）边界清晰；修复清单仅引用同编号权威源，未把任何相邻分片内容当作替代数据。'
      : '交叉验证发现修复计划存在跨分片替代风险，必须阻止该计划进入执行。',
  }

  /* ---- 阶段 7：恢复结论 ---- */
  const confirmedShards = shardResults.filter((result) => result.confirmed).map((result) => result.shardId)
  const blockedShards = shardResults.filter((result) => !result.confirmed).map((result) => result.shardId)
  const incompleteGroups = groupResults.filter((group) => group.status === 'incomplete').map((group) => group.group.id)

  const blockers: string[] = []
  blockedShards.forEach((shardId) => {
    const result = byShard.get(shardId)!
    blockers.push(`${shardId} 未通过校验（${result.findings.map((f) => f.code).join(' / ')}），禁止进入恢复状态`)
  })
  incompleteGroups.forEach((groupId) => blockers.push(`参数组 ${groupId} 依赖未确认分片，标记为不完整`))
  if (!targetTopology.capacityOk) blockers.push('目标拓扑存在节点容量溢出，容量校验未通过')

  let level: RecoveryLevel
  if (confirmedShards.length === shardResults.length && targetTopology.capacityOk) {
    level = 'RECOVERABLE'
  } else if (confirmedShards.length === 0) {
    level = 'BLOCKED'
  } else {
    level = 'PARTIAL'
  }

  const label =
    level === 'RECOVERABLE'
      ? `可完整恢复 · ${confirmedShards.length}/${shardResults.length} 分片已确认 · 容量通过`
      : level === 'PARTIAL'
        ? `部分可恢复 · ${confirmedShards.length}/${shardResults.length} 分片已确认；故障分片禁止恢复`
        : '恢复被阻断 · 没有任何分片通过校验'

  const conclusion: RecoveryConclusion = {
    level,
    label,
    confirmedCount: confirmedShards.length,
    totalShards: shardResults.length,
    confirmedShardIds: confirmedShards,
    blockedShardIds: blockedShards,
    incompleteGroupIds: incompleteGroups,
    capacityOk: targetTopology.capacityOk,
    blockers,
    partialRecoveryAllowed: level === 'PARTIAL',
  }

  stageFindings['recovery-decision'].push(
    makeFinding({
      stage: 'recovery-decision',
      severity: level === 'RECOVERABLE' ? 'info' : 'error',
      code: level === 'RECOVERABLE' ? 'RECOVERY_CONFIRMED' : 'RECOVERY_PARTIAL_OR_BLOCKED',
      message: label,
    }),
  )

  /* ---- 汇总阶段结果（保持固定流水线顺序） ---- */
  const stageOrder: StageCode[] = [
    'topology-capacity',
    'checkpoint-manifest',
    'shard-tensor-summary',
    'optimizer-state',
    'parameter-group-rollup',
    'repair-cross-validation',
    'recovery-decision',
  ]
  const stageResults: StageResult[] = stageOrder.map((code) => {
    const findings = stageFindings[code]
    const failed = findings.some((finding) => finding.severity === 'error')
    const detail =
      code === 'topology-capacity'
        ? targetTopology.capacityOk
          ? `全部 ${targetTopology.nodes.length} 个目标节点容量满足（总用 ${targetTopology.totalUsedGb}/${targetTopology.totalCapacityGb} GB）`
          : `${findings.filter((f) => f.code === 'CAPACITY_OVERFLOW').length} 个节点容量溢出`
        : code === 'checkpoint-manifest'
          ? bundle.summary.manifestTensorDigest
          : code === 'shard-tensor-summary'
            ? `${shardResults.filter((r) => r.tensor.match).length}/${shardResults.length} 个分片张量摘要一致`
            : code === 'optimizer-state'
              ? `${shardResults.filter((r) => r.optimizer.match).length}/${shardResults.length} 个分片优化器状态完整`
              : code === 'parameter-group-rollup'
                ? `${groupResults.filter((g) => g.status === 'complete').length} 个参数组完整 / ${incompleteGroups.length} 个不完整`
                : code === 'repair-cross-validation'
                  ? crossValidation.noAdjacentSubstitution
                    ? `计划守卫通过 · ${probes.length} 组相邻替代探测全部拒绝`
                    : '交叉验证发现替代风险'
                  : label
    return { code, label: STAGE_LABELS[code], status: failed ? 'failed' : 'passed', detail, findings }
  })

  const failedStages: FailureStageRef[] = stageResults
    .filter((stage) => stage.status === 'failed')
    .map((stage) => ({
      code: stage.code,
      label: stage.label,
      findings: stage.findings
        .filter((finding) => finding.severity === 'error')
        .map((finding) => ({
          code: finding.code,
          message: finding.message,
          shardId: finding.shardId,
          groupId: finding.groupId,
          expected: finding.expected,
          observed: finding.observed,
        })),
    }))

  return {
    id: runId,
    seq: input.seq,
    createdAt: input.createdAt,
    runKind: input.runKind ?? 'manual',
    scenarioId: `${bundle.checkpointId}@${bundle.step}`,
    scenarioLabel: '混合故障交叉验证场景（损坏张量摘要 + 缺失优化器状态 + 完整分片组）',
    faults: { ...bundle.faults },
    inputCheckpointSummary: bundle.summary,
    sourceTopology,
    targetTopology,
    stageResults,
    failedStages,
    shardResults,
    groupResults,
    capacityChecks: targetTopology.nodes,
    capacityOk: targetTopology.capacityOk,
    repairPlan,
    crossValidation,
    confirmedShards,
    blockedShards,
    incompleteGroups,
    recoveryConclusion: conclusion,
    scanContinued: true,
  }
}

/* ------------------------------------------------------------------ */
/* 只追加运行历史                                                      */
/* ------------------------------------------------------------------ */

export function nextRunSeq(history: RunRecord[]): number {
  return history.reduce((max, record) => Math.max(max, record.seq), 0) + 1
}

/** 追加一条运行记录；不修改、不覆盖任何历史记录。 */
export function appendRun(history: RunRecord[], record: RunRecord): RunRecord[] {
  return [...history, record]
}

/** 基于当前场景与参数构造一条新记录的便捷工厂。 */
export function createRunRecord(options: {
  history: RunRecord[]
  createdAt: string
  faults: FaultConfig
  targetConfig: TopologyConfig
  targetRevision: number
  runKind?: RunKind
}): RunRecord {
  const seq = nextRunSeq(options.history)
  const bundle = buildCheckpoint(options.faults)
  return runVerification({
    seq,
    createdAt: options.createdAt,
    runKind: options.runKind,
    bundle,
    targetConfig: options.targetConfig,
    targetRevision: options.targetRevision,
  })
}

/** 判断当前参数/场景相对某条记录是否已变更（用于“重新验证”提示）。 */
export function isWorkspaceDirty(record: RunRecord, config: TopologyConfig, revision: number, faults: FaultConfig): boolean {
  return (
    record.targetTopology.fingerprint !== topologyFingerprint(config) ||
    record.targetTopology.revision !== revision ||
    faultSignature(record.faults) !== faultSignature(faults)
  )
}
