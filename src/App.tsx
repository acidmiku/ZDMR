import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import './App.css'
import nyanCatUrl from './assets/nyan_cat.png'
import type { AddDownloadsRequest, DownloadProgressUpdate, DownloadRecord, NewBatchRequest, RulesSnapshot, SettingsSnapshot, UpdateCheckResult } from './types'

const EVENT_PROGRESS_BATCH = 'zdmr://progress_batch'
const EVENT_DOWNLOADS_CHANGED = 'zdmr://downloads_changed'

const APP_VERSION = '0.1.5'

function parseUrlsFromText(text: string): string[] {
  const parts = text
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const out: string[] = []
  for (const p of parts) {
    try {
      const u = new URL(p)
      if (u.protocol === 'http:' || u.protocol === 'https:') out.push(u.toString())
    } catch {
      // ignore
    }
  }
  return Array.from(new Set(out))
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s'
  return `${formatBytes(bps)}/s`
}

function formatStatusbarSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s'
  return formatSpeed(bps)
}

function formatEta(seconds?: number | null): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '—'
  const s = Math.floor(seconds)
  const m = Math.floor(s / 60)
  const h = Math.floor(m / 60)
  const ss = s % 60
  const mm = m % 60
  if (h > 0) return `${h}h ${mm}m`
  if (m > 0) return `${m}m ${ss}s`
  return `${ss}s`
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const h = Math.floor(m / 60)
  const ss = s % 60
  const mm = m % 60
  if (h > 0) return `${h}h ${mm}m`
  if (m > 0) return `${m}m ${ss}s`
  return `${ss}s`
}

function tookText(d: DownloadRecord): string {
  if (!d.started_at || !d.completed_at) return 'took —'
  const a = Date.parse(d.started_at)
  const b = Date.parse(d.completed_at)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 'took —'
  return `took ${formatDuration((b - a) / 1000)}`
}

function isActive(status: string) {
  return status === 'DOWNLOADING' || status === 'QUEUED'
}

function MenuItem(props: { label: string; underlineIdx?: number; onClick?: () => void; disabled?: boolean }) {
  const { label, underlineIdx = 0, onClick, disabled } = props
  const before = label.slice(0, underlineIdx)
  const u = label.charAt(underlineIdx)
  const after = label.slice(underlineIdx + 1)
  return (
    <button className="menuItem" onClick={onClick} disabled={disabled}>
      {before}
      <u>{u}</u>
      {after}
    </button>
  )
}

