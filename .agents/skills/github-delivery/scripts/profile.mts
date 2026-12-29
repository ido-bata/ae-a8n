import assert from 'node:assert/strict'
import {readFileSync,realpathSync,existsSync,mkdirSync,rmdirSync} from 'node:fs'
import {dirname,isAbsolute,relative,sep,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {inspect,observe,baseGate} from './route.mts'
import {protectedLane,workflows} from './workflows.mts'
import {dispatch,recover} from './broker.mts'
import {land} from './landing.mts'
import {reproduce} from './reproduction.mts'
import {handoff} from './handoff.mts'

type Policy = {
  mode:'native', repo:string, release:string, delivery:'github-delivery',
  data:'private-project', ciMilli:number, aiMicros:0, transcripts:false,
  isolation:'operator-only'|'broker', repair:false|'codex'|'factory', coordination:'observe'|'exact-head',
  shared?:string,pin?:string
}
type Base = {sha:string, jobs:string[]}
type Evidence = {release:Base, main?:Base}
type Facts = {
  rules?:Parameters<typeof protectedLane>[1][], settings?:{requireCommitPins:boolean},
  billing?:{left:{ciMilli:number,aiMicros:number},overageEnabled:boolean}, runs?:unknown[]
}
export function reconcile(p:Policy, facts:Facts, refs:Record<string,string>, proof:Evidence,verified=false) {
  assert(p.mode==='native' && p.delivery==='github-delivery' && /^[\w-]+\/[\w.-]+$/.test(p.repo))
  assert(/^release-\d+-\d+-\d+$/.test(p.release) && p.data==='private-project')
  assert(p.aiMicros===0 && p.transcripts===false && [false,'codex','factory'].includes(p.repair) &&
    ['observe','exact-head'].includes(p.coordination) && ['operator-only','broker'].includes(p.isolation))
  assert(Number.isSafeInteger(p.ciMilli) && p.ciMilli>0)
  const left=facts.billing?.left?.ciMilli
  const capacity=facts.billing?.overageEnabled===false && typeof left==='number' &&
    Number.isSafeInteger(left) && left>=p.ciMilli
  function lane(base:string, evidence?:Base) {
    const rule=facts.rules?.find(r=>r.pattern===base)
    if (!capacity || facts.settings?.requireCommitPins!==true || !rule ||
        !evidence || !/^[a-f0-9]{40}$/.test(evidence.sha) || refs[base]!==evidence.sha ||
        !protectedLane(base,rule,evidence.jobs)) return 'blocked'
    return 'hosted-candidate'
  }
  const ready=verified && lane(p.release,proof.release)==='hosted-candidate'
  const idle=facts.billing?.left?.aiMicros===0 && Array.isArray(facts.runs) && facts.runs.length===0
  return {
    repo:p.repo, intake:'read-only',worker:p.isolation==='broker' && ready?'executable':'operator-only',
    ticket:ready?'executable':lane(p.release,proof.release), freeze:lane('main',proof.main),
    coordination:ready && p.coordination==='exact-head'?'executable':'read-only',
    factory:facts.billing?.left?.aiMicros===0?'unavailable':'read-only',
    guard:ready?'hosted-and-local':'local-required', hostedGuard:ready, aiBudgetMicros:p.aiMicros,
    reviewRequired:facts.rules?.find(r=>r.pattern===p.release)?.requiredApprovals ?? null,
    observations:Array.isArray(facts.runs)?facts.runs.length:null,
    repair:ready && idle && p.repair==='codex'?'codex':'blocked'
  }
}

export async function fenced<T>(file:string,raw:string,work:()=>Promise<T>,admit?:(result:T)=>boolean) {
  const lock=join(dirname(file),'integration.lock')
  mkdirSync(lock)
  let release=!admit
  try {
    assert.equal(readFileSync(file,'utf8'),raw,'ledger changed')
    const result=await work()
    if(admit) {
      assert(admit(result),'revocation unresolved, keep integration fenced')
      release=true
    }
    return result
  } finally {if(release) rmdirSync(lock)}
}

// Revocation only. The trusted service confirms process-tree termination and
// serializes recovery. Never release an abandoned integration fence here.
export async function recoverStopped(path:string) {
  const control=JSON.parse(readFileSync(path,'utf8'))
  assert(control.supervisorStopped===true && control.descendantsStopped===true &&
    control.writer==='none' && control.frozen===true &&
    control.broker.assignment.repo===control.repo && control.broker.assignment.issue===control.issue)
  return recover(control.broker)
}
async function operate() {
  if(process.argv[2]==='recover') {
    const file=process.argv[3]
    assert(isAbsolute(file))
    const path=realpathSync(file), rel=relative(realpathSync('.'),path)
    assert(isAbsolute(rel)||rel.startsWith('..'+sep))
    return recoverStopped(path)
  }
  const route=inspect()
  if(route.cli==='gh') return route
  const policy=JSON.parse(readFileSync('.config/forge.json','utf8'))
  assert(policy.repo===route.repo)
  const [action='status',file]=process.argv.slice(2)
  const {facts,refs}=observe(route.repo,policy.release)
  if(!file) {
    assert(action==='status')
    return reconcile(policy,facts,refs,JSON.parse(readFileSync(0,'utf8')))
  }
  const path=realpathSync(file), dir=dirname(path), rel=relative(realpathSync('.'),path)
  assert(isAbsolute(file) && (isAbsolute(rel)||rel.startsWith('..'+sep)))
  const raw=readFileSync(path,'utf8'), control=JSON.parse(raw)
  assert(control.repo===policy.repo && control.release===policy.release)
  // Recovery is independent of checkout health, billing and the integration lock.
  const proof=control.proof
  assert(control.frozen===false && proof.release.sha===refs[policy.release])
  const expected=workflows({...policy,trust:'private-isolated'})
  baseGate(proof.release.sha,expected,policy.shared+'@'+policy.pin,control.lockHash)
  const plan=reconcile(policy,facts,refs,proof,true)
  if(action==='status') return plan
  assert(plan.ticket==='executable' && readFileSync(path,'utf8')===raw)
  if(action==='worker') {
    const b=control.broker
    assert(plan.worker==='executable' && b.assignment.repo===policy.repo &&
      b.assignment.base===policy.release && b.assignment.baseSha===proof.release.sha)
    assert(control.writer===b.assignment.worker && control.issue===b.assignment.issue)
    return fenced(path,raw,async()=>{
      const result=await dispatch(b,b.assignment,AbortSignal.timeout(3600000))
      return {result,audit:await recover(b)}
    },receipt=>receipt.audit.state==='revoked')
  }
  if(action==='repair') {
    assert(plan.repair==='codex' && control.writer==='codex' && control.base===proof.release.sha &&
      route.branch===String(control.issue))
    return fenced(path,raw,async()=>handoff(dir,policy,control,route.sha))
  }
  assert(action==='land' && plan.coordination==='executable' && control.head===route.sha &&
    control.baseOid===proof.release.sha && control.required.includes('verify/ticket'))
  const key=join(dir,'repair-'+policy.repo.replace('/','!')+'-'+control.issue+'.json')
  if(existsSync(key)) {
    assert(typeof control.passed==='string' && /^[a-f0-9-]{36}$/.test(control.passed))
    const result=JSON.parse(readFileSync(key+'.done.'+control.baseOid+'.'+route.sha+'.'+control.passed,'utf8'))
    assert(result.head===route.sha && result.base===control.baseOid && result.pr===control.pr)
    assert(reproduce(result).passed===control.passed)
  }
  return land(path,raw)
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await operate())) }
  catch { console.error('Blocked. Reconcile policy, ownership, evidence and live forge state.');process.exitCode=1 }
}
