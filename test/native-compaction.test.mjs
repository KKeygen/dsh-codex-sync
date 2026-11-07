import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { buildDshEvents } from '../lib/convert.mjs'
import { migrateToCurrent } from '../lib/session-migrate.mjs'
import { installContextBudget, requestByteBound } from '../lib/context-budget.mjs'

class BoundedAdapter extends LlmAdapter {
  calls = []
  async resolveModel(provider, model) { return {provider,id:model,name:model,context:{contextWindow:65536},defaultMaxTokens:4096} }
  async *stream(options) {
    this.calls.push(options)
    if (requestByteBound(options)+options.maxTokens+8192 > 65536) {
      yield {type:'finish',reason:{kind:'error',failure:{code:'CONTEXT_WINDOW_EXCEEDED',message:'Synthetic provider actual context overflow'}}}
      return
    }
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'block-end',index:0,block:{type:'text',text:'Keep the original task, exact /tmp/fixture.js and unresolved next step.'}}
    yield {type:'usage',usage:{inputTokens:100,outputTokens:20}}
    yield {type:'finish',reason:{kind:'stop'}}
  }
}

test('real DSH 0.2.2 migration, LlmRuntime, native compaction, replay and bounded resume preserve original log', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  const adapter = new BoundedAdapter()
  ctx.llm.registerAdapter(['fixture'],adapter)
  installContextBudget(ctx)
  await ctx.plugin(BasicCompactionEngine,{auto:false,maxTokens:4096,headroomTokens:4096,retainTokens:1000})
  try {
    const messages = []
    for (let i=0;i<4;i++) {
      messages.push({role:'user',time:1000+i*2,blocks:[{type:'text',text:`request ${i} `+'汉😀'.repeat(30000)}]})
      messages.push({role:'assistant',time:1001+i*2,blocks:[{type:'text',text:'reply '+i}]})
    }
    const migrated = migrateToCurrent({version:0,id:'codex-native-fixture',createdAt:1000,cwd:'/tmp',agentPreset:'cordis'},buildDshEvents(messages,{title:'Saved title fixture',toolEvents:true}))
    const session = ctx.sessions.create(migrated.header.id,{seed:migrated.events,meta:migrated.header,inheritedEventCount:0})
    const original = structuredClone(session.snapshotEvents())
    session.append('turn/start',{turn:5})
    session.append('request/header',{header:{config:{provider:'fixture',model:'fixture',maxTokens:4096}},reason:'resume'})
    session.append('request/context',{provider:'fixture',model:'fixture',contextWindow:65536})
    const agent = {session,options:{provider:'fixture',model:'fixture',maxTokens:4096}}
    const first = []
    for await(const c of ctx.llm.stream({provider:'fixture',model:'fixture',maxTokens:4096,sessionId:session.id,messages:session.deriveMessages()})) first.push(c)
    assert.equal(first.at(-1).reason.failure.code,'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(adapter.calls.length,1)
    const result = await ctx.compaction.compactIfNeeded(agent,'context-overflow',new AbortController().signal)
    assert.ok(result)
    assert.ok(adapter.calls.length>2,'native compaction was split before adapter dispatch')
    assert.ok(adapter.calls.slice(1).every(c=>requestByteBound(c)+c.maxTokens+8192<=65536))
    assert.deepEqual(session.snapshotEvents().slice(0,original.length),original,'original history is byte-equivalent JSON, not replaced/deleted in log')
    assert.ok(session.snapshotEvents().some(e=>e.type==='compaction/summary'))
    assert.ok(session.deriveMessages().some(m=>m.content.some(b=>b.text?.includes('compacted-summary'))))
    const resumed=[]
    for await(const c of ctx.llm.stream({provider:'fixture',model:'fixture',maxTokens:4096,sessionId:session.id,messages:session.deriveMessages()})) resumed.push(c)
    assert.equal(resumed.at(-1).reason.kind,'stop')
    session.append('turn/end',{turn:5,reason:{kind:'completed'}})
    const restore=sessionFormatCatalog.createRestore(sessionFormatCatalog.encodeCurrentHeader(migrated.header,0),{recovery:'strict',validation:'current'})
    for(const event of session.snapshotEvents()) restore.decodeRow(sessionFormatCatalog.encodeCurrentEvent(event))
    const artifact=restore.finish()
    const reopened=Session.create(artifact.header.id,artifact.events,artifact.header,0)
    assert.deepEqual(reopened.deriveMessages(),session.deriveMessages())
    assert.ok(reopened.snapshotEvents().some(e=>e.type==='session/title' && JSON.stringify(e.data).includes('Saved title fixture')))
  } finally { for (const plugin of [BasicCompactionEngine, TokenMeter, SessionProjectionRegistry, LlmRuntime, SessionStore]) ctx.registry.delete(plugin) }
})

test('auxiliary calls retain session identity and cannot bypass a failing native checkpoint', async () => {
  const ctx=new Context()
  await ctx.plugin(LlmRuntime)
  const adapter=new BoundedAdapter(); ctx.llm.registerAdapter(['fixture'],adapter)
  installContextBudget(ctx)
  const seen=[]
  ctx.on('llm/stream',(options,next)=>(async function*(){
    seen.push(options.sessionId)
    if(options.sessionId==='codex-checkpoint') throw new Error('synthetic durable flush failed')
    yield* next()
  })())
  try {
    await assert.rejects(async()=>{for await(const _ of ctx.llm.stream({provider:'fixture',model:'fixture',sessionId:'codex-checkpoint',purpose:'compaction',maxTokens:4096,messages:[{role:'user',content:[{type:'text',text:'汉'.repeat(100000)}]}]})){}},/durable flush failed/)
    assert.deepEqual(seen,['codex-checkpoint'])
    assert.equal(adapter.calls.length,0)
  } finally {ctx.registry.delete(LlmRuntime)}
})

test('real host projection accepts file handles and text-only images without a new media gate',async()=>{
  const ctx=new Context(); await ctx.plugin(LlmRuntime)
  const adapter=new BoundedAdapter()
  adapter.resolveModel=async(provider,model)=>({provider,id:model,name:model,inputModalities:['text'],context:{contextWindow:65536},defaultMaxTokens:4096})
  ctx.llm.registerAdapter(['fixture'],adapter); installContextBudget(ctx)
  try {
    const messages=[{role:'user',content:[
      {type:'file',attachment:{attachmentId:'sha256:'+'a'.repeat(64),filename:'fixture.txt',mediaType:'text/plain',byteLength:1}},
      {type:'image',attachment:{attachmentId:'sha256:'+'b'.repeat(64),width:1,height:1,mediaType:'image/png',byteLength:1}},
      {type:'text',text:'Summarize.'},
    ]}]
    const chunks=[];for await(const c of ctx.llm.stream({provider:'fixture',model:'fixture',sessionId:'codex-media',purpose:'compaction',maxTokens:4096,messages}))chunks.push(c)
    assert.equal(chunks.at(-1).reason.kind,'stop')
    assert.ok(adapter.calls[0].messages[0].content.every(b=>b.type==='text'))
  }finally{ctx.registry.delete(LlmRuntime)}
})
