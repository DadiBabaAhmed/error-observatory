import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { createBrowserRouter, RouterProvider, Outlet, NavLink, Link, useNavigate, useSearchParams } from 'react-router'
import {
  Activity, ArrowUpRight, Bell, CalendarDays, Check, ChevronLeft, ChevronRight, CircleAlert, Coffee, Copy,
  GitBranch, Layers3, LayoutDashboard, ListFilter, LogOut, Network, Radio, Search, Settings as Gear, X,
  ChartNoAxesCombined, Zap, ClipboardList, Flag, RotateCw, Hammer, OctagonX, Signal,
} from 'lucide-react'
import { ResponsiveContainer, AreaChart, Area, CartesianGrid, XAxis, YAxis, Tooltip, PieChart, Pie, Cell, BarChart, Bar } from 'recharts'
import { ReactFlow, Background, Controls, MarkerType, Position } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { api, componentLabel, copyText, hoursAgo, MANAGEABLE_SERVICE, PINGABLE_COMPONENT, REBUILDABLE_SERVICE, severities, statuses, Unauthorized } from './api'

// ---------------------------------------------------------------- shared look (P4 design)
const colors = ['#fb5677', '#fbb547', '#59caff']
const nav = [['/', 'Overview', LayoutDashboard], ['/errors', 'Error Explorer', CircleAlert], ['/topology', 'System Topology', Network], ['/traces', 'Request Traces', GitBranch], ['/analytics', 'Analytics', ChartNoAxesCombined]]
const ranges = [['1', 'Last hour'], ['24', 'Last 24 hours'], ['168', 'Last 7 days']] // plan: 1 h / 24 h / 7 d (7-day retention)
const REFRESH_MS = 10000 // the ingestor polls Loki every 10 s
const num = (n) => Number(n || 0).toLocaleString()
const within = (hours, list) => list.filter((e) => e.time >= Date.now() - Number(hours) * 3600000)
const zone = () => { try { return JSON.parse(sessionStorage.getItem('logcafe-profile') || '{}').timezone === 'UTC' ? { timeZone: 'UTC' } : {} } catch { return {} } }
const time = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false, ...zone() })
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, ...zone() })
const stamp = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', ...zone() })
const card = 'rounded-xl border border-edge bg-panel'
const btn = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-edge bg-raised px-3 text-sm font-medium hover:border-violet-400'
const muted = 'text-[#a2b0c5]'
const healthColor = { Critical: colors[0], Degraded: colors[1], Healthy: '#45d9a4', 'No data': '#64748b' }
const HEALTH = { red: 'Critical', amber: 'Degraded', green: 'Healthy', grey: 'No data' }
const EDGE_COLOR = { red: colors[0], amber: colors[1], ok: '#9a83df' }
const initial = { name: 'Admin', email: 'admin@error-observatory.local', timezone: 'Local time', digest: false }

// ---------------------------------------------------------------- live data (admin-api)
const DataContext = createContext(null)
const useData = () => useContext(DataContext)

function useLoginRedirect() {
  const go = useNavigate()
  return useCallback((error) => {
    if (error instanceof Unauthorized) { go('/login', { replace: true }); return true }
    return false
  }, [go])
}

function DataProvider({ children }) {
  const toLogin = useLoginRedirect()
  const [state, setState] = useState({ rows: [], truncated: false, topology: null, loaded: false, error: null, updated: null })
  const load = useCallback(async () => {
    try {
      const [{ rows, truncated }, topology] = await Promise.all([
        api.listErrors({ from: hoursAgo(168) }),
        api.topology({ from: hoursAgo(24) }),
      ])
      setState({ rows, truncated, topology, loaded: true, error: null, updated: Date.now() })
    } catch (error) {
      if (!toLogin(error)) setState((s) => ({ ...s, loaded: true, error: error.message }))
    }
  }, [toLogin])
  useEffect(() => {
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => clearInterval(timer)
  }, [load])
  return <DataContext.Provider value={{ ...state, reload: load }}>{children}</DataContext.Provider>
}

function useProfile() {
  const read = () => { try { return { ...initial, ...JSON.parse(sessionStorage.getItem('logcafe-profile') || '{}') } } catch { return initial } }
  const [profile, set] = useState(read)
  useEffect(() => { const sync = () => set(read()); window.addEventListener('profile', sync); return () => window.removeEventListener('profile', sync) }, [])
  return profile
}

// ---------------------------------------------------------------- shell
function Brand() {
  return <Link to="/" className="flex min-h-11 items-center gap-3"><span className="grid size-9 place-items-center rounded-[10px] bg-[#7946e8] shadow-[0_0_20px_#8b5cf644]"><Coffee size={20} /></span><span className="text-xl font-bold tracking-tight">Log<span className="text-[#bba3ff]">Café</span></span></Link>
}

function LiveStatus() {
  const { error, updated, loaded } = useData()
  if (error) return <span className="hidden items-center gap-2 text-sm text-rose-300 lg:flex">{dot(colors[0])} API unreachable: {error}</span>
  return <span className="hidden items-center gap-2 text-sm text-emerald-300 lg:flex">{dot('#45d9a4')} {loaded ? `Live · updated ${clock(updated)}` : 'Connecting…'}</span>
}

function Notifications({ close }) {
  const { rows } = useData()
  const latest = rows.find((x) => x.severity === 'Critical' && x.status !== 'Resolved')
  return <div className={`${card} absolute right-4 top-full mt-2 max-w-[calc(100%-2rem)] p-4 shadow-xl`}>
    <strong>Notifications</strong>
    {latest
      ? <><p className={`mt-2 max-w-sm text-sm ${muted}`}>Latest critical event ({componentLabel(latest.service)}, {stamp(latest.time)}): {latest.title}</p>
        <Link className="mt-3 inline-flex min-h-11 items-center text-violet-300" onClick={close} to={`/errors?event=${latest.id}`}>Investigate <ChevronRight size={16} /></Link></>
      : <p className={`mt-2 text-sm ${muted}`}>No open critical event in the last 7 days.</p>}
  </div>
}

