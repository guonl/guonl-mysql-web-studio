export const READ_ONLY_ERROR = '该连接为只读模式，仅允许查询和查看元数据'
export function isReadOnly(cfg) {
  return cfg?.environment === 'production' || cfg?.readOnly === true
}

// 保留关键字和语句边界，忽略普通注释和字面量。可执行注释和未知语法一律拒绝。
export function permitsRead(sql) {
  const text = sql.replace(/'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|\\[\s\S]|[^"\\])*"|`(?:``|[^`])*`|--(?=\s)[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g,
    token => /^\/\*(?:!|M!)/i.test(token) ? ' ; ; ' : /^['"`]/.test(token) ? ' ? ' : ' ')
    .trim().replace(/;$/, '').trim()
  if (!text || /[;'"`]|:=|\/\*/.test(text)) return false
  if (/^(?:SHOW|DESC|DESCRIBE|USE)\b/i.test(text)) return true
  if (!/^(?:SELECT|WITH|TABLE|VALUES|EXPLAIN\s+(?:FORMAT\s*=\s*\w+\s+)?(?:SELECT|WITH))\b/i.test(text)) return false
  return !/\b(?:UPDATE|INSERT|REPLACE\s+INTO|DELETE|INTO|OUTFILE|DUMPFILE|LOCK|FOR\s+SHARE|PROCEDURE)\b|\b(?:GET_LOCK|RELEASE_LOCK|RELEASE_ALL_LOCKS|LOAD_FILE)\s*\(/i.test(text)
}

export function assertReadable(cfg, sql) {
  if (isReadOnly(cfg) && (!sql || !permitsRead(sql))) throw new Error(READ_ONLY_ERROR)
}
