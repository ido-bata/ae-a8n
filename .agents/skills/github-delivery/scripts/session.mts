import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, delimiter, isAbsolute, join, relative, sep } from 'node:path'

const rights = {
  reviewer: ['read', 'comment'],
  investigator: ['read', 'comment', 'open-issue'],
  fixer: ['read', 'comment', 'push', 'open-pr'],
} as const

export type Assignment = {
  repo: string, goal: string, issue: number, worker: string, actor: string, purpose: string,
  profile: keyof typeof rights, ttl: number, base: string, baseSha: string
}
type Grant = { id: string, profile: string, expiresAt: string, token: string }
export type Receipt = Assignment & { id: string, expiresAt: string, branch: string }
export type Runtime = { executable: string, args: string[], cwd: string, home: string, path: string }
type Control = {
  src: (args: string[]) => Promise<string>
  reconcile: (job: Readonly<Assignment>, data: Awaited<ReturnType<typeof readContext>>) =>
    Promise<{mode: string, repo: string, branch: string, sha: string}>
  // Trusted operator bridge. It must bind one fresh grant to exactly this assignment.
  receive: (job: Readonly<Assignment>) => Promise<Grant>
  record: (receipt: Readonly<Receipt>) => Promise<void>
  revoke: (id: string, state: string) => Promise<void>
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Source worker admission denied')
}

const identity = /^[A-Za-z0-9_-]{1,128}$/
const hash = /^[a-f0-9]{40}$/
function check(job: Assignment) {
  requireValid(/^[\w-]+\/[\w.-]+$/.test(job.repo) && Number.isSafeInteger(job.issue) && job.issue > 0)
  requireValid([job.worker,job.actor].every(name => identity.test(name)))
  requireValid(Object.hasOwn(rights, job.profile) && job.goal.trim() && job.purpose.trim())
  requireValid(Number.isInteger(job.ttl) && job.ttl > 0 && job.ttl <= 28800)
  requireValid(job.base.split('/').at(-1) !== String(job.issue))
  requireValid(hash.test(job.baseSha) && /^(?:release-\d+-\d+-\d+|[1-9]\d*|agent\/[\w-]+\/[1-9]\d*)$/.test(job.base))
}

export async function readContext(repo: string, issue: number, src: (args: string[]) => Promise<string>) {
  requireValid(/^[\w-]+\/[\w.-]+$/.test(repo) && Number.isSafeInteger(issue) && issue > 0)
  const read = (...args: string[]) => src([...args,'-R',repo])
  const info = JSON.parse(await src(['repo','view',repo,'--json','nameWithOwner,objectFormat']))
  const sync = JSON.parse(await read('github-sync','status','--json','enabled,githubRepo'))
  requireValid(info.nameWithOwner === repo && info.objectFormat === 'sha1' &&
    sync.enabled === false && sync.githubRepo === null)
  const ticket = JSON.parse(await read('issue','view',String(issue),'--json','number,state'))
  requireValid(ticket.number === issue && ticket.state === 'OPEN')
  const context = await read('agent','context')
  requireValid(context.trim())
  async function observation(...args: string[]): Promise<unknown> {
    try { return JSON.parse(await read(...args)) } catch { return null }
  }
  return {
    context,
    architecture: await observation('repo','architecture','--json','commit,at,enabled,record'),
    memories: await observation('memory','list','--json','name,type,version,updatedAt'),
  }
}

// Check a proposed operation against the live lease. This never grants merge or approval.
export function checkAction(receipt: Receipt, target: {
  repo: string, issue: number, action: string, branch?: string, base?: string, baseSha?: string,
  commits?: { sha: string, trailers: string[] }[]
}, active: boolean) {
  check(receipt)
  requireValid(identity.test(receipt.id) && receipt.branch === 'agent/' + receipt.id + '/' + receipt.issue)
  requireValid(active === true && Date.parse(receipt.expiresAt) > Date.now())
  requireValid(receipt.repo === target.repo && receipt.issue === target.issue)
  requireValid(rights[receipt.profile].some(action => action === target.action))
  if (target.action !== 'push' && target.action !== 'open-pr') return
  requireValid(target.branch === receipt.branch && target.base === receipt.base &&
    target.base !== receipt.branch && !target.base.startsWith('agent/'+receipt.id+'/') && target.baseSha === receipt.baseSha)
  requireValid(target.commits?.length)
  for (const {sha,trailers} of target.commits) {
    requireValid(hash.test(sha))
    for (const [key,value] of [['Agent-Session',receipt.id],['On-Behalf-Of',receipt.actor]]) {
      const found = trailers.filter(line => line.toLowerCase().startsWith(key.toLowerCase() + ':'))
      requireValid(found.length === 1 && found[0] === key + ': ' + value)
    }
  }
}

