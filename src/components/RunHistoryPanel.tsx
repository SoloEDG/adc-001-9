import { ArrowRight, Check, CircleAlert, Clock3, GitBranch, Lock } from 'lucide-react'
import type { RunKind, RunRecord } from '../checkpoint.ts'

const RUN_KIND_LABEL: Record<RunKind, string> = {
  baseline: '基线核验',
  manual: '手动运行',
  'parameter-reverify': '参数修改后重验',
  repair: '权威修复后重验',
  reset: '重置场景',
}

function formatTime(iso: string): string {
  return iso.replace('T', ' ').replace(/\.\d+Z?$/, '').slice(0, 19)
}

export function RunHistoryPanel({ records, selectedId, onSelect }: {
  records: RunRecord[]
  selectedId: string | null
  onSelect: (id: string | null) => void
}) {
  const detail = records.find((record) => record.id === selectedId) ?? records[records.length - 1]
  const ordered = [...records].reverse()

  return (
    <article id="history" className="panel history-panel">
      <div className="panel-head">
        <div>
          <h2>运行记录（审计历史 · 只追加）</h2>
          <p>每条记录冻结源/目标拓扑版本、输入检查点摘要、已确认分片与失败阶段；新运行追加新记录，绝不覆盖历史。</p>
        </div>
        <div className="history-head-actions">
          <span className="tag">{records.length} RUNS · APPEND-ONLY</span>
          {selectedId && <button type="button" className="text-button" onClick={() => onSelect(null)}>查看最新</button>}
        </div>
      </div>

      <div className="rh-layout">
        <div className="rh-list" role="list" aria-label="运行记录列表" data-testid="run-history-list">
          {ordered.map((record) => (
            <button
              key={record.id}
              type="button"
              role="listitem"
              className={`rh-item ${record.id === detail.id ? 'selected' : ''}`}
              onClick={() => onSelect(record.id)}
              data-testid={`run-record-${record.id}`}
              aria-current={record.id === detail.id}
            >
              <div className="rh-item-top">
                <b>{record.id}</b>
                <span className={`rh-level lvl-${record.recoveryConclusion.level.toLowerCase()}`}>
                  {record.recoveryConclusion.level === 'RECOVERABLE' ? '可恢复' : record.recoveryConclusion.level === 'PARTIAL' ? '部分恢复' : '阻断'}
                </span>
              </div>
              <div className="rh-item-time"><Clock3 size={11} />{formatTime(record.createdAt)} · {RUN_KIND_LABEL[record.runKind]}</div>
              <div className="rh-item-meta">
                <span>确认 {record.confirmedShards.length}/{record.shardResults.length}</span>
                <span>失败阶段 {record.failedStages.length}</span>
                <span>{record.targetTopology.version}</span>
              </div>
            </button>
          ))}
        </div>

        <div className="rh-detail" data-testid="run-detail" key={detail.id}>
          <div className="rh-detail-head">
            <div>
              <b className="rh-detail-id">{detail.id}</b>
              <span className="rh-detail-time">{formatTime(detail.createdAt)} UTC · {RUN_KIND_LABEL[detail.runKind]}</span>
            </div>
            <span className={`badge ${detail.recoveryConclusion.level === 'RECOVERABLE' ? 'badge-ok' : detail.recoveryConclusion.level === 'PARTIAL' ? 'badge-warn' : 'badge-bad'}`}>
              {detail.recoveryConclusion.label}
            </span>
          </div>
          <p className="rh-scenario">{detail.scenarioLabel}</p>

          <section className="rh-section">
            <h4><GitBranch size={13} />源与目标拓扑版本</h4>
            <div className="topo-version-cards">
              <div className="topo-version-card src">
                <span className="tvc-role">SOURCE · 源拓扑</span>
                <b>{detail.sourceTopology.version}</b>
                <small>{detail.sourceTopology.nodeCount} 节点 · {detail.sourceTopology.partitioned ? '参数分片' : '全量复制'} · {detail.sourceTopology.capacityPerNode} GB/节点</small>
                <code>fp {detail.sourceTopology.fingerprint}</code>
              </div>
              <ArrowRight size={16} className="tvc-arrow" />
              <div className="topo-version-card dst">
                <span className="tvc-role">TARGET · 目标拓扑</span>
                <b>{detail.targetTopology.version}</b>
                <small>{detail.targetTopology.nodeCount} 节点 · {detail.targetTopology.partitioned ? '参数分片' : '全量复制'} · {detail.targetTopology.capacityPerNode} GB/节点</small>
                <code>fp {detail.targetTopology.fingerprint} · 容量 {detail.capacityOk ? '通过' : '溢出'}</code>
              </div>
            </div>
          </section>

          <section className="rh-section">
            <h4><Lock size={13} />输入检查点摘要</h4>
            <dl className="rh-kv">
              <dt>检查点</dt><dd>{detail.inputCheckpointSummary.checkpointId} · global step {detail.inputCheckpointSummary.step.toLocaleString('en-US')}</dd>
              <dt>规模</dt><dd>{detail.inputCheckpointSummary.shardCount} 分片 · 张量 {detail.inputCheckpointSummary.tensorGb} GB · 优化器 {detail.inputCheckpointSummary.optimizerGb} GB · 合计 {detail.inputCheckpointSummary.totalGb} GB</dd>
              <dt>清单聚合摘要</dt><dd><code>{detail.inputCheckpointSummary.manifestTensorDigest}</code></dd>
              <dt>实测聚合摘要</dt><dd><code className={detail.inputCheckpointSummary.manifestTensorDigest === detail.inputCheckpointSummary.observedTensorDigest ? '' : 'digest-bad'}>{detail.inputCheckpointSummary.observedTensorDigest}</code></dd>
              <dt>故障签名</dt><dd><code>{detail.inputCheckpointSummary.faultSignature}</code></dd>
            </dl>
          </section>

          <section className="rh-section">
            <h4><Check size={13} />已确认分片（允许进入恢复状态）</h4>
            <div className="rh-shard-chips">
              {detail.confirmedShards.map((id) => <span key={id} className="rh-chip ok"><Check size={11} />{id}</span>)}
              {detail.blockedShards.map((id) => <span key={id} className="rh-chip bad"><CircleAlert size={11} />{id}（禁止恢复）</span>)}
            </div>
            <p className="rh-note">不完整参数组：{detail.incompleteGroups.length ? detail.incompleteGroups.join('、') : '无'}</p>
          </section>

          <section className="rh-section">
            <h4><CircleAlert size={13} />失败阶段（{detail.failedStages.length}）</h4>
            {detail.failedStages.length === 0 ? (
              <div className="rh-no-failure">全部 7 个阶段通过，无失败阶段。</div>
            ) : (
              <ul className="rh-failed-stages">
                {detail.failedStages.map((stage) => (
                  <li key={stage.code} data-testid={`failed-stage-${stage.code}`}>
                    <div className="rh-stage-head"><b>{stage.label}</b><code>{stage.code}</code></div>
                    <ul>
                      {stage.findings.map((finding, index) => (
                        <li key={index}>
                          {finding.shardId ? <span className="rh-ref">{finding.shardId}</span> : finding.groupId ? <span className="rh-ref group">{finding.groupId}</span> : null}
                          <code className="rh-code">{finding.code}</code>
                          <span>{finding.message}</span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rh-section rh-footer-section">
            <h4>修复与交叉验证</h4>
            <p className="rh-note">
              修复清单 {detail.repairPlan.length} 项 · 计划守卫 {detail.crossValidation.planGuardPassed ? '通过' : '违规'} ·
              相邻替代探测 {detail.crossValidation.probes.length} 组全部拒绝 = {detail.crossValidation.noAdjacentSubstitution ? '是' : '否'}
            </p>
            <p className="rh-conclusion-text">{detail.recoveryConclusion.blockers.length ? detail.recoveryConclusion.blockers.join('；') : '无阻断项，恢复结论为可完整恢复。'}</p>
          </section>
        </div>
      </div>
    </article>
  )
}
