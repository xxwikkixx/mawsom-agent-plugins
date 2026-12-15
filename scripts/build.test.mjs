import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import Ajv2020 from 'ajv/dist/2020.js'
import {APPS, readSource, render} from './build.mjs'
import {withoutGitVariables} from './git-env.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const CATALOGS = ['.github/plugin/marketplace.json', '.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json']
const MANIFESTS = ['plugins/agent-plugins/plugin.json', 'plugins/claude/.claude-plugin/plugin.json']
const ADDRESS = 'https://mawsom.com/mcp'
const VERSION = '1.1.0'
const VSCODE_LINK = 'https://vscode.dev/redirect?url=vscode%3A%2F%2Fchat-plugin%2Finstall%3Fsource%3Dxxwikkixx%252Fmawsom-agent-plugins%26plugin%3Dmawsom'
const STEPS = [
  {
    id: 'copilot-cli',
    commands: ['copilot plugin marketplace add xxwikkixx/mawsom-agent-plugins', 'copilot plugin install mawsom@mawsom-agent-plugins'],
    signIn: 'In Copilot CLI, run `/mcp auth mawsom`.',
    update: 'To update, run `copilot plugin update mawsom`.',
    uninstall: 'To uninstall, run `copilot plugin uninstall mawsom`.',
  },
  {
    id: 'vscode',
    link: VSCODE_LINK,
    signIn: 'Run **Chat: Open Customizations**, select **MCP Servers**, select **mawsom**, then select **Authenticate**.',
    update: 'To update, run **Chat: Open Customizations**, select **Plugins**, then select **Update** on **mawsom**.',
    uninstall: 'To uninstall, run **Chat: Open Customizations**, select **Plugins**, then select **Uninstall** on **mawsom**.',
  },
  {
    id: 'claude-code',
    commands: ['claude plugin install mawsom --marketplace xxwikkixx/mawsom-agent-plugins'],
    signIn: 'In Claude Code, run `/mcp`, select `plugin:mawsom:mawsom`, then select **Authenticate**.',
    update: 'To update, run `claude plugin marketplace update mawsom-agent-plugins`, then `claude plugin update mawsom@mawsom-agent-plugins`.',
    uninstall: 'To uninstall, run `claude plugin uninstall mawsom@mawsom-agent-plugins`.',
  },
  {
    id: 'codex',
    commands: ['codex plugin marketplace add xxwikkixx/mawsom-agent-plugins', 'codex plugin add mawsom@mawsom-agent-plugins'],
    signIn: 'Run `codex mcp login mawsom`.',
    update: 'To update, run `codex plugin marketplace upgrade mawsom-agent-plugins`.',
    uninstall: 'To uninstall, run `codex plugin remove mawsom@mawsom-agent-plugins`.',
  },
]
const ALL = STEPS.map(({id}) => id)

const build = (args, cwd = root) => spawnSync(process.execPath, args, {cwd, encoding: 'utf8'})
const git = (args, cwd = root) => {
  const run = spawnSync('git', args, {cwd, env: withoutGitVariables(process.env), encoding: 'utf8'})
  assert.equal(run.status, 0, run.stderr)
  return run.stdout
}
const read = (dir, path) => readFileSync(join(dir, path), 'utf8')
const json = (dir, path) => JSON.parse(read(dir, path))
const states = (approved) => Object.fromEntries(ALL.map((id) => [id, approved.includes(id) ? 'approved' : 'pending']))
const install = (step) => step.link ?? step.commands.join('\n')

function entries(dir, folder = '') {
  return readdirSync(join(dir, folder), {withFileTypes: true}).flatMap((entry) => {
    const path = folder === '' ? entry.name : `${folder}/${entry.name}`
    return entry.isDirectory() ? entries(dir, path) : [{path, entry}]
  })
}

const assertUnlinked = (dir, folder) => assert.equal(realpathSync(join(dir, folder)), join(realpathSync(dir), folder), `${folder} is reached through a symbolic link`)

function files(dir, folder = '') {
  assertUnlinked(dir, folder)
  return entries(join(dir, folder))
    .map(({path, entry}) => {
      assert.ok(entry.isFile(), `${path} is not a regular file`)
      return path
    })
    .sort()
}

function content(dir, path) {
  const full = join(dir, path)
  return lstatSync(full).isSymbolicLink() ? Buffer.from(`symbolic link to ${readlinkSync(full)}`) : readFileSync(full)
}

const tree = (dir) => Object.fromEntries(entries(dir).map(({path}) => [path, content(dir, path)]))

function workingTree(dir = root) {
  const list = (args) => git([...args, '-z'], dir).split('\0').filter((path) => path !== '')
  const gone = list(['diff', '--no-renames', '--name-only', '--diff-filter=D'])
  const paths = list(['ls-files', '--cached', '--others', '--exclude-standard']).filter((path) => !gone.includes(path))
  for (const path of paths) assertUnlinked(dir, dirname(path))
  return paths
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mawsom-plugins-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  return dir
}

function copy(t) {
  const dir = temporary(t)
  cpSync(root, dir, {recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path))})
  return dir
}

function withSource(t, changes) {
  const dir = copy(t)
  writeFileSync(join(dir, 'source/mawsom.json'), `${JSON.stringify({...json(dir, 'source/mawsom.json'), ...changes}, null, 2)}\n`)
  const run = build(['scripts/build.mjs'], dir)
  assert.equal(run.status, 0, run.stderr)
  return dir
}

function installSection(readme) {
  const start = readme.indexOf('<!-- install:start -->')
  const end = readme.indexOf('<!-- install:end -->')
  assert.ok(start >= 0 && end > start, 'README.md has both install markers, in order')
  return readme.slice(start, end)
}

function assertInOrder(text, parts) {
  let from = 0
  for (const part of parts) {
    const at = text.indexOf(part, from)
    assert.ok(at >= 0, `missing, or out of order: ${part}`)
    from = at + part.length
  }
}

function signIn(dir, copy) {
  const source = read(dir, 'source/skill.md')
  assert.ok(copy.startsWith(source), 'the copy starts with source/skill.md')
  const section = /^(\r?\n)## Sign in\1([\s\S]*)$/.exec(copy.slice(source.length))
  assert.ok(section, 'a ## Sign in section follows source/skill.md, in its line endings')
  return section[2]
}

