import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {inspect,readTrial} from './route.mts'

type Trial = {
  repo:string, issue:number, pr:number, base:string, head:string, red:string,
  release:string, failure:string, success:string, test:string, source:string
}
type Check = {name:string,status:string,conclusion:string}
type Job = Check & {databaseId:string,steps:Check[]}
type Run = {databaseId:string,headSha:string,status:string,conclusion:string,
  workflowName:string,event:string,headBranch:string,jobs:Job[]}
const oid=(s:string)=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s) && !/^0+$/.test(s)
const id=(s:string)=>typeof s==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)

// Read-only evidence for the numbered, operator-owned, test-first verify/ticket lane.
// Never execute a checkout or print test logs, credentials or model output.
export function reproduce(t:Trial, read=readTrial) {
  assert(/^[\w-]+\/[\w-][\w.-]*$/.test(t.repo) && /^release-\d+-\d+-\d+$/.test(t.release))
  assert([t.issue,t.pr].every(n=>Number.isSafeInteger(n) && n>0))
  assert([t.base,t.red,t.head].every(oid) && new Set([t.base,t.red,t.head]).size===3)
  assert(id(t.failure) && id(t.success) && t.failure!==t.success)
  assert(/^(?:[\w-]+\/)*[\w-]+\.test\.[jt]s$/.test(t.test))
  assert(/^(?:[\w-]+\/)*[\w-]+\.[jt]s$/.test(t.source))
  for(const key of ['repo','release','test','source'] as const) assert(typeof t[key]==='string')
  const branch=String(t.issue)
  const request=()=>read(t.repo,'pr',String(t.pr))
  const pr=request()
  function check(item:typeof pr) {
    assert(item.number===t.pr && item.state==='OPEN' && item['isCrossRepository']===false)
    assert(item.headRefName===branch && item.baseRefName===t.release)
    assert(item.headRefOid===t.head && item.baseRefOid===t.base)
    assert(item.closingIssuesReferences.some((i:{number:number,state:string,url:string})=>
      i.number===t.issue && i.state==='OPEN' &&
      i.url==='https://source.tanstack.com/@'+t.repo+'/issues/'+t.issue))
  }
  check(pr)
  function verify(run:Run,key:string,sha:string,verdict:string) {
    assert(run.databaseId===key && run.headSha===sha && run.headBranch===branch)
    assert(run.event==='pull_request' && run.workflowName==='verify' &&
      run.status==='completed' && run.conclusion===verdict)
    const jobs=run.jobs.filter(j=>j.name==='ticket')
    const job=jobs[0]
    assert(jobs.length===1 && id(job.databaseId) && job.status==='completed' && job.conclusion===verdict)
    const steps=job.steps.filter(s=>s.name==='Contract')
    assert(steps.length===1 && steps[0].status==='completed' && steps[0].conclusion===verdict)
    return job.databaseId
  }
  const failed=verify(read(t.repo,'run',t.failure),t.failure,t.red,'failure')
  const passed=verify(read(t.repo,'run',t.success),t.success,t.head,'success')
  assert(failed!==passed)
  // This checks changed paths only. Review the assertion and actual failure separately.
  assert.deepEqual(read(t.repo,'delta',t.base,t.red),[t.test])
  assert.deepEqual(read(t.repo,'delta',t.red,t.head),[t.source])
  const current=request()
  check(current)
  assert(current.statusCheckRollup.some((s:Check & {detailsUrl:string})=>s.status==='COMPLETED' &&
    s.conclusion==='SUCCESS' && s.name==='ticket' &&
    s.detailsUrl==='https://source.tanstack.com/@'+t.repo+'/jobs/'+passed))
  const {repo,issue,base,red,head,release,failure,success,test,source}=t
  const mergeState=['BLOCKED','CLEAN','DIRTY','DRAFT','UNSTABLE'].includes(current.mergeStateStatus)
    ? String(current.mergeStateStatus) : 'UNKNOWN'
  return {repo,issue,pr:t.pr,base,red,head,release,failure,success,test,source,failed,passed,mergeState,
    evidence:'contract-transition',factoryVerdict:null,authorized:false}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const route=inspect()
    const t=JSON.parse(readFileSync(0,'utf8'))
    assert(route.cli==='src' && route.repo===t.repo)
    console.log(JSON.stringify(reproduce(t)))
  } catch {
    console.error('Unverified contract transition. Reconcile issue, refs, scope and current runs.')
    process.exitCode=1
  }
}
