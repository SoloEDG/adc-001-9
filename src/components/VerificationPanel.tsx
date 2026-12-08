import { useMemo, useState } from 'react'
import {
  ArrowRight,
  Ban,
  CircleCheck,
  CircleX,
  Database,
  FlaskConical,
  History,
  ListChecks,
  ScanSearch,
  ShieldCheck,
  Wrench,
} from 'lucide-react'
import type { FaultConfig, RepairAction, RunRecord, SubstitutionProbe } from '../checkpoint.ts'
import { adjacentShardIds, faultSignature, probeSubstitution } from '../checkpoint.ts'

const DIGEST_SLICE = 12

function shortDigest(digest: string): string {
  if (digest.length <= DIGEST_SLICE + 4) return digest
  return `${digest.slice(0, DIGEST_SLICE)}…${digest.slice(-4)}`
}

function LevelBadge({ level }: { level: RunRecord['recoveryConclusion']['level'] }) {
  if (level === 'RECOVERABLE') return <span className="badge badge-ok"><CircleCheck size={12} />可完整恢复</span>
  if (level === 'PARTIAL') return <span className="badge badge-warn"><ShieldCheck size={12} />部分可恢复</span>
  return <span className="badge badge-bad"><CircleX size={12} />恢复阻断</span>
}

const STATUS_TEXT: Record<RunRecord['shardResults'][number]['status'], { text: string; cls: string }> = {
  verified: { text: '已确认 · 可恢复', cls: 'status-ok' },
  'tensor-corrupt': { text: '张量摘要损坏 · 禁止恢复', cls: 'status-bad' },
  'optimizer-missing': { text: '优化器缺失 · 禁止恢复', cls: 'status-bad' },
  'tensor-and-optimizer-fault': { text: '张量+优化器均故障 · 禁止恢复', cls: 'status-bad' },
}

const PRESETS: Array<{ id: 'mixed' | 'tensor' | 'optimizer' | 'clean'; label: string; faults: FaultConfig }> = [
  { id: 'mixed', label: '混合故障交叉验证', faults: { tensorCorruptShardId: 'S2', optimizerMissingShardId: 'S4' } },
  { id: 'tensor', label: '仅张量摘要损坏', faults: { tensorCorruptShardId: 'S2', optimizerMissingShardId: null } },
  { id: 'optimizer', label: '仅优化器缺失', faults: { tensorCorruptShardId: null, optimizerMissingShardId: 'S4' } },
  { id: 'clean', label: '完整对照（无故障）', faults: { tensorCorruptShardId: null, optimizerMissingShardId: null } },
]

