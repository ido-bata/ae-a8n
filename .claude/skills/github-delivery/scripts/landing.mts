import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,readFileSync,realpathSync,rmdirSync} from 'node:fs'
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path'
import {homedir} from 'node:os'
import {pathToFileURL} from 'node:url'

type Pin = {repo:string,pr:number,baseOid:string,head:string}
type Review = Pin & {decision:string,reviewer:string,summary:string,generation:number}
type Authority = {mode:string,coordinator:string,frozen:boolean,generation:number,worker:string}
type Ticket = Pin & Authority & {
  branch:string,release:string,session:string|null,issue:number,required:string[],writer:string,
  review:Review,guard:{baseOid:string,head:string,result:string,log:string},
  dependencies:{issue:number,pr:number,mergeOid:string}[]
}
type Status = {
  base:string,headSha:string,mayMerge:boolean,refusal:string|null,upToDate:boolean,
  rules:{requirePull:boolean,requireUpToDate:boolean,skippedCountsAsPassed:boolean,
    requiredChecks:string[],requireLinearHistory:boolean}|null,
  checks:{name:string,state:string}[],
  reviews:{changesRequestedBy:string[],ownersMissing:string[],openThreads:number,needed:number}|null
}
const oid = (s:string)=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s) && !/^0+$/.test(s)
const id = (n:number)=>Number.isSafeInteger(n) && n>0
const name = (s:string)=>typeof s==='string' && /^[\w-]+\/[\w-][\w.-]*$/.test(s)
const actor = (s:string)=>typeof s==='string' && /^[\w.-]+$/.test(s)
function outside(path:string) {
  assert(isAbsolute(path))
  const real=realpathSync(path)
  const rel=relative(realpathSync('.'),real)
  assert(isAbsolute(rel) || rel.startsWith('..'+sep),'keep coordinator files outside the checkout')
  return real
}
function operator(p:Authority) {
  assert(p.mode==='native' && actor(p.coordinator) && actor(p.worker) && p.frozen===false &&
    Number.isSafeInteger(p.generation) && p.generation>=0,'release fence')
}
export function evidence(p:Ticket,log:string,member=false) {
  operator(p)
  const r=p.review, g=p.guard
  assert(name(p.repo) && id(p.pr) && oid(p.baseOid) && oid(p.head) && p.baseOid!==p.head &&
    /^release-\d+-\d+-\d+$/.test(p.release) && p.writer==='none')
  assert(actor(r.reviewer) && ![p.coordinator,p.worker].some(a=>a.toLowerCase()===r.reviewer.toLowerCase()) &&
    r.repo===p.repo && r.pr===p.pr && r.baseOid===p.baseOid && r.head===p.head &&
    r.generation===p.generation && r.decision==='approve' && r.summary.trim().length>0,'independent review')
  assert(g.head===p.head && g.baseOid===p.baseOid && g.result==='passed' && !/^(?:error|violation)\[/m.test(log) &&
    /^guard: 0 violation\(s\),/m.test(log) && log.match(/^guard:/gm)?.length===1,'guard evidence')
  assert(Array.isArray(p.dependencies) && Array.isArray(p.required) &&
    (member || p.required.length>0) && p.required.every(x=>/^[\w-]+\/[\w-]+$/.test(x)))
  if (member && p.session===null && p.issue===0)
    assert(/^update-[\w-]+$/.test(p.branch),'paired integration branch')
  else assert(id(p.issue) && (p.session===null ? p.branch===String(p.issue) :
    actor(p.session) && p.branch==='agent/'+p.session+'/'+p.issue),'ticket branch')
}
export function gates(p:Pick<Ticket,'head'|'release'|'required'>,c:Status,member=false) {
  assert(c.base===p.release && c.headSha===p.head && c.mayMerge===true && c.refusal===null,'forge gate')
  if(member && !p.required.length && c.rules===null && c.checks.length===0) return
  const rule=c.rules
  assert(rule?.requirePull===true && rule.requireUpToDate===true && c.upToDate===true &&
    rule.skippedCountsAsPassed===false && rule.requireLinearHistory===false,'branch protection')
  assert(c.reviews?.needed===0 && c.reviews.openThreads===0 && c.reviews.changesRequestedBy.length===0 &&
    c.reviews.ownersMissing.length===0,'review gate')
  assert(c.checks.every(x=>x.state==='passed') && p.required.every(n=>rule.requiredChecks.includes(n)) &&
    rule.requiredChecks.every(n=>c.checks.some(x=>x.name===n)),'required checks')
}

function command(cwd:string,bin:string,...args:string[]) {
  const opts={cwd,encoding:'utf8',timeout:60000,stdio:'pipe'} as const
  if(bin==='src' && process.platform==='win32'){
    const entry=resolve(homedir(),'.local/share/pc-setup/source/active.mjs')
    const local=process.env.LOCALAPPDATA
    assert(local && isAbsolute(local))
    return execFileSync(process.execPath,[existsSync(entry)?entry:resolve(local,'TanStackSource/bin/src.mjs'),...args],opts).trim()
  }
  return execFileSync(bin,args,opts).trim()
}
function source(cwd:string,repo:string,coordinator:string) {
  const call=(...args:string[])=>command(cwd,'src',...args)
  const read=(...args:string[])=>JSON.parse(call(...args))
  const info=read('repo','view','--json','nameWithOwner,viewerCanAdminister,isPrivate')
  assert(info.nameWithOwner===repo && info.viewerCanAdminister===true && info.isPrivate===true)
  assert(call('api','user','--jq','.username')===coordinator)
  const sync=read('github-sync','status','--json','enabled,githubRepo')
  assert(sync.enabled===false && sync.githubRepo===null)
  const commit=(ref:string)=>read('api','repos/'+repo+'/commits/'+ref)
  return {call,read,commit}
}
const view='number,isCrossRepository,state,headRefName,headRefOid,baseRefName,baseRefOid,mergeable,isDraft,closingIssuesReferences,mergeCommit'
function inspectTicket(cwd:string,p:Ticket,member=false,managed=false) {
  evidence(p,readFileSync(outside(p.guard.log),'utf8'),member)
  if(!managed) {
    const binding=command(cwd,'git','--no-replace-objects','ls-tree',p.baseOid,'--','.config/forge.json')
    assert(!binding && !existsSync(resolve(cwd,'.config/forge.json')),'bound projects require profile admission')
  }
  const s=source(cwd,p.repo,p.coordinator)
  const pr=String(p.pr)
  for(const dep of p.dependencies) {
    assert(id(dep.pr) && id(dep.issue) && oid(dep.mergeOid))
    const prior=s.read('pr','view',String(dep.pr),'--json',view)
    assert(prior.state==='MERGED' && prior.baseRefName===p.release && prior.mergeCommit.oid===dep.mergeOid &&
      prior.closingIssuesReferences.some((x:{number:number,state:string})=>x.number===dep.issue && x.state==='CLOSED'))
    command(cwd,'git','--no-replace-objects','merge-base','--is-ancestor',dep.mergeOid,p.baseOid)
  }
  const queue=s.read('pr','queue','list','--base',p.release,'--json','number')
  assert(Array.isArray(queue) && queue.length===0,'drain queue first')
  gates(p,s.read('ci','checks',pr,'--json'),member)
  const item=s.read('pr','view',pr,'--json',view)
  assert(item.number===p.pr && item.isDraft===false && item['isCrossRepository']===false &&
    item.state==='OPEN' && item.mergeable==='MERGEABLE' && item.headRefOid===p.head &&
    item.headRefName===p.branch && item.baseRefName===p.release && item.baseRefOid===p.baseOid,'stale PR')
  if(p.issue!==0) assert(item.closingIssuesReferences.length===1 &&
    item.closingIssuesReferences[0].number===p.issue && item.closingIssuesReferences[0].state==='OPEN','link')
  return s
}
function merged(s:ReturnType<typeof source>,p:Ticket) {
  const item=s.read('pr','view',String(p.pr),'--json',view)
  assert(item.state==='MERGED' && item.headRefOid===p.head && item.baseRefName===p.release)
  const tip=s.commit(p.release)
  assert(oid(tip.sha) && item.mergeCommit.oid===tip.sha)
  assert.deepEqual(tip.parents,[p.baseOid,p.head])
  return tip.sha as string
}
function locked<T>(path:string,execute:(raw:string,current:()=>void)=>T) {
  assert(!process.env.SRC_TOKEN && !process.env.TSS_TOKEN && !process.env.AUDE_ASSIGNMENT &&
    (!process.env.SRC_HOST || process.env.SRC_HOST==='source.tanstack.com'),'maintainer login only')
  const file=outside(path), lock=resolve(dirname(file),'integration.lock')
  mkdirSync(lock)
  try {
    const raw=readFileSync(file,'utf8')
    return execute(raw,()=>assert(readFileSync(file,'utf8')===raw,'ledger changed'))
  } finally {rmdirSync(lock)}
}
export function land(path:string,expected?:string) {
  return locked(path,(raw,current)=>{
    assert(expected===undefined || expected===raw,'profile changed')
    const p:Ticket=JSON.parse(raw)
    const s=inspectTicket('.',p,false,expected!==undefined)
    current()
    s.call('pr','merge',String(p.pr),'--merge','--match-head-commit',p.head)
    const mergeOid=merged(s,p)
    const issue=()=>s.read('issue','view',String(p.issue),'--json','state').state
    if(issue()==='OPEN') s.call('issue','close',String(p.issue))
    assert(issue()==='CLOSED')
    return {repo:p.repo,pr:p.pr,mergeOid,issue:p.issue,parents:[p.baseOid,p.head]}
  })
}

type Member = Ticket & {folder:string}
type Pair = Authority & {
  repo:string,pr:number,root:string,branch:string,run:string,workflow:string,job:string,
  parts:Member[],exclusive:boolean,review:{reviewer:string,decision:string,root:string,
    summary:string,run:string,generation:number,pins:Pin[]}
}
type Observed = {owner:string,name:string,folder:string,number:number,head:string,headSha:string,
  base:string,state:string,readable:boolean,mayMerge:boolean,refusal:string|null,mergeable:boolean,
  mergeOid:string|null,mergeState:string}
type Group = {state:string,parts:Observed[],mayMerge:boolean}
function group(s:ReturnType<typeof source>,p:Pair):Group {
  return s.read('monorepo','pr','view',String(p.pr),'--json','state,parts,mayMerge')
}
export function pairAction(p:Pair,g:Group) {
  operator(p)
  const r=p.review
  assert(p.exclusive===true && name(p.repo) && id(p.pr) && oid(p.root) &&
    /^(integration|release-\d+-\d+-\d+)$/.test(p.branch) && /^[a-f0-9-]{36}$/.test(p.run))
  assert(r.root===p.root && r.run===p.run && r.generation===p.generation &&
    r.decision==='approve' && r.summary.trim() && actor(r.reviewer) &&
    ![p.coordinator,p.worker].some(x=>x.toLowerCase()===r.reviewer.toLowerCase()) &&
    p.parts.length>=2 && g.parts.length===p.parts.length && p.parts.length===r.pins.length)
  const seen=new Set([p.repo])
  let count=0
  for(const [i,m] of p.parts.entries()) {
    const a=g.parts[i]
    assert(m.coordinator===p.coordinator && m.generation===p.generation &&
      m.frozen===false && m.review.reviewer===r.reviewer && !seen.has(m.repo))
    seen.add(m.repo)
    assert.deepEqual(r.pins[i],{repo:m.repo,pr:m.pr,head:m.head,baseOid:m.baseOid})
    assert(a.readable===true && a.owner+'/'+a.name===m.repo && a.number===m.pr &&
      a.folder===m.folder && /^[\w-]+$/.test(m.folder) && m.branch===a.head &&
      /^release-\d+-\d+-\d+$/.test(m.release) && m.release===a.base && m.head===a.headSha)
    if(a.state==='merged') {
      assert(a.mergeState==='merged' && a.mergeOid && oid(a.mergeOid),'incomplete member merge receipt')
      count++
    } else assert(a.state==='open' && a.mergeable===true && a.mayMerge===true &&
      a.refusal===null && a.mergeOid===null,'member refusal')
  }
  if(count===p.parts.length && g.state==='merged') return 'reconciled'
  assert(g.mayMerge===true)
  if(count===0 && g.state==='open') return 'merge'
  assert(count>0 && count<p.parts.length && g.state==='partially_merged',
    'unrecognized partial state')
  return 'retry'
}
function rootChecks(s:ReturnType<typeof source>,p:Pair) {
  assert(s.commit(p.branch).sha===p.root && /^[\w-]+$/.test(p.workflow) && /^[\w-]+$/.test(p.job))
  const rule=s.read('ci','rule','list','--json').find((v:{pattern:string})=>v.pattern===p.branch)
  assert(rule?.requirePull===true && rule.skippedCountsAsPassed===false &&
    rule.requiredApprovals===0 && !rule.requireCodeOwnerApproval)
  assert.deepEqual(rule.requiredChecks,[p.workflow+'/'+p.job])
  const latest=s.read('ci','runs','--pr',String(p.pr),'--workflow',p.workflow,'--limit','1','--json')
  assert(latest.items[0].id===p.run)
  const ci=s.read('ci','view',p.run,'--json')
  assert(ci.event==='pull_request' && ci.pullNumber===p.pr && ci.headSha===p.root &&
    ci.ref==='refs/heads/'+p.branch && ci.workflow===p.workflow && ci.status==='completed' &&
    ci.conclusion==='success' && ['trusted','protected'].includes(ci.trust) &&
    ci.jobs.some((j:{key:string,conclusion:string})=>j.key===p.job && j.conclusion==='success'),'root CI')
}
export function landPair(path:string) {
  return locked(path,(raw,current)=>{
    const p:Pair=JSON.parse(raw)
    assert(name(p.repo) && id(p.pr))
    const s=source('.',p.repo,p.coordinator)
    const before=group(s,p)
    const action=pairAction(p,before)
    const readers=p.parts.map((m,i)=>{
      const cwd=realpathSync(m.folder)
      assert(relative(realpathSync('.'),cwd)===m.folder)
      if(before.parts[i].state==='open') return inspectTicket(cwd,m,true)
      evidence(m,readFileSync(outside(m.guard.log),'utf8'),true)
      const reader=source(cwd,m.repo,m.coordinator)
      assert(merged(reader,m)===before.parts[i].mergeOid)
      return reader
    })
    if(action==='reconciled') return {action,parts:before.parts}
    rootChecks(s,p)
    assert.deepEqual(group(s,p),before)
    current()
    try {s.call('monorepo','pr',action,String(p.pr))}
    finally {
      const after=group(s,p)
      assert(after.parts.length===p.parts.length)
      for(const [i,m] of p.parts.entries()) {
        if(before.parts[i].state==='merged') assert(after.parts[i].mergeOid===before.parts[i].mergeOid)
        if(after.parts[i].state==='merged') assert(merged(readers[i],m)===after.parts[i].mergeOid)
      }
      assert(pairAction(p,after)==='reconciled','read back partial result before retry')
    }
    return group(s,p)
  })
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  assert(process.argv.length===4 && ['--apply','--pair'].includes(process.argv[2]))
  console.log(JSON.stringify(process.argv[2]==='--apply'?land(process.argv[3]):landPair(process.argv[3])))
}
