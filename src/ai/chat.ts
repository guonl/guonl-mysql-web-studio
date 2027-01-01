import { activeCtx } from './prompts'
import { useStore } from '../core/store'
import { maskSql } from './diagnostics'
/* AI 对话发送流程：统一委托给 agent/loop 的 runAgentTurn（M2 起 Agent 循环处理工具调用） */
import { loadAiSettings, isConfigured } from './settings'
import { useAiStore } from './store'
import { runAgentTurn } from './agent/loop'

/**
 * 发送一条用户消息。
 * 未配置模型时打开设置弹窗并返回 false；忙碌中返回 false。
 */
export async function sendUserMessage(text: string, standalone = false): Promise<boolean> {
  const settings = loadAiSettings()
  if (!isConfigured(settings)) {
    const st = useAiStore.getState()
    st.setOpen(true) // 设置弹窗宿主于面板内，需先确保面板可见
    st.setSettingsOpen(true)
    return false
  }
  const ai = useAiStore.getState()
  if (ai.busy || ai.streaming) return false

  await runAgentTurn(text, standalone)
  return true
}

function needsPreview() {
  const cfg = useStore.getState().connections.find(c => c.id === activeCtx()?.connId)
  return !cfg || cfg.environment === 'production' || cfg.aiAccess === 'assist'
}

export function previewSqlRequest(command: string, sql: string) {
  if (!needsPreview()) return false
  const prompt = command === '/fix' ? '请分析以下 SQL 可能的报错原因并给出修复建议。原始错误信息已省略，可在发送前补充脱敏后的错误。'
    : command === '/optimize' ? '请分析以下 SQL 的性能问题并给出优化建议。' : '请逐段解释以下 SQL 的作用。'
  useAiStore.getState().prepareAnalysis(prompt + '\n' + maskSql(sql))
  return true
}

export async function requestAiFix(sql: string, error: string): Promise<void> {
  useAiStore.getState().setOpen(true)
  if (previewSqlRequest('/fix', sql)) return
  const text = `下面这条 SQL 执行报错了，请分析原因并给出修复后的 SQL：\n\n\`\`\`sql\n${sql}\n\`\`\`\n\n错误信息：\n\n\`\`\`\n${error}\n\`\`\``
  await sendUserMessage(text)
}

/**
 * 结果页签「让 AI 解读」入口（FR-24）：打开面板并发送列名 + 样本数据请求分析。
 * rows 为截断后的样本（每格已限长）。
 */
export async function requestAiReadout(args: {
  sql: string
  columns: string[]
  rows: unknown[][]
  rowCount: number
  truncated?: boolean
}): Promise<void> {
  useAiStore.getState().setOpen(true)
  const { sql, columns, rows, rowCount, truncated } = args
  if (needsPreview()) {
    useAiStore.getState().prepareAnalysis(['请分析 SQL 和结果结构，不推测未提供的值。', maskSql(sql),
      '列名：' + columns.join('、'), '已加载行数：' + rowCount + '（不包含数据样本）'].join('\n'))
    return
  }
  const sample = rows
    .map((r) => `| ${r.map((c) => (c == null ? 'NULL' : String(c))).join(' | ')} |`)
    .join('\n')
  const text = [
    '请解读下面这次查询的结果：说明数据整体情况、值得注意的值或异常，并用一两句业务视角总结。',
    '',
    '```sql',
    sql,
    '```',
    '',
    `列名：${columns.join('、')}`,
    `总行数：${rowCount}${truncated ? '（样本仅展示前几行）' : '（以下为全部行）'}`,
    '',
    sample || '（无数据行）',
  ].join('\n')
  await sendUserMessage(text)
}
