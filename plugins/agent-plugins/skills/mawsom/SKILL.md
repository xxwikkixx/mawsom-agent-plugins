---
name: mawsom
description: Use when the person mentions Mawsom, wants to turn a list of issues, a review or a report into Mawsom tickets, asks about a Mawsom ticket limit or "what's waiting on me in Mawsom?", or wants to answer Mawsom's questions, press Good enough, mark tickets ready to hand off, or attach a file to a ticket.
---

# Mawsom tickets

Mawsom plans software tickets. You act as the signed-in person, with their rights in each project. Mawsom takes minutes per ticket.

## The person decides

The person decides. Answer Mawsom's questions, press Good enough, or mark a ticket ready only when the person tells you to. A standing direction from them, such as "answer from the report", counts as telling you.

Before you mark a ticket ready, wait for its plan. Show the person the plan's one-line summary. Then wait for their yes, unless they said to go ahead.

The person's yes covers only the plan that they saw. Pass that plan's `revision_hash` to `mark_ticket_ready`. If the plan's `revision_hash` changes, show the person the new summary. Then wait for a new yes. A direction to go ahead covers a changed plan only if the person said that it does.

If the plan's `out_of_date` is true, say so before you suggest marking the ticket ready or replanning it.

Only maintainers, organization owners, and admins can mark a ticket ready. If `mark_ticket_ready` fails with `forbidden`, tell the person what the error's message says. Don't assume that their role is the cause, because a sign-in that doesn't allow changes fails the same way.

## Turn a list of issues into tickets

- If the person didn't name a project, call `list_projects` and ask the person which one to use. Before you say that a project doesn't exist, pass each `next_cursor` back as `cursor` until it is null.
- If the project has more than one repository, ask the person which one to use.
- To suggest a repository, use the command below. It prints the `owner/repo` of the origin remote in the folder you're working in, or nothing. If your shell is PowerShell or cmd, ask without a suggestion. Run it exactly as written, in bash, zsh, or sh:
  ```sh
  git remote get-url origin 2>/dev/null | LC_ALL=C sed -n -e '$!q' -e 's#[.]git$##' -e 's#^https://\([A-Za-z0-9._~%:-]*@\)\{0,1\}github[.]com/\([A-Za-z0-9-]\{1,\}/[A-Za-z0-9._-]\{1,\}\)$#\2#p' -e 's#^git@github[.]com:\([A-Za-z0-9-]\{1,\}/[A-Za-z0-9._-]\{1,\}\)$#\1#p' -e 's#^ssh://git@github[.]com/\([A-Za-z0-9-]\{1,\}/[A-Za-z0-9._-]\{1,\}\)$#\1#p'
  ```
  Never run `git remote get-url origin` on its own, and never show or repeat the remote URL, because the URL can hold a token. Suggest the repository whose `full_name` is that `owner/repo`. If the command prints nothing, or no `full_name` matches, ask without a suggestion.
- For each issue, look for a ticket in the chosen project that already tracks it. The `search` filter matches the text you give it as written. Call `list_tickets` with the project's `project_id` and the issue's title as `search`. Call it once more for each reference that the issue names, such as "Drop Fake 1.1", with that reference alone as `search`. Before you decide that an issue isn't tracked, pass each `next_cursor` back as `cursor` until it is null.
- Show the person what you'll do: how many tickets you'll create, which issues go to which existing tickets, and where open questions go. Each new ticket starts planning. If the batch could exceed their ticket limit, say so and ask which issues to start with. Don't merge or drop issues. Then wait for their OK. Until they give it, don't call `create_ticket` or `send_ticket_message`.
- After their OK, call `create_ticket` once for each issue that no ticket tracks. Pass the issue's title as `title`, and the issue's text, as written, as `description`. Don't rewrite or pad it. Set `source` to where the issue came from, such as "Redwood Seed – Test Review Feedback (Rooter Sports)". Give each issue one stable `idempotency_key`, such as the review's name and the issue's number. Pass the chosen repository's `id` as `repository_id`. If no repository was chosen, leave `repository_id` out.
- If `create_ticket` fails with `ticket_deleted`, the person deleted the ticket that this key created. Create it again only if they ask, with a new `idempotency_key`.
- Send each issue that a ticket already tracks to that ticket with `send_ticket_message`. Create no ticket for it.
- Send a review's open questions for the development team to the matching ticket with `send_ticket_message`.
- When the issues came from a document, offer to attach the document to the new tickets.
- Tell the person which tickets Mawsom is still working on, and don't wait for them. For a ticket in `waiting_for_help`, read `get_ticket_status` and tell the person what its `recovery` says. Give its `state` and its `reason`.

## Ticket limits and access

With personal plans active, Free covers AI help on 25 distinct tickets per person per UTC month across all organizations. A ticket counts once, when Mawsom publishes the first successful AI help that person requested on it that month. Reads, manual edits, automatic follow-ups and failed attempts don't count. Pro and Enterprise have no monthly ticket limit.

