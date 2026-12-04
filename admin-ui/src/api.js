// REST client for admin-api (plan section 8). Same-origin: Caddy serves the UI and the API on one
// host, and Vite proxies /api and /auth in development. Views consume the shapes returned here.

export class Unauthorized extends Error {}

async function call(method, path, body) {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (response.status === 401) throw new Unauthorized('Session expired')
  const isJson = (response.headers.get('Content-Type') || '').includes('json')
  const payload = isJson ? await response.json() : await response.text()
  if (!response.ok) throw new Error((isJson && payload.error) || `HTTP ${response.status}`)
  return payload
}

const qs = (params) =>
  new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString()

export const hoursAgo = (hours, to = Date.now()) => new Date(to - hours * 3600000).toISOString()

// ---- mapping: API event -> the record the views render -----------------------------------------
export const severities = ['Critical', 'Error', 'Warning']
const SEVERITY = { fatal: 'Critical', error: 'Error', warn: 'Warning' }
export const statuses = ['Open', 'Acknowledged', 'Resolved']
const STATUS = { new: 'Open', ack: 'Acknowledged', resolved: 'Resolved' }
export const STATUS_VALUE = { Open: 'new', Acknowledged: 'ack', Resolved: 'resolved' }

const LABELS = { web: 'Browser', webserver: 'Web server', api: 'API', postgres: 'Database', worker: 'Worker' }
export const componentLabel = (component) =>
  LABELS[component] || (component?.startsWith('upstream:') ? `${component.slice(9)} (external API)` : component)

export function toRow(e) {
  return {
    id: String(e.id),
    title: e.message,
    service: e.component,
    severity: SEVERITY[e.level] || 'Error',
    level: e.level,
    status: STATUS[e.status] || 'Open',
    time: Date.parse(e.occurred_at),
    trace: e.request_id || null,
    source: e.source,
    errorType: e.error_type,
    httpStatus: e.http_status,
    fingerprint: e.fingerprint,
  }
}

// ---- endpoints ---------------------------------------------------------------------------------
export const api = {
  login: (username, password) => call('POST', '/auth/login', { username, password }),
  logout: () => call('POST', '/auth/logout', {}),
  me: () => call('GET', '/auth/me'),
  listErrors: async (params) => {
    const body = await call('GET', `/api/errors?${qs({ limit: 5000, ...params })}`)
    return { rows: body.errors.map(toRow), truncated: body.next_cursor !== null }
  },
  getError: (id) => call('GET', `/api/errors/${encodeURIComponent(id)}`),
  bugReport: (id) => call('GET', `/api/bugreport/${encodeURIComponent(id)}`),
  setStatus: (fingerprint, status, note) =>
    call('PATCH', `/api/groups/${encodeURIComponent(fingerprint)}`, { status: STATUS_VALUE[status], note }),
  topology: (params) => call('GET', `/api/topology?${qs(params)}`),
  trace: (requestId) => call('GET', `/api/trace/${encodeURIComponent(requestId)}`),
  stats: (params) => call('GET', `/api/stats?${qs(params)}`),
  // Remediation actions ("give the admin a hand with basic errors"): restart/rebuild a
  // component's container, cancel a stuck app query, ping a component behind a 500.
  restartService: (service) => call('POST', `/api/ops/restart/${encodeURIComponent(service)}`, {}),
  rebuildService: (service) => call('POST', `/api/ops/rebuild/${encodeURIComponent(service)}`, {}),
  cancelQuery: (requestId) => call('POST', `/api/ops/cancel-query/${encodeURIComponent(requestId)}`, {}),
  pingComponent: (component) => call('POST', `/api/ops/ping/${encodeURIComponent(component)}`, {}),
}

// Dashboard component id (matches /api/topology's node ids) -> docker-compose service name, for
// the restart/rebuild buttons. Components with no entry here (web, upstream:*) run outside this
// stack or outside Docker's reach, so they get no restart/rebuild button.
export const MANAGEABLE_SERVICE = { webserver: 'proxy', api: 'app', postgres: 'db' }

// Components ops.ping_component can check (admin-api/ops.py): HTTP health URL for api/webserver,
// a real connection + SELECT 1 for postgres.
export const PINGABLE_COMPONENT = new Set(['api', 'webserver', 'postgres'])

// Services that have a build section in docker-compose.yml. The others are stock images: Rebuild
// would have nothing to build, so only Restart is offered for them.
export const REBUILDABLE_SERVICE = new Set(['app'])

// navigator.clipboard only exists on HTTPS/localhost; the demo host may be plain HTTP.
export async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text)
    return
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  const ok = document.execCommand('copy')
  area.remove()
  if (!ok) throw new Error('copy refused')
}
