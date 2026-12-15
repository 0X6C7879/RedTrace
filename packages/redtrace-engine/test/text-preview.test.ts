import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const browser = { window: {} as { redtraceTextPreview: {
  highlightYaml(text: string): string
  highlightTimeline(text: string): string
} } }
runInNewContext(readFileSync(new URL('../../../static/text-preview.js', import.meta.url), 'utf8'), browser)
const { highlightYaml, highlightTimeline } = browser.window.redtraceTextPreview

function backgrounds(html: string) {
  return Array.from(html.matchAll(/background:([^;" ]+)/g), match => match[1])
}

test('previews keep markup literal and preserve empty lines', () => {
  for (const render of [highlightYaml, highlightTimeline]) {
    const html = render('<label>: "A & B"\n\n  # <note>')
    assert.match(html, /&lt;label&gt;/)
    assert.match(html, /&quot;A &amp; B&quot;/)
    assert.match(html, /&nbsp;/)
    assert.match(html, /  # &lt;note&gt;/)
  }
})

test('YAML stripes follow top-level items and restart at each section', () => {
  const rows = backgrounds(highlightYaml('notes:\n- first\n  - nested\n\n  detail: yes\n- second\n- third\nnotes:\n- again'))
  assert.equal(rows.length, 9)
  assert.deepEqual(rows.slice(2, 5), [rows[1], rows[1], rows[1]])
  assert.notEqual(rows[5], rows[1])
  assert.equal(rows[6], rows[1])
  assert.equal(rows[8], rows[1])
})

test('timeline stripes alternate per timestamp, including multiline entries', () => {
  const rows = backgrounds(highlightTimeline('[09:15] one\ncontinued\n\n[10:20] two\n[11:00] three'))
  assert.equal(rows.length, 5)
  assert.deepEqual(rows.slice(1, 3), [rows[0], rows[0]])
  assert.notEqual(rows[3], rows[0])
  assert.equal(rows[4], rows[0])
})