test('the committed plugin files are exactly what the generator writes', (t) => {
  // spawnSync('node', ['scripts/build.mjs', '--check']).status === 0
  const check = build(['scripts/build.mjs', '--check'])
  assert.equal(check.status, 0, check.stderr)
  assert.equal(check.stdout + check.stderr, '')
  // in a temporary copy of the repository, append a space to plugins/claude/.mcp.json; --check there
  // exits 1 and its stderr contains 'plugins/claude/.mcp.json'
  // --check writes nothing, so the space stays
  // a missing file is reported by its path too
  const dir = copy(t)
  appendFileSync(join(dir, 'plugins/claude/.mcp.json'), ' ')
  rmSync(join(dir, 'plugins/agent-plugins/skills/mawsom/SKILL.md'))
  const stale = build(['scripts/build.mjs', '--check'], dir)
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /plugins\/claude\/\.mcp\.json/)
  assert.match(stale.stderr, /plugins\/agent-plugins\/skills\/mawsom\/SKILL\.md/)
  assert.ok(read(dir, 'plugins/claude/.mcp.json').endsWith(' '))
  assert.equal(existsSync(join(dir, 'plugins/agent-plugins/skills/mawsom/SKILL.md')), false)
  // --check compares bytes: in a temporary copy whose source/skill.md ends with a line that holds U+FFFD, a skill copy in
  // which that character became the byte 92, which a lossy decode also reads as U+FFFD, is reported
  const hidden = copy(t)
  writeFileSync(join(hidden, 'source/skill.md'), `${read(hidden, 'source/skill.md')}\uFFFD\n`)
  assert.equal(build(['scripts/build.mjs'], hidden).status, 0)
  const path = 'plugins/agent-plugins/skills/mawsom/SKILL.md'
  const bytes = readFileSync(join(hidden, path))
  const at = bytes.indexOf('\uFFFD')
  writeFileSync(join(hidden, path), Buffer.concat([bytes.subarray(0, at), Buffer.from([0x92]), bytes.subarray(at + 3)]))
  const lossy = build(['scripts/build.mjs', '--check'], hidden)
  assert.equal(lossy.status, 1)
  assert.match(lossy.stderr, /plugins\/agent-plugins\/skills\/mawsom\/SKILL\.md/)
})

test('the Agent Plugins files pass the official 1.0.0 schemas', () => {
  // new Ajv2020({strict: true}) compiles each downloaded schema; plugin.json and mcp.json validate
  const ajv = new Ajv2020({strict: true})
  for (const name of ['plugin', 'mcp']) {
    const validate = ajv.compile(json(root, `scripts/schemas/${name}.schema.json`))
    assert.ok(validate(json(root, `plugins/agent-plugins/${name}.json`)), ajv.errorsText(validate.errors))
  }
})

test('each app finds its own catalog, and each catalog offers mawsom from its folder', () => {
  // the three catalogs deepEqual the table above, filled in with the source/mawsom.json values
  const source = json(root, 'source/mawsom.json')
  const listing = (folder) => ({
    name: source.marketplace,
    owner: {name: source.owner},
    metadata: {description: source.description, version: source.version},
    plugins: [{name: source.name, description: source.description, version: source.version, source: folder}],
  })
  assert.deepEqual(json(root, '.github/plugin/marketplace.json'), listing('./plugins/agent-plugins'))
  assert.deepEqual(json(root, '.claude-plugin/marketplace.json'), listing('./plugins/claude'))
  assert.deepEqual(json(root, '.agents/plugins/marketplace.json'), {
    name: source.marketplace,
    interface: {displayName: 'Mawsom'},
    plugins: [{
      name: source.name,
      source: {source: 'local', path: './plugins/agent-plugins'},
      policy: {installation: 'AVAILABLE', authentication: 'ON_USE'},
      category: 'Productivity',
    }],
  })
  // existsSync('marketplace.json') === false and existsSync('.plugin/marketplace.json') === false
  assert.equal(existsSync(join(root, 'marketplace.json')), false)
  assert.equal(existsSync(join(root, '.plugin/marketplace.json')), false)
})

test('every manifest names one plugin, one version and one address', () => {
  // const {name, version, serverUrl} = readSource(root), so raising version needs no test edit
  const {name, version, serverUrl} = readSource(root)
  // both manifests: that name and that version
  for (const path of MANIFESTS) {
    const manifest = json(root, path)
    assert.equal(manifest.name, name, path)
    assert.equal(manifest.version, version, path)
  }
  // mcp.json mcpServers deepEqual {[name]: {type: 'streamable-http', url: serverUrl}}
  assert.deepEqual(json(root, 'plugins/agent-plugins/mcp.json').mcpServers, {[name]: {type: 'streamable-http', url: serverUrl}})
  // .mcp.json mcpServers deepEqual {[name]: {type: 'http', url: serverUrl}}
  assert.deepEqual(json(root, 'plugins/claude/.mcp.json').mcpServers, {[name]: {type: 'http', url: serverUrl}})
  // the skill's Sign in section names that address and the browser, and no app
  const section = signIn(root, read(root, `plugins/agent-plugins/skills/${name}/SKILL.md`))
  assert.ok(section.includes(`\`${serverUrl}\``))
  assert.match(section, /browser/)
  assert.doesNotMatch(section, /copilot|vs ?code|claude|codex/i)
})

test("the release files name Mawsom's production address, repository and VS Code link", (t) => {
  // mcpServers.mawsom.url === ADDRESS in plugins/agent-plugins/mcp.json and plugins/claude/.mcp.json
  for (const path of ['plugins/agent-plugins/mcp.json', 'plugins/claude/.mcp.json']) {
    assert.equal(json(root, path).mcpServers.mawsom.url, ADDRESS, path)
  }
  // both plugin.json files: the release's version VERSION, homepage <the origin of ADDRESS>/account/agents and
  // repository 'https://github.com/xxwikkixx/mawsom-agent-plugins'
  for (const path of MANIFESTS) {
    const manifest = json(root, path)
    assert.equal(manifest.version, VERSION, path)
    assert.equal(manifest.homepage, `${new URL(ADDRESS).origin}/account/agents`, path)
    assert.equal(manifest.repository, 'https://github.com/xxwikkixx/mawsom-agent-plugins', path)
  }
  // each catalog's name is 'mawsom-agent-plugins', and its one plugin entry is named 'mawsom'
  for (const path of CATALOGS) {
    const catalog = json(root, path)
    assert.equal(catalog.name, 'mawsom-agent-plugins', path)
    assert.deepEqual(catalog.plugins.map((plugin) => plugin.name), ['mawsom'], path)
  }
  // in a temporary copy whose apps are all approved, the README holds each app's Global Constraints install
  // line or lines, written out in this test, character for character, and its link is exactly the Global
  // Constraints VS Code link, and
  // new URL(new URL(link).searchParams.get('url')) has protocol 'vscode:', host 'chat-plugin', pathname
  // '/install', searchParams source 'xxwikkixx/mawsom-agent-plugins' and plugin 'mawsom'
  const readme = read(withSource(t, {apps: states(ALL)}), 'README.md')
  for (const step of STEPS.filter((step) => step.commands)) assert.ok(readme.includes(step.commands.join('\n')), step.id)
  const links = readme.match(/https:\/\/vscode\.dev\/[^)\s]*/g)
  assert.deepEqual([...new Set(links)], [VSCODE_LINK])
  const target = new URL(new URL(links[0]).searchParams.get('url'))
  assert.equal(target.protocol, 'vscode:')
  assert.equal(target.host, 'chat-plugin')
  assert.equal(target.pathname, '/install')
  assert.equal(target.searchParams.get('source'), 'xxwikkixx/mawsom-agent-plugins')
  assert.equal(target.searchParams.get('plugin'), 'mawsom')
  // no file that `git ls-files -z --cached --others --exclude-standard` lists, apart from scripts/build.mjs
  // and scripts/build.test.mjs, contains 'localhost' or '127.0.0.1'
  const exempt = ['scripts/build.mjs', 'scripts/build.test.mjs']
  const loopback = workingTree().filter((path) => !exempt.includes(path) && /localhost|127\.0\.0\.1/i.test(content(root, path).toString('utf8')))
  assert.deepEqual(loopback, [])
})

