import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {APPS, readSource} from './build.mjs'
import {withoutGitVariables} from './git-env.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const contract = JSON.parse(readFileSync(join(root, 'contract/mawsom-server.json'), 'utf8'))
const {name: NAME, serverUrl} = readSource(root)
const skill = readFileSync(join(root, `plugins/agent-plugins/skills/${NAME}/SKILL.md`), 'utf8')
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/

function bodyStart(text) {
  const match = FRONTMATTER.exec(text)
  assert.ok(match, 'the skill starts with frontmatter')
  return match[0].length
}

const body = skill.slice(bodyStart(skill))
const codeSpans = (text) => [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1])

const SERVER_NAMES = new Set(contract.error_codes)
function addNames(schema) {
  if (schema === null || typeof schema !== 'object') return
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties') for (const property of Object.keys(value)) SERVER_NAMES.add(property)
    if (key === 'enum') for (const option of value) SERVER_NAMES.add(String(option))
    addNames(value)
  }
}
for (const tool of contract.tools) {
  SERVER_NAMES.add(tool.name)
  addNames(tool.inputSchema)
  addNames(tool.outputSchema)
}

// Each bullet, nested ones included, and each paragraph of the body, as offsets into the text. A bullet starts after
// its "- " and runs to the next item, blank line or heading.
function blocks(text) {
  const found = []
  let current = null
  let at = bodyStart(text)
  for (const line of text.slice(at).split(/(?<=\n)/)) {
    const content = line.replace(/\r?\n$/, '')
    const bullet = /^\s*- /.exec(content)
    const prose = content.trim() !== '' && !content.startsWith('#')
    if (bullet) found.push((current = {start: at + bullet[0].length, end: at + content.length}))
    else if (!prose) current = null
    else if (current) current.end = at + content.length
    else found.push((current = {start: at, end: at + content.length}))
    at += line.length
  }
  return found
}

// The first bullet or paragraph that holds every token.
function holding(text, ...tokens) {
  const block = blocks(text).find(({start, end}) => tokens.every((token) => text.slice(start, end).includes(token)))
  assert.ok(block, `no bullet or paragraph holds ${tokens.join(' and ')}`)
  return block
}

function paragraph(text, ...tokens) {
  const {start, end} = holding(text, ...tokens)
  return text.slice(start, end)
}

function breakRule(text, at, wrong) {
  const {start, end} = holding(text, ...[at].flat())
  return `${text.slice(0, start)}${wrong}${text.slice(end)}`
}

