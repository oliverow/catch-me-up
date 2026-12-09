// catch-me-up: a pane that keeps a live catch-up summary of the session.
// After each turn that used a tool, Haiku folds the messages added since the
// last update into the previous summary (a rolling update). With the
// update_on_turn setting off, that happens only when asked: /catch-me-up,
// Refresh and Rebuild.

const PANE = 'catch-me-up'
const MODEL = 'haiku'
// About how many characters of new messages go to the model in one call. A
// longer backlog, such as after Rebuild, is folded in over several calls.
const CHUNK_CHARS = 100_000
// How many sessions' summaries the store keeps
const KEEP_SESSIONS = 100

// The current session's summary, how many transcript messages it covers, and
// a fingerprint of the last of them
let sessionId = ''
let summary = ''
let covered = 0
let marker = ''
let updatedAt = 0
let status = ''
let running = false
// The update asked for while one was running: null, or its onlyIfWork
let queued = null

// The language of the summary and the pane: the `language` option, else Claude
// Code's `language` setting, else English.
let language = 'English'

// The languages the mod has its own words for, and the values of `language`
// that name each: a code such as `de` or `de-AT`, or the language's name.
const KNOWN = [
  { key: 'en', name: 'English', pattern: /^(en([_-]|$)|english)/i },
  { key: 'de', name: 'German', pattern: /^(de([_-]|$)|german|deutsch)/i },
  { key: 'ru', name: 'Russian', pattern: /^(ru([_-]|$)|russian|русский)/i },
]
const known = (v) => KNOWN.find((l) => l.pattern.test(v.trim()))

// The pane's own words. A language without a table here gets the English ones,
// and so does any string missing from a language's table.
// Hotkeys must be ASCII, so a language whose words don't start with one keeps
// the English keys.
const STRINGS = {
  en: {
    title: 'Catch me up',
    command: 'Open the catch-me-up summary pane',
    commandManual: 'Open the catch-me-up summary pane and bring it up to date',
    refresh: 'Refresh',
    refreshKey: 'r',
    rebuild: 'Rebuild',
    rebuildKey: 'b',
    copy: 'Copy',
    copyKey: 'c',
    copied: 'Summary copied',
    copyFailed: 'Copy failed: ',
    updated: 'Updated',
    none: 'No summary yet',
    updating: 'Updating…',
    failed: 'Update failed: ',
    empty: 'The summary appears after the first turn that uses a tool, or press Refresh.',
    emptyManual: 'No summary yet. Press Refresh to summarize the session so far.',
  },
  de: {
    title: 'Zusammenfassung',
    command: 'Öffnet das Panel mit der laufenden Zusammenfassung',
    commandManual: 'Öffnet das Panel mit der laufenden Zusammenfassung und bringt sie auf den neuesten Stand',
    refresh: 'Aktualisieren',
    refreshKey: 'a',
    rebuild: 'Neu aufbauen',
    rebuildKey: 'n',
    copy: 'Kopieren',
    copyKey: 'k',
    copied: 'Zusammenfassung kopiert',
    copyFailed: 'Kopieren fehlgeschlagen: ',
    updated: 'Aktualisiert',
    none: 'Noch keine Zusammenfassung',
    updating: 'Wird aktualisiert …',
    failed: 'Aktualisierung fehlgeschlagen: ',
    empty: 'Die Zusammenfassung erscheint nach dem ersten Zug, der ein Werkzeug benutzt, oder mit Aktualisieren.',
    emptyManual: 'Noch keine Zusammenfassung. Mit Aktualisieren wird die bisherige Sitzung zusammengefasst.',
  },
  ru: {
    title: 'Сводка',
    command: 'Открыть панель со сводкой сессии',
    commandManual: 'Открыть панель со сводкой сессии и обновить сводку',
    refresh: 'Обновить',
    refreshKey: 'r',
    rebuild: 'Пересобрать',
    rebuildKey: 'b',
    copy: 'Копировать',
    copyKey: 'c',
    copied: 'Сводка скопирована',
    copyFailed: 'Не удалось скопировать: ',
    updated: 'Обновлено',
    none: 'Сводки пока нет',
    updating: 'Обновляется…',
    failed: 'Не удалось обновить: ',
    empty: 'Сводка появится после первого хода, в котором использован инструмент, или нажмите «Обновить».',
    emptyManual: 'Сводки пока нет. Нажмите «Обновить», чтобы подвести итог сессии на этот момент.',
  },
}
const tr = () => ({ ...STRINGS.en, ...STRINGS[known(language)?.key] })

// The five headings of INSTRUCTIONS.md, fixed per language so they read the same on every update
const HEADINGS = {
  de: ['Worum es geht', 'Was ich gemacht habe', 'Was dabei herauskam', 'Aktueller Stand', 'Als Nächstes / wartet auf dich'],
  ru: ['Зачем эта сессия', 'Что сделано', 'Что из этого вышло', 'Текущее состояние', 'Что дальше / что нужно от вас'],
}

