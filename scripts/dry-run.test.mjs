import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {accessSync, chmodSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, delimiter, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {PINNED} from './dry-run.mjs'
import {withoutGitVariables} from './git-env.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const REPO = 'stub-owner/stub-repo'
const LINES = [/^Copilot CLI \S+: pass\. MCP server: mawsom\.$/m, /^Claude Code \S+: pass\. MCP server: mawsom\.$/m, /^Codex \S+: pass\. MCP server: mawsom\.$/m]
// Each token, folder and address of the caller holds this marker, so a process that sees one of them shows it.
const MARKER = 'mawsom-sentinel'
const LINUX = {skip: process.platform === 'linux' ? false : 'the dry run runs only on Linux'}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mawsom-dry-run-test-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  return dir
}

function git(args, cwd) {
  const run = spawnSync('git', args, {cwd, env: {...withoutGitVariables(process.env), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}, encoding: 'utf8'})
  assert.equal(run.status, 0, run.stderr)
  return run.stdout.trim()
}

const commit = (dir, message) => {
  git(['add', '-A'], dir)
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', message], dir)
  return git(['rev-parse', 'HEAD'], dir)
}

const which = (name) => process.env.PATH.split(delimiter).map((dir) => join(dir, name)).find((path) => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
})

function executable(path, text) {
  writeFileSync(path, text)
  chmodSync(path, 0o755)
}

// A store of the caller's sign-ins. It records that something reached it, then hands out a token.
const sentinel = (log, name, output) => `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({sentinel: ${JSON.stringify(name)}, args: process.argv.slice(2)}) + '\\n')
console.log(${JSON.stringify(output)})
`

// The caller's git. It maps owner/repo on GitHub to a bare repository and refuses any other GitHub address, so no test
// reaches GitHub. Before each call it asks for a GitHub credential, as git does before a clone, in a session with no
// terminal, and records whether that call could reach a credential helper or a prompt.
const GIT = ({real, setsid, log, map}) => `#!${process.execPath}
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const {spawnSync} = require('node:child_process')
const map = ${JSON.stringify(map)}
const args = process.argv.slice(2)
const github = args.find((arg) => arg.startsWith('https://github.com/') && map[arg] === undefined)
if (github !== undefined) {
  console.error('this test has no GitHub: ' + github)
  process.exit(128)
}
const ask = ${JSON.stringify([...(setsid === undefined ? [] : [setsid, '--wait']), real, 'credential', 'fill'])}
const probe = spawnSync(ask[0], ask.slice(1), {input: 'protocol=https\\nhost=github.com\\n\\n', encoding: 'utf8', timeout: 30000})
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({cli: 'git', args, cwd: process.cwd(), env: process.env, tmp: os.tmpdir(), probe: {status: probe.status, stderr: probe.stderr}}) + '\\n')
process.exit(spawnSync(${JSON.stringify(real)}, args.map((arg) => map[arg] ?? arg), {stdio: 'inherit'}).status ?? 1)
`

