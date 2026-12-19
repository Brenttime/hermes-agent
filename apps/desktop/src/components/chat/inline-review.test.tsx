import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FileDiffPanel } from './diff-lines'

const diff = [
  '--- a/demo.ts',
  '+++ b/demo.ts',
  '@@ -12,3 +19,4 @@ function demo()',
  '   before',
  '---i',
  '+++i',
  '+  more',
  '   after',
  '@@ -30 +37,0 @@',
  '-end',
  '\\ No newline at end of file',
  ''
].join('\r\n')

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('inline editor review', () => {
  it('resets both gutters at real hunk offsets and counts only missing context', () => {
    const { container } = render(<FileDiffPanel diff={diff} inlineReview={{}} />)
    const gutters = Array.from(container.querySelectorAll('[data-slot="diff-gutter"]'), gutter =>
      Array.from(gutter.children, cell => cell.textContent)
    )

    expect(gutters).toEqual([
      ['12', '19', ''],
      ['13', '', '−'],
      ['', '20', '+'],
      ['', '21', '+'],
      ['14', '22', ''],
      ['30', '', '−']
    ])
    expect(container.querySelector('[data-slot="diff-gap"]')?.textContent).toContain('15 lines')
    expect(container.querySelector('[aria-current="location"]')?.getAttribute('data-diff-kind')).toBe('remove')
    expect(container.textContent).toContain('  before')
    expect(container.textContent).toContain('++i')
    expect(container.textContent).not.toContain('@@')
    expect(screen.queryByRole('button', { name: 'Expand' })).toBeNull()
  })

  it('navigates unmounted hunks locally and expands without losing position', async () => {
    const long = ['@@ -0,0 +1,1200 @@', ...Array(1200).fill('+added'), '@@ -10 +1210 @@', '-last'].join('\n')
    const { container } = render(<FileDiffPanel diff={long} inlineReview={{}} />)
    const scroller = screen.getByRole('region', { name: 'Review' })

    expect(container.textContent).not.toContain('last')
    fireEvent.click(screen.getByRole('button', { name: 'Next hunk' }))
    expect(scroller.scrollTop).toBe(1201 * 20)
    fireEvent.scroll(scroller)
    await waitFor(() => expect(container.textContent).toContain('last'))
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    expect(scroller.scrollTop).toBe(1201 * 20)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
    fireEvent.keyDown(scroller, { key: 'F7', shiftKey: true })
    expect(scroller.scrollTop).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Previous hunk' }))
    expect(screen.getByText('2 / 2')).toBeTruthy()
    fireEvent.keyDown(scroller, { key: 'F7' })
    expect(screen.getByText('1 / 2')).toBeTruthy()
  })

  it('marks the keyboard destination even when both hunks fit the expanded editor', () => {
    const patch = ['@@ -0,0 +1,12 @@', ...Array(12).fill('+first'), '@@ -9 +21 @@', '-last'].join('\n')
    const { container } = render(<FileDiffPanel diff={patch} inlineReview={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    fireEvent.keyDown(screen.getByRole('region'), { key: 'F7' })
    expect(container.querySelector('[aria-current="location"]')?.textContent).toContain('last')
  })

  it('keeps syntax colors inside the same rows once Shiki loads', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const { container } = render(
      <FileDiffPanel diff={'@@ -0,0 +2 @@\n+const x = 1'} inlineReview={{}} path="demo.ts" />
    )

    await waitFor(
      () => expect(container.querySelector('[data-diff-kind="add"] span[style*="color:"]')).not.toBeNull(),
      { timeout: 15000 }
    )
    expect(container.textContent).toContain('const x = 1')
    expect(screen.queryByRole('button', { name: 'Next hunk' })).toBeNull()
  })

  it('leaves compact and full-file windowed views alone', () => {
    const { container, rerender } = render(<FileDiffPanel diff={diff} />)
    expect(container.querySelector('[data-slot="diff-gutter"]')).toBeNull()
    rerender(<FileDiffPanel diff={'@@ -2 +2 @@\n-old\n+new'} fullText={'first\nnew\nlast'} showLineNumbers />)
    expect(container.textContent).toContain('firstoldnewlast')
    expect(screen.queryByRole('region')).toBeNull()
  })
})
