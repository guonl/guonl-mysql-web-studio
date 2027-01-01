import type { MonitorRow } from '../core/monitor'
import { splitStatements } from '../core/sql'
import { permitsRead } from '../../bridge/policy.mjs'
import { classifySql, riskLabel } from './agent/guard'
import { ensureConnected } from '../core/connOps'
import { useStore } from '../core/store'
import { activeCtx } from './prompts'
import { aiMode } from '../core/environment'

// 诊断材料仅生成本地草稿，保留标识符以便判断索引，发送前需要用户检查。
export function maskSql(sql: string) {
  return sql.replace(/`(?:``|[^`])*`|'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|\\[\s\S]|[^"\\])*"|--(?=\s)[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|\b(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b/gi,
    token => token.startsWith('`') ? token : /^(?:--|#|\/\*)/.test(token) ? ' ' : '?').slice(0,6000)
}

export function diagnosticPrompt(row: MonitorRow, digest: boolean) {
  return [
    '请分析下面的 MySQL 慢查询。给出可能瓶颈、索引建议、等价改写和验证步骤。标明哪些判断需要 EXPLAIN 才能确认。不要执行 SQL。',
    digest ? `执行 ${row.count} 次，平均 ${row.avg} ms，最大 ${row.ms} ms，累计扫描 ${row.scanned} 行。`
      : `耗时 ${row.ms} ms，扫描行数 ${row.scanned ?? '未知'}。`,
    'SQL 模板（? 表示参数）', maskSql(row.sql),
  ].join('\n')
}

export function riskReview(sql: string) {
  return splitStatements(sql).map((stmt,i) => {
    const report = classifySql(stmt)
    return `第 ${i+1} 条 · ${riskLabel(report.level)}\n${report.features.join('、') || '未命中额外风险规则'}`
  }).join('\n\n')
}

export async function planDraft(sql: string) {
  const ctx = activeCtx()
  const cfg = useStore.getState().connections.find(c => c.id === ctx?.connId)
  if (!cfg || cfg.type === 'demo' || aiMode(cfg) === 'assist') throw new Error('请选用允许查询的真实 MySQL 连接')
  const statements = splitStatements(sql)
  if (statements.length !== 1 || !/^\s*(SELECT|WITH)\b/i.test(statements[0]) || !permitsRead(statements[0])) {
    throw new Error('执行计划只支持编辑器内单条只读 SELECT 或 WITH 查询')
  }
  const ad = await ensureConnected(cfg)
  if (!useStore.getState().connections.includes(cfg) || activeCtx()?.connId !== ctx?.connId || activeCtx()?.schema !== ctx?.schema) throw new Error('连接或库已改变')
  const result = await ad.execute('EXPLAIN ' + statements[0], ctx?.schema, 50)
  const fields = result.columns.map(c => c.name)
  return ['请根据实际 MySQL 执行计划分析扫描方式、索引选择、预估行数和额外排序。给出可验证的优化建议，不要直接执行。',
    maskSql(statements[0]), fields.join(' | '), ...result.rows.slice(0,50).map(row => row.join(' | '))].join('\n')
}
