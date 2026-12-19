'use client'

import * as React from 'react'
import type { BundledLanguage, ShikiTransformer, ThemedToken } from 'shiki'

import { chunkLines, type FixedRowWindow, type LineChunk, useFixedRowWindow } from '@/components/chat/fixed-row-window'
import { exceedsHighlightBudget, SHIKI_COLOR_REPLACEMENTS, SHIKI_THEME } from '@/components/chat/shiki-highlighter'
import { ErrorBoundary } from '@/components/error-boundary'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useSeenOnce } from '@/hooks/use-seen-once'
import { useI18n } from '@/i18n'
import { shikiLanguageForFilename } from '@/lib/markdown-code'
import { cn } from '@/lib/utils'

/**
 * Renders a unified diff for a tool's file edit. Two paths share one parse:
 *  - `SyntaxDiff` highlights the change *content* in the file's language via
 *    Shiki, then a per-line transformer paints the add/remove tint on top.
 *  - `DiffLines` is the color-only fallback (no language, over budget, or while
 *    Shiki loads).
 * Compact cards drop git file-headers + `@@` hunk noise and the `+/-` gutter so changes
 * read by color + a 2px gutter accent, the way Cursor does.
 */
type DiffKind = 'add' | 'context' | 'remove'

export interface DiffLine {
  kind: DiffKind
  text: string
  /** Unchanged lines omitted between hunks. Only present on separator rows. */
  gap?: number
  /** 1-based line number in the old/new file (absent on the "other" side of an
   *  add/remove, and on hunk-separator blanks). */
  newNo?: number
  oldNo?: number
}

interface ParsedHunk {
  lines: Array<{ kind: DiffKind; text: string }>
  newEmpty: boolean
  newStart: number
  oldStart: number
}

// Tint + 2px gutter accent per change kind. Text color is included for the
// plain renderer; the Shiki path omits it so syntax colors win, layering only
// the background + border.
const DIFF_KIND_TINT: Record<DiffKind, string> = {
  add: 'border-(--ui-diff-add-border) bg-(--ui-diff-add-background)',
  context: 'border-transparent',
  remove: 'border-(--ui-diff-remove-border) bg-(--ui-diff-remove-background)'
}

const DIFF_KIND_TEXT: Record<DiffKind, string> = {
  add: 'text-(--ui-diff-add-foreground)',
  context: '',
  remove: 'text-(--ui-diff-remove-foreground)'
}

const DIFF_LINE_BASE = 'block min-w-max whitespace-pre border-l-2 px-2.5 py-px'
const PREVIEW_DIFF_LINE_BASE = 'block h-5 min-w-max whitespace-pre px-2.5 leading-5'
const PREVIEW_CHUNK_LINES = 200
const PREVIEW_LINE_PX = 20
const PREVIEW_OVERSCAN_LINES = 400

// Bleed out of the tool-card body's `p-1.5` so tints/borders run flush to the
// card edges (rounded corners clip via the card's overflow); compact height
// with internal scroll like a code block.
// `overscroll-y-auto` so reaching the box's top/bottom hands the wheel back to
// the page (no scroll-trap); `overscroll-x-contain` keeps a trackpad's sideways
// overscroll on long code lines from firing browser back/forward navigation.
const DIFF_BOX_CLASS =
  '-mx-1.5 -mb-1.5 max-h-[12rem] max-w-none min-w-0 overflow-auto overscroll-x-contain overscroll-y-auto font-mono text-[length:calc(0.7rem*var(--conversation-meta-scale,1))] leading-relaxed text-(--ui-text-secondary)'

function diffKind(line: string): DiffKind {
  if (line.startsWith('+') && !line.startsWith('+++')) {
    return 'add'
  }

  if (line.startsWith('-') && !line.startsWith('---')) {
    return 'remove'
  }

  return 'context'
}

// Drop the leading +/-/space gutter so changes read by color alone, keeping the
// rest of the indentation intact.
function stripDiffMarker(line: string): string {
  if (diffKind(line) !== 'context' || line.startsWith(' ')) {
    return line.slice(1)
  }

  return line
}