function Shell() {
  const [alerts, setAlerts] = useState(false)
  const profile = useProfile()
  const go = useNavigate()
  const logout = async () => { try { await api.logout() } finally { go('/login') } }
  return <DataProvider><div className="min-h-screen">
    <header className="relative z-10 border-b border-edge bg-sidebar">
      <div className="relative mx-auto flex min-h-[66px] max-w-[1700px] items-center justify-between gap-2 px-4 sm:px-7">
        <div className="flex items-center gap-4"><Brand /><span className={`hidden items-center gap-2 border-l border-edge pl-4 text-sm sm:flex ${muted}`}><Layers3 size={16} /> Production</span><LiveStatus /></div>
        <div className="flex items-center gap-2 sm:gap-4">
          <Link to="/errors" className={`${btn} hidden sm:inline-flex`}><Search size={16} /> Search errors</Link>
          <button className={`${btn} relative`} aria-label="Notifications" aria-expanded={alerts} onClick={() => setAlerts(!alerts)}><Bell size={17} /><span className="absolute right-2 top-2 size-1.5 rounded-full bg-violet-400" /></button>
          <Link aria-label="Profile settings" to="/settings" className="grid size-11 place-items-center rounded-full bg-[#382759] text-sm font-bold text-[#dbcaff]">{profile.name.split(' ').slice(0, 2).map((x) => x[0]).join('').toUpperCase()}</Link>
        </div>
        {alerts && <Notifications close={() => setAlerts(false)} />}
      </div>
      <nav aria-label="Workspace navigation" className="mx-auto flex max-w-[1700px] gap-1 overflow-x-auto px-4 py-2 sm:px-7">
        {nav.map(([to, label, Icon]) => <TopLink key={to} {...{ to, label, Icon }} />)}
        <TopLink to="/settings" label="Settings" Icon={Gear} />
        <button onClick={logout} className={`flex min-h-11 shrink-0 items-center gap-2 rounded-lg border border-transparent px-3 text-sm font-medium whitespace-nowrap ${muted} hover:bg-panel hover:text-white`}><LogOut size={17} />Log out</button>
      </nav>
    </header>
    <main className="mx-auto max-w-[1700px] p-4 sm:p-7"><Outlet /></main>
  </div></DataProvider>
}

function TopLink({ to, label, Icon }) {
  return <NavLink end={to === '/'} to={to} className={({ isActive }) => `flex min-h-11 shrink-0 items-center gap-2 rounded-lg border px-3 text-sm font-medium whitespace-nowrap focus-visible:outline-offset-[-2px] ${isActive ? 'border-[#533a87] bg-[#292146] text-[#d7c4ff]' : 'border-transparent text-[#a2b0c5] hover:bg-panel hover:text-white'}`}><Icon size={17} />{label}</NavLink>
}
function Heading({ tag, title, desc, children }) {
  return <div className="mb-6 flex flex-wrap items-end justify-between gap-4"><div><div className="mb-2 flex items-center gap-2 text-sm font-semibold tracking-[.15em] text-violet-300"><Radio size={15} />{tag}</div><h1 className="text-3xl font-bold tracking-tight sm:text-[36px]">{title}</h1><p className={`mt-2 text-sm ${muted}`}>{desc}</p></div>{children}</div>
}
function Range({ hours, setHours, custom = false }) {
  return <label className={btn}><CalendarDays size={16} /><select aria-label="Time range" value={hours} onChange={(e) => setHours(e.target.value)}>{ranges.map(([v, l]) => <option key={v} value={v}>{l}</option>)}{custom && <option value="custom">Custom range…</option>}</select></label>
}
function PanelTitle({ title, desc, children }) {
  return <div className="flex flex-wrap items-start justify-between gap-2"><div><h2 className="text-base font-semibold">{title}</h2>{desc && <p className={`mt-1 text-sm ${muted}`}>{desc}</p>}</div>{children}</div>
}
function dot(color) { return <span className="inline-block size-2 shrink-0 rounded-full" style={{ background: color }} /> }
function Severity({ value }) { const c = colors[severities.indexOf(value)] || colors[1]; return <span className="inline-flex items-center gap-2 rounded-md px-2 py-1 text-sm font-medium" style={{ color: c, background: `${c}18` }}>{dot(c)}{value}</span> }
function Loading() { const { loaded, error } = useData(); if (loaded) return null; return <p className={`mb-4 text-sm ${muted}`}>{error || 'Loading errors from the API…'}</p> }

// ---------------------------------------------------------------- remediation actions (P3 ops.py)
// Restart / rebuild a component's container. Shown wherever a component is unhealthy: the
// Component Health cards (Overview) and the Topology inspector. One action in flight at a time,
// with its own status line, same shape as the Drawer's status/copy actions.
function useOps() {
  const toLogin = useLoginRedirect()
  const [busy, setBusy] = useState(null)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const run = async (key, label, fn) => {
    setBusy(key); setMessage(''); setFailed(false)
    try {
      const r = await fn()
      // A ping that reaches admin-api but finds the component down is a result, not a success.
      if (r?.ok === false) { setFailed(true); setMessage(`${label}: no answer${r.status ? ` (HTTP ${r.status})` : ''}${r.error ? ` – ${r.error}` : ''}${r.duration_ms != null ? ` · ${r.duration_ms} ms` : ''}`) }
      else setMessage(`${label}: ${r?.deferred ? r.note : r?.action === 'ping' || r?.duration_ms != null ? 'OK' : 'done'}${r?.status ? ` (HTTP ${r.status})` : ''}${r?.duration_ms != null ? ` · ${r.duration_ms} ms` : ''}${r?.terminated_pids?.length ? ' · connection had to be terminated' : ''}`)
    } catch (e) { if (!toLogin(e)) { setFailed(true); setMessage(`${label} failed: ${e.message}`) } }
    finally { setBusy(null) }
  }
  return { busy, message, failed, run }
}

