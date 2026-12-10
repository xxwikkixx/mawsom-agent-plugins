import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {accessSync, chmodSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, delimiter, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {PINNED} from './dry-run.mjs'
import {withoutGitVariables} from './git-env.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const REPO = 'stub-owner/stub-repo'
const LINES = [/^Copilot CLI \S+: pass\. MCP server: mawsom\.$/m, /^Claude Code \S+: pass\. MCP server: mawsom\.$/m, /^Codex \S+: pass\. MCP server: mawsom\.$/m]

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mawsom-dry-run-test-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  return dir
}

function git(args, cwd) {
  const run = spawnSync('git', args, {cwd, env: withoutGitVariables(process.env), encoding: 'utf8'})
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

// A stand-in for each app's CLI. It logs each call, keeps its marketplace in the vendor home, and answers with the
// fields that the real CLI's JSON has, read from the marketplace's plugin folder. The test maps owner/repo to a folder.
const STUB = String.raw`
const fs = process.getBuiltinModule('node:fs')
const path = process.getBuiltinModule('node:path')
const {execFileSync} = process.getBuiltinModule('node:child_process')
const args = process.argv.slice(2)
const vendor = process.env[config.home]
const entry = {cli: config.cli, args, home: process.env.HOME, vendor, bus: process.env.DBUS_SESSION_BUS_ADDRESS, keys: Object.keys(process.env)}
if (args[1] === 'validate' && config.heads) entry.head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: args[2], encoding: 'utf8'}).trim()
fs.appendFileSync(config.log, JSON.stringify(entry) + '\n')
const out = (value) => console.log(typeof value === 'string' ? value : JSON.stringify(value))
const file = path.join(vendor, 'stub.json')
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
const save = () => fs.writeFileSync(file, JSON.stringify(state))
const github = (source) => /^[\w-]+\/[\w.-]+$/.test(source)
function plugin(folder) {
  const dir = path.join(config.repos[state.marketplace] ?? state.marketplace, 'plugins', folder)
  const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
  const claude = folder === 'claude'
  return {
    dir,
    version: read(claude ? '.claude-plugin/plugin.json' : 'plugin.json').version,
    url: read(claude ? '.mcp.json' : 'mcp.json').mcpServers.mawsom.url,
    skill: fs.existsSync(path.join(dir, 'skills/mawsom/SKILL.md')),
  }
}
function add(source) {
  if (state.marketplace !== undefined && state.marketplace !== source) {
    console.error('already added from a different source')
    process.exit(1)
  }
  state.marketplace = source
  save()
  if (config.moveMain) execFileSync('git', config.moveMain)
}
const command = args.join(' ')
if (command === '--version') out(config.version)
else if (config.cli === 'copilot' && command.startsWith('plugin marketplace add ')) {
  if (state.marketplace !== undefined) {
    console.error('Failed to add marketplace: Marketplace "mawsom-agent-plugins" already registered')
    process.exit(1)
  }
  add(args[3])
} else if (config.cli === 'copilot' && command === 'plugin install mawsom@mawsom-agent-plugins') {
  state.installed = true
  save()
} else if (config.cli === 'copilot' && command === 'plugin marketplace list --json') {
  out([{name: 'mawsom-agent-plugins', source: (github(state.marketplace) ? 'GitHub: ' : 'Local: ') + state.marketplace, isDefault: false}])
} else if (config.cli === 'copilot' && command === 'plugin list --json') {
  out(state.installed ? [{name: 'mawsom', enabled: true, marketplace: 'mawsom-agent-plugins', version: plugin('agent-plugins').version}] : [])
} else if (config.cli === 'copilot' && command === 'mcp list --json') {
  out({mcpServers: state.installed ? {mawsom: {type: 'http', url: plugin('agent-plugins').url, sourcePlugin: 'mawsom', source: 'plugin'}} : {}})
} else if (config.cli === 'copilot' && command === 'skill list --json') out(state.installed && plugin('agent-plugins').skill ? [{name: 'mawsom', source: 'plugin'}] : [])
else if (config.cli === 'claude' && args[1] === 'validate') out('Validation passed')
else if (config.cli === 'claude' && command.startsWith('plugin install mawsom --marketplace ')) {
  add(args[4])
  state.installed = true
  save()
} else if (config.cli === 'claude' && command === 'plugin marketplace list --json') {
  out([{name: 'mawsom-agent-plugins', ...(github(state.marketplace) ? {source: 'github', repo: state.marketplace} : {source: 'directory', path: state.marketplace})}])
} else if (config.cli === 'claude' && command === 'plugin list --json') {
  const {version, url} = plugin('claude')
  out(state.installed ? [{id: 'mawsom@mawsom-agent-plugins', version, enabled: true, mcpServers: {mawsom: {type: 'http', url}}}] : [])
} else if (config.cli === 'claude' && command === 'plugin details mawsom') {
  const {version, skill} = plugin('claude')
  out('mawsom ' + version + '\n\nComponent inventory\n  Skills (' + (skill ? '1)  mawsom' : '0)') + '\n  MCP servers (1)  mawsom  (tool schemas resolved at runtime; not counted)')
} else if (config.cli === 'codex' && command.startsWith('plugin marketplace add ')) add(args[3])
else if (config.cli === 'codex' && command === 'plugin add mawsom@mawsom-agent-plugins --json') {
  const {dir, version} = plugin('agent-plugins')
  const installedPath = path.join(vendor, 'plugins/cache/mawsom-agent-plugins/mawsom', version)
  fs.cpSync(dir, installedPath, {recursive: true})
  state.installed = true
  save()
  out({pluginId: 'mawsom@mawsom-agent-plugins', version, installedPath})
} else if (config.cli === 'codex' && command === 'plugin marketplace list --json') {
  const source = github(state.marketplace) ? {sourceType: 'git', source: 'https://github.com/' + state.marketplace + '.git'} : {sourceType: 'local', source: state.marketplace}
  out({marketplaces: [{name: 'mawsom-agent-plugins', marketplaceSource: source}]})
} else if (config.cli === 'codex' && command === 'plugin list --json') out({installed: state.installed ? [{pluginId: 'mawsom@mawsom-agent-plugins', enabled: true}] : [], available: []})
else if (config.cli === 'codex' && command === 'mcp list --json') out(state.installed ? [{name: 'mawsom', enabled: true, transport: {type: 'streamable_http', url: plugin('agent-plugins').url}}] : [])
else {
  console.error('the stub has no answer for: ' + command)
  process.exit(2)
}
`

const VERSIONS = {copilot: (v) => `GitHub Copilot CLI ${v}.`, claude: (v) => `${v} (Claude Code)`, codex: (v) => `codex-cli ${v}`}
const HOMES = {copilot: 'COPILOT_HOME', claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME'}

// Writes a stub for each app in versions, into a bin folder that holds nothing else, beside a folder that holds git.
function stubs(t, versions, extra = {}) {
  const dir = temporary(t)
  const [bin, tools, home, log] = ['bin', 'tools', 'home', 'calls.jsonl'].map((name) => join(dir, name))
  for (const folder of [bin, tools, home]) mkdirSync(folder)
  writeFileSync(log, '')
  // git refuses https, so no test reaches GitHub, and owner/repo resolves only where a test maps it to a bare clone
  writeFileSync(join(home, '.gitconfig'), `[protocol "https"]\n\tallow = never\n${extra.gitconfig ?? ''}`)
  symlinkSync(which('git'), join(tools, 'git'))
  for (const [cli, version] of Object.entries(versions)) {
    const config = {cli, home: HOMES[cli], version: VERSIONS[cli](version), log, repos: {}, heads: false, ...extra.all, ...extra[cli]}
    writeFileSync(join(bin, cli), `#!${process.execPath}\nconst config = ${JSON.stringify(config)}\n${STUB}`)
    chmodSync(join(bin, cli), 0o755)
  }
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const run = (args, env = {}, cwd = root) => spawnSync(process.execPath, [join(root, 'scripts/dry-run.mjs'), ...args], {
    cwd,
    env: {...withoutGitVariables(process.env), HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: `${bin}${delimiter}${tools}`, ...env},
    encoding: 'utf8',
  })
  return {home, calls, run}
}

// A stand-in for the GitHub repository. For git, owner/repo resolves to a bare clone of a repository with two commits.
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
  const gitconfig = `[url "${bare}"]\n\tinsteadOf = https://github.com/${REPO}\n`
  return {work, bare, first, second, gitconfig}
}

test('an owner/repo source needs a full --sha, and --sha needs an owner/repo source', (t) => {
  const {calls, run} = stubs(t, PINNED)
  const sha = 'a'.repeat(40)
  for (const args of [['--source', REPO], ['--source', REPO, '--sha', sha.slice(0, 12)], ['--sha', sha]]) {
    const result = run(args)
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, /--sha/, args.join(' '))
  }
  assert.deepEqual(calls(), [], 'no CLI ran')
})