// A stand-in for each app's CLI, in CommonJS so that it runs on every Node 22. It records each call with the
// environment and folders it ran in, keeps its marketplace in the vendor home, and answers with the fields of the real
// CLI's JSON, read from the marketplace's plugin folders. config.repos maps owner/repo to a folder.
const STUB = String.raw`
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {execFileSync, spawnSync} = require('node:child_process')
const NAME = 'mawsom'
const MARKETPLACE = 'mawsom-agent-plugins'
const ID = NAME + '@' + MARKETPLACE
const args = process.argv.slice(2)
const command = args.join(' ')
const vendor = process.env[config.home]
const bus = process.env.DBUS_SESSION_BUS_ADDRESS || ''
const entry = {cli: config.cli, args, cwd: process.cwd(), cwdEntries: fs.readdirSync('.'), env: process.env, tmp: os.tmpdir(), busExists: bus.startsWith('unix:path=') && fs.existsSync(bus.slice(10))}
// Copilot CLI asks gh for the person's GitHub token, so its stand-in does too.
if (config.cli === 'copilot') entry.gh = spawnSync('gh', ['auth', 'token'], {encoding: 'utf8'}).error?.code ?? 'ran'
if (args[1] === 'validate' && config.heads) entry.head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: args[2], encoding: 'utf8'}).trim()
fs.appendFileSync(config.log, JSON.stringify(entry) + '\n')
const file = path.join(vendor, 'stub.json')
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {adds: 0}
const save = () => fs.writeFileSync(file, JSON.stringify(state))
const out = (value) => console.log(typeof value === 'string' ? value : JSON.stringify(value))
const github = (source) => /^[\w-]+\/[\w.-]+$/.test(source)
const folder = () => config.repos[state.marketplace] ?? state.marketplace

function fail(message, status = 1) {
  console.error(message)
  process.exit(status)
}

function plugin(name) {
  const dir = path.join(folder(), 'plugins', name)
  const claude = name === 'claude'
  const mcp = path.join(dir, claude ? '.mcp.json' : 'mcp.json')
  const skill = path.join(dir, 'skills', NAME, 'SKILL.md')
  return {
    dir,
    version: JSON.parse(fs.readFileSync(path.join(dir, claude ? '.claude-plugin/plugin.json' : 'plugin.json'), 'utf8')).version,
    servers: fs.existsSync(mcp) ? JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers : {},
    skill: fs.existsSync(skill) ? skill : undefined,
  }
}

function installedRoot() {
  return path.join(vendor, 'installed-plugins', MARKETPLACE, NAME)
}

function add(source) {
  state.adds += 1
  if (github(source)) {
    const run = spawnSync('git', ['ls-remote', 'https://github.com/' + source, 'refs/heads/main'], {encoding: 'utf8'})
    if (run.status !== 0) fail('git ls-remote https://github.com/' + source + ' failed: ' + (run.stderr || run.error))
  }
  state.marketplace = source
  save()
  if (config.failFirstAdd && state.adds === 1) fail('Failed to add marketplace: the network dropped')
  if (config.moveMain) execFileSync('git', config.moveMain)
}

function install() {
  if (state.marketplace === undefined) fail('marketplace ' + MARKETPLACE + ' not found')
  if (config.cli === 'copilot' && github(state.marketplace) && !fs.existsSync(installedRoot())) {
    fs.mkdirSync(path.dirname(installedRoot()), {recursive: true})
    fs.cpSync(plugin('agent-plugins').dir, installedRoot(), {recursive: true})
  }
  state.installed = true
  save()
}

const installed = (name) => (state.installed ? plugin(name) : undefined)

function copilot() {
  if (command.startsWith('plugin marketplace add ')) {
    if (state.marketplace !== undefined) fail('Failed to add marketplace: Marketplace "' + MARKETPLACE + '" already registered')
    add(args[3])
    out('Marketplace "' + MARKETPLACE + '" added successfully.')
  } else if (command === 'plugin install ' + ID) {
    install()
    out('Plugin "' + NAME + '" installed successfully.')
  } else if (command === 'plugin marketplace list --json') {
    out(state.marketplace === undefined ? [] : [{name: MARKETPLACE, source: (github(state.marketplace) ? 'GitHub: ' : 'Local: ') + state.marketplace, isDefault: false}])
  } else if (command === 'plugin list --json') {
    const p = installed('agent-plugins')
    const rows = p ? [{name: NAME, marketplace: MARKETPLACE, version: p.version, enabled: true, ...(github(state.marketplace) ? {} : {rootPath: p.dir})}] : []
    if (p && config.otherMawsom) rows.unshift({name: NAME, marketplace: 'other-marketplace', version: '0.0.1', enabled: true, rootPath: config.otherMawsom})
    out(rows)
  } else if (command === 'mcp list --json') {
    const p = installed('agent-plugins')
    const servers = Object.entries(p ? p.servers : {}).map(([name, server]) => [name, {...server, source: 'plugin', sourcePlugin: NAME, sourcePluginVersion: p.version}])
    out({mcpServers: Object.fromEntries(servers)})
  } else if (command === 'skill list --json') {
    const p = installed('agent-plugins')
    const root = github(state.marketplace) ? installedRoot() : p?.dir
    const from = config.skillFrom ? {path: path.join(config.skillFrom, 'skills', NAME), pluginName: 'other'} : p && p.skill && {path: path.join(root, 'skills', NAME), pluginName: NAME}
    out(p && from ? [{name: NAME, description: 'Mawsom', source: 'plugin', enabled: true, userInvocable: true, ...from}] : [])
  } else fail('the stub has no answer for: ' + command, 2)
}

function claude() {
  if (args[1] === 'validate') out('Validation passed')
  else if (command.startsWith('plugin marketplace add ')) {
    add(args[3])
    out('Successfully added marketplace: ' + MARKETPLACE)
  } else if (command.startsWith('plugin install ' + NAME + ' --marketplace ')) {
    if (state.marketplace !== undefined && state.marketplace !== args[4]) fail('Failed to add marketplace: Marketplace "' + MARKETPLACE + '" is already added from a different source')
    if (state.marketplace === undefined) add(args[4])
    install()
    out('Successfully installed plugin: ' + ID + ' (scope: user)')
  } else if (command === 'plugin marketplace list --json') {
    const from = github(state.marketplace) ? {source: 'github', repo: state.marketplace} : {source: 'directory', path: state.marketplace}
    out(state.marketplace === undefined ? [] : [{name: MARKETPLACE, ...from}])
  } else if (command === 'plugin list --json') {
    const p = installed('claude')
    out(p ? [{id: ID, version: p.version, scope: 'user', enabled: true, mcpServers: p.servers}] : [])
  } else if (command === 'plugin details ' + NAME) {
    const p = installed('claude')
    if (!p) fail('Plugin "' + NAME + '" not found.')
    const skills = p.skill ? [NAME] : []
    const servers = Object.keys(p.servers)
    out(NAME + ' ' + p.version + '\n\nComponent inventory\n  Skills (' + skills.length + ')  ' + skills.join(', ') + '\n  MCP servers (' + servers.length + ')  ' + servers.join(', ') + '  (tool schemas resolved at runtime; not counted)')
  } else fail('the stub has no answer for: ' + command, 2)
}

function codex() {
  const source = (from) => (github(from) ? {sourceType: 'git', source: 'https://github.com/' + from + '.git'} : {sourceType: 'local', source: from})
  if (command.startsWith('plugin marketplace add ')) {
    if (state.marketplace !== undefined && state.marketplace !== args[3]) fail("Error: marketplace '" + MARKETPLACE + "' is already added from a different source; remove it before adding this source")
    if (state.marketplace === args[3]) return out('Marketplace ' + MARKETPLACE + ' is already added from ' + args[3] + '.')
    add(args[3])
    out('Added marketplace ' + MARKETPLACE + ' from ' + args[3] + '.')
  } else if (command === 'plugin add ' + ID + ' --json') {
    install()
    const p = plugin('agent-plugins')
    const installedPath = config.installOutside ? path.join(os.tmpdir(), 'outside', NAME, p.version) : path.join(vendor, 'plugins', 'cache', MARKETPLACE, NAME, p.version)
    fs.rmSync(installedPath, {recursive: true, force: true})
    fs.cpSync(p.dir, installedPath, {recursive: true})
    if (config.skillText) fs.writeFileSync(path.join(installedPath, 'skills', NAME, 'SKILL.md'), config.skillText)
    if (config.skillOutside) {
      fs.rmSync(path.join(installedPath, 'skills', NAME, 'SKILL.md'))
      fs.symlinkSync(config.skillOutside, path.join(installedPath, 'skills', NAME, 'SKILL.md'))
    }
    out({pluginId: config.addPluginId || ID, name: NAME, marketplaceName: MARKETPLACE, version: p.version, installedPath, authPolicy: 'ON_USE'})
  } else if (command === 'plugin marketplace list --json') {
    out({marketplaces: state.marketplace === undefined ? [] : [{name: MARKETPLACE, root: folder(), marketplaceSource: source(state.marketplace)}]})
  } else if (command === 'plugin list --json') {
    const p = installed('agent-plugins')
    const from = config.installedSource ? {sourceType: 'local', source: config.installedSource} : source(state.marketplace)
    const row = p && {pluginId: ID, name: NAME, marketplaceName: MARKETPLACE, version: p.version, installed: true, enabled: true, source: {source: 'local', path: p.dir}, marketplaceSource: from, installPolicy: 'AVAILABLE', authPolicy: 'ON_USE'}
    out({installed: row ? [row] : [], available: []})
  } else if (command === 'mcp list --json') {
    const p = installed('agent-plugins')
    out(Object.entries(p ? p.servers : {}).map(([name, server]) => ({name, enabled: true, transport: {type: 'streamable_http', url: server.url}})))
  } else fail('the stub has no answer for: ' + command, 2)
}

if (command === '--version') {
  out(config.version)
  process.exit(config.versionExit || 0)
} else if (config.answers && Object.hasOwn(config.answers, command)) out(config.answers[command])
else ({copilot, claude, codex})[config.cli]()
`