export default function App() {
  const [downloads, setDownloads] = useState<DownloadRecord[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filter, setFilter] = useState<'ALL' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'ERROR'>('ALL')
  const [progressById, setProgressById] = useState<Record<string, DownloadProgressUpdate>>({})
  const progressRef = useRef(progressById)
  progressRef.current = progressById
  const downloadsRef = useRef(downloads)
  downloadsRef.current = downloads
  const selectedIdRef = useRef(selectedId)
  selectedIdRef.current = selectedId

  const [settingsOpen, setSettingsOpen] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const modalOpenRef = useRef(false)
  modalOpenRef.current = settingsOpen || batchOpen

  const [settings, setSettings] = useState<SettingsSnapshot | null>(null)
  const [rules, setRules] = useState<RulesSnapshot | null>(null)

  async function refreshDownloads() {
    const list = await invoke<DownloadRecord[]>('cmd_list_downloads')
    setDownloads(list)
    const sid = selectedIdRef.current
    if (sid && !list.some((d) => d.id === sid)) setSelectedId(null)
    const active = new Set(list.filter((d) => d.status === 'DOWNLOADING' || d.status === 'QUEUED').map((d) => d.id))
    setProgressById((prev) => {
      const next: Record<string, DownloadProgressUpdate> = {}
      for (const [id, v] of Object.entries(prev)) {
        if (active.has(id)) next[id] = v
      }
      return next
    })
  }

  async function refreshSettingsAndRules() {
    const s = await invoke<SettingsSnapshot>('cmd_get_settings')
    const r = await invoke<RulesSnapshot>('cmd_list_rules')
    setSettings(s)
    setRules(r)
  }

  async function clearCompleted() {
    await invoke('cmd_clear_completed_downloads')
    await refreshDownloads()
    setSelectedId(null)
  }

  async function openSettings() {
    await refreshSettingsAndRules()
    setSettingsOpen(true)
  }

  useEffect(() => {
    refreshDownloads()
    refreshSettingsAndRules()

    const unsubs: Array<() => void> = []

    listen<DownloadProgressUpdate[]>(EVENT_PROGRESS_BATCH, (e) => {
      const batch = e.payload ?? []
      if (batch.length === 0) return
      setProgressById((prev) => {
        const next = { ...prev }
        for (const u of batch) next[u.id] = u
        return next
      })
    }).then((unsub) => unsubs.push(unsub))

    listen(EVENT_DOWNLOADS_CHANGED, () => {
      refreshDownloads()
    }).then((unsub) => unsubs.push(unsub))

    const onPaste = (ev: ClipboardEvent) => {
      if (modalOpenRef.current) return
      const t = ev.target as HTMLElement | null
      if (t) {
        const tag = t.tagName?.toLowerCase()
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return
        if (t.isContentEditable) return
        if (t.closest?.('input,textarea,select,[contenteditable="true"]')) return
      }
      const text = ev.clipboardData?.getData('text') ?? ''
      const urls = parseUrlsFromText(text)
      if (urls.length === 0) return
      ev.preventDefault()
      const req: AddDownloadsRequest = { urls }
      invoke('cmd_add_downloads', { req })
        .then(() => refreshDownloads())
        .catch(() => {})
    }
    window.addEventListener('paste', onPaste)

    const onKeyDown = (ev: KeyboardEvent) => {
      const sid = selectedIdRef.current
      if ((ev.key === 'Delete' || ev.key === 'Backspace') && sid) {
        const d = downloadsRef.current.find((x) => x.id === sid)
        if (!d) return
        const p = progressRef.current[sid]
        const status = p?.status ?? d.status
        if (isActive(status)) {
          const ok = window.confirm('Delete this active download?')
          if (!ok) return
        }
        invoke('cmd_delete_download', { id: sid }).catch(() => {})
      }
    }
    window.addEventListener('keydown', onKeyDown)

    return () => {
      for (const u of unsubs) u()
      window.removeEventListener('paste', onPaste)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  useEffect(() => {
    const theme = settings?.theme ?? 'dark'
    document.documentElement.dataset.theme = theme
  }, [settings?.theme])

  useEffect(() => {
    const skin = settings?.skin ?? 'modern'
    document.documentElement.dataset.skin = skin
  }, [settings?.skin])

  const skin = settings?.skin ?? 'modern'

  const rows = useMemo(() => {
    return downloads.map((d) => {
      const p = progressById[d.id]
      const bytes = p?.bytes_downloaded ?? d.bytes_downloaded
      const total = p?.content_length ?? d.content_length ?? undefined
      const pct = total && total > 0 ? Math.min(1, Math.max(0, bytes / total)) : 0
      return { d, p, bytes, total, pct }
    })
  }, [downloads, progressById])

  const filteredRows = useMemo(() => {
    if (filter === 'ALL') return rows
    if (filter === 'ACTIVE') return rows.filter((r) => r.p?.status ? isActive(r.p.status) : isActive(r.d.status))
    return rows.filter((r) => (r.p?.status ?? r.d.status) === filter)
  }, [rows, filter])

  const statusSummary = useMemo(() => {
    const counts = { QUEUED: 0, DOWNLOADING: 0, PAUSED: 0, COMPLETED: 0, ERROR: 0 }
    for (const d of downloads) counts[d.status]++
    let totalBps = 0
    for (const d of downloads) {
      const p = progressById[d.id]
      if (!p) continue
      if (p.status === 'DOWNLOADING') totalBps += p.speed_bps
    }
    return { counts, totalBps }
  }, [downloads, progressById])

  const selected = useMemo(() => {
    if (!selectedId) return null
    const d = downloads.find((x) => x.id === selectedId) ?? null
    if (!d) return null
    const p = progressById[d.id] ?? null
    const bytes = p?.bytes_downloaded ?? d.bytes_downloaded
    const total = p?.content_length ?? d.content_length ?? null
    const pct = total && total > 0 ? Math.min(1, Math.max(0, bytes / total)) : 0
    return { d, p, bytes, total, pct }
  }, [downloads, progressById, selectedId])

  const overallLamp =
    statusSummary.counts.ERROR > 0
      ? 'err'
      : statusSummary.counts.DOWNLOADING > 0
        ? 'on'
        : statusSummary.counts.PAUSED > 0
          ? 'warn'
          : 'idle'

  const overallLabel =
    statusSummary.counts.DOWNLOADING > 0
      ? 'Transferring'
      : statusSummary.counts.QUEUED > 0
        ? 'Queued'
        : statusSummary.counts.ERROR > 0
          ? 'Attention required'
          : 'Ready'

  return (
    <div className="shell" data-has-selection={selected ? 'true' : 'false'}>
      <div className="titlebar" aria-hidden="true">
        <div className="titlebarDot" />
        <div className="titlebarCaption">
          Z-DMR — Download Manager <span style={{ opacity: 0.7 }}>· enterprise transfer utility</span>
        </div>
        <div className="titlebarBadge">build {APP_VERSION}</div>
      </div>

      <div className="menubar" role="menubar" aria-label="Application menu">
        <MenuItem label="File" onClick={() => setBatchOpen(true)} />
        <MenuItem label="Edit" underlineIdx={0} onClick={() => { /* decorative */ }} />
        <MenuItem label="View" underlineIdx={0} onClick={() => { /* decorative */ }} />
        <MenuItem label="Tools" underlineIdx={0} onClick={() => { openSettings() }} />
        <MenuItem label="Help" underlineIdx={0} onClick={() => window.alert(`Z-DMR ${APP_VERSION}\nEnterprise transfer utility.\n\nPaste a URL anywhere in the main window to queue a download.\nRight-click a row for per-item actions.`)} />
      </div>

      <div className="toolbar" role="toolbar" aria-label="Primary toolbar">
        <button className="tbtn" onClick={() => setBatchOpen(true)}>
          <span className="tbtnIcon">+</span>
          New Batch...
        </button>
        <button className="tbtn" onClick={openSettings}>
          <span className="tbtnIcon">⚙</span>
          Settings...
        </button>
        <span className="sep" />
        <button className="tbtn" onClick={clearCompleted} disabled={statusSummary.counts.COMPLETED === 0}>
          <span className="tbtnIcon">×</span>
          Clear Completed
        </button>
        <button className="tbtn" onClick={() => refreshDownloads()}>
          <span className="tbtnIcon">↻</span>
          Refresh
        </button>
        <span className="sep" />
        <button
          className="tbtn"
          disabled={!selected}
          onClick={() => {
            if (!selected) return
            const status = selected.p?.status ?? selected.d.status
            if (status === 'PAUSED') invoke('cmd_resume_download', { id: selected.d.id }).catch(() => {})
            else invoke('cmd_pause_download', { id: selected.d.id }).catch(() => {})
          }}
        >
          <span className="tbtnIcon iconPause" aria-hidden="true" />
          Pause / Resume
        </button>
        <button
          className="tbtn"
          disabled={!selected}
          onClick={() => {
            if (!selected) return
            invoke('cmd_retry_download', { id: selected.d.id }).catch(() => {})
          }}
        >
          <span className="tbtnIcon">↻</span>
          Retry
        </button>

        <div className="spacer" />

        <div className="statusMono" style={{ color: 'var(--muted)' }}>
          {rows.length} item{rows.length === 1 ? '' : 's'} · {formatStatusbarSpeed(statusSummary.totalBps)}
        </div>
      </div>

      <aside className="rail" aria-label="Task pane">
        <div className="taskgroup">
          <div className="taskgroupHeader">
            <span className="chev">▼</span>
            Download Tasks
          </div>
          <div className="taskgroupBody">
            <button className="taskLink" onClick={() => setBatchOpen(true)}>New batch download...</button>
            <button className="taskLink" onClick={openSettings}>Configure preferences...</button>
            <button
              className="taskLink"
              onClick={clearCompleted}
              disabled={statusSummary.counts.COMPLETED === 0}
              style={statusSummary.counts.COMPLETED === 0 ? { color: 'var(--muted-2)', textDecoration: 'none', cursor: 'not-allowed' } : undefined}
            >
              Clear completed items
            </button>
            <button className="taskLink" onClick={() => refreshDownloads()}>Refresh queue</button>
            <button className="taskLink" onClick={() => invoke('cmd_open_logs_folder').catch(() => {})}>Open log directory</button>
          </div>
        </div>

        <div className="taskgroup">
          <div className="taskgroupHeader">
            <span className="chev">▼</span>
            Statistics
          </div>
          <div className="taskgroupBody">
            <dl className="taskKV">
              <dt>Throughput</dt>
              <dd>{formatStatusbarSpeed(statusSummary.totalBps)}</dd>
              <dt>Active</dt>
              <dd className={statusSummary.counts.DOWNLOADING > 0 ? 'ok' : ''}>{statusSummary.counts.DOWNLOADING}</dd>
              <dt>Queued</dt>
              <dd className={statusSummary.counts.QUEUED > 0 ? 'warn' : ''}>{statusSummary.counts.QUEUED}</dd>
              <dt>Paused</dt>
              <dd>{statusSummary.counts.PAUSED}</dd>
              <dt>Errors</dt>
              <dd className={statusSummary.counts.ERROR > 0 ? 'err' : ''}>{statusSummary.counts.ERROR}</dd>
              <dt>Completed</dt>
              <dd>{statusSummary.counts.COMPLETED}</dd>
            </dl>
          </div>
        </div>

        <div className="taskgroup">
          <div className="taskgroupHeader">
            <span className="chev">▼</span>
            Legend
          </div>
          <div className="taskgroupBody">
            <div className="legend">
              <span><span className="swatch dl" />Active</span>
              <span><span className="swatch q" />Queued</span>
              <span><span className="swatch pa" />Paused</span>
              <span><span className="swatch dn" />Done</span>
              <span><span className="swatch er" />Error</span>
            </div>
          </div>
        </div>

        <div className="taskgroup">
          <div className="taskgroupHeader">
            <span className="chev">▼</span>
            Instructions
          </div>
          <div className="taskgroupBody">
            <div className="hotHint">
              Paste a URL with <kbd>Ctrl</kbd>+<kbd>V</kbd> to enqueue automatically.
              Right-click a row to access per-item actions. Press <kbd>Delete</kbd> to remove the
              selected item.
            </div>
          </div>
        </div>
      </aside>

      <main className="deck">
        <div className="deckHeader">
          <div className="deckTitle">
            <div className="deckH">Transfer Queue</div>
            <div className="deckSub">{filteredRows.length} of {rows.length} item{rows.length === 1 ? '' : 's'} shown</div>
          </div>

          <div className="filters" role="tablist" aria-label="Filter downloads">
            <button className={`chip ${filter === 'ALL' ? 'on' : ''}`} onClick={() => setFilter('ALL')} role="tab" aria-selected={filter === 'ALL'}>
              All
            </button>
            <button className={`chip ${filter === 'ACTIVE' ? 'on' : ''}`} onClick={() => setFilter('ACTIVE')} role="tab" aria-selected={filter === 'ACTIVE'}>
              Active
            </button>
            <button className={`chip ${filter === 'PAUSED' ? 'on' : ''}`} onClick={() => setFilter('PAUSED')} role="tab" aria-selected={filter === 'PAUSED'}>
              Paused
            </button>
            <button className={`chip ${filter === 'COMPLETED' ? 'on' : ''}`} onClick={() => setFilter('COMPLETED')} role="tab" aria-selected={filter === 'COMPLETED'}>
              Completed
            </button>
            <button className={`chip ${filter === 'ERROR' ? 'on' : ''}`} onClick={() => setFilter('ERROR')} role="tab" aria-selected={filter === 'ERROR'}>
              Error
            </button>
          </div>
        </div>

        <div className="queue">
          {rows.length === 0 ? (
            <div className="emptyHero">
              <div className="emptyBar">No transfers scheduled</div>
              <div className="emptyTitle">The queue is empty.</div>
              <div className="emptyBody">
                Paste a URL from your clipboard (<kbd>Ctrl</kbd>+<kbd>V</kbd>) anywhere in this
                window, or select <b>File → New Batch...</b> from the menu to enqueue multiple
                items at once. Transfers will appear here in a tabular list.
              </div>
              <div className="emptyFoot">Multiple whitespace-separated URLs are accepted.</div>
            </div>
          ) : filteredRows.length === 0 ? (
            <div className="emptyHero">
              <div className="emptyBar">Filter returned no rows</div>
              <div className="emptyTitle">No items match the current filter.</div>
              <div className="emptyBody">
                Select a different tab above to change the visible subset.
              </div>
            </div>
          ) : (
            <table className="queueTable" role="grid">
              <colgroup>
                <col />
                <col style={{ width: '110px' }} />
                <col style={{ width: '240px' }} />
                <col style={{ width: '140px' }} />
                <col style={{ width: '90px' }} />
                <col style={{ width: '80px' }} />
              </colgroup>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Status</th>
                  <th>Progress</th>
                  <th>Size</th>
                  <th>Speed</th>
                  <th>Remaining</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map(({ d, p, bytes, total, pct }, idx) => {
                  const status = p?.status ?? d.status
                  const statusDetail = p?.status_detail ?? null
                  const speed = p?.speed_bps ?? 0
                  const eta = p?.eta_seconds ?? null
                  const pct100 = Math.max(0, Math.min(100, pct * 100))
                  const statusText =
                    status === 'ERROR'
                      ? 'Error'
                      : statusDetail
                        ? statusDetail
                        : status.charAt(0) + status.slice(1).toLowerCase()
                  const rowClass = [
                    idx % 2 === 0 ? 'row-even' : 'row-odd',
                    selectedId === d.id ? 'selected' : '',
                    status === 'ERROR' ? 'error' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')
                  return (
                    <tr
                      key={d.id}
                      className={rowClass}
                      tabIndex={0}
                      onClick={() => setSelectedId(d.id)}
                      onDoubleClick={() =>
                        invoke('cmd_open_download_folder', { dest_dir: d.dest_dir }).catch(() => {})
                      }
                      onContextMenu={(ev) => {
                        ev.preventDefault()
                        setSelectedId(d.id)
                        showContextMenu(ev.clientX, ev.clientY, d, status)
                      }}
                    >
                      <td className="cellFile" title={d.final_filename ?? d.original_url}>
                        <span className="docIcon" aria-hidden="true" />
                        {d.final_filename ?? '(resolving…)'}
                        {d.forced_proxy ? <span className="tag subtle" style={{ marginLeft: 6 }}>proxied</span> : null}
                      </td>
                      <td className="cellStatus">
                        <span className={`tag s-${status.toLowerCase()}`}>{statusText}</span>
                      </td>
                      <td>
                        <div className="progressCell">
                          <div className="rowMeter" aria-hidden="true">
                            <div className="rowMeterFill" style={{ width: `${pct100}%` }} />
                            {skin === 'nyan' ? (
                              <img className="nyanCat" src={nyanCatUrl} alt="" draggable={false} style={{ left: `${pct100}%` }} />
                            ) : null}
                          </div>
                          <span className="rowMeterPct mono">{total ? `${pct100.toFixed(0)}%` : '—'}</span>
                        </div>
                      </td>
                      <td className="cellNum">
                        {formatBytes(bytes)}
                        {total ? ` / ${formatBytes(total)}` : ''}
                      </td>
                      <td className="cellNum">{status === 'COMPLETED' ? '—' : formatSpeed(speed)}</td>
                      <td className="cellNum">{status === 'COMPLETED' ? '—' : formatEta(eta)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      </main>

      <aside className={`drawer ${selected ? 'open' : ''}`}>
        {selected ? (
          <Inspector
            item={selected}
            onClose={() => setSelectedId(null)}
            onOpenFolder={() => invoke('cmd_open_download_folder', { dest_dir: selected.d.dest_dir }).catch(() => {})}
            onPauseResume={() => {
              const status = selected.p?.status ?? selected.d.status
              if (status === 'PAUSED') invoke('cmd_resume_download', { id: selected.d.id }).catch(() => {})
              else invoke('cmd_pause_download', { id: selected.d.id }).catch(() => {})
            }}
            onRetry={() => invoke('cmd_retry_download', { id: selected.d.id }).catch(() => {})}
            onDelete={() => {
              const status = selected.p?.status ?? selected.d.status
              if (isActive(status)) {
                const ok = window.confirm('Delete this active download?')
                if (!ok) return
              }
              invoke('cmd_delete_download', { id: selected.d.id }).catch(() => {})
              setSelectedId(null)
            }}
            onProxyRetry={() => {
              const url = selected.d.resolved_url ?? selected.d.original_url
              invoke('cmd_add_domain_to_proxy_and_retry', { download_id: selected.d.id, url }).catch(() => {})
            }}
          />
        ) : (
          <div className="drawerEmpty">
            <div className="drawerEmptyTitle">Item Properties</div>
            <div className="drawerEmptyBody">
              No item is selected. Click any row in the transfer queue to view its full details,
              destination path, and per-item controls.
            </div>
          </div>
        )}
      </aside>

      <div className="statusbar" role="status" aria-live="polite">
        <div className="statusSection">
          <span className={`statusLamp ${overallLamp}`} />
          {overallLabel}
        </div>
        <div className="statusSection grow statusMono">
          {statusSummary.counts.DOWNLOADING} active · {statusSummary.counts.QUEUED} queued · {statusSummary.counts.PAUSED} paused · {statusSummary.counts.COMPLETED} done · {statusSummary.counts.ERROR} error
        </div>
        <div className="statusSection statusMono">
          ↓ {formatStatusbarSpeed(statusSummary.totalBps)}
        </div>
        <div className="statusSection statusMono">
          {statusSummary.counts.DOWNLOADING > 0 ? <span className="statusBlinkDot" /> : null}
          CONN: {statusSummary.counts.DOWNLOADING > 0 ? 'BUSY' : 'IDLE'}
        </div>
        <div className="statusSection">Z-DMR {APP_VERSION}</div>
        <div className="gripper" aria-hidden="true" />
      </div>

      {batchOpen && settings && (
        <BatchModal
          defaultDir={settings.default_download_dir}
          canUseProxy={!!settings.global_proxy_url && settings.global_proxy_url.trim().length > 0}
          onClose={() => setBatchOpen(false)}
          onStart={(urls, destDir, downloadThroughProxy) => {
            const req: NewBatchRequest = { name: null, dest_dir: destDir, raw_url_list: urls.join('\n'), urls, download_through_proxy: downloadThroughProxy }
            invoke<string>('cmd_add_batch', { req })
              .then(() => refreshDownloads())
              .catch((e) => window.alert(String(e)))
            setBatchOpen(false)
          }}
        />
      )}

      {settingsOpen && settings && rules && (
        <SettingsModal
          settings={settings}
          rules={rules}
          onClose={() => setSettingsOpen(false)}
          onSave={async (s, r) => {
            await invoke('cmd_set_settings', { s })
            setSettings(s)
            setRules(r)
            setSettingsOpen(false)
          }}
        />
      )}

      {skin === 'festive' ? <Snowfall /> : null}
    </div>
  )
}

function Inspector(props: {
  item: { d: DownloadRecord; p: DownloadProgressUpdate | null; bytes: number; total: number | null; pct: number }
  onClose: () => void
  onOpenFolder: () => void
  onPauseResume: () => void
  onRetry: () => void
  onDelete: () => void
  onProxyRetry: () => void
}) {
  const { d, p, bytes, total, pct } = props.item
  const status = p?.status ?? d.status
  const speed = p?.speed_bps ?? 0
  const eta = p?.eta_seconds ?? null
  const pct100 = Math.max(0, Math.min(100, pct * 100))
  const url = d.resolved_url ?? d.original_url
  const err = p?.error_message ?? d.error_message

  return (
    <div className="inspector">
      <div className="inspectorTop">
        <div className="propsHeader">
          <span className="propsTitle">Item Properties</span>
          <button className="iconX" onClick={props.onClose} aria-label="Close inspector" title="Close">×</button>
        </div>
        <div className="inspectorSub">
          <span className="inspectorH" title={d.final_filename ?? ''}>{d.final_filename ?? '(resolving…)'}</span>
        </div>
        <div className="inspectorSub" style={{ borderBottom: 0 }}>
          <span className={`tag s-${status.toLowerCase()}`}>{status}</span>
          <span className="mono muted">
            {formatBytes(bytes)}{total ? ` / ${formatBytes(total)}` : ''}
            {total ? ` · ${pct100.toFixed(1)}%` : ''}
          </span>
        </div>
      </div>

      <div className="inspectorMeter" aria-hidden="true">
        <div className="inspectorMeterFill" style={{ width: `${pct100}%` }} />
      </div>

      <div className="propsBody">
        <fieldset className="fieldset">
          <legend className="fieldsetLegend">Transfer Details</legend>
          <div className="kv">
            <div className="k">URL</div>
            <div className="v mono">{url}</div>

            <div className="k">Destination</div>
            <div className="v mono">{d.dest_dir}</div>

            <div className="k">Speed</div>
            <div className="v mono">{formatSpeed(speed)}</div>

            <div className="k">ETA</div>
            <div className="v mono">{formatEta(eta)}</div>

            <div className="k">Ranges</div>
            <div className="v mono">{d.supports_ranges == null ? 'unknown' : d.supports_ranges ? 'supported' : 'no'}</div>

            <div className="k">Mirror</div>
            <div className="v mono">{d.mirror_used ?? '—'}</div>

            <div className="k">Proxy</div>
            <div className="v mono">{d.forced_proxy ? (d.forced_proxy_url ?? 'yes') : '—'}</div>

            {err ? (
              <>
                <div className="k" style={{ color: 'var(--danger)' }}>Error</div>
                <div className="v mono" style={{ color: 'var(--danger)' }}>
                  {d.error_code ? `[${d.error_code}] ` : ''}
                  {err}
                </div>
              </>
            ) : null}
          </div>
        </fieldset>

        {status === 'COMPLETED' ? (
          <div className="inspectorNote mono">{tookText(d)}</div>
        ) : null}
      </div>

      <div className="inspectorActions">
        <button className="btn2" onClick={props.onOpenFolder}>Open folder</button>
        <button className="btn2" onClick={props.onPauseResume}>Pause / Resume</button>
        <button className="btn2" onClick={props.onRetry}>Retry</button>
        <button className="btn2" onClick={props.onProxyRetry} title="Allowlist this domain for proxy and retry">
          Proxy + retry
        </button>
        <button className="btn2 danger" onClick={props.onDelete} style={{ gridColumn: '1 / -1' }}>
          Delete item
        </button>
      </div>
    </div>
  )
}

function showContextMenu(x: number, y: number, d: DownloadRecord, status: string) {
  const menu = document.getElementById('ctx')
  if (!menu) return
  menu.style.left = `${x}px`
  menu.style.top = `${y}px`
  menu.style.display = 'block'
  menu.dataset.id = d.id
  menu.dataset.url = d.resolved_url ?? d.original_url
  menu.dataset.dest = d.dest_dir
  menu.dataset.status = status
}

function hideContextMenu() {
  const menu = document.getElementById('ctx')
  if (!menu) return
  menu.style.display = 'none'
}

function ContextMenu() {
  useEffect(() => {
    const onClick = () => hideContextMenu()
    window.addEventListener('click', onClick)
    return () => window.removeEventListener('click', onClick)
  }, [])

  return (
    <div id="ctx" className="ctx" style={{ display: 'none' }}>
      <button
        onClick={() => {
          const el = document.getElementById('ctx')!
          const dest = el.dataset.dest!
          invoke('cmd_open_download_folder', { dest_dir: dest }).catch(() => {})
          hideContextMenu()
        }}
      >
        Open containing folder
      </button>
      <button
        onClick={() => {
          const el = document.getElementById('ctx')!
          const id = el.dataset.id!
          const status = el.dataset.status!
          if (status === 'PAUSED') invoke('cmd_resume_download', { id }).catch(() => {})
          else invoke('cmd_pause_download', { id }).catch(() => {})
          hideContextMenu()
        }}
      >
        Pause / Resume transfer
      </button>
      <button
        onClick={() => {
          const el = document.getElementById('ctx')!
          const id = el.dataset.id!
          invoke('cmd_retry_download', { id }).catch(() => {})
          hideContextMenu()
        }}
      >
        Retry transfer
      </button>
      <hr />
      <button
        onClick={() => {
          const el = document.getElementById('ctx')!
          const id = el.dataset.id!
          const url = el.dataset.url!
          invoke('cmd_add_domain_to_proxy_and_retry', { download_id: id, url }).catch(() => {})
          hideContextMenu()
        }}
      >
        Allowlist domain for proxy &amp; retry
      </button>
      <hr />
      <button
        onClick={() => {
          const el = document.getElementById('ctx')!
          const id = el.dataset.id!
          invoke('cmd_delete_download', { id }).catch(() => {})
          hideContextMenu()
        }}
      >
        Remove from list
      </button>
    </div>
  )
}

function BatchModal(props: { defaultDir: string; canUseProxy: boolean; onClose: () => void; onStart: (urls: string[], destDir: string, downloadThroughProxy: boolean) => void }) {
  const [dest, setDest] = useState(props.defaultDir)
  const [text, setText] = useState('')
  const [useProxy, setUseProxy] = useState(false)
  const count = useMemo(() => parseUrlsFromText(text.replace(/\r/g, '\n')).length, [text])
  return (
    <div className="modalBackdrop" onMouseDown={props.onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modalTitle">
          <span className="titleDot">i</span>
          <span className="titleCaption">New Batch Download</span>
          <button className="iconX" onClick={props.onClose} aria-label="Close dialog">×</button>
        </div>
        <div className="modalBody">
          <div className="field">
            <label className="label" htmlFor="bd-dest">Destination folder</label>
            <input id="bd-dest" value={dest} onChange={(e) => setDest(e.target.value)} />
          </div>
          <div className="field">
            <label className="label" htmlFor="bd-urls">URLs (one per line, whitespace is OK)</label>
            <textarea id="bd-urls" value={text} onChange={(e) => setText(e.target.value)} rows={10} />
            <div className="hint">{count} valid URL{count === 1 ? '' : 's'} detected.</div>
          </div>
          <div className="field">
            <label className="rowInline">
              <input
                type="checkbox"
                checked={useProxy}
                disabled={!props.canUseProxy}
                onChange={(e) => setUseProxy(e.target.checked)}
              />
              <span>Download through configured proxy</span>
            </label>
            {!props.canUseProxy && <div className="hint">Set a proxy address in Settings first.</div>}
          </div>
        </div>
        <div className="modalActions">
          <div className="spacer" />
          <button className="btn" onClick={props.onClose}>Cancel</button>
          <button
            className="btn primary"
            disabled={count === 0}
            onClick={() => {
              const urls = parseUrlsFromText(text.replace(/\r/g, '\n')).filter((u) => u.includes('://'))
              if (urls.length === 0) return
              props.onStart(urls, dest, useProxy)
            }}
          >
            Start
          </button>
        </div>
      </div>
    </div>
  )
}

function SettingsModal(props: {
  settings: SettingsSnapshot
  rules: RulesSnapshot
  onClose: () => void
  onSave: (s: SettingsSnapshot, r: RulesSnapshot) => void
}) {
  const [s, setS] = useState<SettingsSnapshot>(props.settings)
  const [r, setR] = useState<RulesSnapshot>(props.rules)
  const [updateBusy, setUpdateBusy] = useState(false)

  return (
    <div className="modalBackdrop" onMouseDown={props.onClose}>
      <div className="modal wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modalTitle">
          <span className="titleDot">i</span>
          <span className="titleCaption">Preferences — Z-DMR {APP_VERSION}</span>
          <button className="iconX" onClick={props.onClose} aria-label="Close dialog">×</button>
        </div>

        <div className="modalBody">
          <fieldset className="fieldset">
            <legend className="fieldsetLegend">General</legend>
            <div className="grid2">
              <label className="field">
                <div className="label">Default download folder</div>
                <input
                  value={s.default_download_dir}
                  onChange={(e) => setS({ ...s, default_download_dir: e.target.value })}
                />
              </label>

              <label className="field">
                <div className="label">Global bandwidth limit (KB/s, 0 = unlimited)</div>
                <input
                  value={Math.floor((s.bandwidth_limit_bps ?? 0) / 1024)}
                  onChange={(e) => {
                    const kb = parseInt(e.target.value || '0', 10)
                    setS({ ...s, bandwidth_limit_bps: kb > 0 ? kb * 1024 : null })
                  }}
                />
              </label>

              <div className="field">
                <div className="label">Tray behavior</div>
                <label className="rowInline">
                  <input
                    type="checkbox"
                    checked={s.minimize_to_tray}
                    onChange={(e) => setS({ ...s, minimize_to_tray: e.target.checked })}
                  />
                  <span>Minimize window to system tray</span>
                </label>
              </div>

              <label className="field">
                <div className="label">Global hotkey (toggle show/hide)</div>
                <input
                  placeholder="Ctrl+Shift+X"
                  value={s.global_hotkey}
                  onChange={(e) => setS({ ...s, global_hotkey: e.target.value })}
                />
                <div className="hint">Example: Ctrl+Shift+X.</div>
              </label>
            </div>
          </fieldset>

          <fieldset className="fieldset">
            <legend className="fieldsetLegend">Appearance</legend>
            <div className="grid2">
              <label className="field">
                <div className="label">Color theme</div>
                <select
                  value={s.theme}
                  onChange={(e) => setS({ ...s, theme: e.target.value as SettingsSnapshot['theme'] })}
                >
                  <option value="light">Office Bone (default)</option>
                  <option value="dark">Night Terminal</option>
                  <option value="mirage">Amber CRT</option>
                </select>
              </label>

              <label className="field">
                <div className="label">Skin</div>
                <select
                  value={s.skin}
                  onChange={(e) => setS({ ...s, skin: e.target.value as SettingsSnapshot['skin'] })}
                >
                  <option value="modern">Corporate</option>
                  <option value="aero">Aero (glossier)</option>
                  <option value="festive">Festive (holiday)</option>
                  <option value="nyan">Nyan</option>
                </select>
                <div className="hint">Skins change styling only; theme controls base colors.</div>
              </label>
            </div>
          </fieldset>

          <fieldset className="fieldset">
            <legend className="fieldsetLegend">Global proxy</legend>
            <div className="rowInline">
              <label className="rowInline">
                <input
                  type="checkbox"
                  checked={s.global_proxy_enabled}
                  onChange={(e) => setS({ ...s, global_proxy_enabled: e.target.checked })}
                />
                <span>Enable</span>
              </label>
              <input
                placeholder="http://127.0.0.1:7890"
                value={s.global_proxy_url ?? ''}
                onChange={(e) => setS({ ...s, global_proxy_url: e.target.value })}
              />
            </div>
            <div className="hint">Proxy rules below are allowlist-based: only matching domains use the proxy.</div>
          </fieldset>

          <div className="sectionTitle">Proxy rules</div>
          <div className="table">
            <div className="thead">
              <div>Pattern</div>
              <div>Enabled</div>
              <div>Use proxy</div>
              <div />
              <div />
            </div>
            {r.proxy_rules.map((pr) => (
              <div key={pr.id} className="trow">
                <input
                  value={pr.pattern}
                  onChange={(e) => {
                    const next = { ...r, proxy_rules: r.proxy_rules.map((x) => (x.id === pr.id ? { ...x, pattern: e.target.value } : x)) }
                    setR(next)
                  }}
                />
                <input
                  type="checkbox"
                  checked={pr.enabled}
                  onChange={(e) => {
                    const next = { ...r, proxy_rules: r.proxy_rules.map((x) => (x.id === pr.id ? { ...x, enabled: e.target.checked } : x)) }
                    setR(next)
                  }}
                />
                <input
                  type="checkbox"
                  checked={pr.use_proxy}
                  onChange={(e) => {
                    const next = { ...r, proxy_rules: r.proxy_rules.map((x) => (x.id === pr.id ? { ...x, use_proxy: e.target.checked } : x)) }
                    setR(next)
                  }}
                />
                <button
                  className="btn"
                  onClick={async () => {
                    if (pr.id < 0) {
                      setR({ ...r, proxy_rules: r.proxy_rules.filter((x) => x.id !== pr.id) })
                    } else {
                      await invoke('cmd_delete_proxy_rule', { id: pr.id })
                      const rr = await invoke<RulesSnapshot>('cmd_list_rules')
                      setR(rr)
                    }
                  }}
                >
                  Delete
                </button>
                <button
                  className="btn primary"
                  onClick={async () => {
                    await invoke('cmd_upsert_proxy_rule', {
                      id: pr.id > 0 ? pr.id : null,
                      pattern: pr.pattern,
                      enabled: pr.enabled,
                      use_proxy: pr.use_proxy,
                      proxy_url_override: pr.proxy_url_override ?? null,
                    })
                    const rr = await invoke<RulesSnapshot>('cmd_list_rules')
                    setR(rr)
                  }}
                >
                  Save
                </button>
              </div>
            ))}
          </div>
          <button
            className="btn"
            onClick={() =>
              setR({
                ...r,
                proxy_rules: [{ id: -Date.now(), pattern: 'example.com', enabled: true, use_proxy: true, proxy_url_override: null }, ...r.proxy_rules],
              })
            }
          >
            Add proxy rule
          </button>

          <div className="sectionTitle">Header rules</div>
          <div className="table">
            <div className="thead" style={{ gridTemplateColumns: '1fr 80px 1fr 80px 80px' }}>
              <div>Pattern</div>
              <div>Enabled</div>
              <div>headers_json</div>
              <div />
              <div />
            </div>
            {r.header_rules.map((hr) => (
              <div key={hr.id} className="trow" style={{ gridTemplateColumns: '1fr 80px 1fr 80px 80px' }}>
                <input
                  value={hr.pattern}
                  onChange={(e) => setR({ ...r, header_rules: r.header_rules.map((x) => (x.id === hr.id ? { ...x, pattern: e.target.value } : x)) })}
                />
                <input
                  type="checkbox"
                  checked={hr.enabled}
                  onChange={(e) => setR({ ...r, header_rules: r.header_rules.map((x) => (x.id === hr.id ? { ...x, enabled: e.target.checked } : x)) })}
                />
                <textarea
                  className="json"
                  value={JSON.stringify(hr.headers_json, null, 2)}
                  rows={4}
                  onChange={(e) => {
                    try {
                      const parsed = JSON.parse(e.target.value)
                      setR({ ...r, header_rules: r.header_rules.map((x) => (x.id === hr.id ? { ...x, headers_json: parsed } : x)) })
                    } catch {
                      // keep previous valid JSON
                    }
                  }}
                />
                <button
                  className="btn"
                  onClick={async () => {
                    if (hr.id < 0) {
                      setR({ ...r, header_rules: r.header_rules.filter((x) => x.id !== hr.id) })
                    } else {
                      await invoke('cmd_delete_header_rule', { id: hr.id })
                      const rr = await invoke<RulesSnapshot>('cmd_list_rules')
                      setR(rr)
                    }
                  }}
                >
                  Delete
                </button>
                <button
                  className="btn primary"
                  onClick={async () => {
                    await invoke('cmd_upsert_header_rule', {
                      id: hr.id > 0 ? hr.id : null,
                      pattern: hr.pattern,
                      enabled: hr.enabled,
                      headers_json: hr.headers_json,
                    })
                    const rr = await invoke<RulesSnapshot>('cmd_list_rules')
                    setR(rr)
                  }}
                >
                  Save
                </button>
              </div>
            ))}
          </div>
          <button
            className="btn"
            onClick={() =>
              setR({
                ...r,
                header_rules: [
                  { id: -Date.now(), pattern: 'example.com', enabled: true, headers_json: { headers: { 'User-Agent': { value: 'Z-DMR', mode: 'override' } } } },
                  ...r.header_rules,
                ],
              })
            }
          >
            Add header rule
          </button>

          <div className="sectionTitle">Mirror rules</div>
          <div className="table">
            <div className="thead" style={{ gridTemplateColumns: '1fr 80px 1fr 80px 80px' }}>
              <div>Pattern</div>
              <div>Enabled</div>
              <div>candidates_json</div>
              <div />
              <div />
            </div>
            {r.mirror_rules.map((mr) => (
              <div key={mr.id} className="trow" style={{ gridTemplateColumns: '1fr 80px 1fr 80px 80px' }}>
                <input
                  value={mr.pattern}
                  onChange={(e) => setR({ ...r, mirror_rules: r.mirror_rules.map((x) => (x.id === mr.id ? { ...x, pattern: e.target.value } : x)) })}
                />
                <input
                  type="checkbox"
                  checked={mr.enabled}
                  onChange={(e) => setR({ ...r, mirror_rules: r.mirror_rules.map((x) => (x.id === mr.id ? { ...x, enabled: e.target.checked } : x)) })}
                />
                <textarea
                  className="json"
                  value={JSON.stringify(mr.candidates_json, null, 2)}
                  rows={4}
                  onChange={(e) => {
                    try {
                      const parsed = JSON.parse(e.target.value)
                      setR({ ...r, mirror_rules: r.mirror_rules.map((x) => (x.id === mr.id ? { ...x, candidates_json: parsed } : x)) })
                    } catch {
                      // keep previous valid JSON
                    }
                  }}
                />
                <button
                  className="btn"
                  onClick={async () => {
                    if (mr.id < 0) {
                      setR({ ...r, mirror_rules: r.mirror_rules.filter((x) => x.id !== mr.id) })
                    } else {
                      await invoke('cmd_delete_mirror_rule', { id: mr.id })
                      const rr = await invoke<RulesSnapshot>('cmd_list_rules')
                      setR(rr)
                    }
                  }}
                >
                  Delete
                </button>
                <button
                  className="btn primary"
                  onClick={async () => {
                    await invoke('cmd_upsert_mirror_rule', {
                      id: mr.id > 0 ? mr.id : null,
                      pattern: mr.pattern,
                      enabled: mr.enabled,
                      candidates_json: mr.candidates_json,
                    })
                    const rr = await invoke<RulesSnapshot>('cmd_list_rules')
                    setR(rr)
                  }}
                >
                  Save
                </button>
              </div>
            ))}
          </div>
          <button
            className="btn"
            onClick={() =>
              setR({
                ...r,
                mirror_rules: [{ id: -Date.now(), pattern: 'example.com', enabled: true, candidates_json: ['https://mirror.example.com'] }, ...r.mirror_rules],
              })
            }
          >
            Add mirror rule
          </button>
        </div>

        <div className="modalActions">
          <button
            className="btn"
            onClick={() => {
              invoke('cmd_open_logs_folder').catch(() => {})
            }}
          >
            Open logs folder
          </button>
          <button
            className="btn"
            disabled={updateBusy}
            onClick={async () => {
              setUpdateBusy(true)
              try {
                const res = await invoke<UpdateCheckResult>('cmd_check_for_updates')
                if (!res.update_available || !res.installer_url) {
                  window.alert(`No updates available. Current: ${res.current_version}`)
                  return
                }
                const ok = window.confirm(
                  `New version available: ${res.latest_version}. Install now?\n\n(Current: ${res.current_version})`,
                )
                if (!ok) return
                await invoke('cmd_install_update', { installerUrl: res.installer_url })
              } catch (e) {
                window.alert(`Update check failed: ${String(e)}`)
              } finally {
                setUpdateBusy(false)
              }
            }}
          >
            Check for updates
          </button>
          <div className="spacer" />
          <button className="btn" onClick={props.onClose}>Cancel</button>
          <button className="btn primary" onClick={() => props.onSave(s, r)}>OK</button>
        </div>
      </div>
    </div>
  )
}

function Snowfall() {
  const flakes = Array.from({ length: 18 }, (_, i) => {
    const left = (i * 61) % 100
    const duration = 7 + (i % 7) * 1.1
    const delay = -((i % 9) * 0.8)
    const size = 12 + (i % 6) * 3
    const opacity = 0.25 + ((i % 5) * 0.12)
    return { i, left, duration, delay, size, opacity }
  })

  return (
    <div className="snowOverlay" aria-hidden="true">
      {flakes.map((f) => (
        <span
          key={f.i}
          className="snowflake"
          style={{
            left: `${f.left}%`,
            animationDuration: `${f.duration}s`,
            animationDelay: `${f.delay}s`,
            fontSize: `${f.size}px`,
            opacity: f.opacity,
          }}
        >
          ❄
        </span>
      ))}
    </div>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export function AppWithContext() {
  return (
    <>
      <App />
      <ContextMenu />
    </>
  )
}
