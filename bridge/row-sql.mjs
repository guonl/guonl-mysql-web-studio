// 预览和实际执行共用语句结构。执行时所有数据通过 mysql2 绑定。
const quote = name => '`' + name.replace(/`/g, '``') + '`'
export function rowSql(target, row, literal) {
  const { kind = 'update', keys, changes, original = [] } = row
  const values = []
  const bind = value => {
    if (value !== null && !['number', 'string', 'boolean'].includes(typeof value)) throw new Error('不支持直接写入复合或二进制值')
    values.push(value)
    return literal ? literal(value) : '?'
  }
  const pair = ([name, value]) => quote(name) + ' = ' + bind(value)
  let sql
  if (kind === 'insert') {
    sql = 'INSERT INTO ' + target + ' (' + changes.map(([name]) => quote(name)).join(', ') +
      ') VALUES (' + changes.map(([, value]) => bind(value)).join(', ') + ')'
  } else {
    if (!keys.length) throw new Error('缺少主键')
    sql = kind === 'delete' ? 'DELETE FROM ' + target : 'UPDATE ' + target + ' SET ' + changes.map(pair).join(', ')
    const conditions = keys.map(pair)
    for (const [name, value] of original) {
      const binary = typeof value === 'string' ? 'BINARY ' : ''
      conditions.push(binary + quote(name) + ' <=> ' + binary + bind(value))
    }
    sql += ' WHERE ' + conditions.join(' AND ')
  }
  return { sql, values }
}
