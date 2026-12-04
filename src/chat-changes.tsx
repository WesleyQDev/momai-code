import { useState } from 'react'
import { getSDK } from 'momai:sdk'
import { useI18n } from './hooks/useI18n.ts'

interface ChangeFile {
  checkpointId: string
  path: string
  relativePath: string
  name: string
  added: number
  removed: number
  status: 'created' | 'modified' | 'deleted'
}

interface ChangesData {
  files?: ChangeFile[]
  totalAdded?: number
  totalRemoved?: number
  changedFiles?: number
  truncatedFiles?: number
}

interface DiffState {
  loading?: boolean
  diff?: string
  error?: string
  truncated?: boolean
  tooLarge?: boolean
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`w-3.5 h-3.5 text-text-muted/70 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  )
}

function FileIcon() {
  return (
    <svg
      className="w-3.5 h-3.5 text-text-muted shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  )
}

export default function ChatChangesCard({ data }: { data?: ChangesData }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [openFiles, setOpenFiles] = useState<Record<string, boolean>>({})
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({})

  const files = Array.isArray(data?.files) ? data.files : []
  if (files.length === 0) return null

  const changedFiles = Number.isFinite(data?.changedFiles) ? Number(data?.changedFiles) : files.length
  const totalAdded = Number.isFinite(data?.totalAdded) ? Number(data?.totalAdded) : 0
  const totalRemoved = Number.isFinite(data?.totalRemoved) ? Number(data?.totalRemoved) : 0
  const truncatedFiles = Number.isFinite(data?.truncatedFiles) ? Number(data?.truncatedFiles) : 0

  const loadDiff = async (file: ChangeFile): Promise<void> => {
    const key = file.checkpointId
    if (diffs[key]?.diff || diffs[key]?.loading || diffs[key]?.tooLarge) return

    setDiffs((prev) => ({ ...prev, [key]: { loading: true } }))
    try {
      const sdk = getSDK()
      const res = await sdk.api.post('/extensions/momai-code/changes', {
        action: 'diff',
        checkpointId: file.checkpointId
      })
      const payload = res.data
      if (res.ok && payload && payload.ok !== false) {
        setDiffs((prev) => ({
          ...prev,
          [key]: {
            diff: String(payload.diff || ''),
            truncated: Boolean(payload.truncated),
            tooLarge: Boolean(payload.tooLarge),
            error: payload.tooLarge ? t('changes.tooLarge') : undefined
          }
        }))
      } else {
        setDiffs((prev) => ({
          ...prev,
          [key]: { error: payload?.error || res.error || t('changes.unavailable') }
        }))
      }
    } catch {
      setDiffs((prev) => ({
        ...prev,
        [key]: { error: t('changes.unavailable') }
      }))
    }
  }

  const toggleFile = (file: ChangeFile): void => {
    const key = file.checkpointId
    const next = !openFiles[key]
    setOpenFiles((prev) => ({ ...prev, [key]: next }))
    if (next) void loadDiff(file)
  }

  const changedLabel =
    changedFiles === 1
      ? t('changes.fileChanged')
      : t('changes.filesChanged', { count: changedFiles })

  const statusLabel = (status: ChangeFile['status']): string =>
    status === 'created'
      ? t('changes.created')
      : status === 'deleted'
        ? t('changes.deleted')
        : t('changes.modified')

  return (
    <div className="my-1.5 max-w-2xl rounded-xl border border-border/50 bg-card/70 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="flex items-center gap-2 min-w-0 flex-1 text-left text-xs text-text bg-transparent border-none cursor-pointer focus:outline-none rounded-md hover:text-text"
        >
          <span className="font-medium truncate">{changedLabel}</span>
          <span className="text-success font-medium shrink-0">+{totalAdded}</span>
          <span className="text-error font-medium shrink-0">-{totalRemoved}</span>
          <Chevron open={open} />
        </button>

        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="shrink-0 inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-input/40 hover:bg-input px-2 py-1 text-[11px] font-medium text-text-muted hover:text-text transition-colors cursor-pointer focus:outline-none"
        >
          <svg
            className="w-3 h-3"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
          {open ? t('changes.hide') : t('changes.review')}
        </button>
      </div>

      {open && (
        <div className="border-t border-border/40">
          {files.map((file) => {
            const key = file.checkpointId
            const isOpen = Boolean(openFiles[key])
            const diffState = diffs[key] || {}
            const slash = file.relativePath.lastIndexOf('/')
            const directory = slash > 0 ? file.relativePath.slice(0, slash) : ''

            return (
              <div key={key || file.path} className="border-b border-border/30 last:border-b-0">
                <button
                  type="button"
                  onClick={() => toggleFile(file)}
                  aria-expanded={isOpen}
                  title={file.relativePath || file.path}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left bg-transparent border-none cursor-pointer hover:bg-input/30 focus:outline-none"
                >
                  <Chevron open={isOpen} />
                  <FileIcon />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate text-xs font-medium text-text">{file.name}</span>
                      <span className="shrink-0 rounded border border-border/40 bg-input/40 px-1 py-0.5 text-[9px] uppercase tracking-wide text-text-muted">
                        {statusLabel(file.status)}
                      </span>
                    </span>
                    {directory ? (
                      <span className="block truncate text-[10px] text-text-muted/80">{directory}</span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-[11px] font-medium text-success">+{file.added}</span>
                  <span className="shrink-0 text-[11px] font-medium text-error">-{file.removed}</span>
                </button>

                {isOpen && (
                  <div className="px-3 pb-2">
                    {diffState.loading ? (
                      <p className="py-2 text-[11px] text-text-muted animate-pulse">
                        {t('changes.loading')}
                      </p>
                    ) : diffState.error ? (
                      <p className="py-2 text-[11px] text-text-muted">{diffState.error}</p>
                    ) : diffState.diff ? (
                      <div className="max-h-80 overflow-auto rounded-md border border-border/40 bg-bg/40 custom-scrollbar">
                        <pre className="m-0 p-2 text-[11px] leading-relaxed font-mono">
                          {diffState.diff.split('\n').map((line, index) => {
                            const className =
                              line.startsWith('@@')
                                ? 'text-text-muted bg-input/40'
                                : line.startsWith('+')
                                  ? 'text-success bg-success/10'
                                  : line.startsWith('-')
                                    ? 'text-error bg-error/10'
                                    : 'text-text-muted'
                            return (
                              <span key={index} className={`block whitespace-pre ${className}`}>
                                {line || ' '}
                              </span>
                            )
                          })}
                        </pre>
                      </div>
                    ) : (
                      <p className="py-2 text-[11px] text-text-muted">{t('changes.noDiff')}</p>
                    )}

                    {diffState.truncated && (
                      <p className="mt-1 text-[10px] text-text-muted">{t('changes.truncated')}</p>
                    )}
                  </div>
                )}
              </div>
            )
          })}

          {truncatedFiles > 0 && (
            <p className="px-3 py-2 text-[10px] text-text-muted">
              {t('changes.moreFiles', { count: truncatedFiles })}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
