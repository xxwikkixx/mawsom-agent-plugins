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
// What a CLI may run besides node and itself. gh isn't here, so no CLI can ask it for the person's GitHub token.
const TOOLS = ['git', 'sh']

export const PINNED = Object.freeze({copilot: '1.0.121', claude: '2.1.337', codex: '0.174.0'})

const APPS = [
  {name: 'Copilot CLI', cli: 'copilot', home: 'COPILOT_HOME', check: copilot},
  {name: 'Claude Code', cli: 'claude', home: 'CLAUDE_CONFIG_DIR', check: claude},
  {name: 'Codex', cli: 'codex', home: 'CODEX_HOME', check: codex},
]

function copilot(app, source, want) {
  const {lines, reasons, notes} = install(app, [
    {args: ['plugin', 'marketplace', 'add', source.arg], add: true},
    {args: ['plugin', 'install', `${want.name}@${want.marketplace}`]},
  ])
  const marketplaces = listed(app, ['plugin', 'marketplace', 'list', '--json'], reasons)
  const plugins = listed(app, ['plugin', 'list', '--json'], reasons)
  const mcp = listed(app, ['mcp', 'list', '--json'], reasons)
  const skills = listed(app, ['skill', 'list', '--json'], reasons)
  const from = source.kind === 'github' ? `GitHub: ${source.repo}` : `Local: ${source.dir}`
  const same = marketplaces && marketplace(marketplaces.filter((entry) => entry.name === want.marketplace), want, (entry) => entry.source, [from], reasons)
  allowAdds(lines, same, reasons, notes)
  if (plugins) {
    const [plugin, count] = one(plugins.filter((entry) => entry.name === want.name))
    if (count !== 1) reasons.push(`the plugin list has ${count} ${want.name}`)
    else if (plugin.marketplace !== want.marketplace) reasons.push(`plugin ${want.name} is from ${plugin.marketplace || 'no marketplace'}, not ${want.marketplace}`)
    else reasons.push(...installed(plugin, want))
  }
  const servers = Object.entries(mcp?.mcpServers ?? {}).filter(([, server]) => server.sourcePlugin === want.name)
  if (mcp) reasons.push(...address(Object.fromEntries(servers)[want.name]?.url, want))
  if (skills && !skills.some((skill) => skill.name === want.name && skill.source === 'plugin')) reasons.push(`the skill list has no ${want.name} from a plugin`)
  return {reasons, notes, servers: servers.map(([name]) => name)}
}

function claude(app, source, want) {
  const validated = [source.dir, join(source.dir, 'plugins/claude')].flatMap((dir) => failed(app.run(['plugin', 'validate', dir, '--strict'])))
  const {lines, reasons, notes} = install(app, [{args: ['plugin', 'install', want.name, '--marketplace', source.arg]}])
  reasons.unshift(...validated)
  const marketplaces = listed(app, ['plugin', 'marketplace', 'list', '--json'], reasons)
  const plugins = listed(app, ['plugin', 'list', '--json'], reasons)
  const details = app.run(['plugin', 'details', want.name])
  const from = source.kind === 'github' ? source.repo : source.dir
  const same = marketplaces && marketplace(marketplaces.filter((entry) => entry.name === want.marketplace), want, (entry) => entry.repo ?? entry.path, [from], reasons)
  allowAdds(lines, same, reasons, notes)
  const [plugin, count] = one(plugins?.filter((entry) => entry.id === `${want.name}@${want.marketplace}`) ?? [])
  if (plugins && count !== 1) reasons.push(`the plugin list has ${count} ${want.name}@${want.marketplace}`)
  if (plugin) reasons.push(...installed(plugin, want), ...address(plugin.mcpServers?.[want.name]?.url, want))
  reasons.push(...failed(details))
  if (details.status === 0) {
    if (!inventory(details.stdout, 'Skills').includes(want.name)) reasons.push(`details lists no skill ${want.name}`)
    if (!inventory(details.stdout, 'MCP servers').includes(want.name)) reasons.push(`details lists no MCP server ${want.name}`)
  }
  return {reasons, notes, servers: Object.keys(plugin?.mcpServers ?? {})}
}