// Restart / Rebuild / Cancel interrupt a running service, so they ask once before acting.
function OpsButtons({ componentId, httpStatus, errorType, trace, compact = false }) {
  const { busy, message, failed, run } = useOps()
  const [armed, setArmed] = useState(null)
  const service = MANAGEABLE_SERVICE[componentId]
  const canRebuild = !!service && REBUILDABLE_SERVICE.has(service)
  const pingable = PINGABLE_COMPONENT.has(componentId)
  // A query can outlive the 504 that the API already answered, so a Timeout on the API qualifies too.
  const showQueryCancel = !!trace && (componentId === 'postgres' || (componentId === 'api' && errorType === 'Timeout'))
  if (!service && !pingable && !showQueryCancel) return null
  const size = compact ? 14 : 16
  const small = compact ? 'min-h-9 px-2 text-xs' : ''
  const danger = 'border-amber-400/70 text-amber-200'
  const act = (key, label, fn) => armed === key
    ? () => { setArmed(null); run(key, label, fn) }
    : () => setArmed(key)
  const confirmLabel = { restart: `Restart ${componentLabel(componentId)}?`, rebuild: `Rebuild ${componentLabel(componentId)}?`, cancel: 'Cancel this query?' }
  return <div className={compact ? 'mt-2' : 'mt-6'}>
    <div className="flex flex-wrap gap-2">
      {service && <button className={`${btn} ${small} ${armed === 'restart' ? danger : ''}`} disabled={!!busy} onClick={act('restart', `Restart ${componentLabel(componentId)}`, () => api.restartService(service))}><RotateCw size={size} className={busy === 'restart' ? 'animate-spin' : ''} />{armed === 'restart' ? 'Confirm restart' : busy === 'restart' ? 'Restarting…' : 'Restart'}</button>}
      {canRebuild && <button className={`${btn} ${small} ${armed === 'rebuild' ? danger : ''}`} disabled={!!busy} onClick={act('rebuild', `Rebuild ${componentLabel(componentId)}`, () => api.rebuildService(service))}><Hammer size={size} className={busy === 'rebuild' ? 'animate-spin' : ''} />{armed === 'rebuild' ? 'Confirm rebuild' : busy === 'rebuild' ? 'Building (can take minutes)…' : 'Rebuild'}</button>}
      {pingable && <button className={`${btn} ${small}`} disabled={!!busy} onClick={() => run('ping', `Ping ${componentLabel(componentId)}`, () => api.pingComponent(componentId))}><Signal size={size} className={busy === 'ping' ? 'animate-pulse' : ''} />{busy === 'ping' ? 'Pinging…' : 'Ping'}</button>}
      {showQueryCancel && <button className={`${btn} ${small} ${armed === 'cancel' ? danger : 'border-rose-400/60 text-rose-200'}`} disabled={!!busy} onClick={act('cancel', 'Cancel query', () => api.cancelQuery(trace))}><OctagonX size={size} />{armed === 'cancel' ? 'Confirm cancel' : 'Cancel query'}</button>}
      {armed && !busy && <button className={`${btn} ${small}`} onClick={() => setArmed(null)}>Never mind</button>}
    </div>
    {armed && !busy && <p role="status" className={`mt-2 text-sm ${muted}`}>{confirmLabel[armed]} {armed === 'restart' && componentId === 'postgres' ? 'The database drops all connections for a few seconds.' : armed === 'restart' && componentId === 'webserver' ? 'The dashboard reconnects by itself.' : 'Click the highlighted button again to confirm.'}</p>}
    {message && <p role="status" className={`mt-2 text-sm ${failed ? 'text-rose-300' : 'text-emerald-300'}`}>{message}</p>}
  </div>
}

// ---------------------------------------------------------------- charts
function Trend({ data, hours }) {
  const h = Number(hours)
  const size = h <= 1 ? 5 * 60000 : h <= 24 ? 3600000 : 12 * 3600000
  const end = Date.now()
  const bins = Math.ceil((h * 3600000) / size)
  const series = Array.from({ length: bins }, (_, i) => {
    const start = end - (bins - i) * size
    const subset = data.filter((e) => e.time >= start && e.time < start + size)
    return { label: h <= 24 ? time(start) : new Date(start).toLocaleDateString([], { month: 'short', day: 'numeric' }), Errors: subset.length, Critical: subset.filter((e) => e.severity === 'Critical').length }
  })
  return <section className={`${card} min-w-0 p-5`}><PanelTitle title="Error Trends" desc="Error volume and critical events over time" /><div className={`mt-4 flex flex-wrap gap-4 text-sm ${muted}`}><span className="flex items-center gap-2">{dot('#a78bfa')} Total errors</span><span className="flex items-center gap-2">{dot(colors[0])} Critical</span></div><div className="mt-3 h-[212px]"><ResponsiveContainer width="100%" height="100%"><AreaChart data={series} margin={{ left: -21, right: 8, top: 8, bottom: 0 }}><defs><linearGradient id="trend" x2="0" y2="1"><stop stopColor="#9767fc" stopOpacity=".42" /><stop offset="1" stopColor="#9767fc" stopOpacity=".02" /></linearGradient></defs><CartesianGrid vertical={false} stroke="#29374b" strokeDasharray="4 4" /><XAxis dataKey="label" tick={{ fill: '#a2b0c5', fontSize: 12 }} axisLine={false} tickLine={false} minTickGap={24} /><YAxis allowDecimals={false} tick={{ fill: '#a2b0c5', fontSize: 12 }} axisLine={false} tickLine={false} /><Tooltip contentStyle={{ background: '#1b273a', border: '1px solid #33445b', borderRadius: 8, color: '#fff' }} itemStyle={{ color: '#f8fafc' }} /><Area isAnimationActive={false} type="monotone" dataKey="Errors" stroke="#a78bfa" strokeWidth={2.5} fill="url(#trend)" /><Area isAnimationActive={false} type="monotone" dataKey="Critical" stroke={colors[0]} strokeWidth={2} fill="none" /></AreaChart></ResponsiveContainer></div></section>
}

function Distribution({ data }) {
  const series = severities.map((name) => ({ name, value: data.filter((e) => e.severity === name).length }))
  return <section className={`${card} min-w-0 p-5`}><PanelTitle title="Severity Distribution" desc="fatal → Critical · error → Error · warn → Warning" /><div className="relative mx-auto mt-2 h-[154px] max-w-[220px]"><ResponsiveContainer><PieChart><Pie data={series} dataKey="value" innerRadius={53} outerRadius={68} paddingAngle={4} stroke="none" startAngle={90} endAngle={-270} isAnimationActive={false}>{colors.map((c) => <Cell key={c} fill={c} />)}</Pie></PieChart></ResponsiveContainer><div className="pointer-events-none absolute inset-0 grid place-content-center text-center"><strong className="text-2xl">{num(data.length)}</strong><span className={`text-sm ${muted}`}>Total errors</span></div></div><div className="grid gap-2">{series.map(({ name, value }, i) => <div key={name} className="flex items-center gap-2 text-sm">{dot(colors[i])}<span className={muted}>{name}</span><span className="ml-auto font-semibold">{num(value)}</span><span className={`w-11 text-right ${muted}`}>{data.length ? Math.round((value / data.length) * 100) : 0}%</span></div>)}</div></section>
}