// Git-style unified diffs arrive with a file-header preamble — `diff --git`,
// `index …`, `--- a/path`, `+++ b/path`, and Hermes' own `a/path → b/path`
// arrow line. That preamble just repeats the path (which the tool row already
// shows) and reads especially badly for absolute paths (`a//Users/…`). Strip
// the leading header zone up to the first hunk.
const DIFF_HEADER_PREFIXES = [
  'diff --git',
  'index ',
  '--- ',
  '+++ ',
  'similarity ',
  'rename ',
  'new file',
  'deleted file'
]

function isArrowHeaderLine(line: string): boolean {
  const trimmed = line.trim()

  return trimmed.includes('→') && /^\S.*→\s*\S+$/.test(trimmed) && !/^[+\-@]/.test(trimmed)
}

/** Exported for tests. */
export function stripDiffFileHeaders(diff: string): string {
  const lines = diff.split('\n')
  let start = 0

  for (; start < lines.length; start += 1) {
    const line = lines[start]

    if (line.startsWith('@@')) {
      break
    }

    if (line.trim() === '' || isArrowHeaderLine(line) || DIFF_HEADER_PREFIXES.some(prefix => line.startsWith(prefix))) {
      continue
    }

    break
  }

  return lines.slice(start).join('\n')
}

function parseHunks(diff: string): ParsedHunk[] {
  const hunks: ParsedHunk[] = []
  let active: null | ParsedHunk = null

  for (const line of stripDiffFileHeaders(diff).split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)

      if (!match) {
        active = null

        continue
      }

      active = { oldStart: Number(match[1]), newStart: Number(match[2]), newEmpty: match[3] === '0', lines: [] }
      hunks.push(active)

      continue
    }

    if (line.startsWith('diff --git ')) {
      active = null
    }

    // Only prefixed lines consume a number. This skips the EOF newline and
    // the no-newline annotation; inside a hunk even +++i and ---i are edits.
    if (!active || !/^[+ -]/.test(line)) {
      continue
    }

    const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'remove' : 'context'

    active.lines.push({ kind, text: line.slice(1) })
  }

  return hunks.filter(hunk => hunk.lines.length > 0)
}

// Cleaned diff → renderable lines: file-headers + `@@` hunks dropped (a blank
// separator kept between hunks), markers stripped, kind recorded. Old/new line
// numbers are tracked from each `@@ -a,b +c,d @@` header so a caller that wants
// a gutter (the preview) can render them; the blank separator carries none.
function parseDiff(diff: string): DiffLine[] {
  const hunks = parseHunks(diff)

  if (hunks.length === 0) {
    // Fallback for unexpected non-hunk payloads.
    return stripDiffFileHeaders(diff)
      .split('\n')
      .map(line => ({ kind: diffKind(line), text: stripDiffMarker(line) }))
  }

  const out: DiffLine[] = []
  let newNo = 1

  for (const hunk of hunks) {
    let oldNo = hunk.oldStart
    // A zero-length range names the line *before* the deletion.
    const firstNew = hunk.newStart + Number(hunk.newEmpty)

    if (out.length) {
      out.push({ kind: 'context', text: '', gap: Math.max(0, firstNew - newNo) })
    }

    newNo = firstNew

    for (const line of hunk.lines) {
      const entry: DiffLine = { kind: line.kind, text: line.text }

      if (line.kind === 'add') {
        entry.newNo = newNo++
      } else if (line.kind === 'remove') {
        entry.oldNo = oldNo++
      } else {
        entry.oldNo = oldNo++
        entry.newNo = newNo++
      }

      out.push(entry)
    }
  }

  return out
}

