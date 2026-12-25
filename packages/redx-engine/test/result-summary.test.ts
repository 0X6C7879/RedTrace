import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_TOOL_TEXT_LIMIT,
  boundNonExecResult,
  boundedToolText,
  extractOutput,
  shouldBoundNonExecTool,
} from '../src/result-summary.ts'

test('extractOutput retains original JSON and text summary semantics', () => {
  const json = extractOutput(JSON.stringify({ facts: [1, 2], goals: [] }), 'application/json')
  assert.equal(json.format, 'json')
  assert.equal(json.type, 'object')
  assert.deepEqual(json.keys, ['facts', 'goals'])
  assert.equal(json.parseError, null)

  const plain = extractOutput('80/tcp open http\nhttps://target.local/login\nerror: timeout')
  assert.equal(plain.format, 'text')
  assert.deepEqual(plain.urls, ['https://target.local/login'])
  assert.equal(plain.ports?.length, 1)
  assert.equal(plain.errorLines?.length, 1)
})

test('O2: oversized non-exec tool outputs truncate content text with continuation hint while preserving full details', () => {
  const largePayload = {
    facts: Array.from({ length: 120 }, (_, i) => ({
      id: `fact-${i}`,
      title: `Finding evidence item #${i}`,
      summary: 'A'.repeat(200),
    })),
    nextOffset: 120,
  }
  const serialized = JSON.stringify(largePayload)
  assert.ok(serialized.length > DEFAULT_TOOL_TEXT_LIMIT)

  for (const [name, args] of [
    ['read_graph', {}],
    ['knowledge_search', { query: 'nginx' }],
    ['knowledge_read', { id: 'CVE-2025-1234' }],
    ['legion_inspect', { action: 'board' }],
    ['legion_board', {}],
    ['legion_read_run', { runId: 'run-1' }],
  ] as const) {
    assert.equal(shouldBoundNonExecTool(name, args), true, name)
    const wrapped = boundNonExecResult(name, args, {
      content: [{ type: 'text', text: serialized }],
      details: largePayload,
    })
    const text = wrapped.content[0].text!
    assert.ok(text.length <= DEFAULT_TOOL_TEXT_LIMIT, `${name} text length ${text.length} should be bounded`)
    assert.match(text, /truncated; totalChars=/)
    assert.match(text, /summary=/)
    assert.match(text, /Narrow with|Continue with/)
    // Names the model cannot call are no way to continue.
    assert.doesNotMatch(text, /evidence_read|knowledge_read|read_graph/)
    assert.deepEqual(wrapped.details, largePayload, `${name} details must stay intact`)
  }
})

test('O2: small results and read_graph by id remain verbatim and untouched', () => {
  const small = { facts: [{ id: 'f1', title: 'small' }], nextOffset: null }
  const smallText = JSON.stringify(small)
  const res = boundNonExecResult('read_graph', {}, {
    content: [{ type: 'text', text: smallText }],
    details: small,
  })
  assert.equal(res.content[0].text, smallText)
  assert.deepEqual(res.details, small)

  // read_graph with explicit id is exempt even for large nodes
  const largeNode = { id: 'f1', description: 'X'.repeat(DEFAULT_TOOL_TEXT_LIMIT + 5000) }
  const largeNodeText = JSON.stringify(largeNode)
  assert.equal(shouldBoundNonExecTool('read_graph', { id: 'f1' }), false)
  const byId = boundNonExecResult('read_graph', { id: 'f1' }, {
    content: [{ type: 'text', text: largeNodeText }],
    details: largeNode,
  })
  assert.equal(byId.content[0].text, largeNodeText)
  assert.deepEqual(byId.details, largeNode)

  // Direct boundedToolText check on small string
  assert.deepEqual(boundedToolText('short', { maxChars: 512 }), { text: 'short', truncated: false })
})
