import assert from 'node:assert/strict'
import type {reproduce} from './reproduction.mts'

type Ref = { repo:string, issue:number, pr:number, base:string, head:string }
type Run = Ref & { id:string, kind:string, status:string, verdict:string, costMicros:number }
type Snapshot = Ref & {
  mode:string, linked:number, target:string, branch:string, runs:Run[],
  owner:string, drained:boolean, frozen:boolean, attempts:number, spentMicros:number,
  transition?:ReturnType<typeof reproduce>, paths:string[], gate:string, baseFailed:boolean, headPassed:boolean
}
type Policy = { repo:string, allowed:string[], limitMicros:number, tries:number, repair:boolean }
const kinds = ['audit','triage','investigate','scope','value','verification','review','architecture','impact','domain']
const valid = (n:number)=>Number.isSafeInteger(n) && n >= 0
const sha = (s:string)=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s) && !/^0+$/.test(s)

// Inputs are normalized by the trusted supervisor. This function cannot start a run or authorize a write.
export function factory(p:Policy,s:Snapshot) {
  assert(s.mode==='native' && s.repo===p.repo && /^[\w-]+\/[\w.-]+$/.test(s.repo))
  assert(valid(s.issue) && s.issue>0 && valid(s.pr) && s.pr>0 && s.linked===s.issue)
  assert(sha(s.base) && sha(s.head) && s.base!==s.head)
  assert([p.limitMicros,p.tries,s.attempts,s.spentMicros].every(valid))
  const signals = kinds.map(kind=>{
    const rows=s.runs.filter(r=>r.kind===kind && r.repo===s.repo && r.issue===s.issue &&
      r.pr===s.pr && r.base===s.base && r.head===s.head)
    const run=rows[0]
    if(rows.length!==1 || !run.id || run.status!=='success' || !valid(run.costMicros))
      return {kind,state:'unknown'}
    return {kind,state:run.verdict,id:run.id}
  })
  const lanes = ['guard','scope']
  for(const signal of signals)
    if(signal.state!=='clear') lanes.push(signal.kind==='audit'?'security':signal.kind+'-review')
  if(signals.some(r=>r.state!=='clear')) lanes.push('full')
  const proof=s.transition
  const observed=!!proof && proof.repo===s.repo && proof.issue===s.issue && proof.pr===s.pr &&
    proof.release===s.target && proof.head===s.head && proof.base===s.base &&
    s.branch===String(s.issue) && s.baseFailed===true && s.headPassed===true && s.gate==='pass'
  const result=(reason:string)=>({signals,lanes,observed,verified:false,reason,authorized:false})
  if(s.frozen!==false || !/^release-\d+-\d+-\d+$/.test(s.target) ||
     !(s.branch===String(s.issue) || new RegExp('^agent/[\\w-]+/'+s.issue+'$').test(s.branch)))
    return result('fenced')
  if(s.owner!=='factory' || s.drained!==true) return result('wait-owner')
  if(!s.paths.length || s.paths.some(path=>!/^src\/(?:[\w-]+\/)*[\w-]+\.(?:ts|js)$/.test(path) ||
      !p.allowed.includes(path) || /(?:^|\/)(test|tests|guard|security|policy)(?:[./]|$)/i.test(path)))
    return result('scope-denied')
  if(p.repair!==true || s.attempts>=p.tries || s.spentMicros>=p.limitMicros) return result('disabled-or-cap')
  if(s.gate!=='test-failure' || s.baseFailed!==true || s.headPassed!==false) return result('no-repair')
  if(signals.some(r=>r.state!=='clear')) return result('needs-review')
  return result('handoff-candidate')
}