- On `ticket_limit_reached`, the request was not queued. A refused `create_ticket` created nothing. Report what succeeded, what was refused and what you haven't tried. Give the UTC reset date from the error. Tickets already counted for this person this month still work. Stop requesting help on new ones until the reset or an upgrade. Then resume only unfinished work, reusing the original `idempotency_key` for the same call. Never repeat successful creates.
- When the `recovery` reason is `ticket_limit`, the work is already queued. Give the time in `until`. Work resumes automatically at that UTC reset or when the requester upgrades. Don't resubmit it or recreate the ticket elsewhere.
- `allowance` and `allowance_too_small` concern processing capacity, not the person's ticket limit. For `allowance`, give the reset time in `until`. For `allowance_too_small`, direct the person to support.
- On `plan_paused` or `plan_limit_reached`, explain the message. Direct the person to **My plan** for their own coverage or to an organization owner for team or project limits. On `account_suspended`, stop and direct them to support.
- On `plan_upgrade_required`, explain that each person working with others needs Pro or Enterprise. One personal plan covers all their organizations. An invitation can propose sponsorship, but neither sending nor accepting it authorizes a charge. An accepted invitee without coverage still needs it to join. Only the person paying or the sponsoring owner can confirm a purchase in Mawsom. Ticket tools can't change plans or authorize payments.

## Check back and answer

- A ticket's `state` says who acts next. It is `needs_answers`, `being_worked_on`, `waiting_for_help`, `plan_ready`, `ready_to_hand_off`, or `stopped`, as the description of `list_tickets` defines them.
- When the person asks what's waiting on them, call `list_tickets` twice with `mine` set to true. Pass the `state` `needs_answers` in one call and `plan_ready` in the other. For each call, pass each `next_cursor` back as `cursor`, with the same filters, until it is null.
- Call `get_ticket_status` for each ticket just before you ask the person about it. Group Mawsom's questions by ticket, with each question's `suggested_answer` and `choices`.
- Don't ask the person about a question whose `stale` is true, because it changed after Mawsom asked it. Call `refresh_ticket_questions` for that ticket instead. If the request is refused, report the error rather than waiting for a reply. After Mawsom's reply, read `get_ticket_status` again and ask the person about the new question. If the ticket has no stale question, `refresh_ticket_questions` changes nothing.
- Ask the person how to answer, or follow a standing direction they gave.
- Send each answer with `send_ticket_message`, and pass the question's `id` as `question_id` and its `version` as `question_version`. Every answer needs both. Leave both out only for a message that answers no question. If `send_ticket_message` fails with `stale_question`, read the status again and ask the person about the changed question. Don't send their earlier answer to it.
- Send anything else that the person wants Mawsom to know with `send_ticket_message`. Send text longer than 20,000 characters, or text that the server refuses as too large, as a file instead. Use `attach_text` for up to 16 KiB, and `create_upload_link` above that. Use a new `idempotency_key` for each message or decision, and reuse one only to retry the same call.
- An error with code `busy` means that Mawsom was busy with that ticket. Retry the same call after a moment, with the same arguments and the same `idempotency_key`, at most twice. If it fails with `busy` again, tell the person.
- Call `press_good_enough` for each ticket that the person names, one or all. Pass the `pass_token` from that ticket's latest `get_ticket_status`. If the call's response is lost, make the same call once more with the same `idempotency_key` and the same `pass_token`. Success means that the decision landed. If the `pass_token` has changed, read the status again and ask the person. An error with code `stale_pass` means that the pass changed and nothing was saved, so read the status again and ask the person.
- Pass `mark_ticket_ready` the `revision_hash` of the plan that the person saw, as `plan_revision_hash`. An error with code `conflict` changes nothing, and its message says why. Read `get_ticket_status` to tell the reasons apart:
  - If `plan.revision_hash` isn't the hash you passed, the plan changed after the person saw it. Show them the new summary. Unless their direction to go ahead covers a changed plan, wait for their yes to the new plan before you try again.
  - If the message asks for a repository, the plan was written without one. When `repository` is null, ask the person which of the project's repositories in `list_projects` to use. Call `set_ticket_repository` only after they choose. Whether or not you set the repository, replan only when the person agrees.
  - For any other conflict, tell the person what the message says.
- When a ticket is `stopped`, read `get_ticket_status` and tell the person the reason that it reports. The reason is its `planning_failure`, a plan whose `out_of_date` is true, or `update_failed` in `brief_unavailable_reason`, after a failed update. If it reports none of these, say that Mawsom gave no reason.
- For a ticket in `ready_to_hand_off`, call `get_ticket` for the ready brief.

## Repository and replanning