// Build a full-file diff view anchored to the CURRENT file text. Every current
// line is emitted from `fullText` with its real new-file line number; hunks only
// mark those rows as added and insert deleted rows between them. That keeps the
// preview's SOURCE and DIFF views on the same line map even when git returns
// compact hunks or removed-only rows.
function parseFullFileDiff(diff: string, fullText: string): DiffLine[] {
  const hunks = parseHunks(diff)
  const fullLines = fullText.split('\n')

  if (hunks.length === 0) {
    return fullLines.map((text, index) => ({ kind: 'context', newNo: index + 1, oldNo: index + 1, text }))
  }

  const added = new Set<number>()
  const oldNoByNewNo = new Map<number, number>()
  const removalsByNewNo = new Map<number, DiffLine[]>()
  const out: DiffLine[] = []

  for (const hunk of hunks) {
    let oldNo = hunk.oldStart
    let newNo = hunk.newStart

    for (const line of hunk.lines) {
      if (line.kind === 'add') {
        added.add(newNo)
        newNo += 1
      } else if (line.kind === 'remove') {
        const anchor = Math.max(1, Math.min(newNo, fullLines.length + 1))
        const bucket = removalsByNewNo.get(anchor) ?? []

        bucket.push({ kind: 'remove', oldNo, text: line.text })
        removalsByNewNo.set(anchor, bucket)
        oldNo += 1
      } else {
        oldNoByNewNo.set(newNo, oldNo)
        oldNo += 1
        newNo += 1
      }
    }
  }

  for (let index = 0; index < fullLines.length; index += 1) {
    const newNo = index + 1
    const removals = removalsByNewNo.get(newNo)

    if (removals) {
      out.push(...removals)
    }

    out.push({
      kind: added.has(newNo) ? 'add' : 'context',
      newNo,
      oldNo: oldNoByNewNo.get(newNo),
      text: fullLines[index] ?? ''
    })
  }

  const trailingRemovals = removalsByNewNo.get(fullLines.length + 1)

  if (trailingRemovals) {
    out.push(...trailingRemovals)
  }

  return out
}

/** Exported for the lazily-loaded SyntaxDiff (syntax-diff.tsx). */
export function DiffBody({ lines, syntax }: { lines: DiffLine[]; syntax?: boolean }) {
  return (
    <>
      {lines.map((line, index) => (
        <span
          className={cn(DIFF_LINE_BASE, DIFF_KIND_TINT[line.kind], !syntax && DIFF_KIND_TEXT[line.kind])}
          key={`${index}-${line.text}`}
        >
          {line.text || ' '}
        </span>
      ))}
    </>
  )
}

// shiki FontStyle is a bitmask: Italic=1, Bold=2, Underline=4.
function tokenStyle({ bgColor, color, fontStyle = 0 }: ThemedToken): React.CSSProperties | undefined {
  if (!color && !bgColor && !fontStyle) {
    return undefined
  }

  return {
    backgroundColor: bgColor,
    color,
    fontStyle: fontStyle & 1 ? 'italic' : undefined,
    fontWeight: fontStyle & 2 ? 700 : undefined,
    textDecorationLine: fontStyle & 4 ? 'underline' : undefined
  }
}

function useThemeName(enabled: boolean) {
  const current = () => (document.documentElement.classList.contains('dark') ? SHIKI_THEME.dark : SHIKI_THEME.light)
  const [theme, setTheme] = React.useState(current)

  React.useEffect(() => {
    if (!enabled) {
      return
    }

    setTheme(current())
    const observer = new MutationObserver(() => setTheme(current()))

    observer.observe(document.documentElement, { attributeFilter: ['class'], attributes: true })

    return () => observer.disconnect()
  }, [enabled])

  return theme
}

function useDiffTokens(lines: DiffLine[], language: string) {
  const code = React.useMemo(() => (language ? lines.map(line => line.text).join('\n') : ''), [language, lines])
  const theme = useThemeName(Boolean(language))
  const [tokens, setTokens] = React.useState<ThemedToken[][] | null>(null)

  React.useEffect(() => {
    let cancelled = false

    setTokens(null)
    if (!language) {
      return
    }

    // Dynamic import so the multi-MB shiki chunk stays off the cold-start
    // path — this effect only runs once a highlightable diff is on screen.
    void import('shiki')
      .then(({ codeToTokens }) =>
        codeToTokens(code, { colorReplacements: SHIKI_COLOR_REPLACEMENTS, lang: language as BundledLanguage, theme })
      )
      .then(result => {
        if (!cancelled) {
          setTokens(result.tokens)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTokens([])
        }
      })

    return () => {
      cancelled = true
    }
  }, [code, language, theme])

  return tokens
}

