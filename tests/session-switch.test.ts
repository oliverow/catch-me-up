import { expect, test } from 'claude-code/testing'

// Issue #5: a session switch (/resume, /clear, /branch) while an update is
// running. Each test holds one engine call open with a gate, switches the
// session at that moment, then lets the call go on.

const MESSAGES = [
  { role: 'user', text: 'List the files.', toolUses: [] },
  { role: 'assistant', text: 'Here they are.', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'ls' }, text: 'a b' }] },
]
const B_SAVED = { summary: '## B\n- what session B was about', covered: 7, marker: 'b-marker', updatedAt: 5 }
const A_NEW = '## A\n- what session A just did'

function gate() {
  let open!: () => void
  let reached!: () => void
  const g = {
    armed: false,
    opened: new Promise<void>((r) => (open = r)),
    hit: new Promise<void>((r) => (reached = r)),
    open: () => open(),
    // Called by a stub: waits here if the gate is armed
    pass: async () => {
      if (!g.armed) return
      g.armed = false
      reached()
      await g.opened
    },
  }
  return g
}

// Stand in for the engine; `store` is the mod's store, `writes` every store.set
function engine(on: any) {
  const w = {
    session: 'A',
    store: new Map<string, any>([['session:B', B_SAVED]]),
    writes: [] as [string, string | undefined][],
    model: 0,
    answer: { isAnswered: true, text: A_NEW, usage: { inputTokens: 1, outputTokens: 1 } } as any,
    gates: { messages: gate(), model: gate(), clock: gate(), storeB: gate() },
  }
  on('settings.read', () => ({ value: {} }))
  on('session.id', () => ({ value: w.session }))
  on('session.surfaces', () => ({ value: [{ surface: 'terminal' }] }))
  on('session.messages', async () => {
    await w.gates.messages.pass()
    return { value: MESSAGES }
  })
  on('store.get', async (_: any, e: any) => {
    if (e.key === 'session:B') await w.gates.storeB.pass()
    return { value: w.store.get(e.key) }
  })
  on('store.set', (_: any, e: any) => {
    w.writes.push([e.key, e.value?.summary])
    w.store.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_: any, e: any) => {
    w.store.delete(e.key)
    return { value: undefined }
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('fs.read', () => ({ value: 'instructions' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }))
  on('clock.now', async () => {
    await w.gates.clock.pass()
    return { value: 1000 }
  })
  on('model.complete', async () => {
    w.model++
    await w.gates.model.pass()
    return { value: w.answer }
  })
  on('command.register', () => ({ value: { command: 'catch-me-up' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  on('classic.SessionStart', () => ({}))
  return w
}

const start = ($: any) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const turn = ($: any) => $.turn.complete({ answer: 'Here they are.', durationMs: 1, isAborted: false, turnId: 'x', reason: 'answer' })
const resume = ($: any) => $.classic.SessionStart({ source: 'resume' })
const settle = () => new Promise((r) => setTimeout(r, 200))
// Fails the test instead of hanging when a gate is never reached
const within = (p: Promise<void>, what: string) =>
  Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('never reached: ' + what)), 3000))])

// What the pane shows: the summary's Markdown, and the status/time line
async function pane($: any) {
  const ui = await $.ui.mount({ plugin: 'catch-me-up', surface: 'terminal', component: 'Pane', requestId: 'catch-me-up', props: { title: 'Catch me up' } })
  const md = await ui.find({ key: 'summary' })
  const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text)
  await ui.unmount()
  return { summary: md?.props.text, texts }
}

test('the window in #5: /resume lands while the finished update is saving', async ($, on) => {
  const w = engine(on)
  await start($)
  w.gates.clock.armed = true
  const turning = turn($)
  // The model has answered for A and the update passed its session check
  await within(w.gates.clock.hit, 'clock.now after the model call')
  w.session = 'B'
  w.gates.storeB.armed = true
  const resuming = resume($)
  // load() has set the session to B and is reading B's summary
  await within(w.gates.storeB.hit, "load() reading B's summary")
  w.gates.clock.open()
  await settle()
  w.gates.storeB.open()
  await resuming
  await turning
  await settle()

  // Nothing of A's may be written under B's key
  expect(w.writes.filter(([k]) => k === 'session:B')).toEqual([])
  expect(w.store.get('session:B').summary).toBe(B_SAVED.summary)
  expect((await pane($)).summary).toBe(B_SAVED.summary)
})

test('/resume during the model call: the result is dropped, B untouched (already handled)', async ($, on) => {
  const w = engine(on)
  await start($)
  w.gates.model.armed = true
  const turning = turn($)
  await within(w.gates.model.hit, 'the model call')
  w.session = 'B'
  await resume($)
  w.gates.model.open()
  await turning
  await settle()

  expect(w.writes.filter(([k]) => k === 'session:B')).toEqual([])
  expect(w.store.get('session:B').summary).toBe(B_SAVED.summary)
  const shown = await pane($)
  expect(shown.summary).toBe(B_SAVED.summary)
  expect(shown.texts).not.toContain('Updating…')
})

test('/resume while the messages are read: no stale Updating… in B, no model call', async ($, on) => {
  const w = engine(on)
  await start($)
  w.gates.messages.armed = true
  const turning = turn($)
  await within(w.gates.messages.hit, 'session.messages')
  w.session = 'B'
  await resume($)
  w.gates.messages.open()
  await turning
  await settle()

  const shown = await pane($)
  expect(shown.summary).toBe(B_SAVED.summary)
  expect(shown.texts).not.toContain('Updating…')
  expect(w.model).toBe(0)
})

test('/resume completes while the finished update is saving: B keeps its own time', async ($, on) => {
  const w = engine(on)
  await start($)
  w.gates.clock.armed = true
  const turning = turn($)
  await within(w.gates.clock.hit, 'clock.now after the model call')
  w.session = 'B'
  await resume($)
  w.gates.clock.open()
  await turning
  await settle()

  expect(w.writes.filter(([k]) => k === 'session:B')).toEqual([])
  expect(w.store.get('session:B')).toEqual(B_SAVED)
})

test("/resume during a model call that fails: the error stays out of B's pane", async ($, on) => {
  const w = engine(on)
  w.answer = { isAnswered: false, reason: 'error', error: 'overloaded' }
  await start($)
  w.gates.model.armed = true
  const turning = turn($)
  await within(w.gates.model.hit, 'the model call')
  w.session = 'B'
  await resume($)
  w.gates.model.open()
  await turning
  await settle()

  const shown = await pane($)
  expect(shown.summary).toBe(B_SAVED.summary)
  expect(shown.texts.some((t: string) => t.startsWith('Update failed'))).toBe(false)
})
