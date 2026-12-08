import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const PANE = { component: 'Pane', requestId: 'catch-me-up', props: { title: 'Catch me up' } } as const

// Answers every call an update makes, and records the description the command
// was registered with and the system prompt each model call was given.
// `language` is Claude Code's own setting, if any.
function stub(on: On, language?: string) {
  const seen = { commands: [] as (string | undefined)[], systemPrompts: [] as string[] }
  mock.store(on)
  mock.clock(on)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('command.register', ($, e) => {
    seen.commands.push(e.description)
    return { value: undefined }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('settings.read', () => ({ value: language ? { language } : {} }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'Fix the login bug', toolUses: [] }] }))
  on('fs.read', () => ({ value: '# Session catch-up — instructions' }))
  on('process.run', () => ({
    value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('model.complete', ($, e) => {
    seen.systemPrompts.push(e.system ?? '')
    return { value: { isAnswered: true, text: '## Why this session\n- a bug', usage: { input_tokens: 1, output_tokens: 1 } } }
  })
  return seen
}

// The pane's buttons as [label, hotkey], and the system prompt of one Refresh
async function paneAndPrompt($: Parameters<Parameters<typeof test>[1]>[0], systemPrompts: string[]) {
  // The mod picks its language as the session starts
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'catch-me-up', surface: 'terminal', ...PANE })
  const buttons = []
  for (const key of ['refresh', 'rebuild', 'copy']) {
    const b = await ui.find({ key })
    buttons.push([b?.props.label, b?.props.hotkey])
  }
  await ui.press({ key: 'refresh' })
  await ui.unmount()
  expect(systemPrompts.length).toBe(1)
  return { buttons, prompt: systemPrompts[0] }
}

describe('summary language', () => {
  test('Russian: Russian labels on the English keys, fixed Russian headings', { options: { language: 'Russian' } }, async ($, on) => {
    const { systemPrompts } = stub(on)
    const { buttons, prompt } = await paneAndPrompt($, systemPrompts)
    expect(buttons).toEqual([
      ['Обновить', 'r'],
      ['Пересобрать', 'b'],
      ['Копировать', 'c'],
    ])
    expect(prompt).toContain('Write the whole summary in Russian. Use these headings')
    expect(prompt).toContain('"## Зачем эта сессия", "## Что сделано", "## Что из этого вышло", "## Текущее состояние", "## Что дальше / что нужно от вас"')
  })

  test("auto with Claude Code's language set to ru-RU: Russian", async ($, on) => {
    const { systemPrompts } = stub(on, 'ru-RU')
    const { buttons, prompt } = await paneAndPrompt($, systemPrompts)
    expect(buttons[0]).toEqual(['Обновить', 'r'])
    expect(prompt).toContain('in Russian')
  })

  test('German: German labels and keys, Copy included, fixed German headings', { options: { language: 'German' } }, async ($, on) => {
    const { systemPrompts } = stub(on)
    const { buttons, prompt } = await paneAndPrompt($, systemPrompts)
    expect(buttons).toEqual([
      ['Aktualisieren', 'a'],
      ['Neu aufbauen', 'n'],
      ['Kopieren', 'k'],
    ])
    expect(prompt).toContain('"## Worum es geht"')
  })

  test('a language without a table: English labels, headings translated by the model', { options: { language: 'Korean' } }, async ($, on) => {
    const { systemPrompts } = stub(on)
    const { buttons, prompt } = await paneAndPrompt($, systemPrompts)
    expect(buttons[2]).toEqual(['Copy', 'c'])
    expect(prompt).toContain('Write the whole summary in Korean, the section headings translated too.')
  })

  test('no language anywhere: English, and the prompt as before the option existed', async ($, on) => {
    const { systemPrompts } = stub(on)
    const { buttons, prompt } = await paneAndPrompt($, systemPrompts)
    expect(buttons).toEqual([
      ['Refresh', 'r'],
      ['Rebuild', 'b'],
      ['Copy', 'c'],
    ])
    expect(prompt).not.toContain('Write the whole summary in')
  })
})

// The command's description and what the pane says before there is a summary,
// with update_on_turn on and off. Each depends on the setting, so each has an
// English string per setting.
const ENGLISH = {
  on: {
    command: 'Open the catch-me-up summary pane',
    empty: 'The summary appears after the first turn that uses a tool, or press Refresh.',
  },
  off: {
    command: 'Open the catch-me-up summary pane and bring it up to date',
    empty: 'No summary yet. Press Refresh to summarize the session so far.',
  },
}

async function commandAndEmpty($: Parameters<Parameters<typeof test>[1]>[0], commands: (string | undefined)[]) {
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'catch-me-up', surface: 'terminal', ...PANE })
  // A Text carries no key; with no summary yet, its message is the pane's last Text
  const empty = (await ui.findAll({ type: 'Text' })).at(-1)?.text
  await ui.unmount()
  expect(commands.length).toBe(1)
  return { command: commands[0], empty }
}

describe('words that depend on update_on_turn', () => {
  for (const setting of ['on', 'off'] as const) {
    const options = { update_on_turn: setting === 'on' }

    test(`English, update_on_turn ${setting}`, { options }, async ($, on) => {
      const { commands } = stub(on)
      expect(await commandAndEmpty($, commands)).toEqual(ENGLISH[setting])
    })

    // A string missing from a language's table must not reach the person as
    // undefined, nor pass for a translation by falling back to English
    for (const language of ['German', 'Russian']) {
      test(`${language}, update_on_turn ${setting}: its own words`, { options: { ...options, language } }, async ($, on) => {
        const { commands } = stub(on)
        const { command, empty } = await commandAndEmpty($, commands)
        for (const [text, english] of [
          [command, ENGLISH[setting].command],
          [empty, ENGLISH[setting].empty],
        ]) {
          expect(typeof text).toBe('string')
          expect(text).not.toContain('undefined')
          expect(text).not.toBe(english)
        }
      })
    }
  }
})