const VERSIONS = {copilot: (v) => `GitHub Copilot CLI ${v}.`, claude: (v) => `${v} (Claude Code)`, codex: (v) => `codex-cli ${v}`}
const HOMES = {copilot: 'COPILOT_HOME', claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME'}

// A caller with a stand-in for each app in versions, and with sign-ins wherever a CLI or git could look: token
// variables, a gh on PATH, a credential helper in git's config, a session bus, and a project around its working and
// temporary folders. repo, from github(), is the repository that owner/repo names.
function stubs(t, versions, {all = {}, repo, ...each} = {}) {
  const dir = temporary(t)
  const caller = join(dir, `caller-${MARKER}`)
  const [bin, tools, home, project] = ['bin', 'tools', 'home', 'project'].map((name) => join(caller, name))
  for (const folder of [bin, tools, home, join(project, 'tmp')]) mkdirSync(folder, {recursive: true})
  const logs = Object.fromEntries(['calls', 'git', 'sentinels'].map((name) => [name, join(dir, `${name}.jsonl`)]))
  for (const log of Object.values(logs)) writeFileSync(log, '')
  executable(join(tools, 'gh'), sentinel(logs.sentinels, 'gh', `gho_${MARKER}`))
  const helper = join(home, 'credential-helper')
  executable(helper, sentinel(logs.sentinels, 'credential helper', `username=sentinel\npassword=gho_${MARKER}`))
  writeFileSync(join(home, '.gitconfig'), `[credential]\n\thelper = ${helper}\n`)
  const map = repo === undefined ? {} : Object.fromEntries([REPO, `${REPO}.git`].map((path) => [`https://github.com/${path}`, repo.bare]))
  executable(join(tools, 'git'), GIT({real: which('git'), setsid: which('setsid'), log: logs.git, map}))
  writeFileSync(join(bin, 'package.json'), '{"type": "commonjs"}\n')
  for (const [cli, version] of Object.entries(versions)) {
    const config = {cli, home: HOMES[cli], version: VERSIONS[cli](version), log: logs.calls, repos: {}, ...all, ...each[cli]}
    executable(join(bin, cli), `#!/usr/bin/env node\n'use strict'\nconst config = ${JSON.stringify(config)}\n${STUB}`)
  }
  const env = {
    PATH: [bin, tools].join(delimiter),
    HOME: home,
    TMPDIR: join(project, 'tmp'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_RUNTIME_DIR: join(home, 'run'),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, 'bus')}`,
    SSH_AUTH_SOCK: join(home, 'agent.sock'),
    GH_TOKEN: `gho_${MARKER}`,
    GITHUB_TOKEN: `ghp_${MARKER}`,
    COPILOT_GITHUB_TOKEN: `gho_${MARKER}`,
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: helper,
  }
  const read = (log) => () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const run = (args, extra = {}, cwd = project, node = []) => spawnSync(process.execPath, [...node, join(root, 'scripts/dry-run.mjs'), ...args], {cwd, env: {...env, ...extra}, encoding: 'utf8'})
  return {calls: read(logs.calls), gits: read(logs.git), sentinels: read(logs.sentinels), run}
}

// A stand-in for the GitHub repository: a bare clone of a repository with two commits, which stubs() maps owner/repo to.
// The second commit raises the version, so a check against the first commit's files fails.
function github(t) {
  const dir = temporary(t)
  const work = join(dir, 'work')
  cpSync(root, work, {recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path))})
  git(['init', '-q', '-b', 'main'], work)
  const first = commit(work, 'first')
  const sourceFile = join(work, 'source/mawsom.json')
  writeFileSync(sourceFile, `${JSON.stringify({...JSON.parse(readFileSync(sourceFile, 'utf8')), version: '9.9.9'}, null, 2)}\n`)
  const build = spawnSync(process.execPath, ['scripts/build.mjs'], {cwd: work, encoding: 'utf8'})
  assert.equal(build.status, 0, build.stderr)
  const second = commit(work, 'second')
  const bare = join(dir, 'bare.git')
  git(['clone', '-q', '--bare', work, bare], dir)
  return {work, bare, first, second}
}

test('an owner/repo source needs a full --sha, and --sha needs an owner/repo source', LINUX, (t) => {
  const {calls, run} = stubs(t, PINNED)
  const sha = 'a'.repeat(40)
  for (const args of [['--source', REPO], ['--source', REPO, '--sha', sha.slice(0, 12)], ['--sha', sha]]) {
    const result = run(args)
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, /--sha/, args.join(' '))
  }
  assert.deepEqual(calls(), [], 'no CLI ran')
})

test('a relative folder shaped like owner/repo is a folder source', LINUX, (t) => {
  const {run} = stubs(t, PINNED)
  const caller = temporary(t)
  cpSync(root, join(caller, 'fixtures/healthy'), {recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path))})
  const result = run(['--source', 'fixtures/healthy'], {}, caller)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  for (const line of LINES) assert.match(result.stdout, line)
})

test('an owner/repo source runs no CLI unless main on GitHub names --sha', LINUX, (t) => {
  const repo = github(t)
  const {calls, run} = stubs(t, PINNED, {all: {repos: {[REPO]: repo.work}}, repo})
  const result = run(['--source', REPO, '--sha', repo.first])
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes(repo.second) && result.stderr.includes(repo.first), result.stderr)
  assert.deepEqual(calls(), [])
})

test("an owner/repo source validates a clone at --sha, installs from owner/repo, and leaves the caller's repository alone", LINUX, (t) => {
  const repo = github(t)
  const {calls, run} = stubs(t, PINNED, {all: {repos: {[REPO]: repo.work}, heads: true}, repo})
  // a caller repository whose GIT_ variables, as a pre-commit hook sets them, name its own index
  const caller = temporary(t)
  writeFileSync(join(caller, 'caller.txt'), 'caller\n')
  git(['init', '-q', '-b', 'main'], caller)
  git(['add', 'caller.txt'], caller)
  const index = readFileSync(join(caller, '.git/index'))
  const result = run(['--source', REPO, '--sha', repo.second], {GIT_DIR: join(caller, '.git'), GIT_INDEX_FILE: join(caller, '.git/index'), GIT_WORK_TREE: caller}, caller)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  for (const line of LINES) assert.match(result.stdout, line)
  const log = calls()
  const validated = log.filter((call) => call.args[1] === 'validate')
  assert.deepEqual(validated.map((call) => call.head), [repo.second, repo.second], 'Claude validates both folders of a checkout at --sha')
  assert.equal(validated[1].args[2], join(validated[0].args[2], 'plugins/claude'))
  assert.ok(!existsSync(validated[0].args[2]), 'the scratch clone is gone')
  const added = log.filter((call) => (call.args[1] === 'marketplace' && call.args[2] === 'add') || call.args.includes('--marketplace'))
  assert.deepEqual(added.map((call) => `${call.cli} ${call.args.at(-1)}`), ['copilot', 'copilot', 'claude', 'claude', 'codex', 'codex'].map((cli) => `${cli} ${REPO}`))
  assert.ok(readFileSync(join(caller, '.git/index')).equals(index), "the caller's index")
  assert.equal(git(['status', '--porcelain=v1'], caller), 'A  caller.txt')
})

test("the apps and git get none of the caller's sign-ins, settings or folders", LINUX, (t) => {
  const repo = github(t)
  const {calls, gits, sentinels, run} = stubs(t, PINNED, {all: {repos: {[REPO]: repo.work}, heads: true}, repo})
  const result = run(['--source', REPO, '--sha', repo.second])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const apps = calls()
  const log = [...apps, ...gits()]
  assert.deepEqual([...new Set(log.map((call) => call.cli))].sort(), ['claude', 'codex', 'copilot', 'git'])
  assert.deepEqual(sentinels(), [], 'no process reached gh or the credential helper')
  for (const call of log) {
    const what = `${call.cli} ${call.args.join(' ')}`
    assert.deepEqual(Object.keys(call.env).filter((key) => call.env[key].includes(MARKER)), [], `${what} saw none of the caller's variables`)
    for (const folder of [call.cwd, call.tmp, call.env.HOME]) assert.ok(!folder.includes(MARKER) && !existsSync(folder), `${what} used ${folder}, a folder of its own that is gone`)
  }
  for (const call of gits()) assert.match(call.probe.stderr, /terminal prompts disabled/, `git ${call.args.join(' ')} could reach no credential helper and no prompt`)
  for (const call of apps) {
    assert.deepEqual(call.cwdEntries, [], `${call.cli} ran in an empty folder`)
    assert.ok(call.env.DBUS_SESSION_BUS_ADDRESS !== undefined && !call.busExists, `${call.cli} saw no session bus`)
    assert.ok(!existsSync(call.env[HOMES[call.cli]]), `${call.cli}'s vendor home is gone`)
  }
  for (const call of apps.filter((call) => call.cli === 'copilot')) assert.equal(call.gh, 'ENOENT', 'Copilot CLI finds no gh')
  for (const pick of [(call) => call.env.HOME, (call) => call.env[HOMES[call.cli]], (call) => call.cwd, (call) => call.tmp]) {
    const folders = Object.values(Object.groupBy(apps, (call) => call.cli)).map((calls) => new Set(calls.map(pick)))
    assert.ok(folders.every((set) => set.size === 1), 'each app keeps one home, vendor home, working folder and temporary folder')
    assert.equal(new Set(folders.map((set) => [...set][0])).size, 3, 'each app has a home, vendor home, working folder and temporary folder of its own')
  }
})

