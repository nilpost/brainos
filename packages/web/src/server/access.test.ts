import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import { test } from 'node:test'
import { agentEnv, checkRequest, checkSocket, guardRequest, loadAccessPolicy } from './access'

const TOKEN = 'a-test-only-token-of-32-characters'
const local = loadAccessPolicy({})
const password = loadAccessPolicy({ BRAINTREE_HOST: '0.0.0.0', BRAINTREE_ACCESS_TOKEN: TOKEN })
const open = loadAccessPolicy({ BRAINTREE_HOST: '0.0.0.0', BRAINTREE_PUBLIC_READONLY: 'true' })

const req = (headers: Record<string, string>, method = 'GET') => ({ method, headers }) as unknown as IncomingMessage
const basic = (secret: string) => `Basic ${Buffer.from(`me:${secret}`).toString('base64')}`

test('listens on loopback by default and ignores other settings there', () => {
  assert.equal(local.host, '127.0.0.1')
  assert.equal(local.mode, 'local')
})

test('refuses to start on a network address without access control', () => {
  assert.throws(() => loadAccessPolicy({ BRAINTREE_HOST: '0.0.0.0' }), /Refusing/)
  assert.throws(() => loadAccessPolicy({ BRAINTREE_HOST: '0.0.0.0', BRAINTREE_ACCESS_TOKEN: 'short' }), /at least/)
})

test('hosted servers are read-only without chat unless enabled, and never when public', () => {
  assert.deepEqual([password.allowWrites, password.allowChat], [false, false])
  const all = { BRAINTREE_HOST: '0.0.0.0', BRAINTREE_ALLOW_WRITES: 'true', BRAINTREE_ALLOW_CHAT: 'true' }
  const trusted = loadAccessPolicy({ ...all, BRAINTREE_ACCESS_TOKEN: TOKEN })
  assert.deepEqual([trusted.allowWrites, trusted.allowChat], [true, true])
  const anyone = loadAccessPolicy({ ...all, BRAINTREE_PUBLIC_READONLY: 'true' })
  assert.deepEqual([anyone.allowWrites, anyone.allowChat], [false, false])
})

test('local: accepts its own pages, refuses other sites and rebinding hosts', () => {
  for (const host of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000']) {
    assert.equal(checkRequest(local, req({ host })).status, 200)
    assert.equal(checkSocket(local, req({ host, origin: `http://${host}` })).status, 200)
  }
  assert.equal(checkRequest(local, req({ host: 'evil.example:3000' })).status, 403)
  assert.equal(checkSocket(local, req({ host: 'evil.example:3000', origin: 'http://evil.example:3000' })).status, 403)
  for (const origin of ['https://evil.example', 'null', 'http://localhost:4000']) {
    assert.equal(checkSocket(local, req({ host: 'localhost:3000', origin })).status, 403)
    assert.equal(checkRequest(local, req({ host: 'localhost:3000', origin }, 'PATCH')).status, 403)
  }
  assert.equal(checkRequest(local, req({ host: 'localhost:3000', origin: 'http://localhost:3000' }, 'PATCH')).status, 200)
})

test('password: requires the token, then a cookie is enough, sockets included', () => {
  const host = 'brain.example'
  assert.equal(checkRequest(password, req({ host })).status, 401)
  assert.equal(checkRequest(password, req({ host, authorization: basic('wrong') })).status, 401)
  assert.equal(checkSocket(password, req({ host })).status, 401)
  assert.equal(checkSocket(password, req({ host, cookie: `braintree_session=${TOKEN}` })).status, 401)

  const headers: Record<string, string> = {}
  const res = { setHeader: (k: string, v: string) => { headers[k] = v }, end: () => {} } as never
  assert.equal(guardRequest(password, req({ host, authorization: basic(TOKEN), 'x-forwarded-proto': 'https' }), res), true)
  assert.match(headers['Set-Cookie'], /HttpOnly; SameSite=Strict; Secure$/)
  assert.ok(!headers['Set-Cookie'].includes(TOKEN))

  const cookie = headers['Set-Cookie'].split(';')[0]
  assert.equal(checkRequest(password, req({ host, cookie })).status, 200)
  assert.equal(checkSocket(password, req({ host, cookie, origin: `https://${host}` })).status, 200)
  assert.equal(checkSocket(password, req({ host, cookie, origin: 'https://evil.example' })).status, 403)
  assert.equal(checkRequest(password, req({ host, cookie }, 'PATCH')).status, 403)
})

test('public: anyone reads, nobody writes', () => {
  assert.equal(checkRequest(open, req({ host: 'x.example' })).status, 200)
  for (const method of ['PATCH', 'POST', 'PUT', 'DELETE']) {
    assert.equal(checkRequest(open, req({ host: 'x.example' }, method)).status, 403)
  }
})

test('the chat process does not inherit server secrets', () => {
  const env = agentEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1',
    BRAINTREE_ACCESS_TOKEN: TOKEN, DATABASE_URL: 'x', GITHUB_TOKEN: 'y' } as never)
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'HOME', 'PATH'])
})
