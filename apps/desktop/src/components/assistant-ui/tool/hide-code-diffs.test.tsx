import type { ThreadMessage } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ComposerScopeProvider, MAIN_COMPOSER_SCOPE } from '@/app/chat/composer/scope'
import { PRIMARY_SESSION_VIEW, SessionViewProvider } from '@/app/chat/session-view'
import { upsertToolPart } from '@/lib/chat-messages'
import { toRuntimeMessage } from '@/lib/chat-runtime'
import * as clipboard from '@/lib/clipboard'
import * as fs from '@/lib/desktop-fs'
import * as preview from '@/store/preview'
import { $activeSessionId, $connection, $currentCwd, $selectedStoredSessionId } from '@/store/session'
import { $hideCodeDiffs, $toolDisclosureStates, setHideCodeDiffs, setToolViewMode } from '@/store/tool-view'

import { assistantMessage, stubThreadEnvironment, stubThreadViewportSize, ThreadRuntime } from '../test-utils'
import { Thread } from '../thread'

import { observedFileTarget } from './observed-file-action'

stubThreadEnvironment()
stubThreadViewportSize()

const diff = '--- a/demo.ts\n+++ b/demo.ts\n@@ -1 +1,2 @@\n-beforeEdit\n+afterEdit\n+addedLine'

function editMessage(toolName: string, failed = false, inlineDiff = diff): ThreadMessage {
  return {
    ...assistantMessage(),
    content: [
      {
        type: 'tool-call',
        toolCallId: `edit-${toolName}`,
        toolName,
        args: { path: '/repo/demo.ts', content: 'afterEdit\naddedLine' },
        argsText: '{}',
        result: failed
          ? { success: false, error: 'File is read-only' }
          : { success: true, path: '/repo/demo.ts', inline_diff: inlineDiff }
      }
    ]
  } as ThreadMessage
}

beforeEach(() => {
  $toolDisclosureStates.set({})
  setHideCodeDiffs(false)
  setToolViewMode('product')
})

afterEach(() => {
  cleanup()
  setHideCodeDiffs(false)
  setToolViewMode('product')
  $toolDisclosureStates.set({})
})

it('keeps edit counts without code in either display mode and restores disclosure when disabled', async () => {
  for (const toolName of ['patch', 'edit_file', 'write_file']) {
    const { container } = render(
      <ThreadRuntime messages={[editMessage(toolName)]}>
        <Thread />
      </ThreadRuntime>
    )

    await waitFor(() => expect(container.querySelector('[data-tool-row][data-file-edit]')).not.toBeNull())
    const row = container.querySelector('[data-tool-row]')!
    // An explicitly open historical row must not override the preference.
    const toggle = row.querySelector('button[aria-expanded]')!
    fireEvent.click(toggle)
    fireEvent.click(toggle)

    for (const mode of ['product', 'technical'] as const) {
      act(() => {
        setToolViewMode(mode)
        setHideCodeDiffs(true)
      })
      await waitFor(() => expect(row.hasAttribute('data-tool-open')).toBe(false))
      expect(row.textContent).toContain('+2')
      expect(row.textContent).toContain('−1')
      expect(row.textContent).not.toContain('afterEdit')
      expect(row.textContent).not.toContain('beforeEdit')
      expect(row.querySelector('pre, code, button[aria-expanded]')).toBeNull()
      expect($hideCodeDiffs.get()).toBe(true)
      expect(localStorage.getItem('hermes.desktop.toolView.hideCodeDiffs')).toBe('true')
    }

    act(() => setHideCodeDiffs(false))
    await waitFor(() => expect(row.hasAttribute('data-tool-open')).toBe(true))
    cleanup()
  }
})

it('still discloses failed edits when code diffs are hidden', async () => {
  setHideCodeDiffs(true)
  setToolViewMode('technical')

  const { container } = render(
    <ThreadRuntime messages={[editMessage('patch', true)]}>
      <Thread />
    </ThreadRuntime>
  )

  const toggle = container.querySelector('[data-tool-row] button[aria-expanded]')!
  expect(toggle).not.toBeNull()
  fireEvent.click(toggle)
  expect(await screen.findByText('File is read-only')).toBeTruthy()
  expect(container.textContent).not.toContain('afterEdit')
})