test('the dry run refuses to run off Linux, before any app runs', (t) => {
  const {calls, run} = stubs(t, PINNED)
  const result = run([], {}, undefined, ['--import', 'data:text/javascript,Object.defineProperty(process,%22platform%22,%7Bvalue:%22darwin%22%7D)'])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /only on Linux/)
  assert.deepEqual(calls(), [])
})

test('an owner/repo source fails when main moves during the run', LINUX, (t) => {
  const repo = github(t)
  const moveMain = ['--git-dir', repo.bare, 'update-ref', 'refs/heads/main', repo.first]
  const {run} = stubs(t, PINNED, {all: {repos: {[REPO]: repo.work}}, codex: {moveMain}, repo})
  const result = run(['--source', REPO, '--sha', repo.second])
  for (const line of LINES) assert.match(result.stdout, line)
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes(`moved to ${repo.first}`), result.stderr)
})

const PROBES = [
  ['a missing CLI', {copilot: PINNED.copilot, claude: PINNED.claude}, {}, /--require-all needs Codex 0\.174\.0, and codex isn't on PATH/],
  ['another version', {...PINNED, claude: '2.1.338'}, {}, /--require-all needs Claude Code 2\.1\.337, and claude is 2\.1\.338/],
  ['the pinned version with a suffix', {...PINNED, codex: '0.174.0+local-build'}, {}, /--require-all needs Codex 0\.174\.0, and codex is 0\.174\.0\+local-build/],
  ['a version probe that fails while it prints the pin', PINNED, {copilot: {versionExit: 3}}, /--require-all needs Copilot CLI 1\.0\.121, and `copilot --version` exited 3/],
]

for (const [name, versions, faults, reason] of PROBES) {
  test(`--require-all refuses ${name}, before any install`, LINUX, (t) => {
    const {calls, run} = stubs(t, versions, faults)
    const result = run(['--require-all'])
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stderr, reason)
    assert.deepEqual(calls().filter((call) => call.args[0] !== '--version'), [], 'no install ran')
  })
}