async function detectLanguage($, option) {
  const chosen = String(option ?? '').trim()
  if (chosen && chosen.toLowerCase() !== 'auto') return chosen
  try {
    const settings = await $.settings.read()
    if (typeof settings.language === 'string' && settings.language.trim()) return settings.language.trim()
  } catch {
    // No settings: English
  }
  return 'English'
}

// What the system prompt adds for a summary in another language than English
function languageRule() {
  const lang = known(language)
  if (lang?.key === 'en') return ''
  if (HEADINGS[lang?.key]) {
    return (
      'Write the whole summary in ' + lang.name + '. Use these headings instead of the English ones in the instructions, in this order: ' +
      HEADINGS[lang.key].map((h) => '"## ' + h + '"').join(', ') +
      '. Keep file names, paths, commands, code identifiers and proper names as they are.'
    )
  }
  return (
    'Write the whole summary in ' + language + ', the section headings translated too. ' +
    'Keep file names, paths, commands, code identifiers and proper names as they are.'
  )
}

async function load($) {
  sessionId = await $.session.id()
  const saved = await $.store.get('session:' + sessionId)
  summary = saved?.summary ?? ''
  covered = saved?.covered ?? 0
  marker = saved?.marker ?? ''
  updatedAt = saved?.updatedAt ?? 0
  status = ''
  $.ui.invalidate('ui.render')
}

// Store one session's summary. The caller passes the session and the values,
// so a session switch while this awaits can't change what is written where.
async function save($, id, saved) {
  await $.store.set('session:' + id, saved)
  // Most recent first; drop the summaries of the oldest sessions
  const order = [id, ...((await $.store.get('order')) ?? []).filter((other) => other !== id)]
  for (const old of order.slice(KEEP_SESSIONS)) await $.store.delete('session:' + old)
  await $.store.set('order', order.slice(0, KEEP_SESSIONS))
}

const fingerprint = (m) => m.role + '\n' + m.text.slice(0, 200) + '\n' + m.toolUses.map((t) => t.tool_use_id).join(',')

// Claude Code adds system reminders to user messages; they aren't the user's words
const unremind = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()

const clip = (s, n) => (s.length > n ? s.slice(0, n) + ' […]' : s)

function formatMessage(m) {
  const lines = []
  const text = unremind(m.text)
  if (text) lines.push((m.role === 'user' ? 'USER: ' : 'ASSISTANT: ') + clip(text, 4000))
  for (const t of m.toolUses) {
    lines.push(`  [tool ${t.tool}] ${clip(JSON.stringify(t.input), 300)}` + (t.text ? ` → ${clip(t.text, 300)}` : ''))
  }
  return lines.join('\n')
}

async function gitState($) {
  const out = []
  for (const argv of [['git', 'status', '--short'], ['git', 'diff', '--stat'], ['git', 'log', '--oneline', '-n', '5']]) {
    const r = await $.process.run(argv)
    out.push('$ ' + argv.join(' ') + '\n' + ((r.exitCode ? r.stderr : r.stdout).trim() || '(empty)'))
  }
  return out.join('\n\n')
}

async function systemPrompt($) {
  const instructions = await $.fs.read($.plugin.root + '/INSTRUCTIONS.md')
  return [
    'You keep a live catch-up summary of a Claude Code session. It is shown in a narrow side pane and updated as the session goes on.',
    'Follow the instructions below for what to write and how. They were written for a one-off summary by an agent that reads the whole conversation and runs commands. You cannot. You get your previous summary, the messages added since it was written, and the current git state. Write the full updated summary: keep what is still true, rewrite what changed, drop what no longer matters. The previous summary is your only memory of earlier messages, so keep its facts unless the new messages change them.',
    'Put the weight on the high-level context, the motivation, a summary of the method, and the current progress.',
    'Format, overriding the instructions below: the pane is narrow, so every section is a list of "- " bullets, never a paragraph. At most 4 bullets per section, each one or two short lines. Output only the summary Markdown, starting with the first heading.',
    languageRule(),
    '<instructions>\n' + instructions + '\n</instructions>',
  ]
    .filter(Boolean)
    .join('\n\n')
}