test('an owner/repo source runs no CLI unless main on GitHub names --sha', (t) => {
  const repo = github(t)
  const {calls, run} = stubs(t, PINNED, {all: {repos: {[REPO]: repo.work}}, gitconfig: repo.gitconfig})
  const result = run(['--source', REPO, '--sha', repo.first])
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes(repo.second) && result.stderr.includes(repo.first), result.stderr)
  assert.deepEqual(calls(), [])
})

test('an owner/repo source validates a clone at --sha, installs from owner/repo, and leaves the caller alone', (t) => {
  const repo = github(t)
  const {home, calls, run} = stubs(t, PINNED, {all: {repos: {[REPO]: repo.work}, heads: true}, gitconfig: repo.gitconfig})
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
  for (const key of ['home', 'vendor']) {
    const folders = Object.groupBy(log, (call) => call[key])
    assert.deepEqual(Object.values(folders).map((calls) => new Set(calls.map((call) => call.cli)).size), [1, 1, 1], `each app has a ${key} of its own`)
  }
  for (const call of log) {
    assert.ok(!existsSync(call.home) && !existsSync(call.vendor), `${call.cli} ran in homes that are gone`)
    assert.notEqual(call.home, home, `${call.cli} ran in a home of its own`)
    assert.deepEqual(call.keys.filter((key) => key.startsWith('GIT_') || key.startsWith('XDG_')), [], `${call.cli} saw no GIT_ or XDG_ variable`)
    assert.ok(call.bus.startsWith(`unix:path=${call.home}`), `${call.cli} saw no session bus`)
  }
  assert.ok(readFileSync(join(caller, '.git/index')).equals(index), "the caller's index")
  assert.equal(git(['status', '--porcelain=v1'], caller), 'A  caller.txt')
})