test('the APPS templates, filled with the release names, give the Global Constraints steps', () => {
  // APPS lists copilot-cli, vscode, claude-code and codex, in that order
  // each template, with {name} 'mawsom', {marketplace} 'mawsom-agent-plugins' and {repository}
  // 'xxwikkixx/mawsom-agent-plugins' filled in, gives that app's steps as written out above; the link's values sit
  // in a query inside the redirect's url parameter, so they're encoded twice
  const values = {name: 'mawsom', marketplace: 'mawsom-agent-plugins', repository: 'xxwikkixx/mawsom-agent-plugins'}
  const fill = (template, encode = (value) => value) => template.replace(/\{(name|marketplace|repository)\}/g, (_, key) => encode(values[key]))
  const twice = (value) => encodeURIComponent(encodeURIComponent(value))
  assert.deepEqual(APPS.map((app) => app.id), ALL)
  for (const [index, app] of APPS.entries()) {
    const step = STEPS[index]
    assert.deepEqual(app.commands.map((command) => fill(command)), step.commands ?? [], app.id)
    assert.equal(app.link === null ? null : fill(app.link, twice), step.link ?? null, app.id)
    for (const key of ['signIn', 'update', 'uninstall']) assert.equal(fill(app[key]), step[key], `${app.id} ${key}`)
  }
})

test('the plugins carry only a manifest, an address and the skill', () => {
  // files under plugins/agent-plugins: ['mcp.json', 'plugin.json', 'skills/mawsom/SKILL.md']
  assert.deepEqual(files(root, 'plugins/agent-plugins'), ['mcp.json', 'plugin.json', 'skills/mawsom/SKILL.md'])
  // files under plugins/claude: ['.claude-plugin/plugin.json', '.mcp.json', 'skills/mawsom/SKILL.md']
  assert.deepEqual(files(root, 'plugins/claude'), ['.claude-plugin/plugin.json', '.mcp.json', 'skills/mawsom/SKILL.md'])
  // the two SKILL.md files are byte-identical
  const skill = (folder) => readFileSync(join(root, folder, 'skills/mawsom/SKILL.md'))
  assert.ok(skill('plugins/agent-plugins').equals(skill('plugins/claude')))
  // each copy is source/skill.md, which names the skill mawsom, followed by a ## Sign in section
  signIn(root, skill('plugins/claude').toString('utf8'))
})

test('a skill source ends with exactly one line break, in LF or CRLF line endings', (t) => {
  // in a temporary copy whose source/skill.md has CRLF line endings, the build succeeds, and each copy is that source
  // followed by a ## Sign in section
  const crlf = (skill) => skill.replace(/\r?\n/g, '\r\n')
  const dir = copy(t)
  writeFileSync(join(dir, 'source/skill.md'), crlf(read(dir, 'source/skill.md')))
  const run = build(['scripts/build.mjs'], dir)
  assert.equal(run.status, 0, run.stderr)
  for (const folder of ['plugins/agent-plugins', 'plugins/claude']) signIn(dir, read(dir, `${folder}/skills/mawsom/SKILL.md`))
  // in temporary copies whose source/skill.md has no final line break, or a final blank line, in LF or CRLF line
  // endings, or a final line of spaces, the build exits 1 with an error that names skill and asks for one line
  // break, and writes nothing
  for (const edit of [
    (skill) => skill.replace(/\r?\n$/, ''),
    (skill) => skill.replace(/(\r?\n)$/, '$1$1'),
    (skill) => crlf(skill).replace(/\r\n$/, ''),
    (skill) => `${crlf(skill)}\r\n`,
    (skill) => skill.replace(/(\r?\n)$/, '$1  $1'),
  ]) {
    const scratch = copy(t)
    writeFileSync(join(scratch, 'source/skill.md'), edit(read(scratch, 'source/skill.md')))
    const before = tree(scratch)
    const refusal = build(['scripts/build.mjs'], scratch)
    assert.equal(refusal.status, 1, JSON.stringify(read(scratch, 'source/skill.md').slice(-12)))
    assert.match(refusal.stderr, /skill.*\bone line break\b/)
    assert.deepEqual(tree(scratch), before)
  }
})

test('each source file is UTF-8, with no byte-order mark', (t) => {
  // each case below writes its bytes where the build keeps them: a new last line of source/skill.md or README.md, or
  // the description in source/mawsom.json
  const marked = {
    'source/skill.md': (dir) => `${read(dir, 'source/skill.md')}<bytes>\n`,
    'source/mawsom.json': (dir) => `${JSON.stringify({...json(dir, 'source/mawsom.json'), description: '<bytes>'}, null, 2)}\n`,
    'README.md': (dir) => `${read(dir, 'README.md')}<bytes>\n`,
  }
  const withBytes = (dir, path, bytes) => {
    const [before, after] = marked[path](dir).split('<bytes>')
    writeFileSync(join(dir, path), Buffer.concat([Buffer.from(before), Buffer.from(bytes), Buffer.from(after)]))
  }
  // in temporary copies where one of those files holds the Windows-1252 apostrophe 92 there, or starts with a UTF-8
  // byte-order mark, the build and --check each exit 1 with an error that names that file and UTF-8, and nothing changes
  for (const path of Object.keys(marked)) {
    for (const edit of [
      (dir) => withBytes(dir, path, [0x92]),
      (dir) => writeFileSync(join(dir, path), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(join(dir, path))])),
    ]) {
      const dir = copy(t)
      edit(dir)
      const before = tree(dir)
      for (const args of [['scripts/build.mjs'], ['scripts/build.mjs', '--check']]) {
        const refusal = build(args, dir)
        assert.equal(refusal.status, 1, `${args.join(' ')} with ${path}`)
        assert.ok(refusal.stderr.includes(path) && refusal.stderr.includes('UTF-8'), refusal.stderr)
      }
      assert.deepEqual(tree(dir), before)
    }
  }
  // in a temporary copy where each of those files holds a curly apostrophe and a U+FEFF, written in UTF-8, there instead,
  // the build succeeds, --check passes, and the skill copies, the README and both manifests keep both characters, since
  // a U+FEFF is a byte-order mark only at the start of a file
  const dir = copy(t)
  for (const path of Object.keys(marked)) withBytes(dir, path, [0xe2, 0x80, 0x99, 0xef, 0xbb, 0xbf])
  const run = build(['scripts/build.mjs'], dir)
  assert.equal(run.status, 0, run.stderr)
  assert.equal(build(['scripts/build.mjs', '--check'], dir).status, 0)
  for (const folder of ['plugins/agent-plugins', 'plugins/claude']) signIn(dir, read(dir, `${folder}/skills/mawsom/SKILL.md`))
  assert.ok(read(dir, 'source/skill.md').endsWith('\u2019\uFEFF\n'))
  assert.ok(read(dir, 'README.md').endsWith('\u2019\uFEFF\n'))
  for (const path of MANIFESTS) assert.equal(json(dir, path).description, '\u2019\uFEFF', path)
})