test('a plain run reports a missing CLI as not run', LINUX, (t) => {
  const {run} = stubs(t, {copilot: PINNED.copilot, claude: '2.1.338'})
  const plain = run([])
  assert.equal(plain.status, 0, plain.stdout + plain.stderr)
  assert.match(plain.stdout, /^Copilot CLI 1\.0\.121: pass\. MCP server: mawsom\.$/m)
  assert.match(plain.stdout, /^Claude Code 2\.1\.338: pass\. MCP server: mawsom\.$/m)
  assert.match(plain.stdout, /^Codex: not run: codex not found$/m)
})

for (const cli of ['copilot', 'codex']) {
  test(`${cli} fails when the first paste's marketplace add fails, though the end state is healthy`, LINUX, (t) => {
    const {run} = stubs(t, {[cli]: PINNED[cli]}, {[cli]: {failFirstAdd: true}})
    const result = run([])
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /: fail: `\w+ plugin marketplace add \S+` exited 1: Failed to add marketplace: the network dropped/)
  })
}

const LISTS = {
  copilot: ['plugin marketplace list --json', 'plugin list --json', 'mcp list --json', 'skill list --json'],
  claude: ['plugin marketplace list --json', 'plugin list --json'],
  codex: ['plugin marketplace list --json', 'plugin list --json', 'mcp list --json'],
}

