import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

type Binding = {mode: 'github'|'sync'|'native', repo: string}
type Sync = {enabled:boolean, githubRepo:string|null, paused:unknown[], ready:boolean, warnings:unknown[]}
type Ref = {headRefName:string, headRefOid:string, baseRefName:string, baseRefOid:string}
type Snapshot = {
  binding: Binding, urls:string[], branch:string, sha:string, remoteSha:string,
  permission:boolean, sync?:Sync, pr?:Ref, mirror?:Ref, linked?:boolean, frozen?:boolean, predecessor?:string
}
function validateDestination(binding:Binding,urls:string[]) {
  const {mode,repo} = binding
  assert(['github','sync','native'].includes(mode) && /^[\w-]+\/[\w.-]+$/.test(repo), 'invalid binding')
  const native = mode === 'native'
  const host = native ? 'source.tanstack.com' : 'github.com'
  const path = (native ? '@' : '') + repo
  const origins = ['https://' + host + '/' + path, 'git@' + host + ':' + path]
  assert(urls.length === 2 && urls.every(url => origins.includes(url.replace(/\.git$/, ''))), 'ambiguous remote')
}
type Evidence = {
  issue?:number, pr?:number, base?:string, baseSha?:string, predecessor?:string,
  frozen?:boolean, mirror?:number, linked?:boolean, pendingWrite?:boolean,
  itemOrigin?:'github'|'native', session?:string
}
const oid = /^[a-f0-9]{40}$/
function numberOf(value:unknown) {
  assert(typeof value === 'number' && Number.isSafeInteger(value) && value > 0,'missing item number')
  return value
}
export function route(state:Snapshot & EvidenceTarget, action:string) {
  const {binding,urls,branch,sha,remoteSha,permission,sync,pr} = state
  validateDestination(binding,urls)
  const {mode,repo} = binding
  const native = mode === 'native'
  if (native) assert(sync?.enabled === false && sync.githubRepo === null,'import or sync')
  const cli = native ? 'src' : 'gh'
  const result = {cli,repo,branch,sha,action,advisory:true,authorized:false}
  assert(oid.test(sha),'invalid HEAD')
  if (action === 'read') return result
  assert(['issue-create','issue-edit','pr-draft','pr-ready'].includes(action),'landing requires separate gates and release authorization')
  assert(permission === true,'permission unverified')
  assert(!state.pendingWrite && state.mirror === undefined && state.linked === undefined,'reconcile prior projection action')
  assert(state.itemOrigin === undefined || state.itemOrigin === (native?'native':'github'),'wrong authority')
  if (action === 'issue-create') return result
  if (action === 'issue-edit') {
    assert(state.issue?.state === 'OPEN','open canonical issue required')
    return {...result,issue:numberOf(state.issue.number)}
  }
  assert(state.frozen === false,'freeze must be excluded')
  assert(sha === remoteSha,'stale branch')
  const agent = native && state.session && /^[\w-]+$/.test(state.session) &&
    branch === 'agent/'+state.session+'/'+numberOf(state.issue?.number)
  assert(state.session === undefined ? /^[1-9]\d*$/.test(branch) : agent && state.issue?.state === 'OPEN','ticket only')
  assert(pr && pr.headRefName === branch && pr.headRefOid === sha && oid.test(pr.baseRefOid),'PR mismatch')
  const prior = /^(?:agent\/([\w-]{1,128})\/)?([1-9]\d*)$/.exec(pr.baseRefName)
  const stacked = prior && prior[2] !== branch.split('/').at(-1) &&
    (!prior[1] || (native && prior[1] !== state.session)) && state.predecessor === pr.baseRefName
  assert(stacked || /^release-\d+-\d+-\d+$/.test(pr.baseRefName),'verify ticket PR')
  return {...result,base:pr.baseRefName,baseSha:pr.baseRefOid,
    claims:{predecessor:state.predecessor,frozen:state.frozen,session:state.session}}
}

