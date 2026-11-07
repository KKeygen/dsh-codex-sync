import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestByteBound, resolveBudget, splitUtf8, summarizeOversized, installContextBudget } from '../lib/context-budget.mjs'
import { diffImportEvents } from '../lib/import-service.js'

const request = (text, extra = {}) => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash', sessionId: 'codex-fixture', maxTokens: 4096, messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...extra })
const info = (capacity = 65536) => ({ context: { contextWindow: capacity }, defaultMaxTokens: 4096 })
const drain = async stream => { const out = []; for await (const c of stream) out.push(c); return out }
function fakeLlm(reply = 'Goals, constraints, exact /tmp/file.js, current state and pending work retained.') {
  const calls = []
  return { calls, resolveModelInfo: async () => info(), async *stream(options) {
    calls.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 15, cacheReadTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
}
function middleware(llm) {
  let handler
  installContextBudget({ get: () => llm, on: (event, fn) => { assert.equal(event, 'llm/stream'); handler = fn }, logger: { info() {} } })
  return handler
}

test('full request budget counts CJK/emoji UTF-8, system, tools, schema and output reserve', async () => {
  const base = request('😀汉字'.repeat(100))
  assert.ok(requestByteBound(base) > base.messages[0].content[0].text.length / 4)
  assert.ok(requestByteBound({ ...base, system: 'SYSTEM'.repeat(100), tools: [{ name: 'x', parameters: { description: 'SCHEMA'.repeat(100) } }] }) > requestByteBound(base) + 1000)
  const budget = await resolveBudget(fakeLlm(), base)
  assert.equal(budget.input + budget.output + budget.headroom, budget.capacity)
})
test('official aliases are bounded by official 1048576 total, runtime lower limit wins', async () => {
  assert.equal((await resolveBudget({ resolveModelInfo: async () => info(9999999) }, request('x'))).capacity, 1048576)
  assert.equal((await resolveBudget(fakeLlm(), request('x'))).capacity, 65536)
})
test('missing capacity/output and impossible envelopes fail closed', async () => {
  await assert.rejects(resolveBudget({ resolveModelInfo: async () => ({}) }, request('x')), /capacity/)
  await assert.rejects(resolveBudget({ resolveModelInfo: async () => ({context: {contextWindow: 100000}}) }, request('x', {maxTokens: undefined})), /output-token/)
  await assert.rejects(resolveBudget(fakeLlm(), request('x', { maxTokens: 65536 })), /insufficient/)
})
test('UTF-8 chunking preserves every byte, including astral and boundary characters', () => {
  const value = 'A😀汉字\n\\"\u0000'.repeat(1111)
  const chunks = splitUtf8(value, 71)
  assert.equal(chunks.join(''), value)
  assert.ok(chunks.every(s => Buffer.byteLength(s) <= 71 && !s.includes('\ufffd')))
})
test('small imported requests pass unchanged; non-imported sessions are untouched', async () => {
  const llm = fakeLlm(); const handler = middleware(llm)
  let nextCalls = 0
  const next = async function* () { nextCalls++; yield { type: 'finish', reason: { kind: 'stop' } } }
  await drain(handler(request('short'), next))
  await drain(handler(request('x'.repeat(200000), {sessionId:'ordinary'}), next))
  assert.equal(nextCalls, 2); assert.equal(llm.calls.length, 0)
})
test('normal requests reach API even when conservative byte estimate is high', async () => {
  const handler = middleware(fakeLlm()); let called = false
  const chunks = await drain(handler(request('汉'.repeat(100000)), async function* () { called = true; yield {type:'finish',reason:{kind:'stop'}} }))
  assert.equal(called, true)
  assert.equal(chunks.at(-1).reason.kind,'stop')
})
test('oversized native compaction visits every source fragment with every actual auxiliary envelope bounded', async () => {
  const llm = fakeLlm(); const original = request('😀汉字\\"\n'.repeat(30000), {purpose:'compaction', tools:[{name:'big_schema',parameters:{description:'x'.repeat(2000)}}]})
  const copy = structuredClone(original)
  const budget = await resolveBudget(llm, original)
  const chunks = await drain(summarizeOversized(llm, original, budget))
  assert.ok(llm.calls.length > 2)
  assert.ok(llm.calls.every(c => requestByteBound(c) + c.maxTokens + budget.headroom <= budget.capacity))
  assert.ok(llm.calls.every(c => c.sessionId === original.sessionId && c.tools === undefined))
  const fragments = llm.calls.slice(0,-1).map(c => c.messages[0].content[0].text.split(/reduction level 0:\n/)[1]).join('')
  assert.equal(fragments, [JSON.stringify({role:'tool-definitions',tools:original.tools}), JSON.stringify({message:1,role:'user',content:original.messages[0].content})].join('\n'))
  assert.deepEqual(original, copy)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(chunks.find(c => c.type === 'usage').usage.inputTokens, 100 * llm.calls.length)
})
test('cancelled and truncated summary never emits a successful checkpoint', async () => {
  const llm = fakeLlm(); const ctrl = new AbortController(); ctrl.abort()
  await assert.rejects(drain(summarizeOversized(llm, request('x'.repeat(100000),{signal:ctrl.signal}), {capacity:65536,output:4096,headroom:8192})), /abort/i)
  assert.equal(llm.calls.length, 0)
  llm.stream = async function* () { yield {type:'text-delta',index:0,text:'partial'}; yield {type:'finish',reason:{kind:'max-tokens'}} }
  await assert.rejects(drain(summarizeOversized(llm, request('x'.repeat(100000)), {capacity:65536,output:4096,headroom:8192})), /max-tokens/)
})
test('empty or unfinished stream cannot silently discard source context', async () => {
  const llm = fakeLlm('')
  await assert.rejects(drain(summarizeOversized(llm, request('x'.repeat(100000)), {capacity:65536,output:4096,headroom:8192})), /empty/)
  llm.stream = async function* () { yield {type:'text-delta',index:0,text:'partial'} }
  await assert.rejects(drain(summarizeOversized(llm, request('x'.repeat(100000)), {capacity:65536,output:4096,headroom:8192})), /missing finish/)
})
test('unpriced media is not falsely reported as a safe text-only budget', () => {
  assert.throws(() => requestByteBound(request('',{messages:[{role:'user',content:[{type:'image'}]}]})), /cannot price retained media/)
})
test('incremental import ignores native replacement checkpoint users, keeping source prefix match', () => {
  const u = text => ({type:'user/message',surfaceOp:'append',data:{content:[{type:'text',text}]}})
  const a = text => ({type:'assistant/message',surfaceOp:'append',data:{message:{content:[{type:'text',text}]}}})
  const old = [{type:'turn/start',data:{turn:1}},u('original'),a('reply'),{...u('checkpoint'),surfaceOp:{op:'replace',startSeq:1,endSeq:2}},{type:'turn/end',data:{turn:1}}].map((e,seq)=>({...e,seq,time:1}))
  const next = [old[0],old[1],old[2],{type:'turn/end',data:{turn:1}},{type:'turn/start',data:{turn:2}},u('new original'),a('new reply'),{type:'turn/end',data:{turn:2}}].map((e,seq)=>({...e,seq,time:2}))
  const delta = diffImportEvents(old,next)
  assert.ok(delta.some(e=>e.type==='user/message' && e.data.content[0].text==='new original'))
})