test('the address must be the HTTPS /mcp endpoint, and a loopback one needs --dev', (t) => {
  // readSource throws /serverUrl/ for each of 'http://mawsom.example/mcp', 'https://mawsom.example/mcp/',
  // 'https://mawsom.example/', 'https://mawsom.example/mcp?x=1' and 'https://u:p@mawsom.example/mcp'
  // also for a fragment, and for a loopback address over https without dev: localhost, a name under localhost,
  // localhost with a final dot, any 127.x.x.x, [::1] and the IPv6 form of 127.0.0.1
  // the error never repeats the address, which can hold a password
  const refused = (serverUrl) => (error) => /serverUrl/.test(error.message) && !error.message.includes(serverUrl)
  for (const serverUrl of [
    'http://mawsom.example/mcp',
    'https://mawsom.example/mcp/',
    'https://mawsom.example/',
    'https://mawsom.example/mcp?x=1',
    'https://u:p@mawsom.example/mcp',
    'https://mawsom.example/mcp#x',
    'https://localhost:8443/mcp',
    'https://app.localhost:8443/mcp',
    'https://localhost.:8443/mcp',
    'https://127.0.0.2:8443/mcp',
    'https://[::1]:8443/mcp',
    'https://[::ffff:127.0.0.1]:8443/mcp',
  ]) {
    assert.throws(() => readSource(root, {serverUrl}), refused(serverUrl), serverUrl)
  }
  for (const serverUrl of ['https://user:secret@mawsom.example/mcp', 'https://user:secret@MAWSOM.example:443/mcp']) {
    assert.throws(() => readSource(root, {serverUrl}), (error) => !error.message.includes('secret'), serverUrl)
  }
  assert.equal(readSource(root, {serverUrl: 'https://mawsom.example/mcp'}).serverUrl, 'https://mawsom.example/mcp')
  // an address that URL parsing writes another way throws /serverUrl/ and names the way to write it: capitals, a default
  // port, a space, a tab, a percent-encoded or non-ASCII host, backslashes, or an array that holds the address
  const toWrite = (canonical) => (error) => /serverUrl/.test(error.message) && error.message.includes(canonical)
  for (const [serverUrl, canonical] of [
    ['https://MAWSOM.example:443/mcp', 'https://mawsom.example/mcp'],
    ['HTTPS://mawsom.example/mcp', 'https://mawsom.example/mcp'],
    ['https://mawsom.example/mcp ', 'https://mawsom.example/mcp'],
    ['https://maw\tsom.example/mcp', 'https://mawsom.example/mcp'],
    ['https://maws%6Fm.example/mcp', 'https://mawsom.example/mcp'],
    ['https://mäwsom.example/mcp', 'https://xn--mwsom-gra.example/mcp'],
    ['https:\\\\mawsom.example\\mcp', 'https://mawsom.example/mcp'],
    [['https://mawsom.example/mcp'], 'https://mawsom.example/mcp'],
  ]) {
    assert.throws(() => readSource(root, {serverUrl}), toWrite(canonical), JSON.stringify(serverUrl))
  }
  // so in a temporary copy whose source/mawsom.json writes the address with capitals, the build exits 1, names the
  // way to write it, and writes nothing
  const capitals = copy(t)
  writeFileSync(join(capitals, 'source/mawsom.json'), `${JSON.stringify({...json(capitals, 'source/mawsom.json'), serverUrl: 'https://MAWSOM.com/mcp'}, null, 2)}\n`)
  const unbuilt = tree(capitals)
  const refusal = build(['scripts/build.mjs'], capitals)
  assert.equal(refusal.status, 1)
  assert.match(refusal.stderr, /serverUrl/)
  assert.ok(refusal.stderr.includes('https://mawsom.com/mcp'), refusal.stderr)
  assert.deepEqual(tree(capitals), unbuilt)
  // {serverUrl: 'http://localhost:8000/mcp'} throws /serverUrl/ without dev, and works with {dev: true}
  // so does 127.0.0.1, and with dev, a loopback address over https works too
  for (const serverUrl of ['http://localhost:8000/mcp', 'http://127.0.0.1:8000/mcp']) {
    assert.throws(() => readSource(root, {serverUrl}), refused(serverUrl), serverUrl)
    assert.equal(readSource(root, {serverUrl, dev: true}).serverUrl, serverUrl)
  }
  assert.equal(readSource(root, {serverUrl: 'https://[::1]:8443/mcp', dev: true}).serverUrl, 'https://[::1]:8443/mcp')
  // with dev too, a loopback address that URL parsing writes another way names the way to write it
  for (const [serverUrl, canonical] of [
    ['http://localhost:80/mcp', 'http://localhost/mcp'],
    ['http://127.1:8000/mcp', 'http://127.0.0.1:8000/mcp'],
    ['https://[0:0:0:0:0:0:0:1]:8443/mcp', 'https://[::1]:8443/mcp'],
  ]) {
    assert.throws(() => readSource(root, {serverUrl, dev: true}), toWrite(canonical), serverUrl)
  }
  // {serverUrl: 'http://mawsom.example/mcp', dev: true} throws /serverUrl/, and so does http with a loopback host
  // other than localhost and 127.0.0.1, or a scheme other than http and https
  for (const serverUrl of ['http://mawsom.example/mcp', 'http://[::1]:8000/mcp', 'ftp://localhost:2121/mcp', 'ws://localhost:8000/mcp']) {
    assert.throws(() => readSource(root, {serverUrl, dev: true}), refused(serverUrl), serverUrl)
  }
  // the overrides {name: 'Mawsom'} and {name: 'mawsom--local'} throw /name/, and so does a name longer than the
  // 64 characters that the Agent Plugins manifest allows, or a name with a dot, which the Agent Skills name rule
  // doesn't allow
  for (const name of ['Mawsom', 'mawsom--local', 'a'.repeat(65), 'mawsom.local']) assert.throws(() => readSource(root, {name}), /name/, name)
  assert.equal(readSource(root, {name: 'a'.repeat(64)}).name, 'a'.repeat(64))
  // the refused builds below run in a scratch copy of the repository, never in the checkout itself
  const repo = copy(t)
  // `build.mjs --server http://localhost:8000/mcp --name mawsom-local --out <tmp>` without --dev exits 1
  const out = temporary(t)
  const local = ['--server', 'http://localhost:8000/mcp', '--name', 'mawsom-local']
  assert.equal(build(['scripts/build.mjs', ...local, '--out', out], repo).status, 1)
  assert.deepEqual(readdirSync(out), [])
  // `build.mjs --dev --server http://localhost:8000/mcp --name mawsom.local --out <tmp>` exits 1, names name, and
  // writes nothing
  const dotted = build(['scripts/build.mjs', '--dev', '--server', 'http://localhost:8000/mcp', '--name', 'mawsom.local', '--out', out], repo)
  assert.equal(dotted.status, 1)
  assert.match(dotted.stderr, /^name\b/)
  assert.deepEqual(readdirSync(out), [])
  // `build.mjs --dev ... --out <a folder inside the repository>` exits 1 and writes nothing,
  // also when the folder is reached through a symbolic link, or is the repository itself
  const link = join(temporary(t), 'repository')
  symlinkSync(repo, link)
  const before = tree(repo)
  for (const dir of [join(repo, 'local'), join(link, 'local'), repo]) {
    assert.equal(build(['scripts/build.mjs', '--dev', ...local, '--out', dir], repo).status, 1, dir)
  }
  assert.deepEqual(tree(repo), before)
  // `build.mjs --check --dev` exits 1
  assert.equal(build(['scripts/build.mjs', '--check', '--dev'], repo).status, 1)
})

