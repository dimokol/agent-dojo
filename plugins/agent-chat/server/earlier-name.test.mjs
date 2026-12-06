import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createStore} from './store.mjs'
const A='00000000-0000-4000-8000-0000000000a1',B='00000000-0000-4000-8000-0000000000b2'
function setup(t) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'earlier-name-'))
  const store=createStore({root:path.join(directory,'chats'),projectRoot:directory})
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}))
  store.createRoom({room:'room',title:'Room'})
  const session={id:A,conversationId:A,runtime:'claude',profileHome:'/profile-a',endpoint:'/private/socket-a',clientPid:100,clientStart:'birth'}
  store.join({room:'room',agent:'Old',session})
  store.join({room:'room',agent:'Peer',session:{id:'peer',runtime:'manual'}})
  return {store,session}
}
const ids=rows=>rows.map(r=>r.id)
test('plain rename: mail to the earlier name reaches the current name', t => {
  const {store}=setup(t)
  store.renameSession({room:'room',agent:'Old',sessionId:A,name:'New'})
  const m=store.post({room:'room',from:'Peer',to:'Old',message:'x'})
  assert.deepEqual(ids(store.pending({room:'room',agent:'New',sessionId:A})),[m.message_id])
})
test('rename then /clear: mail to the earlier name reaches the cleared tab', t => {
  const {store,session}=setup(t)
  const before=store.post({room:'room',from:'Peer',to:'Old',message:'before'})
  store.renameSession({room:'room',agent:'Old',sessionId:A,name:'New'})
  const mid=store.post({room:'room',from:'Peer',to:'Old',message:'mid'})
  store.restoreClaude({session:{...session,conversationId:B},source:'clear',previousConversationId:A},()=>true)
  const after=store.post({room:'room',from:'Peer',to:'Old',message:'after'})
  assert.deepEqual(ids(store.pending({room:'room',agent:'New',sessionId:A})).sort(),[before.message_id,mid.message_id,after.message_id].sort())
})
test('rename, /clear, then /resume back: mail to the earlier name follows the tab both ways', t => {
  const {store,session}=setup(t)
  store.renameSession({room:'room',agent:'Old',sessionId:A,name:'New'})
  store.restoreClaude({session:{...session,conversationId:B},source:'clear',previousConversationId:A},()=>true)
  const first=store.post({room:'room',from:'Peer',to:'Old',message:'one'})
  assert.deepEqual(ids(store.pending({room:'room',agent:'New',sessionId:A})),[first.message_id])
  store.restoreClaude({session,source:'resume',previousConversationId:B},()=>true)
  const second=store.post({room:'room',from:'Peer',to:'Old',message:'two'})
  assert.deepEqual(ids(store.pending({room:'room',agent:'New',sessionId:A})).sort(),[first.message_id,second.message_id].sort())
})
test('rename then /clear: mail the earlier conversation read but never confirmed comes back marked maybe_seen', t => {
  const {store,session}=setup(t)
  const m=store.post({room:'room',from:'Peer',to:'Old',message:'seen'})
  store.renameSession({room:'room',agent:'Old',sessionId:A,name:'New'})
  store.updateDelivery({room:'room',agent:'New',sessionId:A,message_ids:[m.message_id],status:'delivered'})
  store.restoreClaude({session:{...session,conversationId:B},source:'clear',previousConversationId:A},()=>true)
  const [row]=store.pending({room:'room',agent:'New',sessionId:A})
  assert.equal(row.id,m.message_id)
  assert.equal(row.delivery.maybe_seen,true)
})
test('another session taking over a closed name does not get the earlier names of its old owner', t => {
  const {store}=setup(t)
  store.renameSession({room:'room',agent:'Old',sessionId:A,name:'New'})
  const toOld=store.post({room:'room',from:'Peer',to:'Old',message:'for the renamed session'})
  store.deactivateSession(A)
  const other={id:'other',runtime:'manual'}
  store.join({room:'room',agent:'New',session:other})
  assert.deepEqual(ids(store.pending({room:'room',agent:'New',sessionId:'other'})),[])
  assert.equal(store.ownerName('Old'),null)
  assert.ok(toOld.message_id)
})