test('an owner/repo source fails when main moves during the run', (t) => {
  const repo = github(t)
  const moveMain = ['--git-dir', repo.bare, 'update-ref', 'refs/heads/main', repo.first]
  const {run} = stubs(t, PINNED, {all: {repos: {[REPO]: repo.work}}, codex: {moveMain}, gitconfig: repo.gitconfig})
  const result = run(['--source', REPO, '--sha', repo.second])
  for (const line of LINES) assert.match(result.stdout, line)
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes(`moved to ${repo.first}`), result.stderr)
})

test('--require-all refuses a missing or unpinned CLI before any install, and a plain run skips a missing one', (t) => {
  const {calls, run} = stubs(t, {copilot: PINNED.copilot, claude: '2.1.338'})
  const refused = run(['--require-all'])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /Claude Code 2\.1\.337, and claude is 2\.1\.338/)
  assert.match(refused.stderr, /Codex 0\.174\.0, and codex isn't on PATH/)
  assert.deepEqual(calls().map((call) => call.args), [['--version'], ['--version']])
  const plain = run([])
  assert.equal(plain.status, 0, plain.stdout + plain.stderr)
  assert.match(plain.stdout, /^Copilot CLI 1\.0\.121: pass\. MCP server: mawsom\.$/m)
  assert.match(plain.stdout, /^Claude Code 2\.1\.338: pass\. MCP server: mawsom\.$/m)
  assert.match(plain.stdout, /^Codex: not run: codex not found$/m)
})