// Read a clean, supervisor-owned checkout. Push the returned immutable SHA, never a moving ref.
export function checkGitWrite(receipt: Receipt, target: {
  repo: string, issue: number, action: 'push'|'open-pr', branch: string,
  base: string, baseSha: string, headSha: string
}, active: boolean, executable: string, cwd: string) {
  requireValid(isAbsolute(executable) && isAbsolute(cwd) && hash.test(target.headSha))
  requireValid(target.action === 'push' || target.action === 'open-pr')
  checkAction(receipt,{...target,action:'read'},active)
  const git = (...args:string[]) => {
    try {
      return execFileSync(executable,['--no-replace-objects',...args],{
        cwd, encoding:'utf8', timeout:5000, stdio:'pipe',
        env:{GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_NO_LAZY_FETCH:'1'},
      }).trimEnd()
    } catch { throw new Error('Git evidence unavailable') }
  }
  requireValid(git('symbolic-ref','HEAD') === 'refs/heads/' + receipt.branch &&
    git('rev-parse','HEAD') === target.headSha && git('rev-parse','--is-shallow-repository') === 'false')
  git('merge-base','--is-ancestor',receipt.baseSha,target.headSha)
  const range = git('rev-list','--max-count=257',receipt.baseSha+'..'+target.headSha)
  const ids = range.split('\n')
  requireValid(ids.length <= 256 && ids.every(sha => hash.test(sha)))
  const commits = ids.map(sha => ({sha,trailers:git('show','-s','--no-show-signature',
    '--format=%(trailers:only,unfold)',sha).split('\n')}))
  checkAction(receipt,{...target,commits},active)
  return target.headSha
}

function prepare(runtime: Runtime) {
  const {cwd,home,executable,path} = runtime
  const directories = path.split(delimiter)
  requireValid([cwd,home,executable,...directories].every(isAbsolute))
  const repo = realpathSync(cwd)
  const outside = (root:string,item:string) => {
    const diff = relative(root,item)
    return isAbsolute(diff) || diff === '..' || diff.startsWith('..'+sep)
  }
  const binary = realpathSync(executable)
  requireValid(statSync(binary).isFile() && outside(repo,binary))
  const trusted = directories.map(directory => realpathSync(directory))
  requireValid(trusted.every(directory => statSync(directory).isDirectory() &&
    outside(repo,directory) && outside(directory,repo)))
  const fresh = join(realpathSync(dirname(home)),basename(home))
  requireValid(outside(repo,fresh) && outside(fresh,repo) &&
    trusted.every(directory => outside(directory,fresh)))
  // Exclusive creation prevents accidental reuse, including concurrent attempts.
  mkdirSync(fresh,{mode:0o700})
  return {cwd:repo,home:fresh,executable:binary,path:trusted.join(delimiter),args:[...runtime.args]}
}

function launch(runtime: Runtime, lease: Receipt, token: string, signal: AbortSignal) {
  const {executable,args,cwd,home,path} = runtime
  const env = {
    HOME: home, USERPROFILE: home, PATH: path, APPDATA: join(home,'roaming'),
    LOCALAPPDATA: join(home,'local'), XDG_CONFIG_HOME: join(home,'.config'),
    TEMP: home, TMP: home, TMPDIR: home,
    GIT_TERMINAL_PROMPT:'0', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_COUNT:'2', GIT_CONFIG_KEY_0:'credential.helper', GIT_CONFIG_VALUE_0:'',
    GIT_CONFIG_KEY_1:'credential.https://source.tanstack.com.helper',
    GIT_CONFIG_VALUE_1:'!src auth git-credential',
    SRC_TOKEN:token, SRC_NO_UPDATE_NOTIFIER:'1', AUDE_ASSIGNMENT:JSON.stringify(lease),
  }
  return new Promise<boolean>((done) => {
    const proc = spawn(executable,args,{cwd,env,signal,killSignal:'SIGKILL',stdio:'ignore',
      shell:false,windowsHide:true})
    proc.once('error', () => done(false))
    proc.once('close', code => done(code === 0))
  })
}

// The process must be an operator-owned isolation adapter, never a command supplied by the repo.
export async function supervise(job: Assignment, runtime: Runtime, control: Control, stop: AbortSignal) {
  const {repo,goal,issue,worker,actor,purpose,profile,ttl,base,baseSha} = job
  requireValid([repo,goal,worker,actor,purpose,profile,base,baseSha].every(value => typeof value === 'string'))
  const task = Object.freeze({repo,goal,issue,worker,actor,purpose,profile,ttl,base,baseSha})
  check(task)
  let isolated: Runtime
  try { isolated = prepare(runtime) } catch { throw new Error('Unsafe worker runtime') }
  requireValid(!stop.aborted)

  let source
  try {
    const observations = await readContext(task.repo,task.issue,control.src)
    source = await control.reconcile(task,observations)
  } catch { throw new Error('Source context unavailable') }
  requireValid(!stop.aborted && source.mode === 'native' && source.repo === task.repo &&
    source.branch === task.base && source.sha === task.baseSha)
  let grant: Grant
  try { grant = await control.receive(task) }
  catch { throw new Error('Source grant unavailable. Reconcile issuance before retry.') }
  const {id,expiresAt} = grant
  requireValid(typeof id === 'string' && identity.test(id))
  let state = 'blocked'
  try {
    const expiry = Date.parse(expiresAt)
    requireValid(typeof expiresAt === 'string' && grant.profile === task.profile && expiry > Date.now() &&
      expiry <= Date.now() + task.ttl * 1000 && typeof grant.token === 'string' && /^\S+$/.test(grant.token))
    const lease = Object.freeze({...task,id,expiresAt,branch:'agent/' + id + '/' + task.issue})
    await control.record(lease)
    const remaining = expiry - Date.now()
    requireValid(remaining > 0 && !stop.aborted)
    const timeout = AbortSignal.timeout(remaining)
    const success = await launch(isolated,lease,grant.token,AbortSignal.any([timeout,stop]))
    state = stop.aborted ? 'stopped' : timeout.aborted ? 'timeout' : success ? 'exited' : 'failed'
  } catch {
    // No runtime, CLI or bridge error text crosses the credential boundary.
    state = 'blocked'
  } finally {
    try { await control.revoke(id,state) }
    catch { return {id,state:'revoke-pending'} }
  }
  return {id,state}
}
