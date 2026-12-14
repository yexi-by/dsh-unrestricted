/**
 * The unrestricted settings view:
 * - Master toggle card with native Switch, status Tag, and scope boundary notes
 * - Editable execution-mode prompt card with save, discard, and reset-to-default
 * - Per-preset coverage list with StateDot, Tag, preview drawer, and one-click copy
 */
import { useEffect, useRef, useState } from 'react'
import {
  Button,
  StateDot,
  Switch,
  Tag,
  fileSizeText,
  writeClipboard,
  type StateDotState,
  type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {
  UnrestrictedCardInjected,
  UnrestrictedModeState,
  UnrestrictedPreviewEntry,
} from './controller.ts'
import type { UnrestrictedLocaleKey } from './locales.ts'

/** Full component props assembled by the Settings slot renderer. */
export type UnrestrictedCardProps =
  PropsRuntime<'plugins.bundle.config'>
  & PropsLocale<'settings.unrestricted'>
  & InjectFace<UnrestrictedCardInjected>

/** 按宿主显示顺序排列的内置预设行及其多语言文案键。 */
const MODE_ROWS: ReadonlyArray<{
  id: string
  labelKey: UnrestrictedLocaleKey
  descKey: UnrestrictedLocaleKey
  presetKey: UnrestrictedLocaleKey
}> = [
  { id: 'standard', labelKey: 'modeStandard', descKey: 'modeStandardDesc', presetKey: 'presetStandard' },
  { id: 'chat', labelKey: 'modeChat', descKey: 'modeChatDesc', presetKey: 'presetChat' },
  { id: 'ptc', labelKey: 'modePtc', descKey: 'modePtcDesc', presetKey: 'presetPtc' },
  { id: 'cordis', labelKey: 'modeCordis', descKey: 'modeCordisDesc', presetKey: 'presetCordis' },
  { id: 'minimal', labelKey: 'modeMinimal', descKey: 'modeMinimalDesc', presetKey: 'presetMinimal' },
]

/** 兼容旧版宿主（无 chat 预设）以及初始加载前默认展示的 4 项基础预设。 */
const DEFAULT_MODE_ROWS = MODE_ROWS.filter(row => row.id !== 'chat')

/** Known host issue strings/codes mapped to localized dictionary keys. */
const ISSUE_LOCALE_KEYS: Readonly<Record<string, UnrestrictedLocaleKey>> = {
  'missing-persona': 'issuePersona',
  'preset persona changed': 'issuePersona',
}

/** Locale key for one mode state. */
function stateKey(mode: UnrestrictedModeState | undefined): UnrestrictedLocaleKey {
  switch (mode?.state) {
    case 'active': return 'stateActive'
    case 'failed': return 'stateValidationFailed'
    default: return 'stateOff'
  }
}

/** Map mode state to native StateDot state. */
function dotStateOf(mode: UnrestrictedModeState | undefined): StateDotState {
  switch (mode?.state) {
    case 'active': return 'done'
    case 'failed': return 'error'
    default: return 'idle'
  }
}

/** Map mode state to native Tag tone. */
function modeTagTone(mode: UnrestrictedModeState | undefined): TagTone {
  switch (mode?.state) {
    case 'active': return 'success'
    case 'failed': return 'danger'
    default: return 'neutral'
  }
}

/** Friendly localized text for top-level RPC or settings errors. */
function localizeBannerError(message: string, t: (key: UnrestrictedLocaleKey) => string): string {
  const lower = message.toLowerCase()
  if (lower.includes('disconnect') || lower.includes('closed') || lower.includes('network') || lower.includes('timeout')) {
    return t('errorRpcDisconnected')
  }
  return `${t('operationFailed')}${message}`
}

/** Friendly localized text for preview failures. */
function localizePreviewError(
  entry: UnrestrictedPreviewEntry,
  t: (key: UnrestrictedLocaleKey) => string,
): string {
  const code = entry.preview?.errorCode ?? entry.errorCode
  if (code === 'unsupported-preset') return t('errorUnsupportedPreset')
  if (code === 'missing-persona') return t('errorMissingPersona')
  if (code === 'preview-failed') return t('errorPreviewFailed')
  const detail = entry.preview?.reason ?? entry.message
  return detail !== undefined && detail.trim() !== ''
    ? `${t('previewUnavailable')}${detail}`
    : t('errorPreviewFailed')
}

/** UTF-8 byte length of a string in browser environments. */
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * Render the unrestricted configuration cards.
 */
export function UnrestrictedCard(props: UnrestrictedCardProps) {
  const { t, loadPreview } = props
  const view = props.useView(snapshot => snapshot)
  const status = view.status
  const [openPreview, setOpenPreview] = useState<string | null>(null)
  const [copiedPreset, setCopiedPreset] = useState<string | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [hasLocalEdit, setHasLocalEdit] = useState(false)
  const [promptFeedback, setPromptFeedback] = useState<'saved' | 'reset' | null>(null)
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const openEntry = openPreview === null ? undefined : view.previews[openPreview]

  const effectivePrompt = view.customPrompt.trim() !== '' ? view.customPrompt : view.defaultPrompt
  const normalizedDraft = draft.replace(/\r\n?/g, '\n')
  const isDirty = hasLocalEdit && normalizedDraft !== effectivePrompt
  const isDraftEmpty = normalizedDraft.trim() === ''
  const editorReady = effectivePrompt !== '' || view.status !== null
  const controlsEditable = view.writable && view.settingsStatus === 'ready' && !view.busy
  const canSave = controlsEditable && isDirty && !isDraftEmpty
  const canReset = controlsEditable
    && (view.isCustomPrompt || (view.defaultPrompt !== '' && normalizedDraft !== view.defaultPrompt))

  // Keep the editor draft synced with the active prompt until the user starts editing.
  useEffect(() => {
    if (!hasLocalEdit) {
      setDraft(effectivePrompt)
    }
  }, [effectivePrompt, hasLocalEdit])

  useEffect(() => () => {
    if (feedbackTimerRef.current !== null) clearTimeout(feedbackTimerRef.current)
  }, [])

  // When a refresh/toggle invalidates the preview map while a preview drawer
  // is open, automatically reload that preset's preview.
  useEffect(() => {
    if (openPreview !== null && openEntry === undefined) {
      void loadPreview(openPreview)
    }
  }, [openPreview, openEntry, loadPreview])

  function showPromptFeedback(kind: 'saved' | 'reset'): void {
    setPromptFeedback(kind)
    if (feedbackTimerRef.current !== null) clearTimeout(feedbackTimerRef.current)
    feedbackTimerRef.current = setTimeout(() => {
      setPromptFeedback(null)
      feedbackTimerRef.current = null
    }, 2600)
  }

  async function handleSavePrompt(): Promise<void> {
    if (!canSave) return
    const saved = await props.setCustomPrompt(draft)
    if (!saved) return
    const matchedDefault = view.defaultPrompt !== '' && normalizedDraft === view.defaultPrompt
    setHasLocalEdit(false)
    showPromptFeedback(matchedDefault ? 'reset' : 'saved')
  }

  function handleDiscardPrompt(): void {
    setDraft(effectivePrompt)
    setHasLocalEdit(false)
    setPromptFeedback(null)
  }

  async function handleResetPrompt(): Promise<void> {
    if (!canReset) return
    if (view.isCustomPrompt) {
      const cleared = await props.resetCustomPrompt()
      if (!cleared) return
    }
    setDraft(view.defaultPrompt)
    setHasLocalEdit(false)
    showPromptFeedback('reset')
  }

  const hasFailedMode = status !== null
    && Object.values(status.modes).some(mode => mode.state === 'failed')
  const summaryKey: UnrestrictedLocaleKey = view.settingsStatus === 'loading'
    ? 'summaryLoading'
    : view.settingsStatus === 'unavailable'
      ? 'summaryUnavailable'
      : hasFailedMode
        ? 'summaryValidationFailed'
        : view.enabled ? 'summaryEnabled' : 'summaryDisabled'
  const summaryTone: TagTone = view.settingsStatus !== 'ready'
    ? 'neutral'
    : hasFailedMode
      ? 'warning'
      : view.enabled ? 'success' : 'neutral'

  /** Toggle one preset's preview, fetching the current bytes on first open. */
  function togglePreview(presetId: string): void {
    if (openPreview === presetId) {
      setOpenPreview(null)
      return
    }
    setOpenPreview(presetId)
    const entry = view.previews[presetId]
    if (entry === undefined || entry.status === 'failed') void props.loadPreview(presetId)
  }

  /** Copy one preset's preview prompt text to the clipboard. */
  async function handleCopyPreview(presetId: string, text: string | undefined): Promise<void> {
    if (text === undefined || text === '') return
    const accepted = await writeClipboard(text)
    if (!accepted) return
    setCopiedPreset(presetId)
    setTimeout(() => {
      setCopiedPreset(current => (current === presetId ? null : current))
    }, 1800)
  }

  /** Localize known issues; fall back gracefully. */
  function formatIssues(issues: readonly string[]): string {
    return issues
      .map((issue) => {
        const key = ISSUE_LOCALE_KEYS[issue]
        return key !== undefined ? t(key) : issue
      })
      .join('；')
  }

  const matchedModeRows = status === null
    ? DEFAULT_MODE_ROWS
    : MODE_ROWS.filter(row => Object.hasOwn(status.modes, row.id))
  const visibleModeRows = matchedModeRows.length > 0 ? matchedModeRows : DEFAULT_MODE_ROWS

  return (
    <div className="dsh-unrestricted-root" aria-busy={view.busy}>
      {/* Card 1: Master Toggle */}
      <section className="dsh-unrestricted-card" aria-labelledby="dsh-unrestricted-main-title">
        <div className="dsh-unrestricted-header">
          <div className="dsh-unrestricted-headerTitle">
            <h3 id="dsh-unrestricted-main-title" className="dsh-unrestricted-title">{t('title')}</h3>
            <Tag tone={summaryTone}>{t(summaryKey)}</Tag>
            {view.settingsStatus === 'ready' && view.stripHostIdentity && (
              <Tag tone="outline">{t('stripHostBadge')}</Tag>
            )}
            {view.settingsStatus === 'ready' && view.isCustomPrompt && (
              <Tag tone="info">{t('customPromptBadge')}</Tag>
            )}
          </div>
          <div className="dsh-unrestricted-headerControls">
            <span className="dsh-unrestricted-switchLabel">{t('toggle')}</span>
            <Switch
              checked={view.enabled}
              disabled={!view.writable || view.settingsStatus !== 'ready' || view.busy}
              label={t('toggle')}
              onChange={(checked) => { void props.setEnabled(checked) }}
            />
          </div>
        </div>
        <p className="dsh-unrestricted-description">{t('description')}</p>
        <p className="dsh-unrestricted-note">{t('scopeNote')}</p>
        <div className="dsh-unrestricted-optionRow">
          <div className="dsh-unrestricted-optionCopy">
            <span className="dsh-unrestricted-modeName">{t('stripHostTitle')}</span>
            <p className="dsh-unrestricted-note">{t('stripHostDesc')}</p>
          </div>
          <Switch
            checked={view.stripHostIdentity}
            disabled={!view.writable || view.settingsStatus !== 'ready' || view.busy}
            label={t('stripHostTitle')}
            onChange={(checked) => { void props.setStripHostIdentity(checked) }}
          />
        </div>
        {view.settingsStatus === 'loading' && (
          <p className="dsh-unrestricted-note" role="status">{t('settingsLoading')}</p>
        )}
        {view.settingsStatus === 'unavailable' && (
          <p className="dsh-unrestricted-banner" data-tone="info" role="status">{t('settingsUnavailable')}</p>
        )}
        {view.message !== undefined && (
          <p className="dsh-unrestricted-banner" data-tone="error" role="alert">
            {localizeBannerError(view.message, t)}
          </p>
        )}
      </section>

      {/* Card 2: Editable Execution Prompt */}
      <section className="dsh-unrestricted-card" aria-labelledby="dsh-unrestricted-prompt-title">
        <div className="dsh-unrestricted-header">
          <div className="dsh-unrestricted-headerTitle">
            <h4 id="dsh-unrestricted-prompt-title" className="dsh-unrestricted-subtitle">
              {t('promptEditorTitle')}
            </h4>
            <Tag tone={view.isCustomPrompt ? 'info' : 'neutral'}>
              {t(view.isCustomPrompt ? 'promptStateCustom' : 'promptStateDefault')}
            </Tag>
            {isDirty && (
              <Tag tone="warning">{t('promptStateUnsaved')}</Tag>
            )}
          </div>
          <div className="dsh-unrestricted-headerControls">
            {view.isCustomPrompt && !editorOpen && (
              <Button
                variant="ghost"
                size="sm"
                disabled={!controlsEditable}
                onClick={() => { void handleResetPrompt() }}
              >
                {t('promptEditorReset')}
              </Button>
            )}
            <Button
              variant={editorOpen ? 'toolbar' : 'outline'}
              size="sm"
              onClick={() => { setEditorOpen(open => !open) }}
            >
              {t(editorOpen ? 'closePromptEditor' : 'openPromptEditor')}
            </Button>
          </div>
        </div>
        <p className="dsh-unrestricted-note">{t('promptEditorDesc')}</p>

        {editorOpen && (
          <div className="dsh-unrestricted-editor">
            {!editorReady ? (
              <p className="dsh-unrestricted-note" role="status">{t('promptEditorLoading')}</p>
            ) : (
              <>
                <div className="dsh-unrestricted-previewHeader">
                  <p className="dsh-unrestricted-previewMeta">
                    {draft === '' ? 0 : draft.split('\n').length} {t('previewSize')}
                    {` · ${draft.length} ${t('promptEditorChars')} · ${fileSizeText(utf8ByteLength(draft))}`}
                  </p>
                  <span className="dsh-unrestricted-previewMeta">{t('promptEditorShortcutHint')}</span>
                </div>
                <textarea
                  className="dsh-unrestricted-editorInput"
                  aria-label={t('promptEditorTitle')}
                  placeholder={t('promptEditorPlaceholder')}
                  spellCheck={false}
                  value={draft}
                  disabled={!controlsEditable}
                  onChange={(event) => {
                    setDraft(event.target.value)
                    setHasLocalEdit(true)
                    setPromptFeedback(null)
                  }}
                  onKeyDown={(event) => {
                    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && canSave) {
                      event.preventDefault()
                      void handleSavePrompt()
                    }
                  }}
                />
                <div className="dsh-unrestricted-editorFooter">
                  <p
                    className="dsh-unrestricted-editorStatus"
                    data-tone={isDraftEmpty ? 'warning' : promptFeedback !== null ? 'success' : undefined}
                    role="status"
                  >
                    {isDraftEmpty
                      ? t('promptEditorEmptyHint')
                      : promptFeedback === 'saved'
                        ? t('promptEditorSaved')
                        : promptFeedback === 'reset'
                          ? t('promptEditorResetDone')
                          : ''}
                  </p>
                  <div className="dsh-unrestricted-headerControls">
                    {isDirty && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={view.busy}
                        onClick={handleDiscardPrompt}
                      >
                        {t('promptEditorDiscard')}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!canReset}
                      onClick={() => { void handleResetPrompt() }}
                    >
                      {t('promptEditorReset')}
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!canSave}
                      onClick={() => { void handleSavePrompt() }}
                    >
                      {t('promptEditorSave')}
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </section>

      {/* Card 3: Mode Coverage & Prompt Previews */}
      <section className="dsh-unrestricted-card" aria-labelledby="dsh-unrestricted-modes-title">
        <div className="dsh-unrestricted-header">
          <div className="dsh-unrestricted-headerTitle">
            <h4 id="dsh-unrestricted-modes-title" className="dsh-unrestricted-subtitle">{t('statusTitle')}</h4>
          </div>
          <div className="dsh-unrestricted-headerControls">
            <Button
              variant="outline"
              size="sm"
              disabled={view.busy}
              onClick={() => { void props.refresh() }}
            >
              {t('refresh')}
            </Button>
          </div>
        </div>
        <p className="dsh-unrestricted-note">{t('statusSubtitle')}</p>

        <ul className="dsh-unrestricted-modes">
          {visibleModeRows.map((row) => {
            const mode = status?.modes[row.id]
            const entry = view.previews[row.id]
            const isOpen = openPreview === row.id
            const previewText = entry?.preview?.text
            return (
              <li key={row.id} className="dsh-unrestricted-mode">
                <div className="dsh-unrestricted-modeMain">
                  <div className="dsh-unrestricted-modeInfo">
                    <div className="dsh-unrestricted-modeHeading">
                      <StateDot state={dotStateOf(mode)} />
                      <span className="dsh-unrestricted-modeName">{t(row.labelKey)}</span>
                      <Tag tone="outline">
                        <span className="dsh-unrestricted-mono">{t(row.presetKey)}</span>
                      </Tag>
                      <Tag tone={modeTagTone(mode)}>{t(stateKey(mode))}</Tag>
                    </div>
                    <p className="dsh-unrestricted-modeDesc">{t(row.descKey)}</p>
                  </div>
                  <div className="dsh-unrestricted-headerControls">
                    <Button
                      variant={isOpen ? 'toolbar' : 'outline'}
                      size="sm"
                      onClick={() => { togglePreview(row.id) }}
                    >
                      {t(isOpen ? 'hidePreview' : 'showPreview')}
                    </Button>
                  </div>
                </div>

                {mode !== undefined && mode.issues.length > 0 && (
                  <p className="dsh-unrestricted-issues">{formatIssues(mode.issues)}</p>
                )}

                {isOpen && (
                  <div className="dsh-unrestricted-preview">
                    {entry === undefined || entry.status === 'loading' ? (
                      <p className="dsh-unrestricted-note" role="status">{t('previewLoading')}</p>
                    ) : entry.status === 'failed' || entry.preview?.available === false ? (
                      <p className="dsh-unrestricted-banner" data-tone="error" role="alert">
                        {localizePreviewError(entry, t)}
                      </p>
                    ) : (
                      <>
                        <div className="dsh-unrestricted-previewHeader">
                          <p className="dsh-unrestricted-previewMeta">
                            {entry.preview?.lines} {t('previewSize')}
                            {entry.preview?.bytes !== undefined && ` · ${fileSizeText(entry.preview.bytes)}`}
                            {entry.preview?.source !== undefined && (
                              ` · ${t(entry.preview.source === 'live' ? 'previewSourceLive' : 'previewSourceStanding')}`
                            )}
                          </p>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => { void handleCopyPreview(row.id, previewText) }}
                          >
                            {t(copiedPreset === row.id ? 'copiedPreview' : 'copyPreview')}
                          </Button>
                        </div>
                        <pre className="dsh-unrestricted-previewText">{previewText}</pre>
                      </>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
        <p className="dsh-unrestricted-note">{t('subagentNote')}</p>
      </section>

    </div>
  )
}
