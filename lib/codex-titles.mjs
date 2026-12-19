/** Read local Codex display titles once per import/catalog request. Never writes. */
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const usable = value => typeof value === 'string' && value.trim().length > 0

export function readCodexTitles(codexHome) {
  const titles = new Map()
  try {
    for (const line of readFileSync(join(codexHome, 'session_index.jsonl'), 'utf8').split('\n')) {
      try {
        const row = JSON.parse(line)
        if (typeof row.id === 'string' && usable(row.thread_name)) titles.set(row.id, row.thread_name)
      } catch { /* A partial or malformed line must not hide other entries. */ }
    }
  } catch { /* The index is optional. */ }

  const path = join(codexHome, 'state_5.sqlite')
  if (!existsSync(path)) return titles
  let db
  try {
    // The desktop host supplies native SQLite; Node 20 can use the same CLI
    // already used by the reverse exporter. Both paths open read-only.
    let DatabaseSync
    try { ({ DatabaseSync } = require('node:sqlite')) } catch {}
    if (DatabaseSync) db = new DatabaseSync(path, { readOnly: true })
    const query = sql => db ? db.prepare(sql).all() : JSON.parse(execFileSync('sqlite3', [
      '-readonly', '-json', path, sql,
    ], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }) || '[]')
    const columns = new Set(query('PRAGMA table_info(threads)').map(row => row.name))
    if (!columns.has('id')) return titles
    const fields = ['name', 'title'].filter(key => columns.has(key))
    if (fields.length === 0) return titles
    for (const row of query(`SELECT id, ${fields.join(', ')} FROM threads`)) {
      const title = fields.map(key => row[key]).find(usable)
      if (typeof row.id === 'string' && title !== undefined) titles.set(row.id, title)
    }
  } catch { /* Missing CLI, locked/unsupported DB: retain index/rollout fallbacks. */ }
  finally { db?.close() }
  return titles
}

/** Lightweight catalog only. Actual import still reads and validates every source event. */
export function readCodexCatalogIndex(codexHome) {
  const index = new Map()
  const path = join(codexHome, 'state_5.sqlite')
  if (!existsSync(path)) return index
  let db
  try {
    let DatabaseSync
    try { ({ DatabaseSync } = require('node:sqlite')) } catch {}
    if (DatabaseSync) db = new DatabaseSync(path, { readOnly: true })
    const query = sql => db ? db.prepare(sql).all() : JSON.parse(execFileSync('sqlite3', ['-readonly', '-json', path, sql],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }) || '[]')
    const columns = new Set(query('PRAGMA table_info(threads)').map(row => row.name))
    if (!['id', 'rollout_path', 'cwd', 'source', 'created_at', 'updated_at', 'title'].every(k => columns.has(k))) return index
    const fields = ['id', 'rollout_path', 'cwd', 'source', 'created_at', 'updated_at', 'title', 'name', 'created_at_ms', 'updated_at_ms', 'recency_at_ms', 'recency_at', 'model', 'reasoning_effort', 'model_provider'].filter(k => columns.has(k))
    for (const row of query(`SELECT ${fields.join(', ')} FROM threads`)) {
      if (typeof row.id !== 'string' || typeof row.rollout_path !== 'string') continue
      let source = row.source
      try { source = JSON.parse(source) } catch {}
      // Unknown source shapes fall back to the rollout reader for lineage.
      if (typeof source !== 'string' && !(source && typeof source === 'object' && source.subagent)) continue
      const parent = source?.subagent?.thread_spawn?.parent_thread_id
      index.set(row.rollout_path.replace(/\.zst$/u, ''), {
        header: { id: row.id, cwd: row.cwd, title: usable(row.name) ? row.name : row.title,
          model: usable(row.model) ? row.model : undefined, reasoningEffort: usable(row.reasoning_effort) ? row.reasoning_effort : undefined, modelProvider: usable(row.model_provider) ? row.model_provider : undefined, createdAt: row.created_at_ms ?? row.created_at * 1000, ...(parent ? { parentThreadId: parent } : {}) },
        lastTime: row.recency_at_ms > 0 ? row.recency_at_ms : row.recency_at > 0 ? row.recency_at * 1000 : row.updated_at_ms ?? row.updated_at * 1000,
        messages: [],
      })
    }
  } catch { /* Old/locked databases keep the existing rollout fallback. */ }
  finally { db?.close() }
  return index
}