for (const [cli, commands] of Object.entries(LISTS)) {
  test(`${cli} fails when a list command prints null`, LINUX, (t) => {
    for (const command of commands) {
      const {run} = stubs(t, {[cli]: PINNED[cli]}, {[cli]: {answers: {[command]: null}}})
      const result = run([])
      assert.equal(result.status, 1, `${command}\n${result.stdout}`)
      assert.ok(result.stdout.includes(`\`${cli} ${command}\` printed JSON of another shape`), `${command}\n${result.stdout}`)
    }
  })
}

test("Copilot CLI fails when the mawsom skill it lists is another plugin's", LINUX, (t) => {
  const other = temporary(t)
  cpSync(join(root, 'plugins/agent-plugins'), other, {recursive: true})
  const {run} = stubs(t, {copilot: PINNED.copilot}, {copilot: {skillFrom: other}})
  const result = run([])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /^Copilot CLI \S+: fail: the skill list has no mawsom from mawsom@mawsom-agent-plugins/m)
})

test('Copilot CLI checks its own skill directory, past a mawsom from another marketplace', LINUX, (t) => {
  const {run} = stubs(t, {copilot: PINNED.copilot}, {copilot: {otherMawsom: temporary(t)}})
  const result = run([])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, LINES[0])
})

test('Copilot CLI accepts the GitHub marketplace skill when plugin list omits rootPath', LINUX, (t) => {
  const repo = github(t)
  const {run} = stubs(t, {copilot: PINNED.copilot}, {copilot: {repos: {[REPO]: repo.work}}, repo})
  const result = run(['--source', REPO, '--sha', repo.second])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, LINES[0])
})

