import assert from 'node:assert/strict'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {readTrial} from './route.mts'
import {reproduce} from './reproduction.mts'

type Target={repo:string,release:string,test:string,source:string,tries:number}
type Request={issue:number,pr:number,failure:string,base:string,red:string}
type Step={name:string,status:string,conclusion:string,detailsUrl?:string}
export function claim(p:Target,t:Request,read=readTrial) {
  assert(p.tries===1 && /^[\w-]+\/[\w-]+$/.test(p.repo) && /^release-\d+-\d+-\d+$/.test(p.release))
  assert(/^(?:[\w-]+\/)*[\w-]+\.test\.[jt]s$/.test(p.test) &&
    /^(?:[\w-]+\/)*[\w-]+\.[jt]s$/.test(p.source) && !/(?:^|\/)(?:test|tests|guard|security|policy)(?:[./]|$)/i.test(p.source))
  assert([t.issue,t.pr].every(x=>Number.isSafeInteger(x)&&x>0))
  const pr=read(p.repo,'pr',String(t.pr))
  assert(pr.number===t.pr && pr.state==='OPEN' && pr['isCrossRepository']===false &&
    pr.headRefName===String(t.issue) && pr.baseRefName===p.release &&
    pr.headRefOid===t.red && pr.baseRefOid===t.base && pr.closingIssuesReferences.length===1)
  const issue=pr.closingIssuesReferences[0]
  assert(issue.number===t.issue && issue.state==='OPEN' &&
    issue.url==='https://source.tanstack.com/@'+p.repo+'/issues/'+t.issue)
  assert.deepEqual(read(p.repo,'delta',t.base,t.red),[p.test])
  const run=read(p.repo,'run',t.failure)
  assert(run.databaseId===t.failure && run.event==='pull_request' && run.headSha===t.red &&
    run.workflowName==='verify' && run.headBranch===String(t.issue) && run.status==='completed' &&
    run.conclusion==='failure' && run.jobs.length===1)
  const job=run.jobs[0]
  assert(job.name==='ticket' && job.status==='completed' && job.conclusion==='failure' &&
    /^[a-f0-9-]{36}$/.test(job.databaseId))
  const steps=job.steps.filter((s:Step)=>s.name==='Guard'||s.name==='Contract')
  assert.deepEqual(steps.map((s:Step)=>[s.name,s.status,s.conclusion]),
    [['Guard','completed','success'],['Contract','completed','failure']])
  const checks=pr.statusCheckRollup.filter((s:Step)=>s.name==='ticket')
  assert(checks.length===1 && checks[0].status==='COMPLETED' && checks[0].conclusion==='FAILURE' &&
    checks[0].detailsUrl==='https://source.tanstack.com/@'+p.repo+'/jobs/'+job.databaseId)
  return {repo:p.repo,release:p.release,issue:t.issue,pr:t.pr,base:t.base,red:t.red,
    failure:t.failure,test:p.test,source:p.source}
}

// One protected supervisor directory per project. An interrupted claim stays spent.
export function handoff(dir:string,p:Target,t:Request & {success?:string},head:string,read=readTrial) {
  const key=join(dir,'repair-'+p.repo.replace('/','!')+'-'+Number(t.issue)+'.json')
  if(t.success===undefined) {
    assert(head===t.red)
    const assignment=claim(p,t,read)
    writeFileSync(key,JSON.stringify(assignment),{flag:'wx',mode:0o600,flush:true})
    return {owner:'codex',assignment,local:['bun','test','./'+p.test],maxPushes:1}
  }
  const prior=JSON.parse(readFileSync(key,'utf8'))
  assert.deepEqual(prior,{repo:p.repo,release:p.release,issue:t.issue,pr:t.pr,base:prior.base,
    red:prior.red,failure:prior.failure,test:p.test,source:p.source})
  if(prior.base===t.base) assert(prior.red===t.red && prior.failure===t.failure)
  else {
    // Requalify an unchanged fix after restacking. No second writer or attempt.
    const first=JSON.parse(readFileSync(key+'.first','utf8'))
    assert(first.base===prior.base && first.red===prior.red && first.pr===prior.pr)
    for(const [before,after] of [[prior.base,t.base],[prior.red,t.red],[first.head,head]]) {
      assert([before,after].every(x=>typeof x==='string' && /^[a-f0-9]{40}$/.test(x)))
      execFileSync('git',['--no-replace-objects','diff','--exit-code','--no-ext-diff','--no-textconv',
        before,after,'--',prior.test,prior.source],{stdio:'ignore'})
    }
  }
  const result=reproduce({...prior,base:t.base,red:t.red,failure:t.failure,head,success:t.success},read)
  const opts={flag:'wx',mode:0o600,flush:true}
  const receipt=JSON.stringify(result)
  if(prior.base===t.base && !existsSync(key+'.first')) writeFileSync(key+'.first',receipt,opts)
  const dest=key+'.done.'+t.base+'.'+head+'.'+result.passed
  if(!existsSync(dest)) writeFileSync(dest,receipt,opts)
  else assert.equal(JSON.parse(readFileSync(dest,'utf8')).success,t.success)
  return result
}
