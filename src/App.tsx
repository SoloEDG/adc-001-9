import { useEffect, useState } from 'react'
import {
  Activity,
  ArrowDownUp,
  Boxes,
  Check,
  CircleAlert,
  Clock3,
  FileStack,
  Gauge,
  History,
  Play,
  RotateCcw,
  ScanSearch,
  ShieldCheck,
} from 'lucide-react'
import { seedShards } from './domain.ts'
import {
  appendRun,
  buildTopologyVersion,
  CANONICAL_FAULTS,
  createRunRecord,
  DEFAULT_TARGET_CONFIG,
  describeConfigDiff,
  faultSignature,
  topologyFingerprint,
  type FaultConfig,
  type RepairAction,
  type RunKind,
  type RunRecord,
  type TopologyConfig,
} from './checkpoint.ts'
import { VerificationPanel } from './components/VerificationPanel.tsx'
import { RunHistoryPanel } from './components/RunHistoryPanel.tsx'

const areas = [
  { id: 'topology', label: '训练拓扑', icon: Boxes },
  { id: 'shards', label: '分片映射', icon: FileStack },
  { id: 'schedule', label: '核验流水线', icon: ArrowDownUp },
  { id: 'restore', label: '核验与修复', icon: ShieldCheck },
  { id: 'history', label: '运行记录', icon: History },
  { id: 'compare', label: '性能对比', icon: Gauge },
]

const STORAGE_KEY = 'adc-001-checkpoint-lab-v1'

type PersistedState = {
  records: RunRecord[]
  topoConfig: TopologyConfig
  topoRevision: number
  faults: FaultConfig
}

function bootState(): PersistedState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedState>
      if (Array.isArray(parsed.records) && parsed.records.length > 0 && parsed.topoConfig && parsed.faults) {
        return {
          records: parsed.records,
          topoConfig: parsed.topoConfig,
          topoRevision: parsed.topoRevision ?? 1,
          faults: parsed.faults,
        }
      }
    }
  } catch {
    // 存储不可用（隐私模式等）时退化为内存基线
  }
  const baseline = createRunRecord({
    history: [],
    createdAt: new Date().toISOString(),
    faults: CANONICAL_FAULTS,
    targetConfig: DEFAULT_TARGET_CONFIG,
    targetRevision: 1,
    runKind: 'baseline',
  })
  return { records: [baseline], topoConfig: DEFAULT_TARGET_CONFIG, topoRevision: 1, faults: CANONICAL_FAULTS }
}

const PERF_BARS = [22, 42, 78, 35]
const PERF_SECONDS = [8, 21, 47, 18]
const PERF_LABELS = ['冻结', '打包', '传输', '恢复']