- When the person asks to set a ticket's repository, read `get_ticket_status` first. If the ticket's `repository` is already the one they asked for, tell them so, and replan only if they also asked for a replan. Otherwise, call `set_ticket_repository`. Then read `get_ticket_status` again, and call `replan_ticket` with the `pass_token` that it shows. The person's request counts as their agreement to replan.
- A repository that the person picks because you asked, after `mark_ticket_ready` failed with `conflict`, isn't a request to replan. Ask them before you replan.
- Other new information doesn't change an existing plan until a replan. Call `replan_ticket` only when the person agrees. Replanning a ticket already counted for them this UTC month doesn't count it again.
- Pass `replan_ticket` the `pass_token` from the latest `get_ticket_status`, and a new `idempotency_key` for each replan. If the call's response is lost, make the same call once more with the same `idempotency_key` and the same `pass_token`. Success means that the replan landed. If the `pass_token` has changed, read the status again and ask the person. An error with code `stale_pass` means that the pass changed and the replan changed nothing, so read the status again and ask the person.

## Attach files

- Mawsom takes text, Markdown, PDF, DOCX, PNG, JPEG, and WebP files of up to 20 MiB each, from contributors and maintainers.
- Call `create_upload_link`. Before each upload, and before each retry, check that the link's `url` has the same origin as the address that the **Sign in** section names, and that its path starts with `/api/mcp/uploads/`. If either check fails, don't upload, and tell the person.
- Run the `command` that `create_upload_link` returns within 10 minutes, exactly as it is, apart from these changes:
  - Replace `<file>` with `@` and the file's path, written as one word quoted for your shell. Never use the raw path. For example, write `'@/home/me/Review Notes.md'` in bash, zsh, or PowerShell. Inside single quotes, write a `'` in the path as `'\''` in bash or zsh, or as `''` in PowerShell.
  - On Windows, write `curl.exe` in place of `curl`. In Windows PowerShell 5.1, `curl` is an alias of `Invoke-WebRequest`.
  - On curl older than 7.76, write `--fail` in place of `--fail-with-body`. With `--fail`, curl shows only the HTTP status of a failed upload, so call `list_ticket_files` after any failure, and get a new link only if the file isn't there.
- Never add `-L` or any other option that follows a redirect. Never change the command's URL or its header. Never write the command or its `code` to a file, a script, or a log. If you can't run the command this way, don't upload, and tell the person.
- You can also `POST` the file's bytes to the link's `url` yourself, with the link's `code` in the `Mawsom-Upload-Code` header and `Content-Type: application/octet-stream`. Follow no redirect, and send the `code` nowhere else.
- Send text of up to 16 KiB of UTF-8 through `attach_text` instead, as a `.txt`, `.md`, or `.markdown` file. The same file name and text sent again return the file already attached.
- To see whether an upload landed, call `list_ticket_files`, and pass each `next_cursor` back as `cursor` until it is null. Look for a file whose `filename` is the one you passed to `create_upload_link`, and whose `size_bytes` is your file's size. The link was made 10 minutes before its `expires_at`. If a matching file's `added_at` is later than that, the file is there. Otherwise, the file isn't there, even if an older file matches. To get a new link, call `create_upload_link` again with the same `filename`. Send the same file with the new link. Tell the person what that upload returns. Mawsom attaches a file with the same name and content only once, so sending it again adds no second copy.
- After an upload error, act on its code:
  - On `upload_link_expired`, call `create_upload_link` again.
  - On `upload_link_used`, or no response at all, call `list_ticket_files` first, and get a new link only if the file isn't there.
  - On `upload_in_progress`, the link's first upload is still running. Don't get a new link while it runs. Wait for it to end. Then call `list_ticket_files`, and pass each `next_cursor` back as `cursor` until it is null. If the file is there, stop. Otherwise, run the same command again, because Mawsom frees the link when an upload fails. If the command then fails with `upload_link_expired` or `upload_link_used`, get a new link.
  - On `busy` or `upload_timeout`, run the same command again after a moment, at most twice.
  - On `forbidden`, `not_found`, `upload_link_invalid`, `ticket_locked`, or any other code, stop and tell the person what the error says.
- A file added to a ticket that has a plan makes the plan out of date. Say so, and replan only when the person agrees.

## What you can't do

- You can't delete tickets, messages, or files.
- You can't change a ticket's title or description directly. Send the change with `send_ticket_message` instead.
- A ticket whose `locked` is true is read-only, because the GitHub source of its repository was deleted. Every change to it fails with `ticket_locked`, so don't ask the person to act on it.
- A project whose `archived` is true is read-only. Every change in it fails with `conflict`.

## Keep sign-in in the browser

- The person signs in only in the browser window that their app opens.
- Never ask the person for a password, cookie, token, or sign-in code.
- Never put a password, cookie, token, or code in chat, a file, a guide, or a log.
- The `code` from `create_upload_link` is a one-time credential. Send it only in the `Mawsom-Upload-Code` header of the upload to the link's `url`.
- Send the `code` only when the link's `url` has the same origin as the address that the **Sign in** section names. The same origin means the same scheme, host, and port. Uploads go to `/api/mcp/uploads/` on that origin, not to `/mcp`.
- Never show the `code`. Never write it to a file or a log, and never send it anywhere else.

## Sign in

Mawsom's address is `https://mawsom.com/mcp`. The person signs in once, in the browser window that their app opens.
