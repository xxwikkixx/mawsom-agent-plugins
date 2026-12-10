import {isUtf8} from 'node:buffer'
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync} from 'node:fs'
import {BlockList, isIP} from 'node:net'
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const NAME = /^(?!.*--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const STATES = ['approved', 'pending', 'withheld']
const LOCAL_HTTP = ['localhost', '127.0.0.1']
const LOOPBACK = new BlockList()
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK.addAddress('::1', 'ipv6')
const FRONTMATTER = /^---(\r?\n)(?:[^\n]*\n)*?---(?:\r?\n|$)/
const NAME_KEY = /^(?:name|"name"|'name')[ \t]*:/gm
const NAME_ENDS = /^(?:[ \t]*(?:#[^\n]*)?\r?\n)*(?![ \t\r\n#])/
const START = '<!-- install:start -->'
const END = '<!-- install:end -->'

export const APPS = Object.freeze([
  {
    id: 'copilot-cli',
    name: 'GitHub Copilot CLI',
    commands: ['copilot plugin marketplace add {repository}', 'copilot plugin install {name}@{marketplace}'],
    link: null,
    signIn: 'In Copilot CLI, run `/mcp auth {name}`.',
    update: 'To update, run `copilot plugin update {name}`.',
    uninstall: 'To uninstall, run `copilot plugin uninstall {name}`.',
  },
  {
    id: 'vscode',
    name: 'VS Code',
    commands: [],
    link: 'https://vscode.dev/redirect?url=vscode%3A%2F%2Fchat-plugin%2Finstall%3Fsource%3D{repository}%26plugin%3D{name}',
    signIn: 'Run **Chat: Open Customizations**, select **MCP Servers**, select **{name}**, then select **Authenticate**.',
    update: 'To update, run **Chat: Open Customizations**, select **Plugins**, then select **Update** on **{name}**.',
    uninstall: 'To uninstall, run **Chat: Open Customizations**, select **Plugins**, then select **Uninstall** on **{name}**.',
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    commands: ['claude plugin install {name} --marketplace {repository}'],
    link: null,
    signIn: 'In Claude Code, run `/mcp`, select `plugin:{name}:{name}`, then select **Authenticate**.',
    update: 'To update, run `claude plugin marketplace update {marketplace}`, then `claude plugin update {name}@{marketplace}`.',
    uninstall: 'To uninstall, run `claude plugin uninstall {name}@{marketplace}`.',
  },
  {
    id: 'codex',
    name: 'Codex',
    commands: ['codex plugin marketplace add {repository}', 'codex plugin add {name}@{marketplace}'],
    link: null,
    signIn: 'Run `codex mcp login {name}`.',
    update: 'To update, run `codex plugin marketplace upgrade {marketplace}`.',
    uninstall: 'To uninstall, run `codex plugin remove {name}@{marketplace}`.',
  },
])

export function readSource(root, overrides = {}) {
  const source = {
    ...JSON.parse(readText(root, 'source/mawsom.json')),
    skill: readText(root, 'source/skill.md'),
  }
  checkUnicode(source)
  const nameLine = `name: ${source.name}`
  if (overrides.serverUrl !== undefined) source.serverUrl = overrides.serverUrl
  if (overrides.name !== undefined) source.name = source.marketplace = overrides.name
  checkServerUrl(source.serverUrl, overrides.dev === true)
  if (typeof source.name !== 'string' || source.name.length > 64 || !NAME.test(source.name)) {
    throw new Error(`name must match ${NAME} and have at most 64 characters: ${source.name}`)
  }
  for (const field of ['version', 'description', 'marketplace', 'repository', 'owner', 'license']) {
    if (typeof source[field] !== 'string') throw new Error(`${field} must be a string, written in double quotes in source/mawsom.json`)
  }
  checkApps(source.apps)
  checkTested(source.tested)
  checkSkill(source.skill, nameLine)
  return source
}

function readText(root, path) {
  const bytes = readFileSync(join(root, path))
  const text = bytes.toString('utf8')
  if (!isUtf8(bytes) || text.startsWith('\uFEFF')) throw new Error(`${path} must be saved as UTF-8 without a byte-order mark`)
  return text
}

function checkUnicode(fields, prefix = '') {
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string' && !value.isWellFormed()) throw new Error(`${prefix}${key} must be well-formed Unicode, with no lone surrogate such as \\ud800`)
    if (typeof value === 'object' && value !== null) checkUnicode(value, `${prefix}${key}.`)
  }
}

function checkServerUrl(serverUrl, dev) {
  const url = URL.canParse(serverUrl) ? new URL(serverUrl) : null
  if (url === null || url.href !== `${url.origin}/mcp`) {
    throw new Error('serverUrl must be an origin followed by /mcp, with no query, fragment, user or password')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HTTP.includes(url.hostname))) {
    throw new Error('serverUrl must use https, or http with localhost or 127.0.0.1 in a --dev build')
  }
  if (!dev && isLoopback(url.hostname)) throw new Error('serverUrl names a loopback host, which only a --dev build may use')
  if (serverUrl !== url.href) throw new Error(`serverUrl must be written as ${url.href}, the form that the generated files carry`)
}

function isLoopback(hostname) {
  const host = hostname.replace(/^\[(.*)\]$/, '$1')
  const family = isIP(host)
  return family === 0 ? /^(?:.+\.)?localhost\.?$/.test(host) : LOOPBACK.check(host, `ipv${family}`)
}

function checkApps(apps) {
  const ids = APPS.map((app) => app.id)
  const given = Object.keys(apps ?? {})
  for (const id of ids) {
    if (!given.includes(id)) throw new Error(`apps lacks ${id}`)
  }
  for (const id of given) {
    if (!ids.includes(id)) throw new Error(`apps names ${id}, which isn't one of ${ids.join(', ')}`)
    if (!STATES.includes(apps[id])) throw new Error(`apps gives ${id} the state ${apps[id]}, which isn't one of ${STATES.join(', ')}`)
  }
}

function checkSkill(skill, nameLine) {
  const [frontmatter, eol] = FRONTMATTER.exec(skill) ?? []
  if (frontmatter === undefined) throw new Error('skill: source/skill.md must start with frontmatter between --- lines')
  const head = `---${eol}${nameLine}${eol}`
  if (!frontmatter.startsWith(head)) {
    throw new Error(`skill: write ${nameLine} alone on the first line of the frontmatter in source/skill.md, with the line ending of the --- line above it`)
  }
  if (frontmatter.match(NAME_KEY).length !== 1) throw new Error(`skill: name the skill only once in the frontmatter of source/skill.md, as ${nameLine}`)
  if (!NAME_ENDS.test(frontmatter.slice(head.length))) {
    throw new Error(`skill: start the field after ${nameLine} in the first column of source/skill.md, so that the name ends on its line`)
  }
  if (!/\S[^\S\r\n]*\r?\n$/.test(skill)) throw new Error('skill: end source/skill.md with exactly one line break, after its last line of text')
}

function checkTested(tested) {
  if (typeof tested !== 'object' || tested === null || Array.isArray(tested)) {
    throw new Error('tested must be an object that maps each app to its record, written as {} before any app has one')
  }
  for (const [id, record] of Object.entries(tested)) {
    const missing = ['app', 'plugin', 'date'].find((field) => typeof record?.[field] !== 'string' || record[field] === '')
    if (missing !== undefined) throw new Error(`tested.${id} needs a non-empty ${missing}`)
  }
}

export function description(source) {
  const names = approved(source).map((app) => app.name)
  return names.length === 0 ? 'Mawsom plugins for coding agents' : `Mawsom plugins for ${new Intl.ListFormat('en').format(names)}`
}

export function render(source, readme) {
  const manifest = {
    name: source.name,
    version: source.version,
    description: source.description,
    author: {name: source.owner},
    homepage: `${new URL(source.serverUrl).origin}/account/agents`,
    repository: `https://github.com/${source.repository}`,
    license: source.license,
    keywords: ['mawsom', 'tickets', 'mcp'],
  }
  const catalog = (folder) => ({
    name: source.marketplace,
    owner: {name: source.owner},
    metadata: {description: source.description, version: source.version},
    plugins: [{name: source.name, description: source.description, version: source.version, source: folder}],
  })
  const skill = skillCopy(source)
  return new Map([
    ['.github/plugin/marketplace.json', json(catalog('./plugins/agent-plugins'))],
    ['.claude-plugin/marketplace.json', json(catalog('./plugins/claude'))],
    ['.agents/plugins/marketplace.json', json({
      name: source.marketplace,
      interface: {displayName: 'Mawsom'},
      plugins: [{
        name: source.name,
        source: {source: 'local', path: './plugins/agent-plugins'},
        policy: {installation: 'AVAILABLE', authentication: 'ON_USE'},
        category: 'Productivity',
      }],
    })],
    ['plugins/agent-plugins/plugin.json', json({$schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', ...manifest})],
    ['plugins/agent-plugins/mcp.json', json({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: {[source.name]: {type: 'streamable-http', url: source.serverUrl}},
    })],
    [`plugins/agent-plugins/skills/${source.name}/SKILL.md`, skill],
    ['plugins/claude/.claude-plugin/plugin.json', json(manifest)],
    ['plugins/claude/.mcp.json', json({mcpServers: {[source.name]: {type: 'http', url: source.serverUrl}}})],
    [`plugins/claude/skills/${source.name}/SKILL.md`, skill],
    ['README.md', withInstallSection(readme, installSection(source))],
  ])
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`

const approved = (source) => APPS.filter((app) => source.apps[app.id] === 'approved')

function skillCopy(source) {
  const [, eol] = FRONTMATTER.exec(source.skill)
  return [
    source.skill.replace(/(?<=^---\r?\nname: )[^\r\n]*/, source.name),
    '## Sign in',
    '',
    `Mawsom's address is \`${source.serverUrl}\`. The person signs in once, in the browser window that their app opens.`,
    '',
  ].join(eol)
}

function stepsFor(app, source) {
  const fill = (template, encode = String) => template.replace(/\{(name|marketplace|repository)\}/g, (_, key) => encode(source[key]))
  return {
    ...app,
    commands: app.commands.map((command) => fill(command)),
    link: app.link && fill(app.link, (value) => encodeURIComponent(encodeURIComponent(value))),
    signIn: fill(app.signIn),
    update: fill(app.update),
    uninstall: fill(app.uninstall),
  }
}

function installSection(source) {
  const apps = approved(source).map((app) => stepsFor(app, source))
  if (apps.length === 0) {
    return [
      '## Install',
      '',
      `No app has passed Mawsom's install and sign-in checks yet. Until one does, you can add \`${source.serverUrl}\` to your app as a remote MCP server.`,
    ].join('\n')
  }
  const tested = apps.filter((app) => source.tested[app.id]).map((app) => {
    const {app: version, plugin, date} = source.tested[app.id]
    return `${app.name} ${version} and plugin ${plugin} on ${date}`
  })
  return [
    '## Install',
    '',
    "Install the plugin with your app's steps below. You sign in once, in the browser window that your app opens.",
    ...apps.flatMap((app) => [
      '',
      `### ${app.name}`,
      '',
      ...(app.link ? [`[Install the plugin in ${app.name}](${app.link}).`] : ['Install the plugin from a terminal:', '', '```sh', ...app.commands, '```']),
      '',
      `Then sign in. ${app.signIn}`,
    ]),
    '',
    '## Update or uninstall',
    '',
    ...apps.map((app) => `- **${app.name}.** ${app.update} ${app.uninstall}`),
    ...(tested.length > 0 ? ['', `Tested with ${tested.join(', ')}.`] : []),
  ].join('\n')
}

function withInstallSection(readme, section) {
  const start = readme.indexOf(START)
  const end = readme.indexOf(END, start)
  if (start === -1 || end === -1) throw new Error(`README.md needs ${START}, then ${END}`)
  return `${readme.slice(0, start + START.length)}\n${section}\n${readme.slice(end)}`
}

const realPath = (path) => (existsSync(path) ? realpathSync(path) : join(realPath(dirname(path)), basename(path)))

function outputFolder(dir) {
  const target = resolve(dir)
  const path = relative(realPath(ROOT), realPath(target))
  if (!(path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path))) {
    throw new Error(`--out must be outside the repository: ${target}`)
  }
  if (lstatSync(target, {throwIfNoEntry: false}) !== undefined && !(statSync(target, {throwIfNoEntry: false})?.isDirectory() && readdirSync(target).length === 0)) {
    throw new Error(`--out must be a new or empty folder: ${target}`)
  }
  return target
}

function main(args) {
  const {values} = parseArgs({
    args,
    options: {
      check: {type: 'boolean'},
      description: {type: 'boolean'},
      dev: {type: 'boolean'},
      server: {type: 'string'},
      name: {type: 'string'},
      out: {type: 'string'},
    },
  })
  const local = ['dev', 'server', 'name', 'out'].filter((option) => values[option] !== undefined)
  if (values.check || values.description) {
    if (local.length > 0 || (values.check && values.description)) throw new Error('--check and --description each run alone')
  } else if (local.length > 0 && values.out === undefined) {
    throw new Error('--dev, --server and --name build into --out <dir>, a folder outside the repository')
  }
  const source = readSource(ROOT, {serverUrl: values.server, name: values.name, dev: values.dev})
  if (values.description) {
    console.log(description(source))
    return
  }
  const files = render(source, readText(ROOT, 'README.md'))
  if (values.check) {
    const stale = [...files].flatMap(([path, text]) => {
      if (!existsSync(join(ROOT, path))) return [`${path} is missing`]
      return readFileSync(join(ROOT, path)).equals(Buffer.from(text)) ? [] : [`${path} differs from what npm run build writes`]
    })
    for (const line of stale) console.error(line)
    if (stale.length > 0) process.exitCode = 1
    return
  }
  let dir = ROOT
  if (values.out !== undefined) {
    dir = outputFolder(values.out)
    files.delete('README.md')
  }
  for (const [path, text] of files) {
    mkdirSync(dirname(join(dir, path)), {recursive: true})
    writeFileSync(join(dir, path), text)
  }
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