// ---------------------------------------------------------------- error list (plan: date/time · component · level · message)
function ErrorTable({ data, open, sort, setsort, grouped = false }) {
  const cols = [['time', 'Date / time'], ['service', 'Component'], ['severity', 'Level'], ['title', 'Message'], ...(grouped ? [['count', 'Count']] : []), ['status', 'Status']]
  return <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead className="border-y border-edge bg-[#182337] whitespace-nowrap text-[#b2bfd1]"><tr>{cols.map(([k, label]) => <th key={k} className="px-4 py-1 font-medium" aria-sort={sort?.key === k ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}>{setsort ? <button className="min-h-11" onClick={() => setsort({ key: k, dir: sort.key === k ? -sort.dir : 1 })}>{label} {sort.key === k ? (sort.dir === 1 ? '↑' : '↓') : ''}</button> : <span className="block py-2">{label}</span>}</th>)}</tr></thead>
    <tbody>{data.map((e) => <tr key={e.id} className="border-b border-edge last:border-0 hover:bg-raised">
      <td className={`px-4 whitespace-nowrap ${muted}`}>{stamp(e.time)}</td>
      <td className={`px-4 font-mono whitespace-nowrap ${muted}`}>{e.service}</td>
      <td className="px-4"><Severity value={e.severity} /></td>
      <td className="px-4"><button className="min-h-12 max-w-[640px] py-2 text-left font-medium [overflow-wrap:anywhere] hover:text-violet-300" onClick={() => open(e)}>{e.title}</button></td>
      {grouped && <td className="px-4 font-semibold">{num(e.count)}</td>}
      <td className="px-4 whitespace-nowrap">{e.status}</td>
    </tr>)}</tbody></table>{!data.length && <p className={`p-6 ${muted}`}>No errors match these filters.</p>}</div>
}

// ---------------------------------------------------------------- overview
function Overview() {
  const { rows, topology } = useData()
  const [hours, setHours] = useState('24')
  const go = useNavigate()
  const data = within(hours, rows)
  const critical = data.filter((e) => e.severity === 'Critical').length
  const openIssues = new Set(data.filter((e) => e.status !== 'Resolved').map((e) => e.fingerprint)).size
  const affected = new Set(data.map((e) => e.service)).size
  const monitored = topology?.nodes.length || affected
  const metrics = [
    ['Total Errors', num(data.length), Activity, '#c0a5ff', 'Recorded in the selected window'],
    ['Critical Errors', num(critical), CircleAlert, colors[0], 'Level fatal (crashes)'],
    ['Open Issues', num(openIssues), Zap, colors[1], 'Distinct errors not resolved'],
    ['Affected Components', affected, Layers3, colors[2], `Of ${monitored} monitored components`],
  ]
  return <><Heading tag="OBSERVABILITY CONSOLE" title="Overview" desc="Monitor application errors, component health, and system activity."><Range {...{ hours, setHours }} /></Heading>
    <Loading />
    <div className="mb-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{metrics.map(([label, val, Icon, c, note]) => <section key={label} className={`${card} bg-[linear-gradient(135deg,#19243a,#151f30_75%)] p-4`}><div className="flex items-center justify-between gap-2"><span className={`text-sm font-medium ${muted}`}>{label}</span><span className="grid size-9 place-items-center rounded-lg" style={{ background: `${c}20`, color: c }}><Icon size={18} /></span></div><div className="mt-1 text-[30px] font-bold tracking-tight">{val}</div><div className={`mt-1 text-sm ${muted}`}>{note}</div></section>)}</div>
    <ServiceHealth />
    <div className="mb-5 grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"><Trend {...{ data, hours }} /><Distribution data={data} /></div>
    <section className={`${card} min-w-0`}><div className="p-4"><PanelTitle title="Recent Errors" desc="Latest events across all components"><Link className={btn} to="/errors">View all <ChevronRight size={15} /></Link></PanelTitle></div><ErrorTable data={data.slice(0, 5)} open={(e) => go(`/errors?event=${e.id}`)} /></section>
  </>
}

function ServiceHealth() {
  const { topology } = useData()
  const order = ['Critical', 'Degraded', 'Healthy', 'No data']
  const ranked = (topology?.nodes || []).map((n) => ({ ...n, status: HEALTH[n.color] })).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
  return <section className={`${card} mb-5 p-4 sm:p-6`} aria-labelledby="service-health-title">
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex items-center gap-3"><span className="grid size-11 shrink-0 place-items-center rounded-lg bg-violet-500/15 text-violet-300"><Activity size={22} /></span><div><h2 id="service-health-title" className="text-xl font-bold">Component Health</h2><p className={`text-sm ${muted}`}>Last 24 hours · red: ≥ 1 fatal or ≥ 5 errors · amber: 1–4 errors</p></div></div>
      <Link to="/topology" className={btn}>View topology <ArrowUpRight size={16} /></Link>
    </div>
    <div className="my-4 flex flex-wrap gap-2">{order.map((status) => <span key={status} className="inline-flex items-center gap-2 rounded-full border border-edge bg-raised px-3 py-1.5 text-sm font-semibold" style={{ color: healthColor[status] }}>{dot(healthColor[status])}{ranked.filter((n) => n.status === status).length} {status}</span>)}</div>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{ranked.map((n) => <div key={n.id} className="group flex min-h-22 flex-col justify-center gap-2 rounded-lg border border-l-4 border-edge bg-raised px-4 py-3 hover:bg-[#223149]" style={{ borderLeftColor: healthColor[n.status] }}>
      <Link to={`/topology?service=${encodeURIComponent(n.id)}`} className="flex items-center justify-between gap-3"><div className="min-w-0"><div className="break-words text-base font-semibold">{componentLabel(n.id)} <span className={`font-mono text-xs ${muted}`}>{n.id}</span></div><span className="mt-1 inline-flex items-center gap-2 text-sm font-medium" style={{ color: healthColor[n.status] }}>{dot(healthColor[n.status])}{n.status}{n.errors + n.fatal > 0 && <span className={muted}>· {num(n.errors)} errors · {num(n.fatal)} fatal</span>}</span></div><ChevronRight size={18} className="shrink-0 text-slate-400 group-hover:text-violet-300" /></Link>
      {n.status !== 'Healthy' && n.status !== 'No data' && <OpsButtons componentId={n.id} compact />}
    </div>)}</div>
    {!topology && <p className={`text-sm ${muted}`}>Waiting for /api/topology…</p>}
  </section>
}