test('each app has one known state', (t) => {
  // in a temporary copy, readSource throws /apps/ when apps lacks codex, adds 'cursor', or gives codex the
  // state 'verified'
  const dir = copy(t)
  const source = json(dir, 'source/mawsom.json')
  const {codex, ...withoutCodex} = source.apps
  for (const apps of [withoutCodex, {...source.apps, cursor: 'pending'}, {...source.apps, codex: 'verified'}]) {
    writeFileSync(join(dir, 'source/mawsom.json'), JSON.stringify({...source, apps}))
    assert.throws(() => readSource(dir), /apps/, JSON.stringify(apps))
  }
  // each of the three states is accepted
  for (const state of ['approved', 'pending', 'withheld']) {
    writeFileSync(join(dir, 'source/mawsom.json'), JSON.stringify({...source, apps: {...source.apps, codex: state}}))
    assert.equal(readSource(dir).apps.codex, state)
  }
})

test('each field that the build copies from source/mawsom.json is a string', (t) => {
  // in a temporary copy, readSource throws an error that names the field and asks for a string when version is a
  // number, description is missing or null, owner is a number, license is missing, or marketplace or repository is
  // a one-item array
  const dir = copy(t)
  const source = json(dir, 'source/mawsom.json')
  const without = (field) => Object.fromEntries(Object.entries(source).filter(([key]) => key !== field))
  for (const [field, fields] of [
    ['version', {...source, version: 2}],
    ['description', without('description')],
    ['description', {...source, description: null}],
    ['owner', {...source, owner: 7}],
    ['license', without('license')],
    ['marketplace', {...source, marketplace: [source.marketplace]}],
    ['repository', {...source, repository: [source.repository]}],
  ]) {
    writeFileSync(join(dir, 'source/mawsom.json'), JSON.stringify(fields))
    assert.throws(() => readSource(dir), new RegExp(`\\b${field}\\b.*\\bstring\\b`), JSON.stringify(fields))
  }
})

test('each string that the build copies from source/mawsom.json is well-formed Unicode', (t) => {
  // in a temporary copy where vscode is approved and tested holds its record, readSource throws an error that starts
  // with the field and asks for well-formed Unicode when version, description, marketplace, repository, owner or
  // license, or the record's app, plugin or date, ends with a lone surrogate, which JSON.stringify writes as \ud800
  const dir = copy(t)
  const record = {app: '1.149.0', plugin: '1.0.0', date: '2026-12-20'}
  const source = {...json(dir, 'source/mawsom.json'), apps: states(['vscode']), tested: {vscode: record}}
  const write = (fields) => writeFileSync(join(dir, 'source/mawsom.json'), `${JSON.stringify(fields, null, 2)}\n`)
  const names = (field) => (error) => error.message.startsWith(`${field} must be well-formed Unicode`)
  for (const field of ['version', 'description', 'marketplace', 'repository', 'owner', 'license']) {
    write({...source, [field]: `${source[field]}\ud800`})
    assert.throws(() => readSource(dir), names(field), field)
  }
  for (const field of ['app', 'plugin', 'date']) {
    write({...source, tested: {vscode: {...record, [field]: `${record[field]}\ud800`}}})
    assert.throws(() => readSource(dir), names(`tested.vscode.${field}`), field)
  }
  // so with that lone surrogate in the record's app, the build and --check each exit 1 and name tested.vscode.app, and
  // nothing changes
  write({...source, tested: {vscode: {...record, app: '1.149.0\ud800'}}})
  const before = tree(dir)
  for (const args of [['scripts/build.mjs'], ['scripts/build.mjs', '--check']]) {
    const refusal = build(args, dir)
    assert.equal(refusal.status, 1, args.join(' '))
    assert.match(refusal.stderr, /^tested\.vscode\.app must be well-formed Unicode/)
  }
  assert.deepEqual(tree(dir), before)
  // a surrogate pair is well-formed: with an emoji in the description and in the record's app, the build succeeds, and
  // both manifests and the README's tested line carry it
  write({...source, description: 'Manage tickets \u{1F600}', tested: {vscode: {...record, app: '1.149.0 \u{1F600}'}}})
  const run = build(['scripts/build.mjs'], dir)
  assert.equal(run.status, 0, run.stderr)
  for (const path of MANIFESTS) assert.equal(json(dir, path).description, 'Manage tickets \u{1F600}', path)
  assert.ok(read(dir, 'README.md').includes('Tested with VS Code 1.149.0 \u{1F600} and plugin 1.0.0 on 2026-12-20.'))
})