export function App() {
  const [boot] = useState<PersistedState>(bootState)
  const [records, setRecords] = useState<RunRecord[]>(boot.records)
  const [topoConfig, setTopoConfig] = useState<TopologyConfig>(boot.topoConfig)
  const [topoRevision, setTopoRevision] = useState(boot.topoRevision)
  const [faults, setFaults] = useState<FaultConfig>(boot.faults)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [active, setActive] = useState('topology')

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ records, topoConfig, topoRevision, faults }))
    } catch {
      // 忽略持久化失败：内存中的 append-only 历史仍然有效
    }
  }, [records, topoConfig, topoRevision, faults])

  const latest = records[records.length - 1]
  const viewing = selectedRunId ? records.find((record) => record.id === selectedRunId) ?? latest : latest
  const historyView = viewing.id !== latest.id

  const configDiffs = describeConfigDiff(latest.targetTopology, topoConfig)
  const revisionChanged = latest.targetTopology.revision !== topoRevision
  const faultsChanged = faultSignature(latest.faults) !== faultSignature(faults)
  const fingerprintChanged = topologyFingerprint(latest.targetTopology) !== topologyFingerprint(topoConfig)
  const dirty = revisionChanged || faultsChanged || fingerprintChanged
  const dirtyReasons = [
    ...configDiffs,
    ...(revisionChanged && configDiffs.length === 0
      ? [`目标拓扑版本 ${latest.targetTopology.version} → DST-TOPO-r${topoRevision}`]
      : []),
    ...(faultsChanged
      ? [`输入故障场景 ${faultSignature(latest.faults)} → ${faultSignature(faults)}`]
      : []),
  ]

  const liveTarget = buildTopologyVersion({
    role: 'target',
    version: `DST-TOPO-r${topoRevision}`,
    revision: topoRevision,
    config: topoConfig,
  })

  function runCheck(options?: { config?: TopologyConfig; revision?: number; faults?: FaultConfig; kind?: RunKind }) {
    const config = options?.config ?? topoConfig
    const revision = options?.revision ?? topoRevision
    const faultConfig = options?.faults ?? faults
    const record = createRunRecord({
      history: records,
      createdAt: new Date().toISOString(),
      faults: faultConfig,
      targetConfig: config,
      targetRevision: revision,
      runKind: options?.kind ?? 'manual',
    })
    // 只追加：从不修改既有记录
    setRecords((previous) => appendRun(previous, record))
    setSelectedRunId(null)
  }

  function updateTopoConfig(patch: Partial<TopologyConfig>) {
    setTopoConfig((previous) => ({ ...previous, ...patch }))
    setTopoRevision((revision) => revision + 1)
  }

  function handleExecuteRepair(action: RepairAction) {
    // 权威修复作用于工作场景：清除对应故障，随后以 repair 类型追加一次新核验
    const nextFaults: FaultConfig = { ...faults }
    if (action.failureCode === 'TENSOR_SUMMARY_CORRUPT' || action.failureCode === 'TENSOR_DIGEST_MISMATCH') {
      nextFaults.tensorCorruptShardId = null
    }
    if (action.failureCode === 'OPTIMIZER_STATE_MISSING' || action.failureCode === 'OPTIMIZER_DIGEST_MISMATCH') {
      nextFaults.optimizerMissingShardId = null
    }
    setFaults(nextFaults)
    runCheck({ faults: nextFaults, kind: 'repair' })
  }

  function resetExperiment() {
    const revision = topoRevision + 1
    setTopoConfig(DEFAULT_TARGET_CONFIG)
    setTopoRevision(revision)
    setFaults(CANONICAL_FAULTS)
    setSelectedRunId(null)
    runCheck({ config: DEFAULT_TARGET_CONFIG, revision, faults: CANONICAL_FAULTS, kind: 'reset' })
  }

  function scrollTo(id: string) {
    setActive(id)
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  const summary = latest.inputCheckpointSummary
  const passPct = Math.round((latest.confirmedShards.length / latest.shardResults.length) * 100)
  const passedStages = latest.stageResults.filter((stage) => stage.status === 'passed').length
  const rejectedProbes = latest.crossValidation.probes.filter((probe) => probe.verdict === 'REJECTED_ADJACENT_SUBSTITUTION').length

  return (
    <main className="shell">
      <header className="topbar">
        <a className="brand" href="#top" onClick={(event) => { event.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>
          <span className="brand-mark"><Activity size={18} /></span>
          <span>Checkpoint Transfer Lab<small>TRAINING SYSTEMS / MIGRATION INTEGRITY</small></span>
        </a>
        <div className="top-meta">
          <span className="live-dot" />模拟集群在线 <span className="divider" />{summary.checkpointId} <span className="divider" />{latest.id} <button className="avatar" type="button">ML</button>
        </div>
      </header>

      <div className="layout">
        <aside className="rail">
          <div className="rail-title">工作区</div>
          <nav>
            {areas.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className={active === id ? 'nav-item selected' : 'nav-item'}
                onClick={() => scrollTo(id)}
              >
                <Icon size={17} />{label}
                {id === 'restore' && latest.recoveryConclusion.level === 'RECOVERABLE' && <Check className="nav-check" size={15} />}
                {id === 'history' && records.length > 1 && <span className="nav-count">{records.length}</span>}
              </button>
            ))}
          </nav>
          <div className="rail-bottom">
            <div className="rail-title">当前任务</div>
            <div className="task-card">
              <span className="task-status">INTEGRITY SCAN</span>
              <b>decoder-v4 / 18B</b>
              <small>step {summary.step.toLocaleString('en-US')} · optimizer AdamW</small>
              <small>global batch 512 · 6 shards</small>
            </div>
            <button className="rail-link" type="button" onClick={resetExperiment} title="恢复默认参数与混合故障场景；运行历史保留并追加重置记录">
              <RotateCcw size={14} />重置实验（保留历史）
            </button>
          </div>
        </aside>

        <section className="work-area">
          <div className="page-head">
            <div>
              <div className="crumb">TRAINING / ELASTICITY / {summary.checkpointId.toUpperCase()}</div>
              <h1>弹性检查点迁移与完整性核验</h1>
              <p>分片摘要损坏时继续检查其余分片，生成修复清单；故障分片不进入恢复，依赖参数组标为不完整，运行记录只追加。</p>
            </div>
            <button className="primary" type="button" onClick={() => runCheck({ kind: 'manual' })} data-testid="run-verification">
              <Play size={15} fill="currentColor" />运行完整性检查
            </button>
          </div>

          <div className="metrics">
            <div className="metric">
              <span>检查点总量</span>
              <b>{summary.totalGb}<i> GB</i></b>
              <small>Tensor {summary.tensorGb} GB · Optimizer {summary.optimizerGb} GB</small>
            </div>
            <div className="metric">
              <span>核验阶段</span>
              <b className="metric-word">{passedStages}/{latest.stageResults.length} 阶段通过</b>
              <small>{latest.failedStages.length} 个失败阶段 · 逐分片故障隔离</small>
            </div>
            <div className="metric">
              <span>恢复一致性</span>
              <b>{passPct}%<i> 已确认</i></b>
              <small>{latest.confirmedShards.length}/{latest.shardResults.length} 分片 · {latest.groupResults.filter((g) => g.status === 'complete').length}/{latest.groupResults.length} 参数组完整</small>
            </div>
            <div className="metric">
              <span>修复清单 / 替代拦截</span>
              <b>{latest.repairPlan.length}<i> 项建议</i></b>
              <small>相邻替代探测拦截 {rejectedProbes}/{latest.crossValidation.probes.length} 组</small>
            </div>
          </div>

          <div className="content-grid">
            {/* 拓扑与分片映射 */}
            <article id="topology" className="panel topology-panel">
              <div className="panel-head">
                <div>
                  <h2>拓扑版本与分片映射</h2>
                  <p>修改节点数、布局或单节点容量后，目标拓扑版本递增，需重新验证容量。</p>
                </div>
                <span className="tag">{topoConfig.partitioned ? 'PARAMETER SHARDING' : 'REPLICATED'}</span>
              </div>

              <div className="topo-version-strip" data-testid="topology-version-strip">
                <div className="tv-chip tv-src">
                  <span className="tv-role">SOURCE</span>
                  <b>{latest.sourceTopology.version}</b>
                  <small>{latest.sourceTopology.nodeCount} 节点 · {latest.sourceTopology.capacityPerNode} GB</small>
                </div>
                <span className="tv-link"><ArrowDownUp size={14} /></span>
                <div className="tv-chip tv-dst">
                  <span className="tv-role">TARGET · LIVE</span>
                  <b>{liveTarget.version}</b>
                  <small>{liveTarget.nodeCount} 节点 · {liveTarget.capacityPerNode} GB/节点 · fp {liveTarget.fingerprint}</small>
                </div>
              </div>

              <div className="controls">
                <label className="toggle-row">参数分片
                  <input
                    type="checkbox"
                    checked={topoConfig.partitioned}
                    onChange={(event) => updateTopoConfig({ partitioned: event.target.checked })}
                  />
                  <span className="switch" />
                </label>
                <div className="stepper-group">
                  <div className="stepper">
                    <span>工作节点</span>
                    <button type="button" aria-label="减少节点" onClick={() => updateTopoConfig({ nodeCount: Math.max(2, topoConfig.nodeCount - 1) })}>−</button>
                    <b>{topoConfig.nodeCount}</b>
                    <button type="button" aria-label="增加节点" onClick={() => updateTopoConfig({ nodeCount: Math.min(8, topoConfig.nodeCount + 1) })}>+</button>
                  </div>
                  <div className="stepper">
                    <span>单节点容量</span>
                    <button type="button" aria-label="减少容量" onClick={() => updateTopoConfig({ capacityPerNode: Math.max(64, topoConfig.capacityPerNode - 32) })}>−</button>
                    <b>{topoConfig.capacityPerNode}</b>
                    <button type="button" aria-label="增加容量" onClick={() => updateTopoConfig({ capacityPerNode: Math.min(512, topoConfig.capacityPerNode + 32) })}>+</button>
                  </div>
                </div>
              </div>

              <div id="shards" className="node-grid">
                {liveTarget.nodes.map((slot) => {
                  const assigned = seedShards.filter((shard) => slot.shardIds.includes(shard.id))
                  return (
                    <div key={slot.nodeId} className={`node ${slot.status === 'over' ? 'cap-over' : ''}`} data-testid={`node-${slot.nodeId}`}>
                      <div className="node-head">
                        <span><i className="node-dot" />{slot.nodeId}</span>
                        <small className={slot.status === 'over' ? 'cap-text-over' : ''}>{slot.usedGb}/{slot.capacityGb} GB</small>
                      </div>
                      <div className="capacity">
                        <span
                          className={slot.status === 'over' ? 'cap-bar-over' : ''}
                          style={{ width: `${Math.min(100, (slot.usedGb / slot.capacityGb) * 100)}%` }}
                        />
                      </div>
                      {slot.status === 'over' && <div className="cap-warning"><CircleAlert size={11} />容量溢出 {slot.overageGb} GB，重新核验将记录 CAPACITY_OVERFLOW</div>}
                      <div className="shard-list">
                        {assigned.length ? assigned.map((shard) => (
                          <div className="shard" key={shard.id}>
                            <b>{shard.id}</b>
                            <span>{shard.bytes} GB weights</span>
                            <span>{shard.optimizerBytes} GB state</span>
                          </div>
                        )) : <div className="empty-node">空闲节点，可接收迁移分片</div>}
                      </div>
                    </div>
                  )
                })}
              </div>
              <div className="legend">
                <span><i className="legend-a" />张量权重</span>
                <span><i className="legend-b" />优化器状态</span>
                <span className="hint">参数变更后请运行完整性检查，容量结论会写入新运行记录</span>
              </div>
            </article>

            <div className="side-stack">
              {/* 核验流水线 / 失败阶段 */}
              <article id="schedule" className="panel schedule-panel">
                <div className="panel-head">
                  <div>
                    <h2>核验流水线</h2>
                    <p>七个阶段顺序执行；分片级故障被隔离记录，扫描不中断。</p>
                  </div>
                  <span className={`tag ${latest.failedStages.length ? 'tag-orange' : ''}`} data-testid="pipeline-tag">
                    {latest.failedStages.length ? `${latest.failedStages.length} STAGES FAILED` : 'ALL STAGES PASSED'}
                  </span>
                </div>
                <ol className="steps pipeline-steps">
                  {latest.stageResults.map((stage) => (
                    <li key={stage.code} className={stage.status === 'passed' ? 'done' : 'failed'} data-testid={`stage-${stage.code}`}>
                      <span className="step-icon">{stage.status === 'passed' ? <Check size={13} /> : <CircleAlert size={13} />}</span>
                      <div>
                        <b>{stage.label}</b>
                        <small>{stage.detail}</small>
                      </div>
                      <time>{stage.code}</time>
                    </li>
                  ))}
                </ol>
                <div className="checkpoint">
                  <div><FileStack size={17} /><b>{summary.checkpointId}</b></div>
                  <small>{summary.shardCount} shards · {summary.totalGb} GB · manifest {summary.manifestTensorDigest.slice(0, 14)}…</small>
                  <button type="button" onClick={() => runCheck({ kind: 'manual' })}><ScanSearch size={12} />运行核验</button>
                </div>
                <div className="notice">
                  <CircleAlert size={16} />
                  <span>损坏分片（{latest.blockedShards.join('、') || '无'}）不会进入恢复状态；已确认分片（{latest.confirmedShards.join('、')}）可独立恢复。每次运行追加为 {latest.id} 之后的新记录。</span>
                </div>
              </article>

              {/* 性能对比（保留原有估算模型） */}
              <article id="compare" className="panel perf-panel">
                <div className="panel-head">
                  <div>
                    <h2>迁移耗时估计</h2>
                    <p>基于分片字节数和链路带宽的模型值</p>
                  </div>
                  <span className="muted-label"><Clock3 size={14} />MODEL</span>
                </div>
                <div className="bars">
                  {PERF_LABELS.map((label, index) => (
                    <div className="bar-row" key={label}>
                      <span>{label}</span>
                      <div><i style={{ width: `${PERF_BARS[index]}%` }} /></div>
                      <b>{PERF_SECONDS[index]}s</b>
                    </div>
                  ))}
                </div>
                <div className="perf-foot">
                  目标节点 {topoConfig.nodeCount} 个 <span>·</span> 分片组 {topoConfig.partitioned ? 6 : 1} <span>·</span> 链路 7.2 GB/s <span>·</span> 容量 {topoConfig.capacityPerNode} GB/节点
                </div>
              </article>
            </div>

            <VerificationPanel
              record={viewing}
              latest={latest}
              historyView={historyView}
              faults={faults}
              dirty={dirty}
              dirtyReasons={dirtyReasons}
              onFaultsChange={setFaults}
              onRun={() => runCheck({ kind: 'manual' })}
              onReturnLatest={() => setSelectedRunId(null)}
              onExecuteRepair={handleExecuteRepair}
            />

            <RunHistoryPanel records={records} selectedId={selectedRunId} onSelect={setSelectedRunId} />
          </div>

          <footer>
            <span>Simulation model · tensor and optimizer digests are deterministic sample data · run records are append-only.</span>
            <span>local experiment · {records.length} runs · topology revision {topoRevision}</span>
          </footer>
        </section>
      </div>
    </main>
  )
}