// ---------------------------------------------------------------- details drawer + bug report
function Drawer({ event, close }) {
  const { reload } = useData()
  const toLogin = useLoginRedirect()
  const ref = useRef(null)
  const [detail, setDetail] = useState(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { const dialog = ref.current; dialog.showModal(); return () => dialog.close() }, [])
  useEffect(() => {
    let alive = true
    api.getError(event.id).then((d) => alive && setDetail(d)).catch((e) => alive && !toLogin(e) && setMessage(e.message))
    return () => { alive = false }
  }, [event.id, event.status, toLogin])

  const copy = async (label, text) => {
    try { await copyText(await text()); setMessage(`${label} copied to the clipboard`) } catch (e) { if (!toLogin(e)) setMessage(`Could not copy: ${e.message}`) }
  }
  const changeStatus = async (status) => {
    setBusy(true)
    try { await api.setStatus(event.fingerprint, status); await reload(); setMessage(`Marked ${status.toLowerCase()} for every occurrence of this error`) } catch (e) { if (!toLogin(e)) setMessage(e.message) } finally { setBusy(false) }
  }
  const d = detail || {}
  const facts = [
    ['When', stamp(event.time)], ['Component', `${event.service} (${componentLabel(event.service)})`], ['Source', event.source], ['Error type', event.errorType || '—'],
    ['Request ID', event.trace || '—'],
    ['HTTP', d.http_status ? `${d.http_method || ''} ${d.http_path || ''} → ${d.http_status}${d.duration_ms != null ? ` (${d.duration_ms} ms)` : ''}` : '—'],
    ['Occurrences', d.occurrences ? `${num(d.occurrences)} since ${stamp(Date.parse(d.first_seen))}` : '—'],
  ]
  return <dialog ref={ref} onCancel={(e) => { e.preventDefault(); close() }} onClick={(e) => { if (e.target === e.currentTarget) close() }} className="fixed inset-y-0 left-auto right-0 m-0 h-dvh max-h-none w-full max-w-xl border-l border-edge bg-panel p-0 text-white backdrop:bg-black/65"><div className="min-h-full p-6">
    <div className="flex items-center justify-between"><span className={`font-mono text-sm ${muted}`}>event #{event.id}</span><button aria-label="Close details" className={btn} onClick={close}><X size={18} /></button></div>
    <h2 className="mt-5 text-xl font-bold [overflow-wrap:anywhere]">{event.title}</h2>
    <div className="mt-4 flex flex-wrap items-center gap-3"><Severity value={event.severity} />
      <label className="flex items-center gap-2 text-sm"><span className={muted}>Status</span><select aria-label="Status" disabled={busy} className={btn} value={event.status} onChange={(e) => changeStatus(e.target.value)}>{statuses.map((s) => <option key={s}>{s}</option>)}</select></label>
    </div>
    <dl className="my-6 grid gap-3 rounded-lg border border-edge bg-raised p-4 text-sm">{facts.map(([k, v]) => <div key={k} className="flex flex-wrap justify-between gap-2"><dt className={muted}>{k}</dt><dd className="font-mono [overflow-wrap:anywhere]">{v}</dd></div>)}</dl>
    {d.db_statement && <><h3 className="font-semibold">Failing SQL <span className={`font-mono text-sm font-normal ${muted}`}>SQLSTATE {d.sqlstate || '—'}</span></h3><pre className="mt-2 mb-5 overflow-auto rounded-lg bg-[#0b1020] p-4 text-sm whitespace-pre-wrap text-amber-200">{d.db_statement}</pre></>}
    <h3 className="font-semibold">Stack trace</h3>
    <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-[#0b1020] p-4 text-sm whitespace-pre-wrap [overflow-wrap:anywhere] text-violet-200">{detail ? (d.stack || 'No stack trace for this source (the line itself is the evidence).') : 'Loading…'}</pre>
    {detail && <details className="mt-4"><summary className={`cursor-pointer text-sm ${muted}`}>Raw log line (JSON)</summary><pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-[#0b1020] p-4 text-xs text-slate-300">{JSON.stringify(d.raw, null, 2)}</pre></details>}
    <div className="mt-6 flex flex-wrap gap-2">
      <button className={`${btn} bg-[#7546d0]`} onClick={() => copy('Bug report', () => api.bugReport(event.id))}><ClipboardList size={16} />Copy as bug report</button>
      {event.trace && <Link to={`/traces?id=${event.trace}`} className={btn}>View request trace <ArrowUpRight size={16} /></Link>}
      {event.trace && <button className={btn} onClick={() => copy('Request ID', async () => event.trace)}><Copy size={15} />Copy request ID</button>}
      <button className={btn} disabled={busy} onClick={() => changeStatus(event.status === 'Resolved' ? 'Open' : 'Resolved')}><Check size={16} />{event.status === 'Resolved' ? 'Reopen error' : 'Resolve error'}</button>
    </div>
    <p role="status" className="mt-3 min-h-5 text-sm text-emerald-300">{message}</p>
    <OpsButtons componentId={event.service} httpStatus={d.http_status} errorType={event.errorType} trace={event.trace} />
  </div></dialog>
}

// ---------------------------------------------------------------- explorer
const toLocalInput = (t) => { const d = new Date(t - new Date(t).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16) }

function Explorer() {
  const { rows, truncated } = useData()
  const [params, setParams] = useSearchParams()
  const [q, setQ] = useState(params.get('q') || '')
  const [severity, setSeverity] = useState('')
  const [service, setService] = useState(params.get('service') || '')
  const [status, setStatus] = useState('')
  const [hours, setHours] = useState(params.get('service') ? '168' : '24')
  const [from, setFrom] = useState(() => toLocalInput(Date.now() - 86400000))
  const [to, setTo] = useState(() => toLocalInput(Date.now()))
  const [grouped, setGrouped] = useState(false)
  const [page, setPage] = useState(0)
  const [sort, setsort] = useState({ key: 'time', dir: -1 })
  useEffect(() => { if (params.get('service')) setService(params.get('service')) }, [params])

  const components = [...new Set(rows.map((e) => e.service))].sort()
  const event = rows.find((e) => e.id === params.get('event'))
  const inWindow = hours === 'custom' ? rows.filter((e) => e.time >= Date.parse(from) && e.time <= Date.parse(to)) : within(hours, rows)
  const needle = q.trim().toLowerCase()
  const filtered = inWindow.filter((e) => (!severity || e.severity === severity) && (!service || e.service === service) && (!status || e.status === status) && `${e.title} ${e.id} ${e.service} ${e.trace || ''} ${e.errorType || ''}`.toLowerCase().includes(needle))
  const shown = useMemo(() => {
    if (!grouped) return filtered
    const groups = new Map()
    for (const e of filtered) { const g = groups.get(e.fingerprint); if (g) g.count++; else groups.set(e.fingerprint, { ...e, count: 1 }) } // rows are newest first
    return [...groups.values()]
  }, [filtered, grouped])
  const sorted = [...shown].sort((a, b) => sort.dir * (sort.key === 'time' || sort.key === 'count' ? a[sort.key] - b[sort.key] : sort.key === 'severity' ? severities.indexOf(a.severity) - severities.indexOf(b.severity) : String(a[sort.key]).localeCompare(String(b[sort.key]))))
  const pages = Math.max(1, Math.ceil(sorted.length / 10))
  const current = Math.min(page, pages - 1)
  const reset = (fn) => (v) => { fn(v); setPage(0) }
  const select = (label, val, set, choices) => <select aria-label={label} className={btn} value={val} onChange={(e) => reset(set)(e.target.value)}><option value="">All {label.toLowerCase()}</option>{choices.map((x) => <option key={x}>{x}</option>)}</select>

  return <><Heading tag="INVESTIGATE" title="Error Explorer" desc="Search, filter, and investigate individual errors. Open one to see its stack, SQL and request trace."><Range hours={hours} setHours={reset(setHours)} custom /></Heading>
    <Loading />
    {hours === 'custom' && <div className={`${card} mb-4 flex flex-wrap items-center gap-3 p-4 text-sm`}><label className="flex items-center gap-2">From <input type="datetime-local" className={btn} value={from} onChange={(e) => reset(setFrom)(e.target.value)} /></label><label className="flex items-center gap-2">To <input type="datetime-local" className={btn} value={to} onChange={(e) => reset(setTo)(e.target.value)} /></label><span className={muted}>e.g. yesterday 15:30 → 16:00</span></div>}
    <section className={card}>
      <div className="flex flex-wrap gap-2 p-4">
        <label className={`${btn} flex-1 justify-start`}><Search size={16} /><input className="min-w-0 flex-1 bg-transparent" aria-label="Search errors" placeholder="Search message, component, request ID…" value={q} onChange={(e) => reset(setQ)(e.target.value)} /></label>
        {select('Levels', severity, setSeverity, severities)}{select('Components', service, setService, components)}{select('Statuses', status, setStatus, statuses)}
        <div className="flex rounded-lg border border-edge" role="group" aria-label="View">{[['Events', false], ['Grouped', true]].map(([label, value]) => <button key={label} aria-pressed={grouped === value} onClick={() => { setGrouped(value); setPage(0) }} className={`min-h-11 px-3 text-sm font-medium ${grouped === value ? 'bg-[#292146] text-[#d7c4ff]' : muted}`}>{label}</button>)}</div>
        <button className={btn} onClick={() => { setQ(''); setSeverity(''); setService(''); setStatus(''); setHours('24'); setGrouped(false); setPage(0); setParams({}) }}><ListFilter size={16} /> Reset</button>
      </div>
      <ErrorTable data={sorted.slice(current * 10, current * 10 + 10)} grouped={grouped} open={(e) => setParams((p) => { const next = new URLSearchParams(p); next.set('event', e.id); return next })} sort={sort} setsort={reset(setsort)} />
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm"><span className={muted}>{num(sorted.length)} matching {grouped ? 'distinct errors' : 'errors'} · Page {current + 1} of {pages}{truncated ? ' · showing the latest 5,000 events' : ''}</span><div className="flex gap-2"><button aria-label="Previous page" className={`${btn} disabled:opacity-50`} disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={17} /></button><button aria-label="Next page" className={`${btn} disabled:opacity-50`} disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}><ChevronRight size={17} /></button></div></div>
    </section>
    {event && <Drawer key={event.id} event={event} close={() => setParams((p) => { const next = new URLSearchParams(p); next.delete('event'); return next })} />}
  </>
}

// ---------------------------------------------------------------- topology (ArgoCD-style map from /api/topology)
function layout(nodes) {
  const fixed = { web: [0, 150], webserver: [340, 150], api: [680, 150], postgres: [1040, 0], worker: [680, 400] }
  let extra = 0
  return Object.fromEntries(nodes.map((n) => [n.id, fixed[n.id] || [1040, 300 + 170 * extra++]]))
}

function Sparkline({ values, color }) {
  const max = Math.max(1, ...values)
  const points = values.map((v, i) => `${(i / (values.length - 1)) * 100},${22 - (v / max) * 20}`).join(' ')
  return <svg viewBox="0 0 100 24" className="mt-2 h-6 w-full" aria-hidden="true"><polyline points={points} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" /></svg>
}

function NodeCard({ n }) {
  const status = HEALTH[n.color]
  const c = healthColor[status]
  return <div className="py-1 text-left">
    <div className="flex items-center justify-between gap-2"><strong>{componentLabel(n.id)}</strong>{n.probable_origin_count > 0 && <span title="Probable origin of correlated failures" className="inline-flex items-center gap-1 rounded bg-[#fb567722] px-1.5 text-xs font-semibold text-[#fb5677]"><Flag size={11} />{n.probable_origin_count}</span>}</div>
    <div className={`font-mono text-[11px] ${muted}`}>{n.id}</div>
    <div className="mt-1 flex items-center gap-2 text-xs" style={{ color: c }}>{dot(c)}{status}{n.errors + n.fatal > 0 && <span className="ml-auto rounded-full px-2 font-semibold" style={{ background: `${c}26` }}>{n.errors + n.fatal}</span>}</div>
    <Sparkline values={n.sparkline} color={c} />
  </div>
}

function Topology() {
  const [params, set] = useSearchParams()
  const selected = params.get('service')
  const [hours, setHours] = useState('24')
  const [topo, setTopo] = useState(null)
  const [error, setError] = useState(null)
  const toLogin = useLoginRedirect()
  useEffect(() => {
    let alive = true
    const load = () => api.topology({ from: hoursAgo(Number(hours)) }).then((t) => { if (alive) { setTopo(t); setError(null) } }).catch((e) => { if (alive && !toLogin(e)) setError(e.message) })
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => { alive = false; clearInterval(timer) }
  }, [hours, toLogin])

  const positions = topo ? layout(topo.nodes) : {}
  const nodes = (topo?.nodes || []).map((n) => {
    const c = healthColor[HEALTH[n.color]]
    return { id: n.id, position: { x: positions[n.id][0], y: positions[n.id][1] }, sourcePosition: Position.Right, targetPosition: Position.Left, data: { label: <NodeCard n={n} /> }, style: { width: 220, padding: '10px 14px', background: '#1b273a', color: '#fff', border: `${selected === n.id ? 2 : 1}px solid ${selected === n.id ? '#c4a6ff' : c}`, boxShadow: n.color === 'red' ? `0 0 18px ${c}44` : 'none', borderRadius: 10, fontSize: 14 } }
  })
  const edges = (topo?.edges || []).map((e) => {
    const c = EDGE_COLOR[e.status]
    return { id: e.id, source: e.source, target: e.target, animated: e.status !== 'ok', label: e.probable_origin ? '⚑ probable origin' : e.failed_requests ? `${e.failed_requests} failed` : undefined, labelStyle: { fill: c, fontWeight: 600 }, labelBgStyle: { fill: '#151f30' }, markerEnd: { type: MarkerType.ArrowClosed, color: c }, style: { stroke: c, strokeWidth: e.status === 'ok' ? 1.5 : 2.5 } }
  })
  const node = topo?.nodes.find((n) => n.id === selected)
  const origins = (topo?.probable_origins || []).filter((o) => o.origin === selected).slice(0, 5)

  return <><Heading tag="SYSTEM MAP" title="System Topology" desc="Request flow from the browser to the database and external APIs. Colour = error volume; ⚑ = where correlated failures started."><Range {...{ hours, setHours }} /></Heading>
    {error && <p className="mb-4 text-sm text-rose-300">Topology unavailable: {error}</p>}
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
      <section className={`${card} h-[560px] min-w-0 overflow-hidden`}>{topo && <ReactFlow nodes={nodes} edges={edges} onNodeClick={(_, n) => set({ service: n.id })} nodesDraggable={false} nodesConnectable={false} fitView minZoom={0.25} colorMode="dark"><Background color="#40506a" gap={20} /><Controls showInteractive={false} /></ReactFlow>}</section>
      <section className={`${card} p-5`}>
        <PanelTitle title="Component inspector" desc="Click a component on the map or pick one." />
        <select aria-label="Inspect component" className={`${btn} mt-4 w-full`} value={node ? selected : ''} onChange={(e) => set(e.target.value ? { service: e.target.value } : {})}><option value="">Select a component</option>{(topo?.nodes || []).map((n) => <option key={n.id} value={n.id}>{componentLabel(n.id)} ({n.id})</option>)}</select>
        {node && <div className="mt-5 grid gap-3 text-sm">
          <strong className="text-base">{componentLabel(node.id)}</strong>
          <span style={{ color: healthColor[HEALTH[node.color]] }}>{HEALTH[node.color]}</span>
          <span className={muted}>{num(node.errors)} errors · {num(node.fatal)} fatal · {num(node.warn)} warnings</span>
          <span className={muted}>Last error: {node.last_seen ? stamp(Date.parse(node.last_seen)) : 'none in this window'}</span>
          <span className={muted}>Probable origin of {num(node.probable_origin_count)} correlated failure(s)</span>
          {origins.length > 0 && <div className="grid gap-1">{origins.map((o) => <Link key={o.request_id} className="font-mono text-xs text-violet-300 hover:underline" to={`/traces?id=${o.request_id}`}>{o.request_id.slice(0, 18)}… → {o.components.join(' → ')}</Link>)}</div>}
          <Link className={btn} to={`/errors?service=${encodeURIComponent(node.id)}`}>Explore errors</Link>
          {HEALTH[node.color] !== 'Healthy' && HEALTH[node.color] !== 'No data' && <OpsButtons componentId={node.id} />}
        </div>}
        <div className="mt-6 grid gap-2 text-sm">{Object.entries(healthColor).map(([name, c]) => <span className="flex items-center gap-2" key={name}>{dot(c)}{name}<span className={`ml-auto text-xs ${muted}`}>{{ Critical: '≥ 1 fatal or ≥ 5 errors', Degraded: '1–4 errors', Healthy: 'no errors', 'No data': 'never reported' }[name]}</span></span>)}</div>
      </section>
    </div>
  </>
}

// ---------------------------------------------------------------- request traces
function Traces() {
  const { rows } = useData()
  const [params, set] = useSearchParams()
  const id = params.get('id')
  const [query, setQuery] = useState(id || '')
  const [trace, setTrace] = useState(null)
  const [error, setError] = useState(null)
  const toLogin = useLoginRedirect()
  useEffect(() => {
    setTrace(null); setError(null)
    if (!id) return
    setQuery(id)
    api.trace(id).then(setTrace).catch((e) => { if (!toLogin(e)) setError(e.message) })
  }, [id, toLogin])

  const byRequest = new Map()
  for (const e of rows) if (e.trace) byRequest.set(e.trace, new Set([...(byRequest.get(e.trace) || []), e.service]))
  const samples = [...byRequest.entries()].filter(([, comps]) => comps.size >= 2).slice(0, 3).map(([rid]) => rid)
  const events = trace?.events || []
  const t0 = events.length ? Date.parse(events[0].occurred_at) : 0
  const span = Math.max(trace?.span_ms || 0, 1)

  return <><Heading tag="REQUEST JOURNEY" title="Request Trace Explorer" desc="Every recorded event of one request, across browser, web server, API and database, in order." />
    <section className={`${card} p-5`}>
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (query.trim()) set({ id: query.trim() }) }}><input className={`${btn} min-w-0 flex-1 text-left font-mono`} aria-label="Request ID" placeholder="Paste a request ID (X-Request-ID)" value={query} onChange={(e) => setQuery(e.target.value)} /><button className={btn}><Search size={16} /> Find trace</button></form>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm"><span className={muted}>{samples.length ? 'Recent multi-component failures:' : 'No correlated failure recorded yet.'}</span>{samples.map((rid) => <button key={rid} className={`${btn} font-mono`} onClick={() => set({ id: rid })}>{rid.slice(0, 13)}…</button>)}</div>
    </section>
    {id && <section className={`${card} mt-5 p-5`}>
      <PanelTitle title={events.length ? 'Request timeline' : error ? 'Trace unavailable' : trace ? 'No event for this request ID' : 'Loading…'} desc={events.length ? `${id} · ${events.length} events in ${trace.span_ms} ms · ${trace.components.map(componentLabel).join(' → ')}` : error || 'Only failing requests are recorded; check the ID.'} />
      {events.map((e, i) => {
        const offset = Date.parse(e.occurred_at) - t0
        const isOrigin = i === events.findIndex((x) => x.component === trace.probable_origin)
        const c = isOrigin ? colors[0] : ['#a78bfa', '#60a5fa', '#34d399', '#38bdf8'][i % 4]
        return <div key={e.id} className="mt-4 grid gap-2 rounded-lg border border-edge bg-raised p-4 md:grid-cols-[minmax(200px,1fr)_2fr_120px] md:items-center" style={isOrigin ? { borderColor: `${colors[0]}88` } : undefined}>
          <div><strong>{componentLabel(e.component)}</strong> <span className={`font-mono text-xs ${muted}`}>{e.component}</span>{isOrigin && <span className="ml-2 inline-flex items-center gap-1 rounded bg-[#fb567722] px-1.5 text-xs font-semibold text-[#fb5677]"><Flag size={11} />probable origin</span>}<p className={`text-sm [overflow-wrap:anywhere] ${muted}`}>{e.error_type ? `${e.error_type} · ` : ''}{e.message}</p>{e.db_statement && <p className="mt-1 font-mono text-xs [overflow-wrap:anywhere] text-amber-200">{e.db_statement}</p>}</div>
          <div className="relative h-3 rounded bg-[#0e1726]" aria-label={`At +${offset} ms`}><div className="absolute top-0 h-full w-2 rounded" style={{ left: `calc(${(offset / span) * 100}% - ${(offset / span) * 8}px)`, background: c }} /></div>
          <Link className="text-sm text-violet-300 hover:underline" to={`/errors?event=${e.id}`}>+{offset} ms · open</Link>
        </div>
      })}
    </section>}
  </>
}

// ---------------------------------------------------------------- analytics + settings + login
function Analytics() {
  const { rows } = useData()
  const [hours, setHours] = useState('168')
  const data = within(hours, rows)
  const components = [...new Set(data.map((e) => e.service))]
  const series = components.map((c) => ({ component: c, Errors: data.filter((e) => e.service === c).length })).sort((a, b) => b.Errors - a.Errors)
  return <><Heading tag="INSIGHTS" title="Analytics" desc="Compare components and track how error patterns change over time."><Range {...{ hours, setHours }} /></Heading>
    <div className="grid gap-5 xl:grid-cols-[2fr_1fr]"><Trend {...{ hours, data }} /><Distribution data={data} /></div>
    <section className={`${card} mt-5 p-5`}><PanelTitle title="Component Comparison" desc="Total errors by component in the selected time range" /><div className="mt-4" style={{ height: Math.max(160, 48 * series.length) }}><ResponsiveContainer><BarChart data={series} layout="vertical" margin={{ right: 20 }}><CartesianGrid horizontal={false} stroke="#29374b" /><XAxis type="number" allowDecimals={false} tick={{ fill: '#a2b0c5', fontSize: 12 }} /><YAxis type="category" dataKey="component" width={140} tick={{ fill: '#a2b0c5', fontSize: 12 }} /><Tooltip contentStyle={{ background: '#1b273a', borderColor: '#33445b' }} itemStyle={{ color: '#fff' }} /><Bar dataKey="Errors" fill="#a78bfa" radius={[0, 5, 5, 0]} isAnimationActive={false} /></BarChart></ResponsiveContainer></div></section>
  </>
}

function Settings() {
  const profile = useProfile()
  const [form, setForm] = useState(profile)
  const [saved, setSaved] = useState(false)
  const change = (k, v) => { setForm({ ...form, [k]: v }); setSaved(false) }
  return <><Heading tag="WORKSPACE" title="Settings" desc="Display preferences for this browser tab." />
    <form className="grid max-w-3xl gap-4" onSubmit={(e) => { e.preventDefault(); sessionStorage.setItem('logcafe-profile', JSON.stringify(form)); window.dispatchEvent(new Event('profile')); setSaved(true) }}>
      <section className={`${card} grid gap-4 p-5`}><PanelTitle title="Display name" desc="Shown in the header; stored only in this browser tab." />{['name', 'email'].map((k) => <label key={k} className="grid gap-2 text-sm capitalize">{k}<input className={`${btn} justify-start`} type={k === 'email' ? 'email' : 'text'} required value={form[k]} onChange={(e) => change(k, e.target.value)} /></label>)}</section>
      <section className={`${card} grid gap-4 p-5`}><PanelTitle title="Application Preferences" /><label className="grid gap-2 text-sm">Display time zone<select className={btn} value={form.timezone} onChange={(e) => change('timezone', e.target.value)}><option>Local time</option><option>UTC</option></select></label></section>
      <div className="flex items-center gap-4"><button className={`${btn} bg-[#7546d0]`}>Save settings</button><span role="status" className="text-sm text-emerald-300">{saved ? 'Settings saved for this tab.' : ''}</span></div>
    </form>
  </>
}

function Login() {
  const go = useNavigate()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { api.me().then(() => go('/', { replace: true })).catch(() => {}) }, [go])
  const submit = async (e) => {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    setBusy(true); setError('')
    try { await api.login(String(data.get('username')), String(data.get('password'))); go('/', { replace: true }) } catch (err) { setError(err instanceof Unauthorized ? 'Wrong username or password.' : `Login failed: ${err.message}`) } finally { setBusy(false) }
  }
  return <main className="grid min-h-screen place-items-center bg-[radial-gradient(ellipse_at_top,#29204a,#0b1020_65%)] p-5"><section className={`${card} w-full max-w-md p-7 shadow-2xl`}><Brand /><h1 className="mt-8 text-3xl font-bold">Welcome to LogCafé</h1><p className={`mt-3 ${muted}`}>An error is not just a red line in a log. It is a story.</p>
    <form className="mt-7 grid gap-4" onSubmit={submit}>
      <label className="grid gap-2 text-sm">Username<input name="username" autoComplete="username" className={btn} required autoFocus /></label>
      <label className="grid gap-2 text-sm">Password<input name="password" type="password" autoComplete="current-password" className={btn} required /></label>
      <button disabled={busy} className={`${btn} bg-[#7546d0]`}>{busy ? 'Signing in…' : 'Sign in'} <ArrowUpRight size={16} /></button>
      <p role="alert" className="min-h-5 text-sm text-rose-300">{error}</p>
      <p className={`text-sm ${muted}`}>Demo credentials are in the project README (ADMIN_USER / ADMIN_PASSWORD).</p>
    </form></section></main>
}

const router = createBrowserRouter([
  { path: '/login', Component: Login },
  { path: '/', Component: Shell, children: [
    { index: true, Component: Overview }, { path: 'errors', Component: Explorer }, { path: 'topology', Component: Topology },
    { path: 'traces', Component: Traces }, { path: 'analytics', Component: Analytics }, { path: 'settings', Component: Settings },
    { path: '*', element: <><Heading tag="NOT FOUND" title="Page not found" desc="This workspace page does not exist." /><Link to="/" className={btn}>Back to overview</Link></> },
  ] },
])
export default function App() { return <RouterProvider router={router} /> }