test('a tested record needs the app version, the plugin version and the date', (t) => {
  // in a temporary copy where vscode is approved, readSource throws /tested/, naming vscode and the missing field,
  // for a record without plugin, one without date, and one whose app is empty
  const dir = copy(t)
  const source = json(dir, 'source/mawsom.json')
  const withTested = (vscode) => writeFileSync(join(dir, 'source/mawsom.json'), JSON.stringify({...source, apps: states(['vscode']), tested: {vscode}}))
  for (const [record, field] of [
    [{app: '1.149.0'}, 'plugin'],
    [{app: '1.149.0', plugin: '1.0.0'}, 'date'],
    [{app: '', plugin: '1.0.0', date: '2026-12-20'}, 'app'],
  ]) {
    withTested(record)
    const names = (error) => /tested/.test(error.message) && /\bvscode\b/.test(error.message) && new RegExp(`\\b${field}\\b`).test(error.message)
    assert.throws(() => readSource(dir), names, JSON.stringify(record))
  }
  // so `npm run build` there exits 1 and leaves the README as it was
  const readme = read(dir, 'README.md')
  assert.equal(build(['scripts/build.mjs'], dir).status, 1)
  assert.equal(read(dir, 'README.md'), readme)
  // a complete record works
  withTested({app: '1.149.0', plugin: '1.0.0', date: '2026-12-20'})
  assert.deepEqual(readSource(dir).tested, {vscode: {app: '1.149.0', plugin: '1.0.0', date: '2026-12-20'}})
  // a source without tested, or with tested null or an array, makes readSource throw an error that names tested, not
  // a TypeError
  const untested = {...source}
  delete untested.tested
  for (const fields of [untested, {...untested, tested: null}, {...untested, tested: []}]) {
    writeFileSync(join(dir, 'source/mawsom.json'), JSON.stringify(fields))
    assert.throws(() => readSource(dir), (error) => !(error instanceof TypeError) && /\btested\b/.test(error.message), JSON.stringify(fields.tested))
  }
})

test('the skill source names the skill once, as name: <name> alone on the first line of its frontmatter', (t) => {
  // in a temporary copy whose source/skill.md has no frontmatter, readSource throws /skill/
  const dir = copy(t)
  writeFileSync(join(dir, 'source/skill.md'), '## The person decides\n')
  assert.throws(() => readSource(dir), /skill/)
  // readSource throws /skill/ and names the line name: mawsom when the frontmatter doesn't start with that line: no
  // name, another name, a quoted value or key, a space before the colon, more space after it, a comment or a space
  // after the value, the value on the next line, a block, an anchor, or a line before the name
  // so it does for a second name, or for a name whose value goes on past its line, because only a YAML parser can
  // tell where such a value ends
  const names = (error) => /^skill:/.test(error.message) && error.message.includes('name: mawsom')
  for (const fields of [
    'description: Manage tickets.\n',
    'name: other\n',
    'name: "mawsom"\n',
    "name: 'mawsom'\n",
    '"name": mawsom\n',
    'name : mawsom\n',
    'name:  mawsom\n',
    'name:\tmawsom\n',
    'name: mawsom # the skill id\n',
    'name: mawsom \n',
    'name:\n  mawsom\n',
    'name: >-\n  mawsom\n',
    'name: &id mawsom\n',
    'description: Manage tickets.\nname: mawsom\n',
    '# The skill id.\nname: mawsom\n',
    '\nname: mawsom\n',
    'name: mawsom\nname: other\n',
    "name: mawsom\n'name': other\n",
    'name: mawsom\n  skill\n',
    'name: mawsom\n\n  skill\n',
    'name: mawsom\n# note\n  skill\n',
  ]) {
    writeFileSync(join(dir, 'source/skill.md'), `---\n${fields}---\n\nText\n`)
    assert.throws(() => readSource(dir), names, JSON.stringify(fields))
  }
  // and for a CRLF source whose name goes on past a blank line, or a source whose first two lines end differently
  for (const skill of [
    '---\r\nname: mawsom\r\n\r\n  skill\r\n---\r\n\r\nText\r\n',
    '---\r\nname: mawsom\n---\r\n\r\nText\r\n',
    '---\nname: mawsom\r\n---\n\nText\n',
  ]) {
    writeFileSync(join(dir, 'source/skill.md'), skill)
    assert.throws(() => readSource(dir), names, JSON.stringify(skill))
  }
})

test('the skill copy keeps the source text and sets only its name', (t) => {
  // in a temporary copy, the copy of each source below is the source followed by the ## Sign in section, and the copy
  // that a build named mawsom-local writes differs from it only in the name line's value: comments and blank lines
  // after the name, a body that starts with an indented code block, and spaces at the end of the last line stay as
  // they are
  // CRLF line endings stay CRLF, in the Sign in section too
  const dir = copy(t)
  const copies = (skill) => {
    writeFileSync(join(dir, 'source/skill.md'), skill)
    const readme = read(dir, 'README.md')
    return [
      render(readSource(dir), readme).get('plugins/claude/skills/mawsom/SKILL.md'),
      render(readSource(dir, {name: 'mawsom-local'}), readme).get('plugins/claude/skills/mawsom-local/SKILL.md'),
    ]
  }
  const crlf = '---\r\nname: mawsom\r\ndescription: Manage tickets.\r\n---\r\n\r\n## The person decides\r\n'
  for (const skill of ["---\nname: mawsom\n# The skill's id.\n  # kept\n\ndescription: Manage tickets.\n---\n\n    indented code\n\nText  \n", crlf]) {
    const [packaged, local] = copies(skill)
    signIn(dir, packaged)
    assert.equal(local, `${skill.replace('name: mawsom', 'name: mawsom-local')}${packaged.slice(skill.length)}`)
  }
  assert.doesNotMatch(copies(crlf)[0], /[^\r]\n/)
})

test('the packaged plugin and the catalogs never depend on which apps are approved', (t) => {
  // in temporary copies with no app, one app and all four apps approved, every file under plugins/ and every
  // catalog is byte-identical to the real repository's, and --check exits 0
  const packaged = (dir) => [...files(dir, 'plugins').map((path) => `plugins/${path}`), ...CATALOGS]
  const expected = packaged(root)
  for (const approved of [[], ['vscode'], ALL]) {
    const dir = withSource(t, {apps: states(approved)})
    assert.deepEqual(packaged(dir), expected)
    for (const path of expected) assert.ok(readFileSync(join(dir, path)).equals(readFileSync(join(root, path))), path)
    assert.equal(build(['scripts/build.mjs', '--check'], dir).status, 0)
  }
})