it('opens the current source only on click for the active primary owner and copies just the patch', async () => {
  const cwd = $currentCwd.get()
  const connection = $connection.get()
  const runtime = $activeSessionId.get()
  const stored = $selectedStoredSessionId.get()
  const read = vi.spyOn(fs, 'readDesktopFileText')
  const open = vi.spyOn(preview, 'openPreview').mockImplementation(() => {})
  const copy = vi.spyOn(clipboard, 'writeClipboardText').mockResolvedValue(undefined)
  const scope = { ...MAIN_COMPOSER_SCOPE, connectionId: 'web', profile: 'default' }
  const patch = diff.replaceAll('demo.ts', 'trail.py') + '\n'
  const context = 'Freehand · observed worktree change · job-private'
  const args = { path: 'trail.py', source: 'freehand', observation_only: true, job_id: 'job-private' }
  const inline_diff = `${context}\n${patch}`
  const message = toRuntimeMessage({
    id: 'live',
    role: 'assistant',
    pending: false,
    parts: upsertToolPart(
      [],
      {
        tool_id: 'edit',
        name: 'edit_file',
        args,
        context,
        inline_diff,
        result: JSON.stringify({ ...args, inline_diff, summary: context })
      },
      'complete'
    )
  })
  const thread = (owner = scope) => (
    <ComposerScopeProvider value={owner}>
      <ThreadRuntime messages={[message]}>
        <Thread />
      </ThreadRuntime>
    </ComposerScopeProvider>
  )

  try {
    $connection.set({ connectionId: 'web', mode: 'remote' } as NonNullable<typeof connection>)
    $currentCwd.set('/repo')
    $activeSessionId.set('runtime')
    $selectedStoredSessionId.set('stored')
    const { container, rerender } = render(thread())

    await waitFor(() => expect(container.querySelectorAll('[data-slot="diff-gutter"]')).toHaveLength(3))
    expect(container.textContent).not.toContain('job-private')
    expect(container.textContent).toContain('afterEdit')
    expect(screen.queryByRole('button', { name: 'Copy file' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }))
    expect(copy).toHaveBeenCalledWith(patch)
    expect(open).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Open file'))
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'file',
        path: '/repo/trail.py',
        previewKind: 'text',
        url: 'file:///repo/trail.py'
      }),
      'stored',
      'runtime',
      'default',
      'web'
    )
    rerender(<SessionViewProvider value={{ ...PRIMARY_SESSION_VIEW, kind: 'tile' }}>{thread()}</SessionViewProvider>)
    expect(screen.queryByText('Open file')).toBeNull()
    rerender(thread({ ...scope, connectionId: 'other' }))
    expect(screen.queryByText('Open file')).toBeNull()
    rerender(thread({ ...scope, profile: 'other' }))
    expect(screen.queryByText('Open file')).toBeNull()
    act(() => setHideCodeDiffs(true))
    await waitFor(() => expect(container.querySelector('[data-slot="file-diff-panel"]')).toBeNull())
    expect(container.textContent).not.toContain('afterEdit')
  } finally {
    cleanup()
    read.mockRestore()
    open.mockRestore()
    copy.mockRestore()
    $activeSessionId.set(runtime)
    $selectedStoredSessionId.set(stored)
    $currentCwd.set(cwd)
    $connection.set(connection)
  }
})

it('allows only explicit, contained source targets without resolving URLs or probing unknown files', () => {
  expect(observedFileTarget('/repo/src/a.ts', '/repo')?.path).toBe('/repo/src/a.ts')
  expect(observedFileTarget('src/a.ts', 'C:/repo')?.path).toBe('C:/repo/src/a.ts')
  expect(observedFileTarget('a.py', '')).toBeNull()
  for (const path of [
    '',
    '/repo2/a.ts',
    'https://site/a.py',
    'file:///repo/x.py',
    '//host/a.py',
    '../a.py',
    'src/../a.py',
    'src\\..\\a.py',
    '%2e%2e/a.py',
    'a.py\nb.py',
    'a.html',
    'a.svg',
    'a.pdf',
    'a.md',
    'a.bin',
    '.env',
    'a.png',
    'a.exe',
    'a.unknown',
    'C:/repo/a.py'
  ]) {
    expect(observedFileTarget(path, '/repo'), path).toBeNull()
  }
})
