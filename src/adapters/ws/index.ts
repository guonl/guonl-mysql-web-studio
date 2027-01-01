/* 真实 MySQL 适配器：经内嵌 Vite 桥接器连接（SQL 由桥接端 mysql2 执行，WS 传 JSON） */

import type { ColumnMeta, RowBatch, ConnectionConfig, DriverAdapter, ExecResult, IndexMeta, TableMeta } from '../../core/types'
import { defaultBridgeUrl } from '../../core/storage'
import { useStore } from '../../core/store'
import { MysqlClient } from './client'

/** 标识符加反引号并转义 */
const qi = (s: string) => '`' + s.replace(/`/g, '``') + '`'

export class WsAdapter implements DriverAdapter {
  kind = 'ws' as const
  private cfg: ConnectionConfig
  private client = new MysqlClient()
  /** 单会话串行队列：避免同一连接上命令交错 */
  private chain: Promise<unknown> = Promise.resolve()

  constructor(cfg: ConnectionConfig, onLost?: () => void) {
    this.cfg = cfg
    /* 会话意外断开（桥接器重启 / 网络中断）：立即把运行时状态标回 disconnected，
       让后续 ensureConnected 走真正的重连，而不是带着「已连接」的旧状态直接执行 */
    this.client.setOnUnexpectedClose(onLost ?? (() => {
      useStore.getState().setRuntime(cfg.id, { status: 'disconnected', error: '与桥接器的会话已断开，执行时将自动重连' })
    }))
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch(() => { /* 队列继续 */ })
    return next
  }

  async connect(): Promise<{ serverVersion?: string }> {
    const { host = '127.0.0.1', port = 3306 } = this.cfg
    /* 桥接地址留空时：Web 模式连同源内置桥接器，插件模式连本机独立桥接器 */
    const wsUrl = this.cfg.wsUrl || defaultBridgeUrl()

    try {
      const { serverVersion } = await this.client.connect(wsUrl, {
        host, port,
        user: this.cfg.user ?? 'root',
        password: this.cfg.password ?? '',
        database: this.cfg.database,
        environment: this.cfg.environment, readOnly: this.cfg.readOnly,
      })
      return { serverVersion }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (/using password: NO/i.test(msg)) {
        throw new Error(`${msg} —— 密码未随连接发送，请编辑该连接填写密码（未勾选「记住密码」时，刷新页面后需重新填写）`)
      }
      throw e
    }
  }

  async ping(): Promise<void> {
    await this.enqueue(() => this.client.query('SELECT 1'))
  }

  close(): Promise<void> {
    this.client.close()
    return Promise.resolve()
  }

  execute(sql: string, schema?: string, maxRows?: number): Promise<ExecResult> {
    return this.enqueue(() => this.client.query(sql, schema, maxRows))
  }

  cancel() { return this.client.cancel() }

  saveRows(batch: RowBatch): Promise<void> {
    return this.enqueue(() => this.client.saveRows(batch))
  }

  async listSchemas(): Promise<string[]> {
    const r = await this.execute(
      "SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME",
    )
    return r.rows.map((row) => String(row[0]))
  }

  async listTables(schema: string): Promise<TableMeta[]> {
    const r = await this.execute(
      `SELECT TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_ROWS, TABLE_COMMENT
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = '${schema.replace(/'/g, "''")}'
       ORDER BY TABLE_NAME`,
    )
    return r.rows.map((row) => ({
      name: String(row[0]),
      type: row[1] === 'VIEW' ? 'VIEW' : 'TABLE',
      engine: row[2] == null ? undefined : String(row[2]),
      rowsApprox: row[3] == null ? undefined : Number(row[3]) || 0,
      comment: row[4] == null ? '' : String(row[4]),
    }))
  }

  async getColumns(schema: string, table: string): Promise<ColumnMeta[]> {
    const esc = (s: string) => s.replace(/'/g, "''")
    const r = await this.execute(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT, CHARACTER_SET_NAME, COLLATION_NAME
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = '${esc(schema)}' AND TABLE_NAME = '${esc(table)}'
       ORDER BY ORDINAL_POSITION`,
    )
    return r.rows.map((row) => ({
      name: String(row[0]),
      type: String(row[1]),
      nullable: row[2] === 'YES',
      key: (row[3] as ColumnMeta['key']) || '',
      defaultValue: row[4] == null ? null : String(row[4]),
      extra: row[5] == null ? '' : String(row[5]),
      comment: row[6] == null ? '' : String(row[6]),
      charset: row[7] == null ? undefined : String(row[7]),
      collation: row[8] == null ? undefined : String(row[8]),
    }))
  }

  /** 一次性取回整 schema 全部表的列（单条 SQL），避免逐表查询造成请求风暴 */
  async getSchemaColumns(schema: string): Promise<Record<string, ColumnMeta[]>> {
    const r = await this.execute(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = '${schema.replace(/'/g, "''")}'
       ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    )
    const out: Record<string, ColumnMeta[]> = {}
    for (const row of r.rows) {
      const table = String(row[0])
      ;(out[table] ??= []).push({
        name: String(row[1]),
        type: String(row[2]),
        nullable: row[3] === 'YES',
        key: (row[4] as ColumnMeta['key']) || '',
        defaultValue: row[5] == null ? null : String(row[5]),
        extra: row[6] == null ? '' : String(row[6]),
        comment: row[7] == null ? '' : String(row[7]),
      })
    }
    return out
  }

  async getPK(schema: string, table: string): Promise<string[]> {
    const esc = (s: string) => s.replace(/'/g, "''")
    const r = await this.execute(
      `SELECT COLUMN_NAME
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE CONSTRAINT_NAME = 'PRIMARY'
         AND TABLE_SCHEMA = '${esc(schema)}' AND TABLE_NAME = '${esc(table)}'
       ORDER BY ORDINAL_POSITION`,
    )
    return r.rows.map((row) => String(row[0]))
  }

  /** 表的二级索引（不含 PRIMARY）；来自 information_schema.STATISTICS，按索引名分组聚合 */
  async getIndexes(schema: string, table: string): Promise<IndexMeta[]> {
    const esc = (s: string) => s.replace(/'/g, "''")
    const r = await this.execute(
      `SELECT INDEX_NAME, NON_UNIQUE, INDEX_TYPE, COLUMN_NAME, SEQ_IN_INDEX, SUB_PART, COLLATION
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = '${esc(schema)}' AND TABLE_NAME = '${esc(table)}'
         AND INDEX_NAME <> 'PRIMARY'
       ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    )
    const out: IndexMeta[] = []
    const byName = new Map<string, IndexMeta>()
    // 混合函数索引不能只重建普通列，整条索引交给 SQL 编辑器处理。
    const unsupported = new Set(r.rows.filter(row => row[3] == null || row[2] === 'SPATIAL').map(row => row[0]))
    for (const row of r.rows) {
      if (unsupported.has(row[0])) continue /* MySQL 8.0 函数索引行 COLUMN_NAME 为 null，跳过 */
      const name = String(row[0])
      let ix = byName.get(name)
      if (!ix) {
        ix = {
          name,
          kind: String(row[2]) === 'FULLTEXT' ? 'FULLTEXT' : Number(row[1]) === 0 ? 'UNIQUE' : 'INDEX',
          cols: [],
        }
        byName.set(name, ix)
        out.push(ix)
      }
      ix.cols.push(String(row[3]) + (row[5] ? '(' + row[5] + ')' : '') + (row[6] === 'D' ? ' DESC' : ''))
    }
    return out
  }

  async showCreateTable(schema: string, table: string): Promise<string> {
    const r = await this.execute(`SHOW CREATE TABLE ${qi(schema)}.${qi(table)}`)
    return r.rows[0] ? String(r.rows[0][1]) : ''
  }
}