test('a local build is a separate plugin and leaves the repository alone', (t) => {
  // before: the sha256 of every file that `git ls-files -z --cached --others --exclude-standard` lists,
  // and `git status --porcelain=v1 --untracked-files=all`
  const snapshot = () => ({
    hashes: Object.fromEntries(workingTree().map((path) => [path, createHash('sha256').update(content(root, path)).digest('hex')])),
    status: git(['status', '--porcelain=v1', '--untracked-files=all']),
  })
  const before = snapshot()
  // after --dev --server http://localhost:8000/mcp --name mawsom-local --out <tmp>:
  const out = join(temporary(t), 'local')
  const run = build(['scripts/build.mjs', '--dev', '--server', 'http://localhost:8000/mcp', '--name', 'mawsom-local', '--out', out])
  assert.equal(run.status, 0, run.stderr)
  // <tmp>/plugins/agent-plugins/mcp.json mcpServers['mawsom-local'].url === 'http://localhost:8000/mcp'
  assert.equal(json(out, 'plugins/agent-plugins/mcp.json').mcpServers['mawsom-local'].url, 'http://localhost:8000/mcp')
  // <tmp>/plugins/agent-plugins/plugin.json homepage === 'http://localhost:8000/account/agents'
  assert.equal(json(out, 'plugins/agent-plugins/plugin.json').homepage, 'http://localhost:8000/account/agents')
  // <tmp>/.agents/plugins/marketplace.json name === 'mawsom-local'
  assert.equal(json(out, '.agents/plugins/marketplace.json').name, 'mawsom-local')
  // <tmp>/plugins/claude/skills/mawsom-local/SKILL.md starts with '---\nname: mawsom-local\n', in the source's line endings
  assert.match(read(out, 'plugins/claude/skills/mawsom-local/SKILL.md'), /^---(\r?\n)name: mawsom-local\1/)
  // the local build has no README.md
  assert.equal(existsSync(join(out, 'README.md')), false)
  // the hashes and the status deepEqual their values from before, so the test passes with uncommitted work
  assert.deepEqual(snapshot(), before)
})

test('a local build writes only into a new or empty folder', (t) => {
  // the builds below run in a scratch copy of the repository, never in the checkout itself
  const repo = copy(t)
  const local = (name, out) => build(['scripts/build.mjs', '--dev', '--server', 'http://localhost:8000/mcp', '--name', name, '--out', out], repo)
  // a folder outside the repository whose plugins entry links into the repository is refused, and the
  // repository's files stay as they were
  const trap = temporary(t)
  symlinkSync(join(repo, 'plugins'), join(trap, 'plugins'))
  const before = tree(repo)
  assert.equal(local('mawsom-local', trap).status, 1)
  assert.deepEqual(tree(repo), before)
  // so is a file, and the refusal names --out
  const file = join(temporary(t), 'file')
  writeFileSync(file, 'kept\n')
  const refusal = local('mawsom-local', file)
  assert.equal(refusal.status, 1)
  assert.match(refusal.stderr, /--out/)
  assert.equal(readFileSync(file, 'utf8'), 'kept\n')
  // an empty folder takes the nine plugin and catalog files, and nothing else
  const out = temporary(t)
  assert.equal(local('mawsom-local', out).status, 0)
  assert.deepEqual(files(out), [
    '.agents/plugins/marketplace.json',
    '.claude-plugin/marketplace.json',
    '.github/plugin/marketplace.json',
    'plugins/agent-plugins/mcp.json',
    'plugins/agent-plugins/plugin.json',
    'plugins/agent-plugins/skills/mawsom-local/SKILL.md',
    'plugins/claude/.claude-plugin/plugin.json',
    'plugins/claude/.mcp.json',
    'plugins/claude/skills/mawsom-local/SKILL.md',
  ])
  // a second build into that folder, under another name, is refused and leaves the first build as it was
  const first = tree(out)
  assert.equal(local('mawsom-other', out).status, 1)
  assert.deepEqual(tree(out), first)
})

