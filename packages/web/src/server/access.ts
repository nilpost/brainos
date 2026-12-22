import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * Access control for the custom server. Every HTTP request and every WebSocket
 * connection passes through here before Next.js or the chat code sees it.
 *
 *   local     (default) listens on 127.0.0.1 and accepts only requests that
 *             address this machine by a loopback name, from its own pages.
 *   password  BRAINTREE_HOST is not loopback and BRAINTREE_ACCESS_TOKEN is set.
 *             Read-only unless BRAINTREE_ALLOW_WRITES / _ALLOW_CHAT are "true".
 *   public    BRAINTREE_HOST is not loopback and BRAINTREE_PUBLIC_READONLY is
 *             "true". Anyone can read every registered brain; nobody can write
 *             or use chat.
 *
 * A non-loopback host with neither setting refuses to start.
 */
export interface AccessPolicy {
  mode: 'local' | 'password' | 'public'
  host: string
  token: string | null
  allowWrites: boolean
  allowChat: boolean
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MIN_TOKEN_LENGTH = 24
const COOKIE = 'braintree_session'

export function loadAccessPolicy(env: Record<string, string | undefined>): AccessPolicy {
  const host = env.BRAINTREE_HOST?.trim() || '127.0.0.1'
  if (LOOPBACK.has(host)) {
    return { mode: 'local', host, token: null, allowWrites: true, allowChat: true }
  }

  const token = env.BRAINTREE_ACCESS_TOKEN || null
  if (token) {
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`BRAINTREE_ACCESS_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters. Generate one with: openssl rand -hex 32`)
    }
    return {
      mode: 'password',
      host,
      token,
      allowWrites: env.BRAINTREE_ALLOW_WRITES === 'true',
      allowChat: env.BRAINTREE_ALLOW_CHAT === 'true',
    }
  }

  if (env.BRAINTREE_PUBLIC_READONLY === 'true') {
    return { mode: 'public', host, token: null, allowWrites: false, allowChat: false }
  }

  throw new Error(
    `Refusing to listen on ${host} without access control. Set BRAINTREE_ACCESS_TOKEN to require a password, ` +
      'or BRAINTREE_PUBLIC_READONLY=true to let anyone read every registered brain.'
  )
}

function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(a), digest(b))
}

function sessionValue(token: string): string {
  return createHmac('sha256', token).update('braintree-session-v1').digest('hex')
}

function hasSessionCookie(req: IncomingMessage, token: string): boolean {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === COOKIE) {
      if (sameSecret(part.slice(at + 1).trim(), sessionValue(token))) return true
    }
  }
  return false
}

function hasBasicPassword(req: IncomingMessage, token: string): boolean {
  const match = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? '')
  if (!match) return false
  const decoded = Buffer.from(match[1], 'base64').toString('utf8')
  return sameSecret(decoded.slice(decoded.indexOf(':') + 1), token)
}

function hostName(hostHeader: string | undefined): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname
  } catch {
    return null
  }
}

/** Browsers always send Origin on WebSockets and writes; other clients may not. */
function isForeignOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers
  if (!origin) return false
  try {
    return new URL(origin).host !== host
  } catch {
    return true
  }
}

/** Blocks DNS rebinding: a hostile name that resolves to 127.0.0.1. */
function isWrongHost(policy: AccessPolicy, req: IncomingMessage): boolean {
  return policy.mode === 'local' && !LOOPBACK.has(hostName(req.headers.host) ?? '')
}

export interface Decision {
  status: number
  message: string
  setSession?: boolean
}

const OK: Decision = { status: 200, message: 'OK' }

export function checkRequest(policy: AccessPolicy, req: IncomingMessage): Decision {
  if (isWrongHost(policy, req)) return { status: 403, message: 'Unexpected Host header' }

  let setSession = false
  if (policy.mode === 'password' && !hasSessionCookie(req, policy.token!)) {
    if (!hasBasicPassword(req, policy.token!)) return { status: 401, message: 'Password required' }
    setSession = true
  }

  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')) {
    if (isForeignOrigin(req)) return { status: 403, message: 'Cross-site request refused' }
    if (!policy.allowWrites) return { status: 403, message: 'This server is read-only' }
  }

  return setSession ? { ...OK, setSession } : OK
}

export function checkSocket(policy: AccessPolicy, req: IncomingMessage): Decision {
  if (isWrongHost(policy, req)) return { status: 403, message: 'Unexpected Host header' }
  if (isForeignOrigin(req)) return { status: 403, message: 'Cross-site connection refused' }
  if (policy.mode === 'password' && !hasSessionCookie(req, policy.token!) && !hasBasicPassword(req, policy.token!)) {
    return { status: 401, message: 'Password required' }
  }
  return OK
}

/** Applies checkRequest. Returns false when the response has been sent. */
export function guardRequest(policy: AccessPolicy, req: IncomingMessage, res: ServerResponse): boolean {
  const decision = checkRequest(policy, req)
  if (decision.status !== 200) {
    if (decision.status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="BrainTree OS", charset="UTF-8"')
    res.statusCode = decision.status
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end(decision.message)
    return false
  }
  if (decision.setSession) {
    // The cookie lets the page open its WebSocket: not every browser repeats
    // Basic credentials there.
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
    res.setHeader('Set-Cookie', `${COOKIE}=${sessionValue(policy.token!)}; Path=/; HttpOnly; SameSite=Strict${secure}`)
  }
  return true
}

const AGENT_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'TZ',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']

/** The chat process gets what the Claude CLI needs, not the server's secrets. */
export function agentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    const name = key.toUpperCase()
    if (AGENT_ENV.includes(name) || /^(LC_|XDG_|ANTHROPIC_|CLAUDE_)/.test(name)) kept[key] = value
  }
  return kept as NodeJS.ProcessEnv
}