type EvidenceTarget = Pick<Evidence,'pendingWrite'|'itemOrigin'|'session'> & {
  issue?:{number:number,state:string}
}
function run(command:string, ...args:string[]) {
  const options = {encoding:'utf8', timeout:30000, stdio:'pipe'} as const
  if (command === 'src' && process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA
    assert(local && isAbsolute(local))
    const home = process.env.MISE_DATA_DIR ?? resolve(local,'mise')
    assert(isAbsolute(home))
    const shim = resolve(home,'shims/src.exe')
    const managed = resolve(homedir(),'.local/share/pc-setup/source/active.mjs')
    const entry = existsSync(managed) ? managed : resolve(local,'TanStackSource/bin/src.mjs')
    const target = existsSync(shim) ? shim : entry
    const rel = relative(process.cwd(),target)
    assert(isAbsolute(rel) || rel.startsWith('..\\'), 'untrusted launcher')
    return target === shim ? execFileSync(shim,args,options).trim() :
      execFileSync(process.execPath,[entry,...args],options).trim()
  }
  const stdout = execFileSync(command,args,options)
  return command === 'git' && args[0] === 'show' ? stdout : stdout.trim()
}

function bindingFor(url:string,git:(...args:string[])=>string, read:(file:string)=>string): Binding {
  const file = '.config/forge.json'
  assert(!git('diff','--name-only','HEAD','--',file), 'uncommitted binding')
  if (git('ls-files','--',file)) {
    const body = read(file)
    const committed = git('show','HEAD:' + file)
    assert.equal(body.replaceAll('\r\n','\n'),committed.replaceAll('\r\n','\n'), 'uncommitted binding')
    return JSON.parse(body)
  }
  assert(!existsSync(file) && !git('status','--porcelain','--ignored','--',file), 'untracked binding')
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+)$/.exec(url.replace(/\.git$/,''))
  assert(match, 'explicit binding required')
  return {mode:'github',repo:match[1]}
}
export function inspect(action = 'read', evidence:Evidence = {}, call:typeof run = run, read = (path:string)=>readFileSync(path,'utf8')) {
  const git = (...args:string[]) => call('git', ...args)
  const needsRefs = action === 'pr-draft' || action === 'pr-ready'
  assert.equal(git('rev-parse','--show-prefix'),'','run at repository root')
  assert.equal(git('remote'),'origin','multiple remotes need reconciliation')
  const urls = [git('remote','get-url','--all','origin'),git('remote','get-url','--push','--all','origin')]
  const binding = bindingFor(urls[0],git,read)
  const branch = git('rev-parse','--abbrev-ref','HEAD')
  const sha = git('rev-parse','HEAD')
  const {mode,repo} = binding
  validateDestination(binding, urls)
  const native = mode === 'native'
  if (native) assert(!process.env.SRC_HOST || process.env.SRC_HOST === 'source.tanstack.com')
  const defaultSha = git('ls-remote','--exit-code','origin','HEAD').split('\t')[0]
  assert(/^[a-f0-9]{40}$/.test(defaultSha))
  const entry = (ref:string) => git('ls-tree',ref,'--','.config/forge.json')
  assert.equal(entry(sha),entry(defaultSha),'binding differs from published default')
  const remote = (name:string) => {
    git('check-ref-format','refs/heads/'+name)
    const ref = 'refs/heads/'+name
    const [value,actual] = git('ls-remote','--exit-code','origin',ref).split('\t')
    assert(actual === ref && oid.test(value))
    return value
  }
  const cli = native?'src':'gh'
  const target = native?repo:'github.com/'+repo
  const info = JSON.parse(call(cli,'repo','view',target,'--json',native?
    'nameWithOwner,objectFormat,viewerCanAdminister':'nameWithOwner,viewerPermission'))
  assert.equal(info.nameWithOwner,repo)
  if (native) assert.equal(info.objectFormat,'sha1')
  const snapshot: Snapshot & EvidenceTarget = {
    binding,urls,branch,sha,remoteSha:needsRefs?remote(branch):'',
    permission:native?info.viewerCanAdminister === true:['ADMIN','MAINTAIN','WRITE'].includes(info.viewerPermission),
    frozen:evidence.frozen, predecessor:evidence.predecessor, session:evidence.session,
    pendingWrite:evidence.pendingWrite, itemOrigin:evidence.itemOrigin,linked:evidence.linked
  }
  if (native) snapshot.sync = JSON.parse(call('src','github-sync','status','-R',repo,
    '--json','enabled,githubRepo,ready,paused,warnings'))
  if (action !== 'read') assert(evidence.mirror === undefined,'reconcile mirror separately')
  if (action === 'issue-edit' || (needsRefs && evidence.session)) {
    const id = numberOf(evidence.issue)
    const issue = JSON.parse(call(cli,'issue','view',String(id),'-R',target,'--json','number,state'))
    assert(issue.number === id && issue.state === 'OPEN')
    snapshot.issue = issue
  }
  if (action === 'pr-ready') {
    const id = numberOf(evidence.pr)
    const pr = JSON.parse(call(cli,'pr','view',String(id),'-R',target,
      '--json','number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository'))
    assert(pr.number === id && pr.state === 'OPEN' && pr['isCrossRepository'] === false)
    assert.equal(remote(pr.baseRefName),pr.baseRefOid)
    snapshot.pr = pr
  }
  if (action === 'pr-draft') {
    const {base,baseSha} = evidence
    assert(base && baseSha && !evidence.pr && remote(base) === baseSha,'exact target required')
    snapshot.pr = {headRefName:branch,headRefOid:sha,baseRefName:base,baseRefOid:baseSha}
  }
  return route(snapshot,action)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const evidence = process.argv[2] ? JSON.parse(readFileSync(process.argv[2],'utf8')) : {}
    console.log(JSON.stringify(inspect(process.argv[3] ?? 'read',evidence)))
  } catch {
    console.error('Unverified route. Stop writes and reconcile binding, permissions, refs and evidence.')
    process.exitCode = 1
  }
}
// Read-only personal-plan observations. No collection of credentials or Factory settings.
export function observe(repo:string, release:string) {
  assert(/^[\w-]+\/[\w.-]+$/.test(repo) && /^release-\d+-\d+-\d+$/.test(release))
  const read = (...args:string[])=>JSON.parse(run('src',...args))
  const info = read('repo','view',repo,'--json','isPrivate,nameWithOwner')
  assert(info.nameWithOwner===repo && info.isPrivate===true)
  const endpoint='repos/'+repo+'/ci/'
  const optional = (...args:string[])=>{
    try { return read(...args) } catch { return undefined }
  }
  const own = optional('api','user')?.username===repo.split('/')[0]
  const facts = {
    billing:own ? optional('billing','view','--json','left,overageEnabled') : undefined,
    settings:optional('api',endpoint+'settings'),
    rules:optional('api',endpoint+'rules'),
    runs:optional('factory','runs','-R',repo,'--json','id,agent,status,costMicros')
  }
  const refs:Record<string,string>={}
  const rows=run('git','ls-remote','origin','refs/heads/main','refs/heads/'+release)
  for(const row of rows.split(/\r?\n/)) {
    const [sha,name]=row.split('\trefs/heads/')
    if(oid.test(sha) && (name==='main'||name===release)) refs[name]=sha
  }
  return {facts,refs}
}