function lineContent(line: DiffLine, tokens?: ThemedToken[]) {
  return tokens?.length
    ? tokens.map(token => (
        <span key={token.offset} style={tokenStyle(token)}>
          {token.content}
        </span>
      ))
    : line.text || ' '
}

function PreviewDiffRows({
  afterLines = 0,
  beforeLines = 0,
  chunks,
  tokens
}: {
  afterLines?: number
  beforeLines?: number
  chunks: Array<LineChunk<DiffLine>>
  tokens?: ThemedToken[][] | null
}) {
  return (
    <>
      {beforeLines > 0 && <div aria-hidden style={{ height: beforeLines * PREVIEW_LINE_PX }} />}
      {chunks.map(chunk => (
        <div className="block" key={chunk.start}>
          {chunk.lines.map((line, offset) => {
            const index = chunk.start + offset

            return (
              <span className={cn(PREVIEW_DIFF_LINE_BASE, DIFF_KIND_TINT[line.kind])} key={`${index}-${line.text}`}>
                {lineContent(line, tokens?.[index])}
              </span>
            )
          })}
        </div>
      ))}
      {afterLines > 0 && <div aria-hidden style={{ height: afterLines * PREVIEW_LINE_PX }} />}
    </>
  )
}

function TokenizedDiffBody({
  afterLines,
  beforeLines,
  chunked = false,
  chunks,
  language,
  lines
}: {
  afterLines?: number
  beforeLines?: number
  chunked?: boolean
  chunks?: Array<LineChunk<DiffLine>>
  language: string
  lines: DiffLine[]
}) {
  const tokens = useDiffTokens(lines, language)

  if (!tokens && !chunked) {
    return <DiffBody lines={lines} />
  }

  return (
    <PreviewDiffRows
      afterLines={afterLines}
      beforeLines={beforeLines}
      chunks={chunks ?? chunkLines(lines, PREVIEW_CHUNK_LINES)}
      tokens={tokens}
    />
  )
}

// Shiki transformer: tag each `.line` with the diff tint for its kind, so the
// syntax-highlighted output keeps add/remove backgrounds + the gutter accent.
// Exported for the lazily-loaded SyntaxDiff (syntax-diff.tsx).
export function diffLineTransformer(kinds: DiffKind[]): ShikiTransformer {
  return {
    line(node, line) {
      const kind = kinds[line - 1] ?? 'context'

      const existing = Array.isArray(node.properties.className)
        ? (node.properties.className as string[])
        : node.properties.className
          ? [String(node.properties.className)]
          : []

      node.properties.className = [...existing, DIFF_LINE_BASE, DIFF_KIND_TINT[kind]]
    }
  }
}

function SyntaxDiff({ language, lines }: { language: string; lines: DiffLine[] }) {
  // The Shiki hook lives in a lazily-loaded module (syntax-diff.tsx) so the
  // multi-MB shiki chunk stays off the cold-start path. Until it (and the
  // highlight itself) resolves, show the plain colored diff — no flash.
  //
  // A rejected dynamic import (e.g. a packaged app whose renderer window is
  // pointed at the asar copy of dist/ while the chunk only exists in
  // app.asar.unpacked, #93479) throws past Suspense, which only covers the
  // pending state. Without a local boundary that throw reaches the workspace
  // ContribBoundary and blanks the whole pane instead of just this diff.
  return (
    <ErrorBoundary fallback={() => <DiffBody lines={lines} />} label="syntax-diff">
      <React.Suspense fallback={<DiffBody lines={lines} />}>
        <LazySyntaxDiff language={language} lines={lines} />
      </React.Suspense>
    </ErrorBoundary>
  )
}

const LazySyntaxDiff = React.lazy(() => import('./syntax-diff'))