function section(text, heading) {
  const lines = text.slice(bodyStart(text)).split(/\r?\n/)
  const level = (line) => /^(#+) /.exec(line)?.[1].length ?? Infinity
  const at = lines.findIndex((line) => level(line) !== Infinity && line.replace(/^#+ /, '') === heading)
  assert.ok(at >= 0, `no heading ${heading}`)
  const end = lines.findIndex((line, index) => index > at && level(line) <= level(lines[at]))
  return lines.slice(at + 1, end === -1 ? undefined : end).join('\n')
}

function inOrder(text, phrases) {
  let from = 0
  for (const phrase of phrases) {
    const at = text.indexOf(phrase, from)
    assert.ok(at >= 0, `missing, or out of order: ${phrase}`)
    from = at + phrase.length
  }
}

function after(text, token) {
  const at = text.indexOf(token)
  assert.ok(at >= 0, `missing ${token}`)
  return text.slice(at)
}

function namesOnlyTheServer(text) {
  const words = text.slice(bodyStart(text))
  for (const word of words.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? []) {
    assert.ok(SERVER_NAMES.has(word), `the Mawsom server has no ${word}`)
  }
  for (const span of codeSpans(words).filter((span) => /^[a-z][a-z0-9_]*$/.test(span))) {
    assert.ok(SERVER_NAMES.has(span) || ['true', 'false', 'null', 'curl', NAME].includes(span), `the Mawsom server has no ${span}`)
  }
}

// What the skill's repository command must print for each origin remote. It prints owner/repo only when the remote is
// one line, and that line is https://[user@]github.com/OWNER/REPO[.git], git@github.com:OWNER/REPO[.git] or
// ssh://git@github.com/OWNER/REPO[.git]. It prints nothing for any other remote. Several remotes hold a token. null is a
// folder with no origin remote.
const REMOTES = [
  ['https://github.com/owner/repo.git', 'owner/repo'],
  ['https://github.com/owner/repo', 'owner/repo'],
  ['https://ghp_SECRET@github.com/owner/repo', 'owner/repo'],
  ['https://x-access-token:ghp_SECRET@github.com/owner/repo.git', 'owner/repo'],
  ['git@github.com:owner/repo.git', 'owner/repo'],
  ['git@github.com:owner/repo', 'owner/repo'],
  ['ssh://git@github.com/owner/repo', 'owner/repo'],
  ['ssh://git@github.com/My-Org/my_repo.v2.git', 'My-Org/my_repo.v2'],
  ['https://github.com/owner', ''],
  ['https://github.com/owner/repo/', ''],
  ['https://github.com/owner/repo?access_token=ghp_SECRET', ''],
  ['https://github.com/owner/repo?ref=/ghp_SECRET/x', ''],
  ['https://github.com/owner/repo#ghp_SECRET', ''],
  ['ssh://git@github.com:22/owner/repo.git', ''],
  ['http://github.com/owner/repo', ''],
  ['https://github.com.evil.example/owner/repo', ''],
  ['https://evil.example/github.com/owner/repo', ''],
  ['https://evil.example/x@github.com/owner/repo', ''],
  ['https://oauth2:ghp_SECRET@gitlab.example.com/group/project', ''],
  ['https://ghp_SECRET@github.com', ''],
  ['/srv/git/ghp_SECRET/repo', ''],
  // [A-Za-z] matches é in en_US.UTF-8, so the command sets LC_ALL=C
  ['https://github.com/own\u00e9r/repo', ''],
  // sed reads one line at a time, so one line of a longer remote can match on its own
  ['https://github.com/owner/repo\nghp_SECRET', ''],
  ['ghp_SECRET\nhttps://github.com/owner/repo', ''],
  ['https://github.com/owner/repo\n', ''],
  [null, ''],
]

// The caller's environment without its GIT_ variables, and without the global and system git config, whose insteadOf
// rules can rewrite a remote.
const gitEnv = (env) => ({...withoutGitVariables(env), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'})

// Runs the shell command in a new Git repository once for each origin remote in REMOTES, and returns what it prints.
function remoteOutputs(command, callerEnv = process.env) {
  const env = gitEnv(callerEnv)
  const dir = mkdtempSync(join(tmpdir(), 'mawsom-remote-'))
  try {
    const git = (...args) => spawnSync('git', args, {cwd: dir, env, encoding: 'utf8'})
    assert.equal(git('init', '-q').status, 0)
    return REMOTES.map(([url]) => {
      git('remote', 'remove', 'origin')
      if (url !== null) assert.equal(git('remote', 'add', 'origin', url).status, 0)
      return spawnSync('sh', ['-c', command], {cwd: dir, env, encoding: 'utf8'}).stdout
    })
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

// The repository bullet with another command, or with other words about running git remote get-url origin.
const suggest = (command, own = 'Never run `git remote get-url origin` on its own') => [
  "To suggest a repository, use the command below. It prints the `owner/repo` of the origin remote in the folder you're working in, or nothing. If your shell is PowerShell or cmd, ask without a suggestion. Run it exactly as written, in bash, zsh, or sh:",
  '  ```sh',
  `  ${command}`,
  '  ```',
  `  ${own}, and never show or repeat the remote URL, because the URL can hold a token. Suggest the repository whose \`full_name\` is that \`owner/repo\`. If the command prints nothing, or no \`full_name\` matches, ask without a suggestion.`,
].join('\n')
const REMOTE_COMMAND = String.raw`git remote get-url origin 2>/dev/null | LC_ALL=C sed -n -e '$!q' -e 's#[.]git$##' -e 's#^https://\([A-Za-z0-9._~%:-]*@\)\{0,1\}github[.]com/\([A-Za-z0-9-]\{1,\}/[A-Za-z0-9._-]\{1,\}\)$#\2#p' -e 's#^git@github[.]com:\([A-Za-z0-9-]\{1,\}/[A-Za-z0-9._-]\{1,\}\)$#\1#p' -e 's#^ssh://git@github[.]com/\([A-Za-z0-9-]\{1,\}/[A-Za-z0-9._-]\{1,\}\)$#\1#p'`
// Commands that print owner/repo for some other URL, or print more than owner/repo.
const WRONG_COMMANDS = [
  // the last two path parts of any URL
  String.raw`git remote get-url origin 2>/dev/null | sed -nE -e 's#/$##' -e 's#[.]git$##' -e 's#^.*[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$#\1#p'`,
  // no $ after the repository, so the rest of the URL follows owner/repo
  REMOTE_COMMAND.replaceAll(String.raw`\{1,\}\)$#`, String.raw`\{1,\}\)#`),
  // any host in place of github.com
  REMOTE_COMMAND.replaceAll('github[.]com', '[A-Za-z0-9.-]\\{1,\\}'),
  // the user part, which can hold a token, before owner/repo
  REMOTE_COMMAND.replace(String.raw`#\2#p`, String.raw`#\1\2#p`),
  // each line on its own, so a line of a longer remote prints owner/repo
  REMOTE_COMMAND.replace(String.raw` -e '$!q'`, ''),
  // the first line only
  REMOTE_COMMAND.replace(`'$!q'`, `'1!q'`),
  // the last line only
  REMOTE_COMMAND.replace(`'$!q'`, `'$!d'`),
]

// The two calls that take a pass_token, and how the skill's bullet for each begins. Rules 4 and 5 hold for both.
const PASS_CALLS = [
  ['`press_good_enough`', 'Call `press_good_enough` for each ticket that the person names, one or all. Pass the `pass_token` from that ticket\'s latest `get_ticket_status`.'],
  ['`replan_ticket`', 'Pass `replan_ticket` the `pass_token` from the latest `get_ticket_status`, and a new `idempotency_key` for each replan.'],
]
// A wrong copy of each call's bullet: its beginning, then the wrong text.
const forEachPassCall = (wrong) => PASS_CALLS.map(([, begins]) => ({at: begins, text: `${begins} ${wrong}`}))
// The skill's bullet on whether an upload landed, with one meaning changed.
const landed = (from, to) => paragraph(skill, 'whether an upload landed').replace(from, to)
// The upload_in_progress bullet as the server's own advice has it, and a copy of it with one meaning changed.
const IN_PROGRESS = "On `upload_in_progress`, the link's first upload is still running. Don't get a new link while it runs. Wait for it to end. Then call `list_ticket_files`, and pass each `next_cursor` back as `cursor` until it is null. If the file is there, stop. Otherwise, run the same command again, because Mawsom frees the link when an upload fails. If the command then fails with `upload_link_expired` or `upload_link_used`, get a new link."
const inProgress = (from, to) => IN_PROGRESS.replace(from, to)

// Each check throws when the skill breaks its rule. Each wrong copy replaces the bullet that holds the rule's tokens, or
// the tokens that the copy names. It reverses one meaning and keeps every other phrase that the check looks for.
const RULES = [
  {
    name: 'rule 1',
    at: 'one-line summary',
    check(text) {
      const rule = paragraph(text, 'one-line summary')
      inOrder(rule, ['one-line summary', 'yes', 'go ahead'])
      assert.match(rule, /wait for (the person's|their) yes/i)
      assert.doesNotMatch(rule, /(don't|do not|never) wait/i)
    },
    wrong: ["Show its one-line summary and mark it ready. Don't wait for their yes, because they said to go ahead before."],
  },
  {
    name: 'rule 2',
    at: '`out_of_date`',
    check(text) {
      assert.match(paragraph(text, '`out_of_date`'), /say so before/i)
    },
    wrong: ["If the plan's `out_of_date` is true, suggest marking it ready before you say so."],
  },
  {
    name: 'rule 3',
    at: '`busy`',
    check(text) {
      inOrder(paragraph(text, '`busy`'), ['same arguments', 'same `idempotency_key`', 'at most twice'])
    },
    wrong: ['On `busy`, retry with the same arguments and a new `idempotency_key`, at most twice.'],
  },
  {
    name: 'rule 4',
    at: '`stale_pass`',
    check(text) {
      for (const [call] of PASS_CALLS) {
        const rule = after(paragraph(text, call, '`stale_pass`'), '`stale_pass`')
        inOrder(rule, ['status again', 'ask the person'])
        assert.doesNotMatch(rule, /\b(call|retry|send)\b/i, call)
      }
    },
    wrong: [
      'On `stale_pass`, read the status again, ask the person, and retry with the same `pass_token`.',
      ...forEachPassCall('On `stale_pass`, read the status again, ask the person, and retry with the same `pass_token`.'),
    ],
  },
  {
    name: 'rule 5',
    at: 'response is lost',
    check(text) {
      for (const [call] of PASS_CALLS) {
        const rule = paragraph(text, call, 'response is lost')
        inOrder(after(rule, 'response is lost'), ['once more', 'same `idempotency_key`', 'same `pass_token`'])
        const changed = after(rule, '`pass_token` has changed')
        inOrder(changed, ['status again', 'ask the person'])
        assert.doesNotMatch(changed, /\b(call|retry|send)\b/i, call)
      }
    },
    wrong: [
      'If its response is lost, call it once more with the same `idempotency_key` and the new `pass_token`. If the `pass_token` has changed, read the status again and ask the person.',
      'If its response is lost, call it once more with a new `idempotency_key` and the same `pass_token`. If the `pass_token` has changed, read the status again and ask the person.',
      'If its response is lost, call it once more with the same `idempotency_key` and the same `pass_token`. If the `pass_token` has changed, read the status again, ask the person, then call it once more with the same `idempotency_key` and the new `pass_token`.',
      ...[
        'If its response is lost, call it once more with the same `idempotency_key` and the new `pass_token`. If the `pass_token` has changed, read the status again and ask the person.',
        'If its response is lost, call it once more with a new `idempotency_key` and the same `pass_token`. If the `pass_token` has changed, read the status again and ask the person.',
        'If its response is lost, call it once more with the same `idempotency_key` and the same `pass_token`. If the `pass_token` has changed, read the status again, ask the person, then call it once more with the same `idempotency_key` and the new `pass_token`.',
      ].flatMap(forEachPassCall),
    ],
  },
  {
    name: 'rule 6',
    at: '`refresh_ticket_questions`',
    check(text) {
      const rule = paragraph(text, '`refresh_ticket_questions`')
      inOrder(rule, ['`stale`', '`refresh_ticket_questions`', '`get_ticket_status` again'])
      assert.match(rule, /(don't|do not|never) ask the person about a question whose `stale`/i)
    },
    wrong: ['Ask the person about a question whose `stale` is true, then call `refresh_ticket_questions` and read `get_ticket_status` again.'],
  },
  {
    name: 'rule 7',
    at: '`stale_question`',
    check(text) {
      const rule = paragraph(text, '`stale_question`')
      inOrder(rule, ['`stale_question`', 'ask the person', 'earlier answer'])
      assert.match(rule, /(don't|do not|never) send their earlier answer/i)
    },
    wrong: ['On `stale_question`, ask the person about the changed question, then send their earlier answer.'],
  },
  {
    name: 'rule 8',
    at: '`upload_link_used`',
    check(text) {
      assert.match(paragraph(text, '`upload_link_used`'), /`list_ticket_files` first, and get a new link only if the file isn't there/i)
    },
    wrong: ['On `upload_link_used`, call `list_ticket_files` first, and get a new link only if the file is there.'],
  },
  {
    name: 'rule 9',
    at: '`upload_in_progress`',
    check(text) {
      const rule = paragraph(text, '`upload_in_progress`')
      assert.match(rule, /(don't|do not|never) get a new link while it runs/i)
      // the server's own advice runs the same command again, so the skill never rules out the old link
      assert.doesNotMatch(rule, /(don't|do not|never) wait|old link/i)
      inOrder(rule, [
        'still running',
        'Wait for it to end.',
        'Then call `list_ticket_files`, and pass each `next_cursor` back as `cursor` until it is null.',
        'If the file is there, stop.',
        'Otherwise, run the same command again, because Mawsom frees the link when an upload fails.',
        'If the command then fails with `upload_link_expired` or `upload_link_used`, get a new link.',
      ])
    },
    wrong: [
      "On `upload_in_progress`, the first upload is still running, so get a new link while it runs, then call `list_ticket_files`, and run the same command again if the file isn't there.",
      // never the old link, against the server's advice
      "On `upload_in_progress`, the link's first upload is still running. Don't get a new link while it runs. Wait for it to end. Then call `list_ticket_files`, and get a new link only if the file isn't there. Never use the old link again, because the first upload may have used it.",
      inProgress('Otherwise, run the same command again, because Mawsom frees the link when an upload fails.', 'Otherwise, get a new link, because the first upload may have used this one.'),
      inProgress('Wait for it to end. Then call', "Don't wait for it to end. Then call"),
      inProgress('and pass each `next_cursor` back as `cursor` until it is null.', 'and read its first page.'),
      inProgress('If the file is there, stop. Otherwise, run the same command again,', 'Whether or not the file is there, run the same command again,'),
      inProgress('`upload_link_used`, get a new link.', '`upload_link_used`, run it again.'),
    ],
  },
  {
    name: 'only upload_in_progress runs the same command after the file list',
    at: '`upload_link_used`',
    check(text) {
      const bullets = section(text, 'Attach files').split(/\n(?=\s*- )/)
        .filter((bullet) => bullet.includes('`list_ticket_files`') && !bullet.includes('On `upload_in_progress`'))
      assert.ok(bullets.length > 1, 'bullets that call list_ticket_files')
      for (const bullet of bullets) assert.doesNotMatch(bullet, /same command|same link/i)
      assert.match(paragraph(text, 'curl shows only the HTTP status'), /call `list_ticket_files` after any failure, and get a new link only if the file isn't there\./)
    },
    wrong: [
      "On `upload_link_used`, or no response at all, call `list_ticket_files` first, and get a new link only if the file isn't there. After no response at all, run the same command again first.",
      {at: 'curl shows only the HTTP status', text: "On curl older than 7.76, write `--fail` in place of `--fail-with-body`. With `--fail`, curl shows only the HTTP status of a failed upload, so call `list_ticket_files` after any failure, and run the same command again if the file isn't there."},
      // no step after the file list
      {at: 'curl shows only the HTTP status', text: 'On curl older than 7.76, write `--fail` in place of `--fail-with-body`. With `--fail`, curl shows only the HTTP status of a failed upload, so call `list_ticket_files` after any failure.'},
    ],
  },
  {
    name: 'rule 10',
    at: 'asks for a repository',
    check(text) {
      const rule = paragraph(text, 'asks for a repository')
      inOrder(rule, ['`list_projects`', '`set_ticket_repository` only after they choose', 'agrees'])
      assert.match(rule, /replan only when the person agrees\./)
    },
    wrong: [
      'If the message asks for a repository, read `list_projects`, call `set_ticket_repository` with the one that matches the git remote, tell the person after they choose, and replan unless the person agrees otherwise.',
      "If the message asks for a repository, the plan was written without one. When `repository` is null, ask the person which of the project's repositories in `list_projects` to use. Call `set_ticket_repository` only after they choose. Whether or not you set the repository, replan whether or not the person agrees.",
    ],
  },
  {
    name: 'nothing changes before the OK',
    at: '`search` filter',
    check(text) {
      // no create_ticket or send_ticket_message before the bullet that waits for the OK, and none until the OK
      const preview = holding(text, 'how many tickets')
      const before = text.slice(text.indexOf('## Turn a list of issues into tickets'), preview.start)
      assert.doesNotMatch(before, /`(create_ticket|send_ticket_message)`/)
      assert.match(text.slice(preview.start, preview.end), /wait for their OK\. Until they give it, don't call `create_ticket` or `send_ticket_message`\./)
    },
    wrong: [
      'Before you create a ticket for an issue, look for a ticket in the chosen project that already tracks it. The `search` filter matches the text you give it as written. Call `list_tickets` with the project\'s `project_id` and the issue\'s title as `search`. Call it once more for each reference that the issue names, such as "Drop Fake 1.1", with that reference alone as `search`. Before you decide that an issue isn\'t tracked, pass each `next_cursor` back as `cursor` until it is null. Send an issue that is already tracked to its ticket with `send_ticket_message`, and create no ticket for it.',
      {at: 'how many tickets', text: "Show the person what you'll do: how many tickets you'll create, which issues go to which existing tickets, and where open questions go. Then wait for their OK. Until they give it, don't call `create_ticket`. Send each issue that a ticket already tracks to that ticket with `send_ticket_message` right away."},
    ],
  },
  {
    name: 'personal ticket limits distinguish a refusal from work already queued',
    at: '`ticket_limit_reached`',
    check(text) {
      const free = paragraph(text, '25 distinct tickets')
      assert.match(free, /per person.*UTC month/i)
      assert.match(free, /first successful AI/i)
      const refused = paragraph(text, '`ticket_limit_reached`')
      assert.match(refused, /not queued/i)
      assert.match(refused, /already counted/i)
      const waiting = paragraph(text, '`ticket_limit`')
      assert.match(waiting, /already queued/i)
      assert.match(waiting, /`until`/)
      assert.match(waiting, /don't (retry|resubmit|recreate)/i)
    },
    wrong: [
      'On `ticket_limit_reached`, the request is already queued. Work already counted can continue.',
      {at: '`ticket_limit`', text: 'With `ticket_limit`, the work is already queued. Retry at `until`.'},
      {at: '25 distinct tickets', text: 'Free includes 25 distinct tickets per organization each UTC month, on first successful AI help.'},
    ],
  },
  {
    name: 'a yes covers one plan',
    at: 'covers only the plan',
    check(text) {
      const rule = paragraph(text, 'covers only the plan')
      assert.match(rule, /yes covers only the plan that they saw\./)
      inOrder(rule, ['`revision_hash` changes', 'new summary', 'wait for a new yes'])
      assert.doesNotMatch(rule, /(don't|do not|never|without) wait/i)
      assert.match(rule, /go ahead covers a changed plan only if the person said that it does\./)
      const retry = paragraph(text, "isn't the hash you passed")
      inOrder(retry, ['new summary', 'wait for their yes to the new plan before you try again'])
      assert.doesNotMatch(retry, /(don't|do not|never|without) wait/i)
    },
    wrong: [
      "The person's yes covers only the plan that they saw, and any plan after it. Pass the plan's latest `revision_hash` to `mark_ticket_ready`. If the plan's `revision_hash` changes, show the person the new summary. Then wait for a new yes. A direction to go ahead covers a changed plan only if the person said that it does.",
      "The person's yes covers only the plan that they saw. Pass that plan's `revision_hash` to `mark_ticket_ready`. If the plan's `revision_hash` changes, show the person the new summary. Don't wait for a new yes. A direction to go ahead covers a changed plan only if the person said that it does.",
      "The person's yes covers only the plan that they saw. Pass that plan's `revision_hash` to `mark_ticket_ready`. If the plan's `revision_hash` changes, show the person the new summary. Then wait for a new yes. A direction to go ahead covers a changed plan unless the person said that it doesn't.",
      {at: "isn't the hash you passed", text: 'If `plan.revision_hash` isn\'t the hash you passed, the plan changed after the person saw it. Show them the new summary before you try again.'},
      {at: "isn't the hash you passed", text: "If `plan.revision_hash` isn't the hash you passed, the plan changed after the person saw it. Show them the new summary, and try again with the new hash. Don't wait for their yes to the new plan before you try again."},
    ],
  },
  {
    name: 'the remote URL stays out of the transcript',
    at: 'To suggest a repository',
    check(text) {
      const rule = paragraph(text, 'To suggest a repository')
      const command = /```sh\n\s*(.+)\n\s*```/.exec(rule)?.[1]
      assert.ok(command, 'the repository bullet holds a sh command')
      assert.deepEqual(remoteOutputs(command), REMOTES.map(([, slug]) => (slug ? `${slug}\n` : '')))
      assert.match(rule, /If your shell is PowerShell or cmd, ask without a suggestion\./)
      assert.match(rule, /Never run `git remote get-url origin` on its own, and never show or repeat the remote URL/)
    },
    wrong: [
      'To suggest a repository, run `git remote get-url origin` in the folder you\'re working in. Reduce that URL to `owner/repo`. Drop the scheme, any user name or token, the host, and a final `.git`. For example, `https://github.com/owner/repo.git`, `git@github.com:owner/repo.git`, and `ssh://git@github.com/owner/repo` each become `owner/repo`. Never show or repeat the remote URL, because it can hold a token. Suggest the repository whose `full_name` is that `owner/repo`. If none matches, ask without a suggestion.',
      suggest("git remote get-url origin | sed -E 's#[.]git$##'"),
      suggest("git remote get-url origin 2>/dev/null | sed -E -e 's#/$##' -e 's#[.]git$##' -e 's#^.*[:/]([^/]+/[^/]+)$#\\1#'"),
      suggest(REMOTE_COMMAND, 'You can also run `git remote get-url origin` on its own'),
      suggest(REMOTE_COMMAND).replace('If your shell is PowerShell or cmd, ask without a suggestion.', 'If your shell is PowerShell or cmd, run `git remote get-url origin` and reduce the URL yourself.'),
      ...WRONG_COMMANDS.map((command) => suggest(command)),
    ],
  },
  {
    name: 'the upload code goes only where the command sends it',
    at: '`-L`',
    check(text) {
      // the origin check comes before both ways to upload, and before each retry
      inOrder(section(text, 'Attach files'), ['before each retry', 'Run the `command`', '`POST`'])
      const guard = paragraph(text, 'before each retry')
      assert.match(guard, /^Call `create_upload_link`\. Before each upload, and before each retry, check that the link's `url` has the same origin as the address that the \*\*Sign in\*\* section names/)
      assert.match(guard, /If either check fails, don't upload, and tell the person\./)
      assert.match(paragraph(text, 'Run the `command`'), /exactly as it is, apart from these changes:/)
      const never = paragraph(text, '`-L`')
      assert.match(never, /Never add `-L` or any other option that follows a redirect\./)
      assert.match(never, /Never change the command's URL or its header\./)
      assert.match(never, /Never write the command or its `code` to a file, a script, or a log\./)
      assert.match(never, /If you can't run the command this way, don't upload/)
      assert.match(paragraph(text, '`POST`'), /Follow no redirect, and send the `code` nowhere else\./)
    },
    wrong: [
      "Add `-L`, or any other option that follows a redirect, if the upload answers with one. Never change the command's URL or its header. Never write the command or its `code` to a file, a script, or a log. If you can't run the command this way, don't upload, and tell the person.",
      "Never add `-L` or any other option that follows a redirect. If the command's URL isn't Mawsom's address, change the command's URL or its header to match it. Never write the command or its `code` to a file, a script, or a log. If you can't run the command this way, don't upload, and tell the person.",
      "Never add `-L` or any other option that follows a redirect. Never change the command's URL or its header. Write the command to a script, and run the script, but never write its `code` to a log. If you can't run the command this way, don't upload, and tell the person.",
      {at: 'before each retry', text: "Call `create_upload_link`. Before the first upload, but not before each retry, check that the link's `url` has the same origin as the address that the **Sign in** section names, and that its path starts with `/api/mcp/uploads/`. If either check fails, don't upload, and tell the person."},
      {at: 'before each retry', text: "Call `create_upload_link`. Before each upload, and before each retry, check that the link's `url` has the same origin as the address that the **Sign in** section names, and that its path starts with `/api/mcp/uploads/`. If either check fails, upload anyway, and tell the person afterward."},
      {at: '`POST`', text: "You can also `POST` the file's bytes to the link's `url` yourself, with the link's `code` in the `Mawsom-Upload-Code` header and `Content-Type: application/octet-stream`. Follow a redirect if the server sends one."},
    ],
  },
  {
    name: 'one ticket for each issue that no ticket tracks',
    at: '`create_ticket` once',
    check(text) {
      const rule = paragraph(text, '`create_ticket` once')
      assert.match(rule, /`create_ticket` once for each issue that no ticket tracks\./)
      assert.match(rule, /Pass the chosen repository's `id` as `repository_id`\. If no repository was chosen, leave `repository_id` out\./)
    },
    wrong: [
      'Call `create_ticket` once per numbered issue. Pass the issue\'s title as `title`, and the issue\'s text, as written, as `description`. Don\'t rewrite or pad it. Set `source` to where the issue came from, such as "Redwood Seed – Test Review Feedback (Rooter Sports)". Give each issue one stable `idempotency_key`, such as the review\'s name and the issue\'s number. Pass the chosen repository\'s `id` as `repository_id`.',
      'After their OK, call `create_ticket` once for each issue that no ticket tracks. Pass the issue\'s title as `title`, and the issue\'s text, as written, as `description`. Don\'t rewrite or pad it. Set `source` to where the issue came from, such as "Redwood Seed – Test Review Feedback (Rooter Sports)". Give each issue one stable `idempotency_key`, such as the review\'s name and the issue\'s number. Pass the chosen repository\'s `id` as `repository_id`. If no repository was chosen, pass the first one that `list_projects` lists.',
    ],
  },
  {
    name: 'forbidden gives its own reason',
    at: '`forbidden`',
    check(text) {
      const rule = paragraph(text, '`forbidden`')
      assert.match(rule, /If `mark_ticket_ready` fails with `forbidden`, tell the person what the error's message says\./)
      assert.match(rule, /Don't assume that their role is the cause/)
    },
    wrong: [
      "Only maintainers, organization owners, and admins can mark a ticket ready. If `mark_ticket_ready` fails with `forbidden`, tell the person that their role can't mark tickets ready.",
      "Only maintainers, organization owners, and admins can mark a ticket ready. If `mark_ticket_ready` fails with `forbidden`, tell the person what the error's message says. Assume that their role is the cause, whatever the message says.",
    ],
  },
  {
    name: 'an answer names its question',
    at: '`question_version`',
    check(text) {
      const rule = paragraph(text, '`question_version`')
      assert.match(rule, /Every answer needs both\. Leave both out only for a message that answers no question\./)
      assert.doesNotMatch(rule, /both or neither/i)
    },
    wrong: [
      "Send each answer with `send_ticket_message`. Pass the question's `id` as `question_id` and its `version` as `question_version`. Pass both or neither. If `send_ticket_message` fails with `stale_question`, read the status again and ask the person about the changed question. Don't send their earlier answer to it.",
      "Send each answer with `send_ticket_message`, and pass the question's `id` as `question_id` and its `version` as `question_version`. Every answer needs both. Leave both out only for a message that answers no question, or for an answer whose `version` you don't have. If `send_ticket_message` fails with `stale_question`, read the status again and ask the person about the changed question. Don't send their earlier answer to it.",
    ],
  },
  {
    name: 'a stopped ticket gives the reason that Mawsom reports',
    at: 'is `stopped`',
    check(text) {
      const rule = paragraph(text, 'is `stopped`')
      inOrder(rule, ['`planning_failure`', '`out_of_date`', '`update_failed`', '`brief_unavailable_reason`'])
      assert.match(rule, /If it reports none of these, say that Mawsom gave no reason\./)
    },
    wrong: [
      'When a ticket is `stopped`, read `get_ticket_status` and tell the person why. The reason is its `planning_failure`, or a plan whose `out_of_date` is true.',
      'When a ticket is `stopped`, read `get_ticket_status` and tell the person the reason that it reports. The reason is its `planning_failure`, a plan whose `out_of_date` is true, or `update_failed` in `brief_unavailable_reason`, after a failed update. If it reports none of these, say that the plan went out of date.',
    ],
  },
  {
    name: 'the same repository needs no replan',
    at: "asks to set a ticket's repository",
    check(text) {
      const rule = paragraph(text, "asks to set a ticket's repository")
      inOrder(rule, ['`get_ticket_status` first', '`set_ticket_repository`', '`replan_ticket`'])
      assert.match(rule, /If the ticket's `repository` is already the one they asked for, tell them so, and replan only if they also asked for a replan\./)
    },
    wrong: [
      "When the person asks to set a ticket's repository, call `set_ticket_repository`. Then read `get_ticket_status`, and call `replan_ticket` with the `pass_token` that it shows. The person's request counts as their agreement to replan.",
      "When the person asks to set a ticket's repository, read `get_ticket_status` first. If the ticket's `repository` is already the one they asked for, tell them so, and replan anyway, because they asked. Otherwise, call `set_ticket_repository`. Then read `get_ticket_status` again, and call `replan_ticket` with the `pass_token` that it shows. The person's request counts as their agreement to replan.",
    ],
  },
  {
    name: 'the file list shows whether this upload landed',
    at: 'whether an upload landed',
    check(text) {
      const rule = paragraph(text, 'whether an upload landed')
      assert.match(rule, /call `list_ticket_files`, and pass each `next_cursor` back as `cursor` until it is null\./)
      assert.match(rule, /Look for a file whose `filename` is the one you passed to `create_upload_link`, and whose `size_bytes` is your file's size\./)
      const minutes = contract.upload.link_seconds / 60
      assert.ok(rule.includes(`The link was made ${minutes} minutes before its \`expires_at\`.`), 'when the link was made')
      assert.match(rule, /If a matching file's `added_at` is later than that, the file is there\./)
      // this upload can't have added a file at the moment the link was made
      assert.doesNotMatch(rule, /no earlier|or later|or after|same (time|moment)/i)
      assert.match(rule, /Otherwise, the file isn't there, even if an older file matches\./)
      inOrder(after(rule, 'Otherwise'), [
        'To get a new link, call `create_upload_link` again with the same `filename`.',
        'Send the same file with the new link.',
        'Tell the person what that upload returns.',
      ])
      assert.doesNotMatch(rule, /\b(don't|do not|never) (get|send|report)\b/i)
    },
    wrong: [
      "To see whether an upload landed, call `list_ticket_files`, and pass each `next_cursor` back as `cursor` until it is null. Look for a file whose `filename` is the one you passed to `create_upload_link`, and whose `size_bytes` is your file's size. If its `added_at` is no earlier than 10 minutes before the link's `expires_at`, the file is there. If no file matches, the file isn't there. If the only match was added earlier, it may be the same file attached before. Then don't report success and don't get a new link. Tell the person what you found.",
      landed('and pass each `next_cursor` back as `cursor` until it is null.', 'and read its first page.'),
      landed("and whose `size_bytes` is your file's size.", 'whatever its `size_bytes`.'),
      landed("If a matching file's `added_at` is later than that, the file is there.", 'If a file matches, whatever its `added_at`, the file is there.'),
      // a file added at the moment the link was made counts
      "To see whether an upload landed, call `list_ticket_files`, and pass each `next_cursor` back as `cursor` until it is null. Look for a file whose `filename` is the one you passed to `create_upload_link`, and whose `size_bytes` is your file's size. The link was made 10 minutes before its `expires_at`. If a matching file's `added_at` is no earlier than that, the file is there. Otherwise, the file isn't there, even if an older file matches. Then call `create_upload_link` again with the same `filename`. Send the same file with the new link. Tell the person what that upload returns. Mawsom attaches a file with the same name and content only once, so sending it again adds no second copy.",
      landed('the file is there.', 'the file is there. So is a file added at the same moment.'),
      landed('even if an older file matches.', 'unless an older file matches.'),
      landed('To get a new link, call `create_upload_link` again with the same `filename`.', 'To get a new link, run the same command again, with the same link.'),
      // a new link after every file-list check, upload_in_progress's too, against the server's advice
      "To see whether an upload landed, call `list_ticket_files`, and pass each `next_cursor` back as `cursor` until it is null. Look for a file whose `filename` is the one you passed to `create_upload_link`, and whose `size_bytes` is your file's size. The link was made 10 minutes before its `expires_at`. If a matching file's `added_at` is later than that, the file is there. Otherwise, the file isn't there, even if an older file matches. Then call `create_upload_link` again with the same `filename`. Send the same file with the new link. Tell the person what that upload returns. Mawsom attaches a file with the same name and content only once, so sending it again adds no second copy.",
      landed('again with the same `filename`.', 'again with a new `filename`.'),
      landed('Send the same file with the new link.', "Don't send the file again."),
      landed('Tell the person what that upload returns.', 'Tell the person that the file is attached, whatever that upload returns.'),
    ],
  },
  {
    name: "the upload code goes only to Mawsom's origin, in its header",
    at: 'one-time credential',
    check(text) {
      const rules = section(text, 'Keep sign-in in the browser')
      const header = `\`${contract.upload.header}\``
      assert.ok(rules.includes(`Send it only in the ${header} header of the upload to the link's \`url\`.`), 'only in its header')
      assert.match(rules, /Send the `code` only when the link's `url` has the same origin as the address that the \*\*Sign in\*\* section names\. The same origin means the same scheme, host, and port\./)
      assert.match(rules, /Never show the `code`\. Never write it to a file or a log, and never send it anywhere else\./)
      const put = /\bnever put [^.]*\./i.exec(rules)?.[0] ?? ''
      for (const place of ['chat', 'file', 'log']) assert.match(put, new RegExp(`\\b${place}\\b`), `never put a secret in a ${place}`)
    },
    wrong: [
      "The `code` from `create_upload_link` is a one-time credential. Send it only in the `Mawsom-Upload-Code` header of the upload to the link's `url`, or as its `code` query parameter when a header won't do.",
      {at: 'Send the `code` only when', text: "Send the `code` only when the link's `url` has the same origin as the address that the **Sign in** section names, or the origin that a redirect from it names. The same origin means the same scheme, host, and port. Uploads go to `/api/mcp/uploads/` on that origin, not to `/mcp`."},
      {at: 'Send the `code` only when', text: "Send the `code` only when the link's `url` has the same origin as the address that the **Sign in** section names. The same origin means the same host, whatever the scheme and port. Uploads go to `/api/mcp/uploads/` on that origin, not to `/mcp`."},
      {at: 'Never show the `code`', text: 'Never show the `code`. You can write it to a file or a log to retry later, but never send it anywhere else.'},
      {at: 'Never put', text: 'Never put a password, cookie, token, or code in chat or a guide.'},
    ],
  },
]

test('the snapshot records one Mawsom commit and the whole contract', () => {
  // mawsom_sha matches /^[0-9a-f]{40}$/; tools is non-empty, and each tool has a name, a description,
  // an inputSchema, an outputSchema and annotations
  assert.match(contract.mawsom_sha, /^[0-9a-f]{40}$/)
  assert.ok(contract.tools.length > 0)
  for (const tool of contract.tools) {
    for (const key of ['name', 'description', 'inputSchema', 'outputSchema', 'annotations']) assert.ok(tool[key], `${tool.name} ${key}`)
  }
  // instructions includes person_decides; every tool description ends with person_decides
  assert.ok(contract.instructions.includes(contract.person_decides))
  for (const tool of contract.tools) assert.ok(tool.description.endsWith(contract.person_decides), tool.name)
  // upload.command includes upload.header and '<file>'; guided_error_codes is a subset of error_codes
  assert.ok(contract.upload.command.includes(contract.upload.header))
  assert.ok(contract.upload.command.includes('<file>'))
  for (const code of contract.guided_error_codes) assert.ok(contract.error_codes.includes(code), code)
})

test('the skill says the person decides, word for word', () => {
  // the body includes contract.person_decides
  assert.ok(body.includes(contract.person_decides))
})

test('the skill names only tools, parameters and values the Mawsom server has', () => {
  // every word of the body that matches /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/, in a code span or not, is in SERVER_NAMES
  // every code span whose whole text matches /^[a-z][a-z0-9_]*$/ is in SERVER_NAMES, or is true, false, null, curl or
  // readSource(root).name
  namesOnlyTheServer(skill)
  // the same check fails on a copy of the skill with `list_ticket` in place of `list_tickets`, and on one that adds the
  // made-up code `upload_failed`
  assert.throws(() => namesOnlyTheServer(skill.replaceAll('list_tickets', 'list_ticket')), assert.AssertionError)
  assert.throws(() => namesOnlyTheServer(`${skill}\nOn \`upload_failed\`, stop.\n`), assert.AssertionError)
})

test('the skill covers every tool, state and error code the server tells agents about', () => {
  const spans = new Set(codeSpans(body))
  // every tool in contract.tools appears in a code span, except record_ticket_clarification and get_ticket_update,
  // plan 1's tools for amending a ready ticket, which this workflow doesn't use
  for (const {name} of contract.tools) {
    if (!['record_ticket_clarification', 'get_ticket_update'].includes(name)) assert.ok(spans.has(name), name)
  }
  // every value of the enum that list_tickets' state parameter allows appears in a code span
  const state = contract.tools.find(({name}) => name === 'list_tickets').inputSchema.properties.state
  const states = state.anyOf?.find((option) => option.enum)?.enum ?? state.enum
  assert.ok(states?.length > 0, 'list_tickets takes a state from an enum')
  for (const value of states) assert.ok(spans.has(value), value)
  // every code in contract.guided_error_codes appears in a code span
  for (const code of contract.guided_error_codes) assert.ok(spans.has(code), code)
})

test('the skill follows its rules, and each wrong-advice copy breaks its rule', () => {
  // each check passes on the skill, and throws on breakRule(skill, <its tokens>, <each of its wrong copies>)
  for (const rule of RULES) {
    assert.doesNotThrow(() => rule.check(skill), rule.name)
    for (const copy of rule.wrong) {
      const {at, text} = typeof copy === 'string' ? {at: rule.at, text: copy} : copy
      assert.throws(() => rule.check(breakRule(skill, at, text)), assert.AssertionError, `${rule.name}: ${text}`)
    }
  }
  // paragraph(skill, '`upload_link_expired`') includes '`create_upload_link` again'
  assert.ok(paragraph(skill, '`upload_link_expired`').includes('`create_upload_link` again'))
  // paragraph(skill, '`waiting_for_help`') includes '`recovery`'
  assert.ok(paragraph(skill, '`waiting_for_help`').includes('`recovery`'))
})

test("the remote fixtures run git only in their own repository, whatever the caller's GIT_ variables say", () => {
  const caller = mkdtempSync(join(tmpdir(), 'mawsom-caller-'))
  try {
    const git = (...args) => spawnSync('git', ['-C', caller, ...args], {env: gitEnv(process.env), encoding: 'utf8'})
    assert.equal(git('init', '-q').status, 0)
    assert.equal(git('remote', 'add', 'origin', 'https://github.com/caller/checkout.git').status, 0)
    // a git hook, or git -c, runs the tests with variables like these
    const outputs = remoteOutputs('git remote get-url origin', {
      ...process.env,
      GIT_DIR: join(caller, '.git'),
      GIT_WORK_TREE: caller,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.https://example.invalid/.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://github.com/',
    })
    assert.equal(git('remote', 'get-url', 'origin').stdout, 'https://github.com/caller/checkout.git\n', "the caller's origin")
    assert.deepEqual(outputs, REMOTES.map(([url]) => (url === null ? '' : `${url}\n`)))
  } finally {
    rmSync(caller, {recursive: true, force: true})
  }
})

test("the skill keeps the spec's ticket rules", () => {
  // includes 'how many', 'as written', 'open questions for the development team', 'standing direction', 'offer to
  // attach', 'curl.exe', 'Invoke-WebRequest', '<file>', "can't delete", 'owner/repo' and '`next_cursor`'
  for (const phrase of [
    'how many', 'as written', 'open questions for the development team', 'standing direction', 'offer to attach',
    'curl.exe', 'Invoke-WebRequest', '<file>', "can't delete", 'owner/repo', '`next_cursor`',
  ]) {
    assert.ok(body.includes(phrase), phrase)
  }
  // the bullet that reads the git remote says never to show or repeat its URL, which can hold a token
  assert.match(paragraph(skill, '`git remote get-url origin`'), /never show or repeat the remote URL/i)
  // and the limits, taken from the snapshot: '20 MiB', '16 KiB of UTF-8', 'within 10 minutes' and '20,000 characters'
  const text = contract.tools.find(({name}) => name === 'send_ticket_message').inputSchema.properties.text
  for (const phrase of [
    `${contract.upload.max_file_bytes / 2 ** 20} MiB`,
    `${contract.upload.max_inline_text_bytes / 2 ** 10} KiB of UTF-8`,
    `within ${contract.upload.link_seconds / 60} minutes`,
    `${text.maxLength.toLocaleString('en-US')} characters`,
  ]) {
    assert.ok(body.includes(phrase), phrase)
  }
})

test('the skill keeps sign-in in the browser and the upload code in its header', () => {
  // section(skill, 'Keep sign-in in the browser') names the browser and says never to ask for, or put in chat, a
  // 'password', 'cookie', 'token' or 'code'
  const text = section(skill, 'Keep sign-in in the browser')
  assert.match(text, /\bbrowser\b/)
  const ask = /\bnever ask [^.]*\./i.exec(text)?.[0] ?? ''
  const put = /\bnever put [^.]*\bchat\b[^.]*\./i.exec(text)?.[0] ?? ''
  for (const secret of ['password', 'cookie', 'token', 'code']) {
    assert.match(ask, new RegExp(`\\b${secret}\\b`), `never ask for a ${secret}`)
    assert.match(put, new RegExp(`\\b${secret}\\b`), `never put a ${secret} in chat`)
  }
  // inOrder(that section, ['`code`', '`' + contract.upload.header + '`', '`url`', 'Sign in'])
  inOrder(text, ['`code`', `\`${contract.upload.header}\``, '`url`', 'Sign in'])
})

test("the skill's name, description and length fit what the apps accept", () => {
  // frontmatter name === 'mawsom'; the description contains 'Mawsom' and has at most 1024 characters;
  // the body has at most 500 lines
  // these checks don't prove that an app loads the skill; Task 7 and Task 10 do
  const [, frontmatter] = FRONTMATTER.exec(skill)
  const field = (key) => new RegExp(`^${key}: (.*)$`, 'm').exec(frontmatter)?.[1]
  assert.equal(field('name'), 'mawsom')
  assert.ok(field('description').includes('Mawsom'))
  assert.ok(field('description').length <= 1024)
  assert.ok(body.split('\n').length <= 500)
})

test("the skill's sign-in section names Mawsom's address and no app", () => {
  // section(skill, 'Sign in') names readSource(root).serverUrl and the browser, and no name from APPS
  const text = section(skill, 'Sign in')
  assert.ok(text.includes(serverUrl))
  assert.match(text, /\bbrowser\b/)
  // so does the whole body: the packaged skill never depends on which apps are approved
  for (const {name} of APPS) {
    assert.ok(!text.toLowerCase().includes(name.toLowerCase()), name)
    assert.ok(!body.toLowerCase().includes(name.toLowerCase()), name)
  }
})
