// SSR 冒烟：用 esbuild 打包后在 Node 中 renderToString，验证首屏渲染无运行时错误且包含关键验收文本。
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'
import { App } from '../src/App.tsx'

const html = renderToString(createElement(App))
const required = [
  '弹性检查点迁移与完整性核验',
  '分片完整性核验与修复清单',
  '修复清单',
  '参数组完整性汇总',
  '不完整',
  '交叉验证',
  '运行记录（审计历史 · 只追加）',
  'SRC-TOPO-v3',
  'DST-TOPO-r1',
  'checkpoint-48200',
  'TENSOR_SUMMARY_CORRUPT',
  'OPTIMIZER_STATE_MISSING',
  'PG-DEC-LOW',
  'PG-DEC-HIGH',
  '拒绝替代',
  '相邻分片不能作为替代数据',
  '相邻分片替代防护',
  'RUN-0001',
  '已确认分片（允许进入恢复状态）',
  '失败阶段',
  '运行完整性检查',
]
const missing = required.filter((text) => !html.includes(text))
console.log('SSR html length:', html.length)
if (missing.length) {
  console.error('MISSING TEXT:', missing)
  process.exit(1)
}
console.log('All', required.length, 'required strings present in SSR output')
// 关键 data-testid
for (const tid of ['conclusion-banner', 'shard-row-S2', 'shard-row-S4', 'group-PG-DEC-LOW', 'repair-R-S2-TENSOR', 'guard-verdict', 'substitution-probe', 'run-history-list', 'run-record-RUN-0001', 'topology-version-strip', 'scenario-bar']) {
  if (!html.includes(`data-testid="${tid}"`)) {
    console.error('MISSING TESTID:', tid)
    process.exit(1)
  }
}
console.log('All key data-testid present')
