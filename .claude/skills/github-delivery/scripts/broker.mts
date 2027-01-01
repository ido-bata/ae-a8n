import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { join, dirname, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { supervise, type Assignment, type Runtime } from './session.mts'

// Load only in the privileged service. Policy is provisioned outside the worker boundary.
export type Policy = {
  assignment: Assignment, runtime: Runtime, ledger: string, entry: string,
  defaultBranch: string, defaultSha: string, isolation: 'trusted-adapter',
  transcripts: false, private: true
}

function demand(ok:unknown): asserts ok {
  if (!ok) throw new Error('Broker policy mismatch')
}
const validId = (value:unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

function service(policy:Policy) {
  const {assignment:job,entry,ledger} = policy
  demand(policy.isolation === 'trusted-adapter' && policy.transcripts === false && policy.private === true)
  demand([entry,ledger].every(isAbsolute) && validId(job.worker) && Number.isSafeInteger(job.issue))
  demand(/^[\w-]+\/[\w.-]+$/.test(job.repo) && job.issue > 0 && policy.defaultBranch !== job.base)
  const directory = realpathSync(ledger)
  const cli = realpathSync(entry)
  const key = encodeURIComponent(job.repo)+'-'+job.issue
  const path = (name:string) => join(directory,key+'.'+name+'.json')
  const save = (name:string,value:unknown) =>
    writeFileSync(path(name),JSON.stringify(value),{mode:0o600,flag:'wx',flush:true})
  const read = (name:string) => JSON.parse(readFileSync(path(name),'utf8'))
  const env:NodeJS.ProcessEnv = {SRC_HOST:'source.tanstack.com',SRC_NO_UPDATE_NOTIFIER:'1'}
  for (const name of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','SystemRoot','TMP','TEMP'])
    if (process.env[name]) env[name]=process.env[name]

  // stdout is a private pipe, including on timeout or malformed replies. Never relay CLI diagnostics.
  function src(args:string[]):Promise<string> {
    return new Promise((resolve,reject)=>{
      execFile(process.execPath,[cli,...args],{
        env,cwd:directory,timeout:20000,maxBuffer:1024*1024,windowsHide:true,encoding:'utf8',
      },(error,stdout,stderr)=>{
        if (!error) return resolve(stdout)
        const http = stderr.match(/HTTP [45]\d\d/)?.[0]
        const status = typeof error.code === 'number' ? error.code : 'unknown'
        reject(new Error('Source CLI exit '+status+(http?' '+http:'')))
      })
    })
  }
  async function revoke(id:string) {
    demand(validId(id))
    if (!existsSync(path('revoked'))) {
      await src(['agent','revoke',id])
      save('revoked',{id,at:new Date().toISOString()})
    }
    demand(read('revoked').id === id)
  }
  async function audit(id:string) {
    demand(validId(id))
    const entries = JSON.parse(await src(['agent','audit',id,'--limit','100','--json','action,outcome,at']))
    demand(Array.isArray(entries))
    return entries.map(({action,outcome,at})=>{
      demand([action,outcome].every(word=>typeof word === 'string' && /^[\w.:/-]{1,64}$/.test(word)))
      return {action,outcome,at:new Date(at).toISOString()}
    })
  }
  return {src,save,read,path,revoke,audit}
}

// Fixed command with no owner home, login helper, repository code or shell.
function probe(policy:Policy, token:string):Promise<string> {
  const home = mkdtempSync(join(policy.ledger,'probe-'))
  return new Promise(resolve=>{
    execFile(process.execPath,['--permission','--allow-net','--allow-fs-read='+dirname(policy.entry),
      '--allow-fs-read='+home,'--allow-fs-write='+home,policy.entry,
      'api','repos/'+policy.assignment.repo,'--jq','.name'],{
      cwd:home,timeout:15000,maxBuffer:65536,windowsHide:true,encoding:'utf8',
      env:{HOME:home,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home,TMP:home,TEMP:home,
        SRC_TOKEN:token,SRC_NO_UPDATE_NOTIFIER:'1',SRC_HOST:'source.tanstack.com'},
    },(error,out,err)=>{
      if (!error && out.trim()===policy.assignment.repo.split('/')[1]) return resolve('allowed')
      resolve(err.match(/HTTP (401|403|404)/)?.[0] ?? 'unknown')
    })
  })
}

// Safe after a crash, once the supervisor has fenced the worker and stopped its runtime tree.
// No list-by-purpose or idempotent start exists in the CLI. Never replay an unknown issuance.
export async function recover(input:Policy) {
  const policy = structuredClone(input)
  const {read,path,revoke,audit} = service(policy)
  demand(isDeepStrictEqual(read('intent'),policy.assignment))
  if (!existsSync(path('issued'))) return {state:'issuance-unknown'}
  const {id} = read('issued')
  demand(validId(id))
  try { await revoke(id) } catch { return {id,state:'revoke-pending'} }
  try {
    const events = await audit(id)
    if (!events.some(e=>e.action==='session.revoke' && e.outcome==='allowed'))
      return {id,state:'audit-pending',events}
    const denial = existsSync(path('post')) && read('post').result
    const confirmed = denial === 'HTTP 401' || denial === 'HTTP 403'
    return {id,state:confirmed?'revoked':'denial-unverified',events}
  } catch { return {id,state:'audit-pending'} }
}

export async function dispatch(input:Policy, job:Assignment, stop:AbortSignal) {
  const policy = structuredClone(input)
  demand(Number(process.versions.node.split('.')[0]) >= 26)
  demand(isDeepStrictEqual(policy.assignment,job))
  demand(isDeepStrictEqual(Object.keys(job).sort(),
    ['actor','base','baseSha','goal','issue','profile','purpose','repo','ttl','worker']))
  const {src,save,path,revoke} = service(policy)
  demand(!existsSync(path('intent')))
  let scoped = ''
  return supervise(policy.assignment,policy.runtime,{
    src,
    async reconcile(task,observations) {
      // Only record availability. Never inject remote instructions or memory into a harness.
      demand(observations.context.trim())

      const repo = JSON.parse(await src(['repo','view',task.repo,'--json','isPrivate,defaultBranchRef']))
      demand(repo.isPrivate === true && repo.defaultBranchRef.name === policy.defaultBranch)
      const ref = async (name:string) => JSON.parse(await src(['api',
        'repos/'+task.repo+'/commits/'+encodeURIComponent(name)])).sha
      demand(await ref(policy.defaultBranch) === policy.defaultSha && /^[a-f0-9]{40}$/.test(policy.defaultSha))
      const sha = await ref(task.base)
      demand(JSON.parse(await src(['api','user'])).id === task.actor)
      return {mode:'native',repo:task.repo,branch:task.base,sha}
    },
    async receive(task) {
      save('intent',task)
      let output
      try {
        output = await src(['agent','start','-R',task.repo,'--profile',task.profile,
          '--purpose',[task.goal,'#'+task.issue,task.worker,task.purpose].join(' '),
          '--ttl',String(task.ttl),'--json','id,profile,expiresAt,token'])
      } catch (error) {
        save('uncertain',{status:error instanceof Error && /^Source CLI exit (unknown|\d+)( HTTP [45]\d\d)?$/.test(error.message)
          ?error.message:'unknown'})
        throw new Error('Issuance unknown')
      }
      const grant = JSON.parse(output)
      demand(validId(grant.id))
      try { save('issued',{id:grant.id}) }
      catch { await src(['agent','revoke',grant.id]); throw new Error('Ledger unavailable') }
      scoped = grant.token
      return grant
    },
    async record(receipt) {
      save('receipt',receipt)
      const login = await probe(policy,scoped)
      save('probe',{login})
      demand(login === 'allowed')
    },
    async revoke(id,state) {
      // A timeout probe runs only after local expiry. Revocation remains unconditional.
      let expiry
      try {
        if (state === 'timeout' && scoped) expiry = await probe(policy,scoped)
      } finally { await revoke(id) }
      save('exit',{state,expiry})
      if (scoped) {
        const result = await probe(policy,scoped)
        scoped = ''
        save('post',{result})
        demand(result === 'HTTP 401' || result === 'HTTP 403')
      }
    },
  },stop)
}