test('Copilot CLI rejects a GitHub install whose skill comes from another marketplace', LINUX, (t) => {
  const repo = github(t)
  const other = temporary(t)
  cpSync(join(root, 'plugins/agent-plugins'), other, {recursive: true})
  const {run} = stubs(t, {copilot: PINNED.copilot}, {copilot: {repos: {[REPO]: repo.work}, skillFrom: other}, repo})
  const result = run(['--source', REPO, '--sha', repo.second])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout + result.stderr, /^Copilot CLI \S+: fail: the skill list has no mawsom from mawsom@mawsom-agent-plugins/m)
})

const CODEX_FAULTS = [
  ['the installed mawsom comes from another source', {installedSource: '/elsewhere'}, /mawsom@mawsom-agent-plugins is installed from \/elsewhere, not /],
  ['codex plugin add names another plugin', {addPluginId: 'other@mawsom-agent-plugins'}, /codex plugin add printed other@mawsom-agent-plugins \S+, not the installed mawsom@mawsom-agent-plugins/],
  ["the installed SKILL.md links outside the installed copy, even to the same text", {skillOutside: join(root, 'plugins/agent-plugins/skills/mawsom/SKILL.md')}, /the installed skills\/mawsom\/SKILL\.md resolves outside the installed copy/],
  ['codex plugin add installs outside CODEX_HOME', {installOutside: true}, /codex plugin add names no installed copy under CODEX_HOME/],
  ['the installed SKILL.md has other text', {skillText: '---\nname: mawsom\n---\nOther text.\n'}, /the installed skills\/mawsom\/SKILL\.md differs from the generated one/],
]

for (const [name, fault, reason] of CODEX_FAULTS) {
  test(`Codex fails when ${name}`, LINUX, (t) => {
    const {run} = stubs(t, {codex: PINNED.codex}, {codex: fault})
    const result = run([])
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, reason)
  })
}

