import {spawnSync} from 'node:child_process'
import {accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {delimiter, isAbsolute, join, relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {readSource, render} from './build.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const GITHUB = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const SHA = /^[0-9a-f]{40}$/
const TIMEOUT = 5 * 60 * 1000
// The whole version word in a CLI's --version output, suffix included, without a full stop that ends the sentence.
const VERSION = /(?:^|\s)(\d+\.\d+\.\d+\S*?)\.?(?=\s|$)/
// What a CLI may run besides node and itself. gh isn't here, so no CLI can ask it for the person's GitHub token.
const TOOLS = ['git', 'sh']

export const PINNED = Object.freeze({copilot: '1.0.121', claude: '2.1.337', codex: '0.174.0'})

const APPS = [
  {name: 'Copilot CLI', cli: 'copilot', home: 'COPILOT_HOME', check: copilot},
  {name: 'Claude Code', cli: 'claude', home: 'CLAUDE_CONFIG_DIR', check: claude},
  {name: 'Codex', cli: 'codex', home: 'CODEX_HOME', check: codex},
]

function copilot(app, source, want) {
  const id = `${want.name}@${want.marketplace}`
  const {lines, reasons, notes} = install(app, [
    {args: ['plugin', 'marketplace', 'add', source.arg], add: true},
    {args: ['plugin', 'install', id]},
  ])
  const marketplaces = listed(app, ['plugin', 'marketplace', 'list', '--json'], Array.isArray, reasons)
  const plugins = listed(app, ['plugin', 'list', '--json'], Array.isArray, reasons)
  const mcp = listed(app, ['mcp', 'list', '--json'], (value) => isObject(value) && isObject(value.mcpServers), reasons)
  const skills = listed(app, ['skill', 'list', '--json'], Array.isArray, reasons)
  const from = source.kind === 'github' ? `GitHub: ${source.repo}` : `Local: ${source.dir}`
  const same = marketplaces !== undefined && marketplace(marketplaces.filter((entry) => entry.name === want.marketplace), want, (entry) => entry.source, from, reasons)
  allowAdds(lines, same, reasons, notes)
  const plugin = only(plugins?.filter((entry) => entry.name === want.name && entry.marketplace === want.marketplace), (count) => `the plugin list has ${count} ${id}`, reasons)
  if (plugin !== undefined) reasons.push(...installed(plugin, want))
  if (plugin !== undefined && skills !== undefined) reasons.push(...pluginSkill(skills, plugin, app.vendor, want))
  const servers = Object.entries(mcp?.mcpServers ?? {}).filter(([, server]) => server.sourcePlugin === want.name)
  if (mcp !== undefined) reasons.push(...address(Object.fromEntries(servers)[want.name]?.url, want))
  return {reasons, notes, servers: servers.map(([name]) => name)}
}

// Copilot CLI's skill list reports the skill's directory, not its SKILL.md file.
function pluginSkill(skills, plugin, vendor, want) {
  const named = skills.filter((skill) => skill.name === want.name)
  const rootPath = plugin.rootPath ?? join(vendor, 'installed-plugins', want.marketplace, want.name)
  const root = real(rootPath)
  const folder = root && join(root, 'skills', want.name)
  if (folder && named.some((skill) => skill.source === 'plugin' && real(skill.path) === folder)) return []
  const seen = named.map((skill) => skill.path ?? JSON.stringify(skill))
  return [`the skill list has no ${want.name} from ${want.name}@${want.marketplace}, whose folder is ${rootPath}${seen.length > 0 ? `; it lists ${want.name} from ${seen.join(', ')}` : ''}`]
}

const real = (path) => (typeof path === 'string' && existsSync(path) ? realpathSync(path) : undefined)

function claude(app, source, want) {
  const id = `${want.name}@${want.marketplace}`
  const validated = [source.dir, join(source.dir, 'plugins/claude')].flatMap((dir) => failed(app.run(['plugin', 'validate', dir, '--strict'])))
  const {lines, reasons, notes} = install(app, [{args: ['plugin', 'install', want.name, '--marketplace', source.arg]}])
  reasons.unshift(...validated)
  const marketplaces = listed(app, ['plugin', 'marketplace', 'list', '--json'], Array.isArray, reasons)
  const plugins = listed(app, ['plugin', 'list', '--json'], Array.isArray, reasons)
  const details = app.run(['plugin', 'details', want.name])
  const from = source.kind === 'github' ? source.repo : source.dir
  const same = marketplaces !== undefined && marketplace(marketplaces.filter((entry) => entry.name === want.marketplace), want, (entry) => entry.repo ?? entry.path, from, reasons)
  allowAdds(lines, same, reasons, notes)
  const plugin = only(plugins?.filter((entry) => entry.id === id), (count) => `the plugin list has ${count} ${id}`, reasons)
  if (plugin !== undefined) reasons.push(...installed(plugin, want), ...address(plugin.mcpServers?.[want.name]?.url, want))
  reasons.push(...failed(details))
  if (details.status === 0) {
    if (!inventory(details.stdout, 'Skills').includes(want.name)) reasons.push(`details lists no skill ${want.name}`)
    if (!inventory(details.stdout, 'MCP servers').includes(want.name)) reasons.push(`details lists no MCP server ${want.name}`)
  }
  return {reasons, notes, servers: Object.keys(plugin?.mcpServers ?? {})}
}

function codex(app, source, want) {
  const id = `${want.name}@${want.marketplace}`
  const {lines, reasons, notes} = install(app, [
    {args: ['plugin', 'marketplace', 'add', source.arg], add: true},
    {args: ['plugin', 'add', id, '--json']},
  ])
  const marketplaces = listed(app, ['plugin', 'marketplace', 'list', '--json'], (value) => isObject(value) && Array.isArray(value.marketplaces), reasons)
  const plugins = listed(app, ['plugin', 'list', '--json'], (value) => isObject(value) && Array.isArray(value.installed), reasons)
  const mcp = listed(app, ['mcp', 'list', '--json'], Array.isArray, reasons)
  // Codex 0.174 records owner/repo as the address it clones (core-plugins/src/marketplace_add/source.rs).
  const from = source.kind === 'github' ? `https://github.com/${source.repo}.git` : source.dir
  const same = marketplaces !== undefined && marketplace(marketplaces.marketplaces.filter((entry) => entry.name === want.marketplace), want, (entry) => entry.marketplaceSource?.source, from, reasons)
  allowAdds(lines, same, reasons, notes)
  const plugin = only(plugins?.installed.filter((entry) => entry.pluginId === id), (count) => `installed has ${count} ${id}`, reasons)
  if (plugin !== undefined) {
    if (plugin.enabled !== true) reasons.push(`${id} isn't enabled`)
    if (plugin.marketplaceSource?.source !== from) reasons.push(`${id} is installed from ${plugin.marketplaceSource?.source ?? 'no source'}, not ${from}`)
    reasons.push(...skillCopy(lines, plugin, app.vendor, want))
  }
  if (mcp !== undefined) reasons.push(...address(mcp.find((server) => server.name === want.name)?.transport?.url, want))
  return {reasons, notes, servers: (mcp ?? []).map((server) => server.name)}
}

function install(app, step) {
  const reasons = app.preregister === undefined ? [] : failed(app.run(['plugin', 'marketplace', 'add', app.preregister])).map((reason) => `preregistering: ${reason}`)
  // The whole step runs twice, as a person who pastes it again does.
  const lines = [step, step].flatMap((paste, index) => paste.map(({args, add = false}) => ({...app.run(args), add, repeat: index === 1})))
  return {lines, reasons, notes: []}
}

// A repeated marketplace add may fail, as Copilot CLI's does, when the marketplace list then shows the same source.
function allowAdds(lines, same, reasons, notes) {
  for (const line of lines.filter((line) => failed(line).length > 0)) {
    if (line.add && line.repeat && same) notes.push(`${failed(line)[0]}, and the marketplace list shows the same source`)
    else reasons.push(...failed(line))
  }
}

function marketplace(entries, want, origin, from, reasons) {
  const entry = only(entries, (count) => `the marketplace list has ${count} ${want.marketplace}`, reasons)
  if (entry === undefined) return false
  if (origin(entry) === from) return true
  reasons.push(`marketplace ${want.marketplace} is from ${origin(entry)}, not ${from}`)
  return false
}

// The one entry in entries, or undefined after a reason when there are none or several. Undefined entries come from a
// list that failed, which has its reason already.
function only(entries, reason, reasons) {
  if (entries === undefined) return undefined
  if (entries.length === 1) return entries[0]
  reasons.push(reason(entries.length))
  return undefined
}

function installed(plugin, want) {
  return [
    ...(plugin.version === want.version ? [] : [`${want.name} has version ${plugin.version}, not ${want.version}`]),
    ...(plugin.enabled === true ? [] : [`${want.name} isn't enabled`]),
  ]
}

function address(url, want) {
  if (url === undefined) return [`no MCP server is named ${want.name}`]
  return url === want.serverUrl ? [] : [`MCP server ${want.name} has the address ${url}, not ${want.serverUrl}`]
}

// Codex 0.174 has no command that lists a plugin's skills, so the check reads the SKILL.md that Codex loads: the one in
// the copy that the last `codex plugin add` installed for the selected row.
function skillCopy(lines, plugin, vendor, want) {
  const added = json(lines.filter((line) => line.args[1] === 'add' && failed(line).length === 0).at(-1)?.stdout ?? '')
  const name = isObject(added) ? `${added.pluginId} ${added.version}` : 'nothing'
  if (name !== `${plugin.pluginId} ${plugin.version}`) return [`codex plugin add printed ${name}, not the installed ${plugin.pluginId} ${plugin.version}`]
  if (!inside(vendor, added.installedPath)) return ['codex plugin add names no installed copy under CODEX_HOME']
  const file = join(added.installedPath, 'skills', want.name, 'SKILL.md')
  if (!existsSync(file)) return [`the installed copy has no skills/${want.name}/SKILL.md`]
  if (!inside(added.installedPath, file)) return [`the installed skills/${want.name}/SKILL.md resolves outside the installed copy`]
  return readFileSync(file).equals(Buffer.from(want.skill)) ? [] : [`the installed skills/${want.name}/SKILL.md differs from the generated one`]
}

function inventory(text, label) {
  const line = new RegExp(`^\\s*${label} \\(\\d+\\)(.*)$`, 'm').exec(text)?.[1] ?? ''
  return line.replace(/\(.*\)\s*$/, '').split(/[\s,]+/).filter(Boolean)
}

// The JSON that a list command prints, when it has the shape the check reads, or undefined after a reason.
function listed(app, args, shape, reasons) {
  const run = app.run(args)
  const reason = failed(run)
  if (reason.length > 0) {
    reasons.push(...reason)
    return undefined
  }
  const value = json(run.stdout)
  if (value !== undefined && shape(value)) return value
  reasons.push(`\`${run.line}\` printed ${value === undefined ? 'no JSON' : 'JSON of another shape'}`)
  return undefined
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

function failed(run) {
  if (run.error?.code === 'ETIMEDOUT') return [`\`${run.line}\` ran for more than ${TIMEOUT / 60_000} minutes`]
  if (run.error) return [`\`${run.line}\` failed: ${run.error.message}`]
  if (run.status !== 0) return [`\`${run.line}\` exited ${run.status ?? run.signal}: ${lastLine(run.stderr) ?? lastLine(run.stdout) ?? 'no message'}`]
  return []
}

const lastLine = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean).at(-1)

function json(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function inside(parent, path) {
  if (!existsSync(path)) return false
  const rest = relative(realpathSync(parent), realpathSync(path))
  return rest !== '' && !rest.startsWith('..') && !isAbsolute(rest)
}

function expected(dir) {
  const source = readSource(dir)
  const files = render(source, readFileSync(join(dir, 'README.md'), 'utf8'))
  return {...source, skill: files.get(`plugins/agent-plugins/skills/${source.name}/SKILL.md`)}
}

const which = (name) => (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map((dir) => join(dir, name)).find(runnable)

function runnable(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// The environment of each process the dry run starts, built from nothing: its own home and temporary folder, an empty
// git config, no terminal prompt, and a PATH of links to the named tools only. A session bus address with no socket
// keeps gh and the CLIs out of the desktop keyring.
function sandbox(dir, tools) {
  const [home, tmp, bin] = ['home', 'tmp', 'bin'].map((name) => join(dir, name))
  for (const folder of [home, tmp, bin]) mkdirSync(folder, {recursive: true})
  for (const [name, path] of Object.entries(tools)) if (path !== undefined) symlinkSync(path, join(bin, name))
  writeFileSync(join(home, '.gitconfig'), '')
  const env = {
    PATH: bin,
    HOME: home,
    TMPDIR: tmp,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, 'no-bus')}`,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  }
  return {bin, env}
}

function session(app, root, preregister) {
  const path = which(app.cli)
  if (path === undefined) return {...app, version: null}
  const dir = join(root, app.cli)
  const [vendor, work] = ['vendor', 'work'].map((name) => join(dir, name))
  for (const folder of [vendor, work]) mkdirSync(folder, {recursive: true})
  // The CLIs' Node launchers run on this Node, because a version manager's node shim reads its setup from the real home.
  const tools = {node: process.execPath, [app.cli]: path, ...Object.fromEntries(TOOLS.map((tool) => [tool, which(tool)]))}
  const {bin, env} = sandbox(dir, tools)
  const run = (args) => {
    const result = spawnSync(join(bin, app.cli), args, {cwd: work, env: {...env, [app.home]: vendor}, encoding: 'utf8', input: '', timeout: TIMEOUT, maxBuffer: 64 * 1024 * 1024})
    return {args, line: [app.cli, ...args].join(' '), status: result.status, signal: result.signal, error: result.error, stdout: result.stdout ?? '', stderr: result.stderr ?? ''}
  }
  const version = run(['--version'])
  return {...app, run, vendor, preregister, version: VERSION.exec(version.stdout)?.[1] ?? 'unknown', broken: failed(version)}
}

// Why --require-all refuses an app, or undefined when its CLI answers --version with exactly the pinned version.
function unpinned(app) {
  if (app.version === null) return `${app.cli} isn't on PATH`
  if (app.broken.length > 0) return app.broken[0]
  return app.version === PINNED[app.cli] ? undefined : `${app.cli} is ${app.version}`
}

function gitIn(root) {
  const path = which('git')
  if (path === undefined) throw new Error("an owner/repo source needs git, and git isn't on PATH")
  const {bin, env} = sandbox(join(root, 'git'), {git: path})
  return (args, cwd) => {
    const run = spawnSync(join(bin, 'git'), args, {cwd, env, encoding: 'utf8', input: '', timeout: TIMEOUT})
    if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${lastLine(run.stderr ?? '') ?? run.error?.message ?? `exit ${run.status}`}`)
    return run.stdout
  }
}

const mainOf = (git, repo, cwd) => /^([0-9a-f]{40})\trefs\/heads\/main$/m.exec(git(['ls-remote', `https://github.com/${repo}`, 'refs/heads/main'], cwd))?.[1] ?? 'no commit'

function folder(path, option) {
  if (!statSync(path, {throwIfNoEntry: false})?.isDirectory()) throw new Error(`${option} must name a folder${option === '--source' ? ', or owner/repo' : ''}: ${path}`)
  return realpathSync(path)
}

// A folder that exists is a folder source, even when its path looks like owner/repo. --sha goes only with owner/repo.
function parseSource(value, sha) {
  if ((sha === undefined && statSync(value, {throwIfNoEntry: false})?.isDirectory()) || !GITHUB.test(value)) {
    if (sha !== undefined) throw new Error('--sha goes only with an owner/repo source')
    const dir = folder(value, '--source')
    return {kind: 'local', arg: dir, dir}
  }
  if (sha === undefined) throw new Error(`no folder ${value} exists, and an owner/repo source needs --sha <commit>`)
  if (!SHA.test(sha)) throw new Error(`--sha must be a full commit SHA, 40 lowercase hex digits: ${sha}`)
  return {kind: 'github', arg: value, repo: value, sha}
}

function checked(app, source, want) {
  try {
    const result = app.check(app, source, want)
    return {...result, reasons: [...new Set([...app.broken, ...result.reasons])], notes: [...new Set(result.notes)]}
  } catch (error) {
    return {reasons: [...app.broken, `the check stopped: ${error.message}`], notes: [], servers: []}
  }
}

function dryRun(root, source, preregister, requireAll) {
  const git = source.kind === 'github' ? gitIn(root) : undefined
  if (source.kind === 'github') {
    const main = mainOf(git, source.repo, root)
    if (main !== source.sha) throw new Error(`main on github.com/${source.repo} is ${main}, not --sha ${source.sha}`)
    git(['clone', '--quiet', '--no-checkout', `https://github.com/${source.repo}`, 'clone'], root)
    source.dir = join(root, 'clone')
    git(['checkout', '--quiet', '--detach', source.sha], source.dir)
  }
  const want = expected(source.dir)
  const apps = APPS.map((app) => session(app, root, preregister))
  const refused = requireAll ? apps.map((app) => [app, unpinned(app)]).filter(([, reason]) => reason !== undefined) : []
  for (const [app, reason] of refused) console.error(`--require-all needs ${app.name} ${PINNED[app.cli]}, and ${reason}`)
  if (refused.length > 0) return 1
  let status = 0
  for (const app of apps) {
    if (app.version === null) {
      console.log(`${app.name}: not run: ${app.cli} not found`)
      continue
    }
    const {reasons, notes, servers} = checked(app, source, want)
    for (const note of notes) console.error(`${app.name}: ${note}`)
    console.log(`${app.name} ${app.version}: ${reasons.length === 0 ? 'pass' : `fail: ${reasons.join('; ')}`}. MCP server: ${servers.join(', ') || 'none'}.`)
    if (reasons.length > 0) status = 1
  }
  if (source.kind === 'github') {
    const main = mainOf(git, source.repo, root)
    if (main !== source.sha) {
      console.error(`main on github.com/${source.repo} moved to ${main} during the run, so the apps may not have installed ${source.sha}`)
      status = 1
    }
  }
  return status
}

function main(args) {
  if (process.platform !== 'linux') throw new Error(`The dry run runs only on Linux. On ${process.platform}, an app can read the login keychain whatever its HOME is.`)
  const {values} = parseArgs({
    args,
    options: {
      source: {type: 'string'},
      sha: {type: 'string'},
      'require-all': {type: 'boolean'},
      'preregister-from': {type: 'string'},
    },
  })
  const source = parseSource(values.source ?? ROOT, values.sha)
  const preregister = values['preregister-from'] === undefined ? undefined : folder(values['preregister-from'], '--preregister-from')
  // /tmp, not TMPDIR: a TMPDIR inside a project would put each app's working folder under that project's settings.
  const root = mkdtempSync('/tmp/mawsom-dry-run-')
  try {
    return dryRun(root, source, preregister, values['require-all'] === true)
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