function codex(app, source, want) {
  const {lines, reasons, notes} = install(app, [
    {args: ['plugin', 'marketplace', 'add', source.arg], add: true},
    {args: ['plugin', 'add', `${want.name}@${want.marketplace}`, '--json']},
  ])
  const marketplaces = listed(app, ['plugin', 'marketplace', 'list', '--json'], reasons)
  const plugins = listed(app, ['plugin', 'list', '--json'], reasons)
  const mcp = listed(app, ['mcp', 'list', '--json'], reasons)
  const from = source.kind === 'github' ? [`https://github.com/${source.repo}.git`, `https://github.com/${source.repo}`] : [source.dir]
  const same = marketplaces && marketplace((marketplaces.marketplaces ?? []).filter((entry) => entry.name === want.marketplace), want, (entry) => entry.marketplaceSource?.source, from, reasons)
  allowAdds(lines, same, reasons, notes)
  if (plugins) {
    const [plugin, count] = one((plugins.installed ?? []).filter((entry) => entry.pluginId === `${want.name}@${want.marketplace}`))
    if (count !== 1) reasons.push(`installed has ${count} ${want.name}@${want.marketplace}`)
    else if (plugin.enabled !== true) reasons.push(`${want.name}@${want.marketplace} isn't enabled`)
  }
  if (mcp) reasons.push(...address(mcp.find((server) => server.name === want.name)?.transport?.url, want))
  reasons.push(...skillCopy(lines, app.vendor, want))
  return {reasons, notes, servers: (mcp ?? []).map((server) => server.name)}
}

function install(app, step) {
  const reasons = app.preregister === undefined ? [] : failed(app.run(['plugin', 'marketplace', 'add', app.preregister])).map((reason) => `preregistering: ${reason}`)
  const lines = [...step, ...step].map(({args, add = false}) => ({...app.run(args), add}))
  return {lines, reasons, notes: []}
}

function allowAdds(lines, same, reasons, notes) {
  for (const line of lines.filter((line) => failed(line).length > 0)) {
    if (line.add && same) notes.push(`${failed(line)[0]}, and the marketplace list shows the same source`)
    else reasons.push(...failed(line))
  }
}

function marketplace(entries, want, origin, from, reasons) {
  const [entry, count] = one(entries)
  if (count !== 1) reasons.push(`the marketplace list has ${count} ${want.marketplace}`)
  else if (!from.includes(origin(entry))) reasons.push(`marketplace ${want.marketplace} is from ${origin(entry)}, not ${from[0]}`)
  else return true
  return false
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

function skillCopy(lines, vendor, want) {
  const added = lines.filter((line) => line.args[1] === 'add' && failed(line).length === 0).map((line) => json(line.stdout)).at(-1)
  const path = added?.installedPath
  if (typeof path !== 'string' || !inside(vendor, path)) return ['codex plugin add names no installed copy under CODEX_HOME']
  const file = join(path, 'skills', want.name, 'SKILL.md')
  if (!existsSync(file)) return [`the installed copy has no skills/${want.name}/SKILL.md`]
  return readFileSync(file).equals(Buffer.from(want.skill)) ? [] : [`the installed skills/${want.name}/SKILL.md differs from the generated one`]
}

function inventory(text, label) {
  const line = new RegExp(`^\\s*${label} \\(\\d+\\)(.*)$`, 'm').exec(text)?.[1] ?? ''
  return line.replace(/\(.*\)\s*$/, '').split(/[\s,]+/).filter(Boolean)
}

function listed(app, args, reasons) {
  const run = app.run(args)
  const reason = failed(run)
  if (reason.length > 0) {
    reasons.push(...reason)
    return undefined
  }
  const value = json(run.stdout)
  if (value === undefined) reasons.push(`\`${run.line}\` printed no JSON`)
  return value
}

function failed(run) {
  if (run.error?.code === 'ETIMEDOUT') return [`\`${run.line}\` ran for more than ${TIMEOUT / 60_000} minutes`]
  if (run.error) return [`\`${run.line}\` failed: ${run.error.message}`]
  if (run.status !== 0) return [`\`${run.line}\` exited ${run.status ?? run.signal}: ${lastLine(run.stderr) ?? lastLine(run.stdout) ?? 'no message'}`]
  return []
}

const one = (entries) => [entries[0], entries.length]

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
  return {...app, run, vendor, preregister, version: /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(version.stdout)?.[0] ?? 'unknown', broken: failed(version)}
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

function parseSource(value, sha) {
  if (GITHUB.test(value)) {
    if (sha === undefined) throw new Error('an owner/repo source needs --sha <commit>')
    if (!SHA.test(sha)) throw new Error(`--sha must be a full commit SHA, 40 lowercase hex digits: ${sha}`)
    return {kind: 'github', arg: value, repo: value, sha}
  }
  if (sha !== undefined) throw new Error('--sha goes only with an owner/repo source')
  const dir = folder(value, '--source')
  return {kind: 'local', arg: dir, dir}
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
  const unpinned = requireAll ? apps.filter((app) => app.version !== PINNED[app.cli]) : []
  for (const app of unpinned) console.error(`--require-all needs ${app.name} ${PINNED[app.cli]}, and ${app.version === null ? `${app.cli} isn't on PATH` : `${app.cli} is ${app.version}`}`)
  if (unpinned.length > 0) return 1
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