/** 交互式“相邻分片替代”探测：选择目标分片与候选相邻分片，验证摘要是否足以替代。 */
function SubstitutionProbeBox({ record }: { record: RunRecord }) {
  const ids = useMemo(() => record.shardResults.map((item) => item.shardId), [record])
  const defaultTarget = record.shardResults.find((item) => !item.confirmed)?.shardId ?? 'S2'
  const defaultNeighbors = adjacentShardIds(defaultTarget)
  const [targetId, setTargetId] = useState(defaultTarget)
  const [candidateId, setCandidateId] = useState(defaultNeighbors[0] ?? ids[1] ?? 'S1')
  const [result, setResult] = useState<SubstitutionProbe>(() => {
    const target = record.shardResults.find((item) => item.shardId === defaultTarget)!
    const candidateId0 = defaultNeighbors[0] ?? ids[1] ?? 'S1'
    const candidate = record.shardResults.find((item) => item.shardId === candidateId0)!
    return { ...probeSubstitution(target.tensor.expectedDigest, { shardId: candidateId0, digest: candidate.tensor.expectedDigest }), targetShardId: defaultTarget }
  })

  const target = record.shardResults.find((item) => item.shardId === targetId)!

  function runProbe() {
    const candidate = record.shardResults.find((item) => item.shardId === candidateId)!
    setResult({
      ...probeSubstitution(target.tensor.expectedDigest, { shardId: candidateId, digest: candidate.tensor.expectedDigest }),
      targetShardId: targetId,
    })
  }

  return (
    <div className="probe-box" data-testid="substitution-probe">
      <div className="probe-controls">
        <label>
          目标故障分片
          <select value={targetId} onChange={(event) => {
            const next = event.target.value
            setTargetId(next)
            const neighbors = adjacentShardIds(next)
            if (neighbors.length) setCandidateId(neighbors[0])
          }}>
            {ids.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
        <ArrowRight size={15} className="probe-arrow" />
        <label>
          拟用相邻候选
          <select value={candidateId} onChange={(event) => setCandidateId(event.target.value)}>
            {ids.filter((id) => id !== targetId).map((id) => <option key={id} value={id}>{id}（相邻）</option>)}
          </select>
        </label>
        <button type="button" className="probe-run" onClick={runProbe}><ScanSearch size={14} />执行替代探测</button>
      </div>
      <div className={`probe-result ${result.verdict === 'REJECTED_ADJACENT_SUBSTITUTION' ? 'is-rejected' : 'is-accepted'}`} data-testid="probe-result">
        {result.verdict === 'REJECTED_ADJACENT_SUBSTITUTION'
          ? <Ban size={16} />
          : <CircleCheck size={16} />}
        <div>
          <b>{result.verdict === 'REJECTED_ADJACENT_SUBSTITUTION' ? '已拒绝：相邻分片不能作为替代数据' : '摘要匹配（不应在跨分片场景出现）'}</b>
          <p>
            {result.targetShardId} 期望摘要 <code>{shortDigest(result.targetExpectedDigest)}</code>
            {' '}vs {result.candidateShardId} 摘要 <code>{shortDigest(result.candidateDigest)}</code>
            {' '}→ {result.reason}
          </p>
        </div>
      </div>
    </div>
  )
}

export type VerificationPanelProps = {
  record: RunRecord
  latest: RunRecord
  historyView: boolean
  faults: FaultConfig
  dirty: boolean
  dirtyReasons: string[]
  onFaultsChange: (faults: FaultConfig) => void
  onRun: () => void
  onReturnLatest: () => void
  onExecuteRepair: (action: RepairAction) => void
}

export function VerificationPanel(props: VerificationPanelProps) {
  const { record, latest, historyView, faults, dirty, dirtyReasons, onFaultsChange, onRun, onReturnLatest, onExecuteRepair } = props
  const conclusion = record.recoveryConclusion
  const activePreset = PRESETS.find((preset) => faultSignature(preset.faults) === faultSignature(faults))?.id ?? 'custom'

  return (
    <article id="restore" className="panel table-panel verification-panel">
      <div className="panel-head">
        <div>
          <h2>分片完整性核验与修复清单</h2>
          <p>逐分片独立校验张量摘要与优化器状态；故障隔离、组级汇总、修复源交叉验证。当前查看：{record.id}</p>
        </div>
        <button type="button" className="text-button cv-rerun" onClick={onRun}><ScanSearch size={13} />运行完整性检查</button>
      </div>

      {historyView && (
        <div className="cv-banner cv-history" data-testid="history-view-banner">
          <History size={17} />
          <div className="cv-banner-text">
            <b>正在查看历史运行 {record.id}（{record.createdAt.replace('T', ' ').slice(0, 19)}）</b>
            <p>该记录为冻结快照：分片结论、修复清单与失败阶段不会被新结果改写。</p>
          </div>
          <button type="button" className="ghost-button" onClick={onReturnLatest}>返回最新运行 {latest.id}</button>
        </div>
      )}

      {dirty && !historyView && (
        <div className="cv-banner cv-dirty" data-testid="dirty-banner">
          <ListChecks size={17} />
          <div className="cv-banner-text">
            <b>工作区参数 / 场景已修改，最新结果 {latest.id} 尚未覆盖这些变更</b>
            <p>{dirtyReasons.join('；') || '参数已修改'}。请重新验证容量、状态摘要与恢复结论；本次运行将追加为新记录，历史保持不变。</p>
          </div>
          <button type="button" className="primary small" onClick={onRun} data-testid="reverify-button"><ScanSearch size={14} />重新验证</button>
        </div>
      )}

      {dirty && historyView && (
        <div className="cv-banner cv-dirty">
          <ListChecks size={17} />
          <div className="cv-banner-text">
            <b>工作区相对最新运行 {latest.id} 存在未核验变更</b>
            <p>{dirtyReasons.join('；') || '参数已修改'}。切回最新运行后可发起重新验证。</p>
          </div>
          <button type="button" className="ghost-button" onClick={onReturnLatest}>去重新验证</button>
        </div>
      )}

      {/* 恢复结论总览 */}
      <div className={`cv-banner cv-conclusion cv-${conclusion.level.toLowerCase()}`} data-testid="conclusion-banner" data-level={conclusion.level}>
        {conclusion.level === 'RECOVERABLE' ? <CircleCheck size={20} /> : conclusion.level === 'PARTIAL' ? <ShieldCheck size={20} /> : <CircleX size={20} />}
        <div className="cv-banner-text">
          <b>恢复结论：{conclusion.label}</b>
          <p>
            {conclusion.level === 'RECOVERABLE'
              ? '全部碎片张量表摘要与优化器状态一致，参数组完整，目标容量满足，可进入恢复。'
              : conclusion.blockers.join('；')}
          </p>
        </div>
        <div className="cv-conclusion-stats">
          <div><b>{conclusion.confirmedCount}/{conclusion.totalShards}</b><span>分片已确认</span></div>
          <div><b>{conclusion.incompleteGroupIds.length}</b><span>参数组不完整</span></div>
          <div><b>{record.failedStages.length}</b><span>失败阶段</span></div>
        </div>
      </div>

      {/* 输入场景控制 */}
      <div className="scenario-bar" data-testid="scenario-bar">
        <div className="scenario-bar-title"><FlaskConical size={14} />下一次运行的输入检查点场景（摘要为确定性样例数据）</div>
        <div className="scenario-controls">
          <div className="preset-row" role="group" aria-label="故障场景预设">
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`preset-btn ${activePreset === preset.id ? 'active' : ''}`}
                aria-pressed={activePreset === preset.id}
                data-testid={`preset-${preset.id}`}
                onClick={() => onFaultsChange({ ...preset.faults })}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <label className="fault-check">
            <input
              type="checkbox"
              checked={faults.tensorCorruptShardId !== null}
              onChange={(event) => onFaultsChange({ ...faults, tensorCorruptShardId: event.target.checked ? 'S2' : null })}
            />
            <span>S2 张量摘要损坏</span>
          </label>
          <label className="fault-check">
            <input
              type="checkbox"
              checked={faults.optimizerMissingShardId !== null}
              onChange={(event) => onFaultsChange({ ...faults, optimizerMissingShardId: event.target.checked ? 'S4' : null })}
            />
            <span>S4 优化器状态缺失</span>
          </label>
        </div>
      </div>

      {/* 逐分片校验表 */}
      <div className="table-wrap">
        <table className="shard-table">
          <thead>
            <tr>
              <th>Shard</th>
              <th>张量摘要（清单期望 → 实测）</th>
              <th>摘要块</th>
              <th>优化器状态</th>
              <th>依赖参数组</th>
              <th>失败代码 / 阶段</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {record.shardResults.map((shard) => {
              const statusInfo = STATUS_TEXT[shard.status]
              const groups = record.groupResults.filter((group) => group.group.shardIds.includes(shard.shardId)).map((group) => group.group.id)
              return (
                <tr key={shard.shardId} className={shard.confirmed ? 'row-ok' : 'row-bad'} data-testid={`shard-row-${shard.shardId}`} data-status={shard.status}>
                  <td><b className="shard-id">{shard.shardId}</b></td>
                  <td className="digest-cell">
                    <span className="digest-expected" title={shard.tensor.expectedDigest}>{shortDigest(shard.tensor.expectedDigest)}</span>
                    <ArrowRight size={11} className="digest-arrow" />
                    <span className={shard.tensor.match ? 'digest-ok mono' : 'digest-bad mono'} title={shard.tensor.observedDigest}>{shortDigest(shard.tensor.observedDigest)}</span>
                  </td>
                  <td>{shard.tensor.summaryIntact
                    ? <span className="inline-ok"><CircleCheck size={12} />完好</span>
                    : <span className="inline-bad"><CircleX size={12} />损坏</span>}</td>
                  <td>
                    {shard.optimizer.present && shard.optimizer.match ? (
                      <span className="inline-ok"><CircleCheck size={12} />MATCH · {shard.optimizer.expectedBytes}GB</span>
                    ) : (
                      <span className="inline-bad"><CircleX size={12} />缺失 · 应为 {shard.optimizer.expectedBytes}GB</span>
                    )}
                  </td>
                  <td><span className="group-chip">{groups.join('、')}</span></td>
                  <td>
                    {shard.findings.length === 0
                      ? <span className="code-chip code-pass">PASS</span>
                      : <div className="finding-chips">{shard.findings.map((finding) => (
                        <span key={finding.id} className="code-chip code-error" title={finding.message}>{finding.code}</span>
                      ))}</div>}
                  </td>
                  <td><span className={statusInfo.cls} data-testid={`shard-status-${shard.shardId}`}>{statusInfo.text}</span></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* 参数组汇总 */}
      <div className="section-block">
        <div className="section-title"><ListChecks size={15} /><h3>参数组完整性汇总</h3><span className="section-hint">依赖故障分片的参数组标为不完整；组内健康分片仍独立确认</span></div>
        <div className="group-grid">
          {record.groupResults.map((groupResult) => {
            const complete = groupResult.status === 'complete'
            return (
              <div key={groupResult.group.id} className={`group-card ${complete ? 'is-complete' : 'is-incomplete'}`} data-testid={`group-${groupResult.group.id}`} data-status={groupResult.status}>
                <div className="group-head">
                  <div><b>{groupResult.group.id}</b><span>{groupResult.group.name}</span></div>
                  <span className={complete ? 'badge badge-ok' : 'badge badge-bad'}>{complete ? '完整' : '不完整'}</span>
                </div>
                <p className="group-detail">{groupResult.group.detail} · 参数规模 {groupResult.group.parameterCount}</p>
                <div className="group-shards">
                  {groupResult.group.shardIds.map((shardId) => {
                    const st = groupResult.shardStatuses[shardId]
                    const ok = st === 'verified'
                    return (
                      <span key={shardId} className={`group-shard-chip ${ok ? 'ok' : 'bad'}`} title={st}>
                        {ok ? <CircleCheck size={11} /> : <CircleX size={11} />}{shardId} · {ok ? '已确认' : '未通过'}
                      </span>
                    )
                  })}
                </div>
                <p className="group-reason">{groupResult.reason}</p>
              </div>
            )
          })}
        </div>
      </div>

      {/* 修复清单 */}
      <div className="section-block">
        <div className="section-title"><Wrench size={15} /><h3>修复清单</h3><span className="section-hint">{record.repairPlan.length} 项建议 · 每项均绑定同编号权威源与相邻替代防护</span></div>
        {record.repairPlan.length === 0 ? (
          <div className="repair-empty" data-testid="repair-empty"><CircleCheck size={18} /><span>修复清单为空：全部碎片张量表摘要与优化器状态一致，无需修复。</span></div>
        ) : (
          <div className="repair-list">
            {record.repairPlan.map((action) => (
              <div key={action.id} className="repair-card" data-testid={`repair-${action.id}`}>
                <div className="repair-head">
                  <span className="repair-id">{action.id}</span>
                  <b>{action.title}</b>
                  <span className="badge badge-bad">{action.failureCode}</span>
                </div>
                <p className="repair-diagnosis">{action.diagnosis}</p>
                <div className="repair-source">
                  <Database size={13} />
                  <code className="mono">{action.source.location}</code>
                  <span className="badge badge-ok">权威同源 · {action.source.shardId}</span>
                </div>
                <ol className="repair-steps">
                  {action.steps.map((step, index) => <li key={index}><span>{index + 1}</span>{step}</li>)}
                </ol>
                <div className="guard-box">
                  <Ban size={15} />
                  <div>
                    <b>相邻分片替代防护</b>
                    <p>{action.guardNote}</p>
                    <div className="adj-evidence">
                      {action.adjacentDigestEvidence.map((evidence) => (
                        <span key={evidence.shardId} className={`adj-chip ${evidence.matchesExpected ? 'match' : 'mismatch'}`}>
                          {evidence.shardId} <code>{shortDigest(evidence.digest)}</code> {evidence.matchesExpected ? '摘要匹配' : '≠ 期望'}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
                {historyView ? (
                  <div className="repair-frozen">历史快照中的修复建议（只读；执行修复会生成新运行记录）</div>
                ) : (
                  <button type="button" className="repair-apply" onClick={() => onExecuteRepair(action)} data-testid={`apply-${action.id}`}>
                    <Wrench size={14} />执行权威修复并重新核验
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 三方交叉验证 */}
      <div className="section-block">
        <div className="section-title"><ShieldCheck size={15} /><h3>交叉验证：损坏摘要 × 缺失优化器 × 完整分片组</h3></div>
        <div className="xv-grid" data-testid="cross-validation">
          <div className="xv-card xv-bad">
            <div className="xv-card-head"><CircleX size={15} /><b>损坏张量摘要</b><span className="code-chip code-error">{record.crossValidation.corruptedTensorEvidence?.code ?? 'NONE'}</span></div>
            {record.crossValidation.corruptedTensorEvidence ? (
              <>
                <p>分片 <b>{record.crossValidation.corruptedTensorEvidence.shardId}</b> 的摘要块校验失败，扫描未中断，其余分片继续。</p>
                <dl className="kv">
                  <dt>期望</dt><dd><code>{shortDigest(record.crossValidation.corruptedTensorEvidence.expectedDigest)}</code></dd>
                  <dt>实测</dt><dd><code className="digest-bad">{shortDigest(record.crossValidation.corruptedTensorEvidence.observedDigest)}</code></dd>
                </dl>
              </>
            ) : <p>本次运行未发现张量摘要损坏。</p>}
          </div>
          <div className="xv-card xv-warn">
            <div className="xv-card-head"><CircleX size={15} /><b>缺失优化器状态</b><span className="code-chip code-error">{record.crossValidation.missingOptimizerEvidence?.code ?? 'NONE'}</span></div>
            {record.crossValidation.missingOptimizerEvidence ? (
              <>
                <p>分片 <b>{record.crossValidation.missingOptimizerEvidence.shardId}</b> 的 AdamW 状态缺失（清单 {record.crossValidation.missingOptimizerEvidence.expectedBytes} GB），其张量部分仍单独校验。</p>
                <dl className="kv">
                  <dt>优化器摘要</dt><dd><code>{shortDigest(record.crossValidation.missingOptimizerEvidence.expectedDigest)}</code></dd>
                  <dt>实测</dt><dd><code className="digest-bad">null</code></dd>
                </dl>
              </>
            ) : <p>本次运行优化器状态完整。</p>}
          </div>
          <div className="xv-card xv-ok">
            <div className="xv-card-head"><CircleCheck size={15} /><b>完整分片对照组</b><span className="code-chip code-pass">{record.crossValidation.completeShardIds.length} 个</span></div>
            <p>以下独立分片张量摘要与优化器状态全部一致，已确认并可进入恢复：</p>
            <div className="complete-chips">
              {record.crossValidation.completeShardIds.map((id) => <span key={id} className="complete-chip"><CircleCheck size={12} />{id}</span>)}
            </div>
          </div>
        </div>

        <div className={`guard-verdict ${record.crossValidation.noAdjacentSubstitution ? 'is-pass' : 'is-fail'}`} data-testid="guard-verdict">
          {record.crossValidation.noAdjacentSubstitution ? <ShieldCheck size={17} /> : <CircleX size={17} />}
          <div>
            <b>{record.crossValidation.noAdjacentSubstitution
              ? '修复建议交叉验证通过：未把相邻分片内容当作替代数据'
              : '交叉验证失败：修复计划存在跨分片替代风险'}</b>
            <p>{record.crossValidation.conclusion}</p>
            <p className="guard-meta">计划守卫违规 {record.crossValidation.guardViolations.length} 条 · 相邻替代探测 {record.crossValidation.probes.length} 组，拒绝 {record.crossValidation.probes.filter((probe) => probe.verdict === 'REJECTED_ADJACENT_SUBSTITUTION').length} 组 · 方法：{record.crossValidation.method}</p>
          </div>
        </div>

        <div className="table-wrap probe-table-wrap">
          <table className="probe-table">
            <thead><tr><th>修复目标</th><th>相邻候选</th><th>目标期望摘要</th><th>候选摘要</th><th>摘要比对</th><th>探测结论</th></tr></thead>
            <tbody>
              {record.crossValidation.probes.map((probe, index) => (
                <tr key={`${probe.targetShardId}-${probe.candidateShardId}-${index}`}>
                  <td><b>{probe.targetShardId}</b></td>
                  <td>{probe.candidateShardId}（相邻分片）</td>
                  <td className="mono">{shortDigest(probe.targetExpectedDigest)}</td>
                  <td className="mono">{shortDigest(probe.candidateDigest)}</td>
                  <td>{probe.digestMatch ? <span className="inline-ok">一致</span> : <span className="inline-bad">不一致</span>}</td>
                  <td><span className="badge badge-bad"><Ban size={11} />{probe.verdict === 'REJECTED_ADJACENT_SUBSTITUTION' ? '拒绝替代' : '通过'}</span></td>
                </tr>
              ))}
              {record.crossValidation.probes.length === 0 && (
                <tr><td colSpan={6} className="probe-empty">无故障分片，无需相邻替代探测（完整场景下守卫仍对空计划通过）。</td></tr>
              )}
            </tbody>
          </table>
        </div>

        <SubstitutionProbeBox key={record.id} record={record} />
      </div>
    </article>
  )
}