export function readTrial(repo:string,kind:'pr'|'run'|'delta',key:string,end?:string) {
  if(kind==='delta') {
    assert(oid.test(key) && end && oid.test(end))
    assert.equal(run('git','--no-replace-objects','rev-list','--parents','-n','1',end),end+' '+key)
    return run('git','--no-replace-objects','diff','--no-ext-diff','--no-renames','--name-only',key,end,'--').split('\n')
  }
  assert(/^[\w-]+\/[\w-][\w.-]*$/.test(repo))
  assert(kind==='pr' ? /^[1-9]\d*$/.test(key) : kind==='run' && /^[a-f0-9-]{36}$/.test(key))
  const fields=kind==='pr' ?
    'number,state,isCrossRepository,headRefName,baseRefName,headRefOid,baseRefOid,closingIssuesReferences,statusCheckRollup,mergeStateStatus' :
    'databaseId,headSha,status,conclusion,workflowName,event,headBranch,jobs'
  return JSON.parse(run('src',kind,'view',key,'-R',repo,'--json',fields))
}

// Compare committed data only. Never evaluate the ticket workflow in the control process.
export function baseGate(base:string,expected:Record<string,string>,key:string,digest:string) {
  assert(oid.test(base) && /^sha256:[a-f0-9]{64}$/.test(digest))
  const git=(...args:string[])=>run('git','--no-replace-objects',...args)
  assert(!git('diff','--no-ext-diff','--name-only',base,'HEAD','--','.source','.config'))
  const names=git('ls-tree','-r','--name-only',base,'--','.source').split(/\r?\n/)
  assert.deepEqual(names,['.source/src.lock','.source/workflows/freeze.ts','.source/workflows/verify.ts'])
  for(const [name,body] of Object.entries(expected))
    assert.equal(git('show',base+':.source/workflows/'+name),body.trim())
  const lock=JSON.parse(git('show',base+':.source/src.lock'))
  assert(lock.version===1 && Object.keys(lock.imports).length===1 &&
    lock.imports[key].hash===digest && lock.imports[key].commit===key.split('@')[1])
}
