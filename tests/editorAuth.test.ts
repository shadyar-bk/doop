import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Auth } from '../vscode-extension/src/auth.ts'

const editor = vi.hoisted(() => ({
  origin: '',
  open: vi.fn(),
  input: vi.fn(),
  notify: vi.fn(),
  dispose: vi.fn(),
  cancel: () => {},
}))

vi.mock('vscode', () => ({
  workspace: { getConfiguration: () => ({ get: () => editor.origin }) },
  env: { uriScheme: 'vscode', openExternal: editor.open },
  Uri: { parse: (url: string) => new URL(url) },
  EventEmitter: class {
    fire = vi.fn()
  },
  ProgressLocation: { Notification: 1 },
  window: {
    showInputBox: editor.input,
    showInformationMessage: editor.notify,
    showWarningMessage: editor.notify,
    showErrorMessage: editor.notify,
    withProgress: (_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>) =>
      task(
        {},
        {
          onCancellationRequested(cancel: () => void) {
            editor.cancel = cancel
            return { dispose: editor.dispose }
          },
        },
      ),
  },
}))

const first = 'https://first.test'
const second = 'https://second.test'
const user = { name: 'First', email: 'first@example.test' }
const other = { name: 'Second', email: 'second@example.test' }
const request = vi.fn<typeof fetch>()

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function setup() {
  const keys = new Map([
    ['doop.key:' + first, 'first-key'],
    ['doop.key:' + second, 'second-key'],
  ])
  const users = new Map([
    ['doop.user:' + first, user],
    ['doop.user:' + second, other],
  ])
  const get = vi.fn(async (id: string) => keys.get(id))
  const context = {
    extension: { id: 'doop.doop' },
    secrets: {
      get,
      store: async (id: string, key: string) => keys.set(id, key),
      delete: async (id: string) => keys.delete(id),
    },
    globalState: {
      get: (id: string) => users.get(id),
      update: async (id: string, value: typeof user) => users.set(id, value),
    },
  }
  const auth = new Auth(context as never, { info: vi.fn(), warn: vi.fn() } as never)
  function change(origin = second) {
    editor.origin = origin
    auth.serverChanged()
  }
  function callback() {
    const url = editor.open.mock.lastCall![0] as URL
    auth.handleUri({ path: '/auth', query: 'code=sample&state=' + url.searchParams.get('state') } as never)
  }
  async function checkSecond() {
    expect(await auth.key()).toBe('second-key')
    expect(auth.user()).toEqual(other)
    expect(editor.notify).not.toHaveBeenCalled()
  }
  return { auth, get, change, callback, checkSecond }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.stubGlobal('fetch', request)
  editor.origin = first
  editor.open.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('stores the browser reply on the original server and releases progress', async () => {
  const { auth, callback } = setup()
  request.mockResolvedValue(Response.json({ key: 'fresh-key', user }))
  const result = auth.signIn()
  callback()
  expect(await result).toBe(true)
  expect(await auth.key()).toBe('fresh-key')
  expect(auth.user()).toEqual(user)
  expect(editor.dispose).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['cancel', 'timeout', 'switch'])('releases pending browser sign-in on %s', async (ending) => {
  const { auth, change } = setup()
  const result = auth.signIn()
  await vi.advanceTimersByTimeAsync(0)
  if (ending === 'cancel') editor.cancel()
  if (ending === 'switch') change()
  if (ending === 'timeout') await vi.advanceTimersByTimeAsync(300_000)
  expect(await result).toBe(false)
  expect(request).not.toHaveBeenCalled()
  expect(editor.dispose).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['browser', 'manual', 'sign-out', 'ticket', 'revoked'])('discards a late %s response', async (operation) => {
  const { auth, callback, change, checkSecond } = setup()
  const reply = deferred<Response>()
  request.mockReturnValue(reply.promise)
  editor.input.mockResolvedValue('first-key')
  function start() {
    if (operation === 'manual') return auth.useAgentKey()
    if (operation === 'sign-out') return auth.signOut()
    if (operation === 'browser') {
      const result = auth.signIn()
      callback()
      return result
    }
    return auth.embedTicket()
  }
  const result = start()
  await vi.advanceTimersByTimeAsync(0)
  expect(request.mock.calls[0]?.[0]).toEqual(expect.stringMatching(/^https:\/\/first\.test\//))
  change()
  reply.resolve(
    Response.json({ key: 'late-key', user, ticket: 'late-ticket' }, { status: operation === 'revoked' ? 401 : 200 }),
  )
  const answer = await result
  if (operation === 'ticket' || operation === 'revoked') expect(answer).toEqual({ signedOut: true })
  if (operation === 'browser' || operation === 'manual') expect(answer).toBe(false)
  await checkSecond()
})

it('never sends a pasted key to a newly selected server', async () => {
  const { auth, change, checkSecond } = setup()
  const input = deferred<string>()
  editor.input.mockReturnValue(input.promise)
  const result = auth.useAgentKey()
  change()
  input.resolve('first-key')
  expect(await result).toBe(false)
  expect(request).not.toHaveBeenCalled()
  await checkSecond()
})

it('discards a pending key read even after switching back', async () => {
  const { auth, get, change } = setup()
  const read = deferred<string>()
  get.mockReturnValueOnce(read.promise)
  const result = auth.key()
  change()
  change(first)
  read.resolve('old-key')
  expect(await result).toBeUndefined()
})

it('uses a manual key for tickets and signs out on the same server', async () => {
  const { auth } = setup()
  editor.input.mockResolvedValue('manual-key')
  request
    .mockResolvedValueOnce(Response.json({ user }))
    .mockResolvedValueOnce(Response.json({ ticket: 'fresh', user }))
    .mockResolvedValueOnce(Response.json({}))
  expect(await auth.useAgentKey()).toBe(true)
  expect(await auth.embedTicket()).toEqual({ ticket: 'fresh' })
  await auth.signOut()
  expect(await auth.key()).toBeUndefined()
  expect(auth.user()).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(3)
  for (const [url, options] of request.mock.calls) {
    expect(String(url).startsWith(first + '/')).toBe(true)
    expect(options?.headers).toMatchObject({ authorization: 'Bearer manual-key' })
  }
})

it('cancels during exchange without storing a later reply', async () => {
  const { auth, callback } = setup()
  const reply = deferred<Response>()
  request.mockReturnValue(reply.promise)
  const result = auth.signIn()
  callback()
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledTimes(1)
  editor.cancel()
  expect(await result).toBe(false)
  reply.resolve(Response.json({ key: 'late', user }))
  await vi.advanceTimersByTimeAsync(0)
  expect(await auth.key()).toBe('first-key')
  expect(editor.dispose).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