test('the README gives each approved app its exact install, sign-in, update and uninstall steps', (t) => {
  // in a temporary copy whose apps are all approved, the install section holds, for each app in APPS order,
  // its install lines, sign-in, update and uninstall sentences, and the VS Code link for 'vscode'
  // install and sign-in for every app come before update and uninstall for every app
  const all = installSection(read(withSource(t, {apps: states(ALL)}), 'README.md'))
  assertInOrder(all, [
    ...STEPS.flatMap((step) => [install(step), step.signIn]),
    ...STEPS.flatMap((step) => [step.update, step.uninstall]),
  ])
  // in a copy where only copilot-cli and claude-code are approved, the README names neither VS Code nor Codex
  // and still gives the steps of those two
  const two = read(withSource(t, {apps: states(['copilot-cli', 'claude-code'])}), 'README.md')
  assert.doesNotMatch(two, /vs ?code|codex/i)
  const listed = STEPS.filter((step) => ['copilot-cli', 'claude-code'].includes(step.id))
  assertInOrder(installSection(two), [
    ...listed.flatMap((step) => [install(step), step.signIn]),
    ...listed.flatMap((step) => [step.update, step.uninstall]),
  ])
  // in a copy where no app is approved, the install section names no app and gives the empty-state text
  // with serverUrl, which is ADDRESS
  const none = installSection(read(withSource(t, {apps: states([])}), 'README.md'))
  assert.doesNotMatch(none, /copilot|vs ?code|claude|codex/i)
  assert.match(none, /No app has passed Mawsom's [^.]*checks yet\./)
  const [, offer] = none.split(`\`${ADDRESS}\``)
  assert.match(offer ?? '', /^[^.]* as a remote MCP server\./)
  // render throws when the README lacks either marker, or has them in the wrong order
  const source = readSource(root)
  for (const readme of ['<!-- install:start -->\n', '<!-- install:end -->\n', '<!-- install:end -->\n<!-- install:start -->\n']) {
    assert.throws(() => render(source, readme), /README\.md/, readme)
  }
})

test('the description and the tested line name only approved apps', (t) => {
  // in a copy where copilot-cli and vscode are approved, codex is withheld, and tested holds vscode and codex:
  // `build.mjs --description` prints 'Mawsom plugins for GitHub Copilot CLI and VS Code', and the README's
  // tested line names VS Code with its app version, the plugin version it was tested with and its date, and
  // not Codex
  const tested = {
    vscode: {app: '1.149.0', plugin: '0.9.0', date: '2026-12-20'},
    codex: {app: '0.174.0', plugin: '1.0.0', date: '2026-12-21'},
  }
  const some = withSource(t, {apps: {'copilot-cli': 'approved', vscode: 'approved', 'claude-code': 'pending', codex: 'withheld'}, tested})
  assert.equal(build(['scripts/build.mjs', '--description'], some).stdout, 'Mawsom plugins for GitHub Copilot CLI and VS Code\n')
  const readme = read(some, 'README.md')
  assert.ok(installSection(readme).trimEnd().endsWith('\n\nTested with VS Code 1.149.0 and plugin 0.9.0 on 2026-12-20.'))
  assert.doesNotMatch(readme, /codex/i)
  // in a copy with no approved app: 'Mawsom plugins for coding agents', and no tested line
  const none = withSource(t, {apps: states([]), tested})
  assert.equal(build(['scripts/build.mjs', '--description'], none).stdout, 'Mawsom plugins for coding agents\n')
  assert.doesNotMatch(read(none, 'README.md'), /Tested with/)
  // `node <root>/scripts/build.mjs --description`, started from os.tmpdir(), prints the same line as from the root
  const here = build(['scripts/build.mjs', '--description'])
  const elsewhere = build([join(root, 'scripts/build.mjs'), '--description'], tmpdir())
  assert.equal(here.status, 0, here.stderr)
  assert.match(here.stdout, /^Mawsom plugins for .+\n$/)
  assert.deepEqual([elsewhere.status, elsewhere.stdout], [0, here.stdout])
})

test('the test walks see a linked folder as the link that Git records', (t) => {
  // in a Git repository made in a temporary folder, whose plugins/claude links to a folder of regular files, git
  // status shows the link as new and the tracked file behind it as deleted
  const dir = temporary(t)
  for (const folder of ['plugins/agent-plugins', 'plugins/claude']) {
    mkdirSync(join(dir, folder), {recursive: true})
    writeFileSync(join(dir, folder, 'plugin.json'), '{}\n')
  }
  git(['init', '-q'], dir)
  git(['add', '-A'], dir)
  const claude = join(temporary(t), 'claude')
  renameSync(join(dir, 'plugins/claude'), claude)
  symlinkSync(claude, join(dir, 'plugins/claude'))
  const status = git(['status', '--porcelain=v1', '--untracked-files=all'], dir)
  assert.match(status, /^.D plugins\/claude\/plugin\.json$/m)
  assert.match(status, /^\?\? plugins\/claude$/m)
  // so the inventory refuses plugins/claude, and the working tree holds the link but none of the files behind it
  assert.throws(() => files(dir, 'plugins/claude'), assert.AssertionError)
  assert.deepEqual(workingTree(dir).filter((path) => path.startsWith('plugins/claude')), ['plugins/claude'])
  // the same holds when plugins/ itself is the link, for plugins/ and for each folder reached through it
  rmSync(join(dir, 'plugins/claude'))
  renameSync(claude, join(dir, 'plugins/claude'))
  const plugins = join(temporary(t), 'plugins')
  renameSync(join(dir, 'plugins'), plugins)
  symlinkSync(plugins, join(dir, 'plugins'))
  for (const folder of ['plugins', 'plugins/agent-plugins']) assert.throws(() => files(dir, folder), assert.AssertionError, folder)
  assert.deepEqual(workingTree(dir).filter((path) => path.startsWith('plugins')), ['plugins'])
})

test("the working tree is Git's listing less what Git reports gone, and never a path behind a link", (t) => {
  // in a Git repository made in a temporary folder, whose index holds LICENSE and plugins/claude/plugin.json:
  const dir = temporary(t)
  mkdirSync(join(dir, 'plugins/claude'), {recursive: true})
  writeFileSync(join(dir, 'plugins/claude/plugin.json'), '{}\n')
  writeFileSync(join(dir, 'LICENSE'), 'MIT\n')
  git(['init', '-q'], dir)
  git(['add', '-A'], dir)
  // with LICENSE renamed to LICENSE.txt, and LICENSE.txt recorded by git add -N, Git reports a rename, and the working
  // tree holds LICENSE.txt and not LICENSE, so every path that it holds can be read
  renameSync(join(dir, 'LICENSE'), join(dir, 'LICENSE.txt'))
  git(['add', '-N', 'LICENSE.txt'], dir)
  assert.match(git(['diff', '-M', '--name-status'], dir), /^R100\tLICENSE\tLICENSE\.txt$/m)
  assert.deepEqual(workingTree(dir).sort(), ['LICENSE.txt', 'plugins/claude/plugin.json'])
  for (const path of workingTree(dir)) content(dir, path)
  // with plugins/claude linked to a folder of the same file, and an identical plugin.json recorded by git add -N, Git
  // reports the file behind the link as renamed, and the working tree holds the link and not that file
  const claude = join(temporary(t), 'claude')
  renameSync(join(dir, 'plugins/claude'), claude)
  symlinkSync(claude, join(dir, 'plugins/claude'))
  writeFileSync(join(dir, 'plugin.json'), '{}\n')
  git(['add', '-N', 'plugin.json'], dir)
  assert.match(git(['diff', '-M', '--name-status'], dir), /^R100\tplugins\/claude\/plugin\.json\tplugin\.json$/m)
  assert.deepEqual(workingTree(dir).sort(), ['LICENSE.txt', 'plugin.json', 'plugins/claude'])
  // when git update-index --assume-unchanged stops Git from checking the file behind the link, the walk refuses it
  git(['update-index', '--assume-unchanged', 'plugins/claude/plugin.json'], dir)
  assert.throws(() => workingTree(dir), assert.AssertionError)
})

test("each git call runs in the repository that its test means, whatever the caller's GIT_ variables say", (t) => {
  // a caller repository whose index holds caller.txt
  const caller = temporary(t)
  writeFileSync(join(caller, 'caller.txt'), 'caller\n')
  git(['init', '-q'], caller)
  git(['add', 'caller.txt'], caller)
  const index = () => readFileSync(join(caller, '.git/index'))
  const before = {index: index(), status: git(['status', '--porcelain=v1', '--untracked-files=all'])}
  // a pre-commit hook runs the tests with GIT_INDEX_FILE set, and a shell can export GIT_DIR
  const hostile = {GIT_DIR: join(caller, '.git'), GIT_INDEX_FILE: join(caller, '.git/index')}
  const saved = Object.fromEntries(Object.keys(hostile).map((key) => [key, process.env[key]]))
  let after
  try {
    Object.assign(process.env, hostile)
    // what the scratch-repository tests do, then what the checkout's tests read
    const dir = temporary(t)
    writeFileSync(join(dir, 'scratch.txt'), 'scratch\n')
    git(['init', '-q'], dir)
    git(['add', '-A'], dir)
    after = {listing: workingTree(dir), status: git(['status', '--porcelain=v1', '--untracked-files=all'])}
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  assert.ok(index().equals(before.index), "the caller's index")
  assert.deepEqual(after.listing, ['scratch.txt'])
  assert.equal(after.status, before.status, "the checkout's status")
})