interface DiffLinesProps extends Omit<React.ComponentProps<'pre'>, 'children'> {
  text: string
}

export function DiffLines({ className, text, ...props }: DiffLinesProps) {
  const lines = React.useMemo(() => parseDiff(text), [text])

  return (
    <pre className={cn(DIFF_BOX_CLASS, className)} data-slot="diff-lines" {...props}>
      <DiffBody lines={lines} />
    </pre>
  )
}

// Coalesce consecutive same-kind changed rows into runs, each placed by line
// fraction (no DOM measurement). Context rows produce no tick.
function overviewRuns(lines: DiffLine[]): { kind: 'add' | 'remove'; sizePct: number; startPct: number }[] {
  const total = lines.length || 1
  const runs: { kind: 'add' | 'remove'; sizePct: number; startPct: number }[] = []

  for (let i = 0; i < lines.length;) {
    const kind = lines[i].kind

    if (kind === 'context') {
      i += 1

      continue
    }

    let j = i + 1

    while (j < lines.length && lines[j].kind === kind) {
      j += 1
    }

    runs.push({ kind, sizePct: ((j - i) / total) * 100, startPct: (i / total) * 100 })
    i = j
  }

  return runs
}

// VS Code-style overview ruler: a thin strip pinned to the diff's right edge with
// a green/red tick per change, positioned by line fraction. Pinned to the
// viewport (not the scrolled content) by living as an absolute sibling of the
// scroller inside a relative wrapper — so no scroll listener or measurement.
function DiffOverviewRuler({ lines }: { lines: DiffLine[] }) {
  const runs = React.useMemo(() => overviewRuns(lines), [lines])

  if (runs.length === 0) {
    return null
  }

  return (
    <div aria-hidden className="pointer-events-none absolute top-0 right-0 bottom-0 w-1.5 opacity-80">
      {/* Cap the tick field to the diff's natural height (rows × line px) so a
          short diff renders thin, line-aligned ticks instead of stretching a few
          changes into gross full-height blocks. A long diff hits the 100% cap and
          compresses into a true overview. */}
      <div className="relative w-full" style={{ height: `min(100%, ${lines.length * PREVIEW_LINE_PX}px)` }}>
        {runs.map((run, index) => (
          <div
            className={cn(
              'absolute inset-x-0',
              run.kind === 'add' ? 'bg-(--ui-diff-add-border)' : 'bg-(--ui-diff-remove-border)'
            )}
            key={index}
            style={{ height: `max(0.125rem, ${run.sizePct}%)`, top: `${run.startPct}%` }}
          />
        ))}
      </div>
    </div>
  )
}

const REVIEW_PREVIEW_ROWS = 12
const REVIEW_CHUNK_LINES = 48

interface InlineReviewProps {
  actions?: React.ReactNode
  chunks: Array<LineChunk<DiffLine>>
  className?: string
  language: string
  lines: DiffLine[]
  rowWindow: FixedRowWindow
}

