import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'

// The private producer publishes these jobs once. Consumers pin that commit and lock.
type Kit = {tools:string,rev:string,catalog:string,archive:string,binary:string}
export function deployment(k:Kit) {
  assert(/^[\w-]+\/[\w-]+$/.test(k.tools) && /^[a-f0-9]{40}$/.test(k.rev))
  for(const digest of [k.catalog,k.archive,k.binary])
    assert(typeof digest==='string' && /^[a-f0-9]{64}$/.test(digest))
  return ("set -eu\n" +
    "kit=\"$(mktemp -d)\"\n" +
    "trap 'rm -rf \"$kit\"' EXIT\n" +
    "cat ci-tools/catalog.tar.gz.* > \"$kit/catalog.tar.gz\"\n" +
    "echo \"CAT  $kit/catalog.tar.gz\" | sha256sum -c -\n" +
    "echo \"ARC  ci-tools/guard.gz\" | sha256sum -c -\n" +
    "tar -xzf \"$kit/catalog.tar.gz\" -C \"$kit\"\n" +
    "gzip -dc ci-tools/guard.gz > \"$kit/bin/guard\"\n" +
    "echo \"BIN  $kit/bin/guard\" | sha256sum -c -\n" +
    "chmod 755 \"$kit\"/bin/*\n" +
    "(cd \"$kit\" && sha256sum --quiet -c SHA256SUMS)\n" +
    "export PATH=\"$kit/bin:$PATH\" GUARD_CONFIG_DIR=\"$kit\" GUARD_STATE_DIR=\"$kit/state\" XDG_STATE_HOME=\"$kit/logs\"\n" +
    "mkdir \"$kit/state\"\n" +
    "guard --version\n" +
    "ast-grep --version\n" +
    "oxlint --version\n" +
    "head=\"$(git rev-parse HEAD)\"\n" +
    "base=\"${NX_BASE:-}\"\n" +
    "echo \"base=$base head=$head ci=${NX_HEAD:-} event=${TANSTACK_SOURCE_SHA:-}\"\n" +
    "git diff --quiet\n" +
    "test \"$(git write-tree)\" = \"$(git rev-parse HEAD^{tree})\"\n" +
    "test \"$(git rev-parse \"$base^{commit}\")\" = \"$base\"\n" +
    "test \"$head\" = \"$NX_HEAD\"\n" +
    "git merge-base --is-ancestor \"$base\" \"$head\"\n" +
    "echo \"index=$(git write-tree) binary=BIN catalog=CAT\"\n" +
    "test \"$head\" = \"$TANSTACK_SOURCE_SHA\"\n" +
    "(\n" +
    "  export GIT_INDEX_FILE=\"$kit/negative\"\n" +
    "  git read-tree HEAD\n" +
    "  bad=$(printf 'export default dynamic()\\n" +
    "' | git hash-object -w --stdin)\n" +
    "  git update-index --cacheinfo 100644,\"$bad\",.source/workflows/verify.ts\n" +
    "  if guard check --base \"$base\" > \"$kit/control\" 2>&1; then exit 1; fi\n" +
    "  grep -q '^error\\[AG-CI-004\\]' \"$kit/control\"\n" +
    "  echo 'control=AG-CI-004'\n" +
    ")\n" +
    "guard check --base \"$base\"")
    .replaceAll('CAT',k.catalog).replaceAll('ARC',k.archive).replaceAll('BIN',k.binary)
}
export function jobs(k:Kit,scope:string) {
  assert(typeof scope==='string' && /^(?:[\w-]+\/)*[\w-]+\.test\.[jt]s$/.test(scope))
  const run=deployment(k)
  const checkout={depth:0,extra:[{repo:k.tools,ref:k.rev,path:'ci-tools'}]}
  const job=(name:string,command:string)=>'export const '+name+' = defineJob('+
    JSON.stringify({checkout,steps:[{name:'Guard',run},{name:'Contract',run:command}]})+')\n'
  return "import {defineJob} from '@tanstack-source/ci'\n"+
    job('ticket','bun test ./'+scope)+job('quality','bun test && node smoke.mjs')
}
export function workflows(input:{release:string, shared:string, pin:string, trust:string}) {
  const {release,shared,pin,trust}=input
  assert(typeof release==='string' && /^release-\d+-\d+-\d+$/.test(release))
  assert(typeof shared==='string' && /^[\w-]+\/[\w-]+$/.test(shared))
  assert(typeof pin==='string' && /^[a-f0-9]{40}$/.test(pin) && !/^0+$/.test(pin))
  assert(trust==='private-isolated')
  function lane(name:string,job:string,base:string) {
    return "import {defineWorkflow,pullRequest} from '@tanstack-source/ci'\n"+
      "import {"+job+"} from 'src:"+shared+"@"+pin+"/jobs.ts'\n"+
      "export default defineWorkflow('"+name+"',{on:[pullRequest({branches:['"+base+"']})]}).job('"+job+"',"+job+")\n"
  }
  return {'verify.ts':lane('verify','ticket',release),'freeze.ts':lane('freeze','quality','main')}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(workflows(JSON.parse(readFileSync(0,'utf8')))))

type Rule = {pattern:string,requirePull:boolean,requiredChecks:string[],requiredApprovals?:number,
  requireUpToDate:boolean,skippedCountsAsPassed:boolean}
export function protectedLane(base:string,rule:Rule,baseJobs:string[]) {
  const check = base === 'main' ? 'freeze/quality' : 'verify/ticket'
  return (base === 'main' || /^release-\d+-\d+-\d+$/.test(base)) && rule.pattern === base &&
    rule.requirePull === true && rule.requireUpToDate === true && rule.skippedCountsAsPassed === false &&
    Array.isArray(rule.requiredChecks) && rule.requiredChecks.includes(check) &&
    Array.isArray(baseJobs) && rule.requiredChecks.every(name=>baseJobs.includes(name))
}

// Run locally or on a disposable branch before selecting hosted guard execution.
export function guardProbe(base:string,branch='guard-probe') {
  assert(typeof base==='string' && /^[a-f0-9]{40}$/.test(base) && !/^0+$/.test(base))
  assert(typeof branch==='string' && /^guard-probe(-[0-9]+)?$/.test(branch))
  return [
    "import {defineWorkflow,push} from '@tanstack-source/ci'",
    "export default defineWorkflow('preflight',{on:[push({branches:['"+branch+"']})]}).job('tools',{steps:[",
    " {name:'Runtime',run:'node --version && bun --version && git --version'},",
    " {name:'Guard',run:'guard --version && guard check --base "+base+"'}",
    "]})",''
  ].join('\n')
}