// Fold the messages added since the last update into the summary.
// With onlyIfWork, skip when none of them used a tool.
async function update($, onlyIfWork) {
  if (running) {
    queued = (queued ?? true) && onlyIfWork
    return
  }
  running = true
  // /clear, /resume and /branch run load(), which puts another session's
  // summary in place. Once that happened, this update leaves the summary,
  // the status and the store alone.
  const id = sessionId
  const switched = () => sessionId !== id
  try {
    const messages = await $.session.messages()
    if (switched()) return
    // The summary normally ends at message `covered`. Past the newest 4096
    // messages the list slides, and compaction replaces it, so otherwise look
    // for the last message summarized, and start over when it is gone.
    let i =
      covered > 0 && covered <= messages.length && fingerprint(messages[covered - 1]) === marker
        ? covered
        : messages.findLastIndex((m) => fingerprint(m) === marker) + 1
    const fresh = messages.slice(i)
    if (!fresh.length) return
    if (onlyIfWork && !fresh.some((m) => m.toolUses.length)) return

    status = tr().updating
    $.ui.invalidate('ui.render')
    const system = await systemPrompt($)
    const git = await gitState($)

    while (i < messages.length) {
      if (switched()) return
      let chunk = ''
      let end = i
      while (end < messages.length && (end === i || chunk.length < CHUNK_CHARS)) chunk += formatMessage(messages[end++]) + '\n\n'
      const r = await $.model.complete({
        model: MODEL,
        system,
        prompt:
          '<previous_summary>\n' + (summary || '(none yet)') + '\n</previous_summary>\n\n' +
          '<new_messages>\n' + chunk + '</new_messages>\n\n' +
          '<git_state>\n' + git + '\n</git_state>',
        maxTokens: 3000,
      })
      if (!r.isAnswered) throw new Error(r.reason + (r.error ? ` (${r.error})` : ''))
      const now = await $.clock.now()
      // Nothing awaits between this check and save()'s first write
      if (switched()) return
      summary = r.text.trim().slice(0, 10_000)
      covered = i = end
      marker = fingerprint(messages[end - 1])
      updatedAt = now
      await save($, id, { summary, covered, marker, updatedAt })
      $.ui.invalidate('ui.render')
    }
    status = ''
  } catch (err) {
    if (!switched()) status = tr().failed + err.message
  } finally {
    running = false
    $.ui.invalidate('ui.render')
    if (queued !== null) {
      const onlyIfWorkNext = queued
      queued = null
      update($, onlyIfWorkNext)
    }
  }
}

export function register(on, options) {
  // The settings; anything but an explicit false keeps the default (on)
  const openOnStart = options?.open_on_start !== false
  const updateOnTurn = options?.update_on_turn !== false

  on('session.start', async ($, e, next) => {
    language = await detectLanguage($, options?.language)
    await load($)
    await $.command.register({ name: 'catch-me-up', description: updateOnTurn ? tr().command : tr().commandManual, immediate: true })
    // Opened without being asked: the terminal places it only when wide enough.
    // With open_on_start off, only /catch-me-up opens it.
    if (openOnStart) await $.ui.open({ id: PANE, title: tr().title })
    return next(e)
  })

  // /clear, /resume and /branch switch to another session's summary
  on('classic.SessionStart', { source: ['clear', 'resume', 'fork'] }, async ($, e, next) => {
    await load($)
    return next(e)
  })

  on('command.run', { command: 'catch-me-up' }, async ($) => {
    await $.ui.open({ id: PANE, title: tr().title })
    // With update_on_turn off nothing else brings the summary up to date, so
    // opening the pane does. Not awaited, so the pane opens at once.
    if (!updateOnTurn) update($, false)
    return {}
  })

  // With update_on_turn off, no turn calls the model
  if (updateOnTurn) {
    on('turn.complete', async ($, e, next) => {
      // No app shows the pane in a claude -p run. Not awaited, so the turn ends
      // without waiting for the summary.
      if (!e.agentId && (await $.session.surfaces()).length) update($, true)
      return next(e)
    })
  }

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Button, Markdown } = $.ui.resolve(e)
    const s = tr()
    const d = new Date(updatedAt)
    const when = updatedAt ? `${s.updated} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : s.none
    return Box({
      flexDirection: 'column',
      children: [
        Box({
          flexDirection: 'row',
          columnGap: 2,
          children: [
            Button({ key: 'refresh', label: s.refresh, hotkey: s.refreshKey, plain: true, onPress: () => update($, false) }),
            Button({
              key: 'rebuild',
              label: s.rebuild,
              hotkey: s.rebuildKey,
              plain: true,
              onPress: () => {
                if (running) return
                summary = ''
                covered = 0
                marker = ''
                update($, false)
              },
            }),
            Button({
              key: 'copy',
              label: s.copy,
              hotkey: s.copyKey,
              plain: true,
              onPress: async (press) => {
                if (!summary) return
                const r = await $.ui.copy({ text: summary, surface: press.surface })
                $.ui.toast(r.isCopied ? s.copied : s.copyFailed + r.reason)
              },
            }),
            Text({ dimColor: true, children: [status || when] }),
          ],
        }),
        Text({ children: [' '] }),
        summary
          ? Markdown({ key: 'summary', text: summary })
          : Text({ dimColor: true, children: [updateOnTurn ? s.empty : s.emptyManual] }),
      ],
    })
  })
}