// Keep navigation inside this editor. scrollIntoView would also move the
// transcript, and distant hunks need not even have a DOM node yet.
function InlineReview({ actions, chunks, className, language, lines, rowWindow }: InlineReviewProps) {
  const { t } = useI18n()
  const copy = t.statusStack.coding
  const id = React.useId()
  const tokens = useDiffTokens(lines, language)
  const { afterRows, beforeRows, onScroll, scrollerRef } = rowWindow
  const [expanded, setExpanded] = React.useState(false)
  const [selected, setSelected] = React.useState<number | null>(null)
  const { columns, starts, targets } = React.useMemo(() => {
    const starts = [0]
    const targets: number[] = []
    let largest = 99

    lines.forEach((line, index) => {
      if (line.gap != null) {
        starts.push(index + 1)
      } else if (line.kind !== 'context') {
        // Keep the leading context in view but mark the first actual change,
        // never a blank line that happens to start the hunk.
        targets[starts.length - 1] ??= index
      }
      largest = Math.max(largest, line.oldNo ?? 0, line.newNo ?? 0)
    })

    return { columns: `repeat(2, ${String(largest).length + 1}ch) 2.5ch`, starts, targets }
  }, [lines])
  const active = Math.min(selected ?? 0, starts.length - 1)
  const multiple = starts.length > 1
  const expandLabel = expanded ? t.common.collapse : t.common.expand

  function jump(step: number) {
    const next = (active + step + starts.length) % starts.length

    setSelected(next)
    if (scrollerRef.current) {
      scrollerRef.current.scrollTop = starts[next] * PREVIEW_LINE_PX
    }
  }

  return (
    <div
      className={cn(
        '@container -mx-1.5 -mb-1.5 min-w-0 bg-(--ui-editor-surface-background) text-(--ui-text-secondary)',
        className
      )}
      data-slot="file-diff-panel"
      onKeyDown={event => {
        if (multiple && event.key === 'F7' && !event.altKey && !event.metaKey && !event.ctrlKey) {
          event.preventDefault()
          event.stopPropagation()
          jump(event.shiftKey ? -1 : 1)
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-1 border-b border-(--ui-stroke-tertiary) px-2 py-1 text-xs">
        <span className={cn('min-w-0 truncate text-(--ui-text-tertiary)', multiple && 'hidden @xs:inline')}>
          {copy.review}
        </span>
        {multiple && (
          <div className="flex shrink-0 items-center" dir="ltr">
            <Button
              aria-controls={id}
              aria-keyshortcuts="Shift+F7"
              aria-label={copy.previousHunk}
              onClick={() => jump(-1)}
              size="icon-xs"
              title={`${copy.previousHunk} (Shift+F7)`}
              type="button"
              variant="ghost"
            >
              <Codicon name="chevron-up" />
            </Button>
            <span aria-live="polite" className="px-1 font-mono tabular-nums">
              {active + 1} / {starts.length}
            </span>
            <Button
              aria-controls={id}
              aria-keyshortcuts="F7"
              aria-label={copy.nextHunk}
              onClick={() => jump(1)}
              size="icon-xs"
              title={`${copy.nextHunk} (F7)`}
              type="button"
              variant="ghost"
            >
              <Codicon name="chevron-down" />
            </Button>
          </div>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          {lines.length > REVIEW_PREVIEW_ROWS && (
            <Button
              aria-controls={id}
              aria-expanded={expanded}
              aria-label={expandLabel}
              onClick={() => setExpanded(value => !value)}
              size="xs"
              title={expandLabel}
              type="button"
              variant="ghost"
            >
              <Codicon name={expanded ? 'fold' : 'unfold'} />
              <span className="hidden @xs:inline">{expandLabel}</span>
            </Button>
          )}
          {actions}
        </div>
      </div>
      <div
        aria-label={copy.review}
        className="overflow-auto overscroll-x-contain font-mono text-[length:calc(0.75rem*var(--conversation-meta-scale,1))] tabular-nums focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset [tab-size:4]"
        data-selectable-text="true"
        dir="ltr"
        id={id}
        onScroll={onScroll}
        ref={scrollerRef}
        role="region"
        style={{ maxHeight: expanded ? 'max(20rem, 60vh)' : REVIEW_PREVIEW_ROWS * PREVIEW_LINE_PX }}
        tabIndex={0}
      >
        <div className="w-max min-w-full whitespace-pre">
          {beforeRows > 0 && <div aria-hidden style={{ height: beforeRows * PREVIEW_LINE_PX }} />}
          {chunks.map(chunk =>
            chunk.lines.map((line, offset) => {
              const index = chunk.start + offset

              if (line.gap != null) {
                return (
                  <div
                    className="h-[20px] bg-(--ui-bg-quaternary) text-(--ui-text-tertiary) select-none"
                    data-slot="diff-gap"
                    key={index}
                  >
                    <span className="sticky left-0 px-3 text-[0.6875rem] leading-[20px]">
                      ⋯ {line.gap ? t.install.lines(line.gap) : ''}
                    </span>
                  </div>
                )
              }

              const rowTokens = tokens?.[index]
              const current = multiple && targets[active] === index

              return (
                <div
                  aria-current={current ? 'location' : undefined}
                  className={cn(
                    'flex h-[20px] leading-[20px]',
                    DIFF_KIND_TINT[line.kind],
                    // An expanded editor may already fit both hunks: a jump
                    // still needs a visible destination when scrollTop clamps.
                    current && selected !== null && 'ring-1 ring-inset ring-(--ui-accent)/50'
                  )}
                  data-diff-kind={line.kind}
                  key={index}
                >
                  <span
                    className="sticky left-0 shrink-0 bg-(--ui-editor-surface-background) select-none"
                    data-glass-opaque=""
                  >
                    <span
                      className={cn(
                        'grid border-l-2 pr-0.5 text-right text-(--ui-text-tertiary)',
                        DIFF_KIND_TINT[line.kind],
                        DIFF_KIND_TEXT[line.kind],
                        current && 'bg-(--ui-accent)/15 font-semibold text-(--ui-text-primary)'
                      )}
                      data-slot="diff-gutter"
                      style={{ gridTemplateColumns: columns }}
                    >
                      <span>{line.oldNo}</span>
                      <span>{line.newNo}</span>
                      <span className="text-center font-bold">
                        {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ''}
                      </span>
                    </span>
                  </span>
                  <span className={cn('pr-4 pl-1.5', !rowTokens?.length && DIFF_KIND_TEXT[line.kind])}>
                    {lineContent(line, rowTokens)}
                  </span>
                </div>
              )
            })
          )}
          {afterRows > 0 && <div aria-hidden style={{ height: afterRows * PREVIEW_LINE_PX }} />}
        </div>
      </div>
    </div>
  )
}

interface FileDiffPanelProps {
  /** Override the default (tool-card) box styling — the full-height preview
   *  cancels the bleed/clamp so the diff fills its pane. */
  className?: string
  diff: string
  /** Current file text. When provided, the panel expands hunked diffs into a
   *  full-file view so unchanged lines are preserved between hunks. */
  fullText?: string
  /** Opt into the editor toolbar and paired gutters for a hunked tool result. */
  inlineReview?: { actions?: React.ReactNode }
  path?: string
  /** Render the full preview’s single line-number gutter. */
  showLineNumbers?: boolean
  /** Window the rows (fixed-row virtualization) WITHOUT a gutter — for a large
   *  diff in a scrolling pane (the review panel), so only visible rows mount
   *  instead of highlighting every line. `showLineNumbers` implies windowing. */
  virtualized?: boolean
}

function canHighlightDiff(language: string, diff: string, fullText?: string): boolean {
  return Boolean(language) && !exceedsHighlightBudget(fullText ?? diff)
}

export function FileDiffPanel({
  className,
  diff,
  fullText,
  inlineReview,
  path,
  showLineNumbers = false,
  virtualized = false
}: FileDiffPanelProps) {
  const lines = React.useMemo(
    () => (fullText != null ? parseFullFileDiff(diff, fullText) : parseDiff(diff)),
    [diff, fullText]
  )

  const windowed = showLineNumbers || virtualized
  const review = !windowed && fullText == null ? inlineReview : undefined
  // A chat can contain many open editors at once, each only a few rows tall.
  const chunkSize = review ? REVIEW_CHUNK_LINES : PREVIEW_CHUNK_LINES
  const lineChunks = React.useMemo(() => chunkLines(lines, chunkSize), [lines, chunkSize])

  const rowWindow = useFixedRowWindow({
    overscanRows: review ? REVIEW_CHUNK_LINES : PREVIEW_OVERSCAN_LINES,
    rowPx: PREVIEW_LINE_PX,
    rowsPerChunk: chunkSize,
    totalRows: lines.length
  })

  const { afterRows, beforeRows, endChunk, onScroll, scrollerRef, startChunk } = rowWindow
  const visibleLineChunks = lineChunks.slice(startChunk, endChunk + 1)

  const language = shikiLanguageForFilename(path)
  const canHighlight = canHighlightDiff(language, diff, fullText)
  // Edit-tool cards open their diff by default, so a session full of file edits
  // used to tokenize every diff in the loaded window on each switch (seconds of
  // Shiki on the click path). The compact card keeps the plain colored rows
  // until it is first on screen. Windowed panels are unchanged: they mount only
  // the visible rows but still tokenize the whole diff.
  const boxRef = React.useRef<HTMLDivElement>(null)
  const seen = useSeenOnce(boxRef, canHighlight && !windowed)

  if (review) {
    return (
      <div className="min-w-0" ref={boxRef}>
        <InlineReview
          actions={review.actions}
          chunks={visibleLineChunks}
          className={className}
          language={canHighlight && seen ? language : ''}
          lines={lines}
          rowWindow={rowWindow}
        />
      </div>
    )
  }

  // Windowed: we own fixed-height rows and render only the visible chunks, so a
  // large diff never mounts every line (TokenizedDiffBody still tokenizes the
  // whole diff once). Compact tool cards
  // are small/clamped, so they let Shiki own the rows (SyntaxDiff).
  const windowedBody = canHighlight ? (
    <TokenizedDiffBody
      afterLines={afterRows}
      beforeLines={beforeRows}
      chunked
      chunks={visibleLineChunks}
      language={language}
      lines={lines}
    />
  ) : (
    <PreviewDiffRows afterLines={afterRows} beforeLines={beforeRows} chunks={visibleLineChunks} />
  )

  const compactBody =
    !canHighlight || !seen ? (
      <DiffBody lines={lines} />
    ) : fullText != null ? (
      <TokenizedDiffBody language={language} lines={lines} />
    ) : (
      <SyntaxDiff language={language} lines={lines} />
    )

  if (!windowed) {
    return (
      <div className={cn(DIFF_BOX_CLASS, className)} data-slot="file-diff-panel" ref={boxRef}>
        {compactBody}
      </div>
    )
  }

  // Windowed: a fixed-row scroller renders only the visible rows (killing the
  // full-Shiki-of-every-line freeze on large diffs). With `showLineNumbers` a
  // VS Code-style gutter (new number for context/adds, old for removals) sits in
  // a left column; the scroller owns scroll so the overview ruler (an absolute
  // sibling) stays viewport-fixed.
  return (
    <div className={cn(DIFF_BOX_CLASS, 'relative overflow-hidden', className)} data-slot="file-diff-panel">
      <div
        className={cn('absolute inset-0 overflow-auto', showLineNumbers && 'pr-2.5')}
        onScroll={onScroll}
        ref={scrollerRef}
      >
        {showLineNumbers ? (
          <div className="grid min-w-max grid-cols-[auto_minmax(0,1fr)]">
            <div
              className="sticky left-0 z-1 select-none bg-(--ui-editor-surface-background) py-3 text-muted-foreground/55"
              // Masks the code scrolling horizontally beneath it, so it has to
              // stay opaque when window glass thins the field. See
              // `[data-glass-opaque]` in styles.css.
              data-glass-opaque=""
            >
              {beforeRows > 0 && <div aria-hidden style={{ height: beforeRows * PREVIEW_LINE_PX }} />}
              {visibleLineChunks.map(chunk => (
                <div className="block" key={chunk.start}>
                  {chunk.lines.map((line, offset) => {
                    const index = chunk.start + offset

                    return (
                      <div
                        className="h-5 w-9 pr-2 text-right leading-5 tabular-nums"
                        key={`${index}-${line.oldNo}-${line.newNo}`}
                      >
                        {line.newNo ?? ''}
                      </div>
                    )
                  })}
                </div>
              ))}
              {afterRows > 0 && <div aria-hidden style={{ height: afterRows * PREVIEW_LINE_PX }} />}
            </div>
            <div className="min-w-0">{windowedBody}</div>
          </div>
        ) : (
          <div className="min-w-0">{windowedBody}</div>
        )}
      </div>
      <DiffOverviewRuler lines={lines} />
    </div>
  )
}