// Each app's install step, as the Connect page shows it, for a source.
const PASTES = {
  copilot: (source) => [['plugin', 'marketplace', 'add', source], ['plugin', 'install', 'mawsom@mawsom-agent-plugins']],
  claude: (source) => [['plugin', 'install', 'mawsom', '--marketplace', source]],
  codex: (source) => [['plugin', 'marketplace', 'add', source], ['plugin', 'add', 'mawsom@mawsom-agent-plugins', '--json']],
}

const appLine = (stdout, name) => stdout.split('\n').find((line) => line.startsWith(`${name} `)) ?? ''

function copy(t, change = () => {}) {
  const dir = join(temporary(t), 'copy')
  cpSync(root, dir, {recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path))})
  change(dir)
  return dir
}

test('each app runs its whole install step twice, as a person who pastes it again', LINUX, (t) => {
  const {calls, run} = stubs(t, PINNED)
  const result = run([])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  for (const line of LINES) assert.match(result.stdout, line)
  const source = realpathSync(root)
  for (const [cli, paste] of Object.entries(PASTES)) {
    const lines = calls().filter((call) => call.cli === cli && (call.args.includes('add') || call.args.includes('install')))
    assert.deepEqual(lines.map((call) => call.args), [...paste(source), ...paste(source)], cli)
  }
  assert.ok(result.stderr.includes(`Copilot CLI: \`copilot plugin marketplace add ${source}\` exited 1: Failed to add marketplace: Marketplace "mawsom-agent-plugins" already registered, and the marketplace list shows the same source`), result.stderr)
})

const ADDRESS = /MCP server mawsom has the address https:\/\/example\.invalid\/mcp, not https:\/\/mawsom\.com\/mcp/
const BROKEN = [
  ['without its skill', (dir) => ['agent-plugins', 'claude'].forEach((plugin) => rmSync(join(dir, 'plugins', plugin, 'skills/mawsom/SKILL.md'))), {
    'Copilot CLI': /fail: .*the skill list has no mawsom from mawsom@mawsom-agent-plugins/,
    'Claude Code': /fail: .*details lists no skill mawsom/,
    Codex: /fail: .*the installed copy has no skills\/mawsom\/SKILL\.md/,
  }],
  ['with another address', (dir) => {
    for (const file of ['plugins/agent-plugins/mcp.json', 'plugins/claude/.mcp.json']) {
      const mcp = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      mcp.mcpServers.mawsom.url = 'https://example.invalid/mcp'
      writeFileSync(join(dir, file), `${JSON.stringify(mcp, null, 2)}\n`)
    }
  }, {'Copilot CLI': ADDRESS, 'Claude Code': ADDRESS, Codex: ADDRESS}],
  ["without Claude Code's MCP file", (dir) => rmSync(join(dir, 'plugins/claude/.mcp.json')), {
    'Copilot CLI': /: pass\./,
    'Claude Code': /fail: .*no MCP server is named mawsom/,
    Codex: /: pass\./,
  }],
]

for (const [name, change, lines] of BROKEN) {
  test(`a copy ${name} fails each app it breaks`, LINUX, (t) => {
    const {run} = stubs(t, PINNED)
    const result = run(['--source', copy(t, change)])
    assert.equal(result.status, 1, result.stdout + result.stderr)
    for (const [app, line] of Object.entries(lines)) assert.match(appLine(result.stdout, app), line, app)
  })
}

test('each app fails on the marketplace source when an identical copy registered it first', LINUX, (t) => {
  const other = copy(t)
  const {run} = stubs(t, PINNED)
  const result = run(['--preregister-from', other])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const source = realpathSync(root)
  const wrong = {
    'Copilot CLI': `marketplace mawsom-agent-plugins is from Local: ${other}, not Local: ${source}`,
    'Claude Code': `marketplace mawsom-agent-plugins is from ${other}, not ${source}`,
    Codex: `marketplace mawsom-agent-plugins is from ${other}, not ${source}`,
  }
  for (const [app, reason] of Object.entries(wrong)) assert.ok(appLine(result.stdout, app).includes(reason), `${app}: ${result.stdout}`)
  assert.doesNotMatch(result.stdout, /has the address|no skills|no skill mawsom/, 'the copy is healthy, so only the source fails')
})
