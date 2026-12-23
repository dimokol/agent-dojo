// The approval page's markup. Everything a session wrote goes in as text, never as markup.
const css = `
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--text:#1b1c1e;--soft:#585c63;--line:#d4d5d2;--act:#1f5fbf;--on:#fff;--bad:#a8201a;--code:#efefec;font:16px/24px system-ui,sans-serif}
@media(prefers-color-scheme:dark){:root{--bg:#131416;--card:#1d1f22;--text:#ececec;--soft:#a6abb3;--line:#3b3e44;--act:#8fb8ff;--on:#0d1b33;--bad:#ff9c94;--code:#292c31}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text)}main{max-width:640px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:24px;line-height:32px;margin:0 0 4px}h2{font-size:20px;line-height:24px;margin:0;overflow-wrap:anywhere}p{margin:0;text-wrap:pretty}
.soft{color:var(--soft);font-size:14px;line-height:20px;overflow-wrap:anywhere}.bad{color:var(--bad)}#note{position:sticky;top:0;z-index:1;min-height:48px;padding:12px 0;background:var(--bg)}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:0 0 16px}
ol{list-style:none;margin:0;padding:0}li{border-top:1px solid var(--line);padding:16px 0}button+button{margin-top:8px}section header{padding-bottom:16px}
.what{white-space:pre-wrap;overflow-wrap:anywhere}pre{font:14px/20px ui-monospace,monospace;background:var(--code);border-radius:8px;padding:8px 12px;margin:8px 0 0;white-space:pre-wrap;line-break:anywhere;overflow-wrap:anywhere}li .soft{margin-top:8px}
button,input{font:inherit;width:100%;min-height:48px;border-radius:8px;border:1px solid var(--act);padding:8px 16px}
button{background:transparent;color:var(--act);font-weight:600;cursor:pointer}button.main{background:var(--act);color:var(--on)}button:active{opacity:.8}@media(min-width:640px){button{width:auto;min-width:160px}}
input{background:var(--bg);color:var(--text);border-color:var(--soft);margin:4px 0 16px;text-transform:uppercase}#reason{text-transform:none}
button.no{border-color:var(--bad);color:var(--bad)}li>button,li>form{margin-top:16px}li label{margin-top:0}.row{display:flex;flex-wrap:wrap;gap:8px}.row button{margin:0}
@media(hover:hover){button:hover{text-decoration:underline}}:focus-visible{outline:3px solid var(--act);outline-offset:2px}
label{display:block;margin-top:16px;font-weight:600}`
const js = `
const $=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e}
const un=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0)),b64=x=>btoa(String.fromCharCode(...new Uint8Array(x))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')
const list=document.getElementById('list'),note=document.getElementById('note');let state=null,drawn='',changed=0,busy=false,offline=false,denying=null
const say=(text,bad)=>{note.textContent=text;note.className=bad?'bad':''}
async function api(url,body){const r=await fetch(url,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json().catch(()=>({}));if(!r.ok)throw Error(j.error||'That did not work. Try again.');return j}
const fail=e=>say(e.name==='NotAllowedError'?'Not approved. The phone check was cancelled or timed out.':e.message,true)
const time=ms=>{const m=ms/60000,n=m%1440===0?m/1440:m%60===0?m/60:m,u=m%1440===0?'day':m%60===0?'hour':'minute';return n+' '+u+(n===1?'':'s')}
const clock=t=>new Date(t).toLocaleString([],{weekday:'short',hour:'2-digit',minute:'2-digit'})
// A tap that lands just after the list moved under the finger isn't taken.
async function approve(asks){if(busy)return;if(Date.now()-changed<1500)return say('The list just changed. Check it, then tap again.',true);busy=true;try{say('Waiting for your phone PIN.')
const c=await api('/api/challenge',{items:asks.map(a=>({id:a.id,hash:a.hash}))})
const p=await navigator.credentials.get({publicKey:{challenge:un(c.challenge),allowCredentials:state.keys.map(id=>({type:'public-key',id:un(id),transports:['internal']})),userVerification:'required',timeout:120000}}),r=p.response
await api('/api/approve',{payload:c.payload,assertion:{id:b64(p.rawId),client:b64(r.clientDataJSON),auth:b64(r.authenticatorData),sig:b64(r.signature)}})
say(asks[0].kind==='key'?'Approved. The phone key is trusted on '+asks[0].device_name+'.':asks[0].device===state.device?'Approved. '+asks[0].name+' has been told.':'Approved and sent to '+asks[0].device_name+'.')}catch(e){fail(e)}finally{busy=false;load()}}
async function deny(a,reason){if(busy||denying?.id!==a.id)return;if(Date.now()-changed<1500)return say('The list just changed. Check it, then tap again.',true);busy=true;try{await api('/api/deny',{id:a.id,reason})
if(denying?.id===a.id)denying=null;say(a.kind==='key'?'Denied. The phone key was not added.':a.device===state.device?'Denied. '+a.name+' has been told.':'Denied and sent to '+a.device_name+'.')}catch(e){fail(e)}finally{busy=false;load()}}
const show=focus=>{draw(true);document.getElementById(focus)?.focus()}
// One request at a time has its deny form open. The form is kept across redraws, with what was typed.
function denyForm(a){const f=$('form'),l=$('label','','Reason (optional)'),i=$('input'),r=$('div','row'),yes=$('button','no','Deny request'),keep=$('button','','Keep')
l.htmlFor=i.id='reason';i.maxLength=300;i.autocomplete='off';i.enterKeyHint='done';keep.type='button';const close=()=>{denying=null;show('deny-'+a.id)};keep.onclick=close;f.onkeydown=e=>{if(e.key==='Escape')close()}
f.onsubmit=e=>{e.preventDefault();deny(a,i.value)};r.append(yes,keep);f.append(l,i,r);return f}
function denyPart(a){if(denying?.id===a.id)return denying.form;const b=$('button','no','Deny');b.type='button';b.id='deny-'+a.id;b.setAttribute('aria-label','Deny '+(a.kind==='key'?'key ending '+a.key.id.slice(-6):a.kind==='standing'?'standing go for '+a.name:a.action.slice(0,80)));b.onclick=()=>{denying={id:a.id,form:denyForm(a)};show('reason')};return b}
async function setUp(e){e.preventDefault();if(busy)return;const code=document.getElementById('code').value;if(code.replace(/[^a-z0-9]/gi,'').length!==8)return say('Type the 8 characters the computer shows.',true)
busy=true;try{const c=await api('/api/enroll-challenge',{})
const p=await navigator.credentials.create({publicKey:{challenge:un(c.challenge),rp:{name:'Agent approvals'},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:'approvals on '+state.machine,displayName:'Approvals on '+state.machine},pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],authenticatorSelection:{authenticatorAttachment:'platform',residentKey:'discouraged',userVerification:'required'},timeout:120000}}),r=p.response
const done=await api('/api/enroll',{code,name:'phone',id:b64(p.rawId),client:b64(r.clientDataJSON),auth:b64(r.getAuthenticatorData()),key:b64(r.getPublicKey())})
say(done.waiting?'Not set up yet. Confirm this phone on the other computer\u2019s page, then reload.':'This phone is set up.')}catch(e){fail(e)}finally{busy=false;load()}}
function item(a){const li=$('li');if(a.kind==='key'){li.append($('p','what','Trust a new phone key for '+a.key.origin+', ending '+a.key.id.slice(-6)),$('p','soft bad','Approve only if you are setting up a phone right now.'))}else if(a.kind==='standing'){li.append($('p','what','Standing go for '+time(a.ms)+': '+a.scope.join(', ')),$('p','soft','In any folder this session works in.'))}else{li.append($('p','what',a.action));for(const c of a.commands)li.append($('pre','',c));if(a.cwd)li.append($('p','soft','In '+a.cwd))}li.append($('p','soft',a.until?'Running until '+clock(a.until)+'. To end it, type: stop '+a.name:'Asked '+clock(a.created)));if(a.status==='waiting')li.append(denyPart(a));return li}
function draw(force){const text=JSON.stringify([state.setup,state.typed,state.asks]);if(text===drawn&&!force)return;if(drawn&&text!==drawn)changed=Date.now();drawn=text
if(denying&&!state.asks.some(a=>a.id===denying.id&&a.status==='waiting')){denying=null;say('That request closed before you denied it.',true)}
const held=denying?.form.contains(document.activeElement)?document.activeElement:null;list.replaceChildren();fill();held?.focus()}
function fill(){
if(state.setup){const s=$('section'),f=$('form'),l=$('label','','Set-up code'),i=$('input'),b=$('button','main','Set up this phone');l.htmlFor=i.id='code';i.autocomplete='off';i.maxLength=9;f.append($('h2','','Set up this phone'),l,i,b);f.onsubmit=setUp;s.append(f);list.append(s);return}
const groups=new Map();for(const a of state.asks){const k=JSON.stringify([a.device,a.project,a.name,a.session]);groups.has(k)?groups.get(k).push(a):groups.set(k,[a])}
const typed=g=>state.typed&&g[0].name.toLowerCase()===state.typed.toLowerCase(),waits=g=>g.some(a=>a.status==='waiting')
const sorted=[...groups.values()].sort((a,b)=>(typed(b)&&waits(b))-(typed(a)&&waits(a))||waits(b)-waits(a))
if(!sorted.length)list.append($('p','soft','Nothing is waiting for you. Requests show up here when a session asks.'))
sorted.forEach((g,n)=>{const s=$('section'),h=$('header'),o=$('ol'),open=g.filter(a=>a.status==='waiting');h.append($('h2','',g[0].name),$('p','soft',g[0].project+' on '+g[0].device_name));o.append(...g.map(item));s.append(h,o)
// Standing gos and new keys are confirmed one at a time, each with its own button.
const act=(asks,label,main)=>{const b=$('button',main?'main':'',label);b.type='button';b.setAttribute('aria-label',label+' for '+g[0].name);b.onclick=()=>approve(asks);s.append(b)},once=open.filter(a=>a.kind==='once'),rest=open.filter(a=>a.kind!=='once')
if(once.length)act(once,once.length===1?'Approve':'Approve '+once.length+' requests',!n)
rest.forEach((a,i)=>act([a],a.kind==='key'?'Trust key ending '+a.key.id.slice(-6):'Approve standing go, '+time(a.ms),!n&&!i&&!once.length))
list.append(s)})}
async function load(){if(busy)return;try{const s=await api('/api/state');if(busy)return;state=s;document.getElementById('where').textContent='Served by '+s.machine;if(offline){offline=false;say('')}draw()}catch(e){offline=true;say('Can\\u2019t reach the computer. Trying again.',true)}}
load();setInterval(()=>{if(!document.hidden)load()},5000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)load()})`
export const pageHtml = nonce => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent approvals</title><link rel="icon" href="data:,"><style nonce="${nonce}">${css}</style></head><body><main><h1>Agent approvals</h1><p class="soft" id="where">Loading</p><p id="note" role="status"></p><div id="list"></div></main><script nonce="${nonce}">${js}</script></body></html>`
