import { useEffect, useRef, useState } from 'react'
import { DateTime } from 'luxon'
import { api, dateLabel } from './lib.js'
import { Button, Empty, Field, Loading, Modal, Status, useAction, useResource } from './ui.jsx'

const days = units => new Intl.NumberFormat('en-MY', { maximumFractionDigits: 1 }).format(Number(units || 0) / 2)
function newOperationId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
const amount = units => `${days(units)} ${Math.abs(Number(units)) === 2 ? 'day' : 'days'}`
const localToday = timezone => DateTime.now().setZone(timezone).toISODate()
const labels = { duty_credit: 'Duty earned', duty_reversal: 'Earning correction', manual: 'Manual adjustment', opening_usage: 'Previously taken', leave_taken: 'Leave approved', leave_refund: 'Leave cancelled' }

function AdjustmentDialog({ person, admin, onClose, onSaved }) {
  const [operationId] = useState(() => newOperationId())
  const action = useAction(onSaved)
  return <Modal title={'Adjust leave · ' + person.name} description="Credits and corrections are recorded in the engineer’s history." onClose={() => { if (!action.busy) onClose() }}>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); const f = new FormData(event.currentTarget); action.run(() => api('/leave/adjustments', { method: 'POST', body: { engineerId: person.id, units: Number(f.get('days')) * 2, reason: f.get('reason'), operationId } })) }}>
      <p>Available: <strong>{days(person.available)} days</strong></p>
      <Field label={admin ? 'Days to add or deduct' : 'Days to add'} hint={admin ? 'Use a negative amount for a debit correction. Half days are supported.' : 'Half days are supported.'}><input aria-label={admin ? 'Days to add or deduct' : 'Days to add'} name="days" type="number" required min={admin ? -3650 : 0.5} max={3650} step="0.5" defaultValue="1" /></Field>
      <Field label="Reason"><textarea name="reason" required maxLength={500} rows={3} /></Field>
      <Status error={action.error} /><div className="dialog-footer"><Button variant="secondary" disabled={action.busy} onClick={onClose}>Cancel</Button><Button type="submit" disabled={action.busy}>Save adjustment</Button></div>
    </form>
  </Modal>
}

function History({ person, timezone }) {
  const resource = useResource(signal => api('/leave/history/' + person.id, { signal }), person.id)
  return <section className="panel schedule-settings"><div className="panel-toolbar"><h2>History · {person.name}</h2></div>
    <Status error={resource.error} />{resource.loading ? <Loading /> : resource.error ? <Button variant="secondary" onClick={resource.refresh}>Try again</Button> : resource.data?.length ? <div className="table-wrap"><table><thead><tr><th>Date</th><th>Activity</th><th>Days</th><th>Reason</th><th>Recorded by</th></tr></thead><tbody>{resource.data.map(entry => <tr key={entry.id}><td>{dateLabel(new Date(Number(entry.created_at)).toISOString(), timezone)}</td><td>{labels[entry.kind] || entry.kind}</td><td>{entry.units > 0 ? '+' : ''}{days(entry.units)}</td><td>{entry.reason}</td><td>{entry.actor_name || 'Automatic'}</td></tr>)}</tbody></table></div> : <Empty title="No leave transactions yet" />}
  </section>
}

export function CompensationPage({ session }) {
  const resource = useResource(signal => api('/leave/balances', { signal }))
  const [selected, setSelected] = useState(null)
  const [adjust, setAdjust] = useState(null)
  const [configuring, setConfiguring] = useState(false)
  const configureButton = useRef(null)
  const [revision, setRevision] = useState(0)
  const staff = ['admin', 'manager'].includes(session.user.role)
  const people = resource.data?.people || []
  const person = people.find(p => p.id === selected) || (!staff ? people[0] : null)
  function refresh() { resource.refresh(); setRevision(n => n + 1) }
  return <>
    <div className="page-heading"><div><h1>Compensation leave</h1><p>See available leave and review days earned from your duties.</p></div></div>
    <Status error={resource.error} />
    <section className="panel">
      <div className="panel-toolbar compensation-toolbar"><h2>{staff ? 'Engineer leave balances' : 'My leave balance'}</h2><div className="heading-actions">
        <Button asChild variant="secondary"><a href="#leave">Leave applications</a></Button>
        {session.user.role === 'admin' && <Button ref={configureButton} variant="secondary" onClick={() => setConfiguring(true)}>Configure earning rules</Button>}
      </div></div>
      <p className="report-help">Available leave can be used for new applications. Awaiting approval is held for pending requests. All amounts are days.</p>
      {resource.loading ? <Loading /> : resource.error ? <div className="leave-load-error"><Empty title="Leave balances could not be loaded" description="Please try again." /><Button variant="secondary" onClick={resource.refresh}>Try again</Button></div> : people.length ? <div className="table-wrap"><table><thead><tr><th>Engineer</th><th>Available leave</th><th>Awaiting approval</th><th>Actions</th></tr></thead><tbody>{people.map(p => <tr key={p.id}>
        <td>{p.name}{(!p.active || p.deleted_at) && <small className="block">Inactive / historical</small>}</td><td><strong>{days(p.available)}</strong></td><td>{days(p.reserved)}</td>
        <td><div className="heading-actions"><Button size="small" variant="secondary" onClick={() => setSelected(p.id)}>View history</Button>{staff && Boolean(p.active) && !p.deleted_at && <Button size="small" onClick={() => setAdjust(p)}>Add / adjust leave</Button>}</div></td>
      </tr>)}</tbody></table></div> : <Empty title="No engineer balances yet" description="Engineer leave balances will appear here once accounts are added." />}
    </section>
    {person && <History key={person.id + ':' + revision} person={person} timezone={session.timezone} />}
    {configuring && session.user.role === 'admin' && <LeaveSettings timezone={session.timezone} onCloseAutoFocus={event => { event.preventDefault(); configureButton.current?.focus() }} onClose={() => setConfiguring(false)} onSaved={refresh} />}
    {adjust && <AdjustmentDialog person={adjust} admin={session.user.role === 'admin'} onClose={() => setAdjust(null)} onSaved={() => { setAdjust(null); refresh() }} />}
  </>
}

function policyMessage(result, removing) {
  const parts = []
  if (result.addedUnits) parts.push(`Added ${amount(result.addedUnits)}`)
  if (result.deductedUnits) parts.push(`Deducted ${amount(result.deductedUnits)}`)
  const count = result.affected.length
  return `${removing ? 'Earning rule removed.' : 'Earning rule saved.'} ${parts.length ? parts.map((part, i) => i ? part[0].toLowerCase() + part.slice(1) : part).join(' and ') + ` across ${count} ${count === 1 ? 'engineer' : 'engineers'}.` : removing ? 'No earned leave needed to be deducted.' : 'Matching duties will earn leave after they finish.'}`
}

function PolicyEditor({ policy, initialPreview, removing, timezone, onClose, onSaved }) {
  const [draft, setDraft] = useState({ days: policy.configured || policy.revision ? String(policy.units / 2) : '', startsOn: policy.startsOn || localToday(timezone) })
  const [preview, setPreview] = useState(initialPreview || null)
  const [confirmed, setConfirmed] = useState(false)
  const [fresh, setFresh] = useState(true)
  const reviewCheck = useRef(null), amountInput = useRef(null)
  const action = useAction(onSaved)
  const previewAction = useAction(p => { setPreview(p); setConfirmed(false); setFresh(true) })
  useEffect(() => { if (preview) reviewCheck.current?.focus(); else amountInput.current?.focus() }, [preview])
  const change = { action: 'save', templateId: policy.templateId, startsOn: draft.startsOn, units: Number(draft.days) * 2 }
  const prettyDate = date => DateTime.fromISO(date, { zone: timezone }).toFormat('d LLL yyyy')
  const title = removing ? 'Remove earning rule' : preview ? 'Review leave changes' : `${policy.configured ? 'Edit' : 'Set up'} earning rule`
  const busy = action.busy || previewAction.busy
  return <Modal title={title} description={removing ? 'Review the leave that will be deducted before removing this rule.' : 'One amount and one counting date for this shift template.'} onClose={() => { if (!busy) onClose() }}>
    {!preview ? <form className="form-stack" onSubmit={e => { e.preventDefault(); previewAction.run(() => api('/leave/rules/preview', { method: 'POST', body: change })) }}>
      <p><strong>{policy.templateName}</strong>{policy.archived && ' (archived template)'}</p>
      {policy.needsReview && <p className="leave-notice">Review this existing rule once to apply a single counting date consistently to this template. The preview will show any changes to earlier credits.</p>}
      <Field label="Leave earned per completed duty" hint="Enter days. For a half day, use 0.5."><input ref={amountInput} aria-label="Leave earned per completed duty" type="number" min="0" max="3650" step="0.5" required value={draft.days} placeholder="e.g. 1" onChange={e => setDraft({ ...draft, days: e.target.value })} /></Field>
      <Field label="Count duties from" hint="Include duties starting on this date and later. Leave is credited only after a duty finishes."><input aria-label="Count duties from" type="date" required value={draft.startsOn} onChange={e => setDraft({ ...draft, startsOn: e.target.value })} /></Field>
      <div className="heading-actions"><Button variant="ghost" size="small" onClick={() => setDraft({ ...draft, startsOn: localToday(timezone) })}>Today</Button><Button variant="ghost" size="small" onClick={() => setDraft({ ...draft, startsOn: DateTime.now().setZone(timezone).startOf('month').toISODate() })}>Start of this month</Button></div>
      {draft.days !== '' && draft.startsOn && <p className="leave-notice">{policy.templateName} earns <strong>{amount(Number(draft.days) * 2)}</strong> per completed duty, counting from <strong>{prettyDate(draft.startsOn)}</strong>.</p>}
      <Status error={previewAction.error} />
      <div className="dialog-footer"><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" disabled={busy}>Preview leave changes</Button></div>
    </form> : <div className="form-stack">
      <p>{removing ? <>Remove earning for <strong>{preview.templateName}</strong>. Leave earned from this template will be deducted. Manual adjustments and leave already taken stay in history.</> : <><strong>{preview.templateName}</strong> earns <strong>{amount(preview.units)}</strong> per completed duty, counting from <strong>{prettyDate(preview.startsOn)}</strong>.</>}</p>
      {!removing && <p className="settings-help">{preview.countedDuties} completed {preview.countedDuties === 1 ? 'duty counts' : 'duties count'} from this date. New matching duties continue to earn leave after they finish.</p>}
      {preview.affected.length ? <div className="table-wrap"><table className="policy-preview-table"><thead><tr><th>Engineer</th><th>Days to add / deduct</th><th>Available after change</th></tr></thead><tbody>{preview.affected.map(p => <tr key={p.engineerId}><td>{p.name}</td><td>{p.delta > 0 ? '+' : ''}{days(p.delta)}</td><td><strong>{days(p.availableAfter)}</strong><small className="block">Previously {days(p.availableBefore)}</small></td></tr>)}</tbody></table></div> : <p>No existing leave balances will change.</p>}
      {preview.affected.some(p => p.availableAfter < 0) && <p className="leave-notice">Some engineers will have negative available leave. They cannot submit further applications until enough credit is available.</p>}
      {preview.duties.length > 0 && <details><summary>View duty details ({preview.duties.length})</summary><div className="leave-date-list">{preview.duties.map(d => <p key={d.shiftId}>{d.name} · {dateLabel(new Date(d.start).toISOString(), timezone)} · {amount(d.units)} <small>(previously {amount(d.beforeUnits)})</small></p>)}</div></details>}
      <label className="leave-checkbox"><input ref={reviewCheck} type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />I have reviewed the days being added or deducted.</label>
      <Status error={previewAction.error || (!fresh ? action.error : '')} />
      {action.error && !fresh && <Button variant="secondary" disabled={busy} onClick={() => previewAction.run(() => api('/leave/rules/preview', { method: 'POST', body: preview.change }))}>Refresh preview</Button>}
      <div className="dialog-footer"><Button variant="secondary" disabled={busy} onClick={() => { if (removing) onClose(); else { setPreview(null); setConfirmed(false) } }}>{removing ? 'Cancel' : 'Back'}</Button><Button variant={removing ? 'danger' : 'primary'} disabled={!confirmed || busy} onClick={() => { setFresh(false); action.run(() => api('/leave/rules/apply', { method: 'POST', body: { change: preview.change, fingerprint: preview.fingerprint } })) }}>{removing ? 'Confirm removal' : 'Confirm and save'}</Button></div>
    </div>}
  </Modal>
}

function LeaveSettings({ timezone, onClose, onSaved, onCloseAutoFocus }) {
  const resource = useResource(signal => api('/leave/settings', { signal }))
  const [editor, setEditor] = useState(null)
  const [success, setSuccess] = useState('')
  const remove = useAction(preview => setEditor({ policy: resource.data.policies.find(p => p.templateId === preview.change.templateId), preview, removing: true }))
  function saved(result) { setSuccess(policyMessage(result, editor.removing)); setEditor(null); resource.refresh(); onSaved() }
  return <Modal onCloseAutoFocus={onCloseAutoFocus} title="Configure earning rules" description="Choose how much leave each shift template earns and when to start counting its duties." onClose={() => { if (!editor && !remove.busy) onClose() }}>
    <div className="form-stack">
      <p className="settings-help">For example: Weekend duty earns 1 day per completed duty, counting from 1 November. Each template has its own amount and date.</p>
      <Status error={resource.error || remove.error} success={success} />
      {resource.loading ? <Loading /> : resource.error ? <Button variant="secondary" onClick={resource.refresh}>Try again</Button> : resource.data?.policies.length ? <div className="table-wrap"><table className="earning-rules-table"><thead><tr><th>Shift template</th><th>Leave per duty</th><th>Count duties from</th><th>Actions</th></tr></thead><tbody>{resource.data.policies.map(p => <tr key={p.templateId}>
        <td><strong>{p.templateName}</strong>{p.archived && <small className="block">Archived template</small>}{p.needsReview && <small className="block">Review existing rule</small>}</td><td>{p.configured ? amount(p.units) : 'No earning rule'}</td><td>{p.configured ? DateTime.fromISO(p.startsOn, { zone: timezone }).toFormat('d LLL yyyy') : '—'}</td>
        <td><div className="heading-actions"><Button size="small" variant="secondary" disabled={remove.busy} aria-label={(p.needsReview ? 'Review' : p.configured ? 'Edit' : 'Set up') + ' earning rule for ' + p.templateName} onClick={() => { setSuccess(''); setEditor({ policy: p, removing: false }) }}>{p.needsReview ? 'Review' : p.configured ? 'Edit' : 'Set up'}</Button>{(p.configured || p.needsReview) && <Button size="small" variant="danger" disabled={remove.busy} aria-label={'Remove earning rule for ' + p.templateName} onClick={() => remove.run(() => api('/leave/rules/preview', { method: 'POST', body: { action: 'delete', templateId: p.templateId } }))}>Remove</Button>}</div></td>
      </tr>)}</tbody></table></div> : <Empty title="No shift templates yet" description="Create a shift template in App settings, then return here to choose the leave it earns." />}
      <p className="settings-help">Templates without an earning rule give no leave. Manual adjustments and leave applications are recorded separately.</p>
      <div className="dialog-footer"><Button variant="secondary" disabled={Boolean(editor) || remove.busy} onClick={onClose}>Done</Button></div>
    </div>
    {editor && <PolicyEditor key={editor.policy.templateId + ':' + editor.removing} policy={editor.policy} initialPreview={editor.preview} removing={editor.removing} timezone={timezone} onClose={() => { setEditor(null); resource.refresh() }} onSaved={saved} />}
  </Modal>
}

function ApplyDialog({ timezone, onClose, onSaved }) {
  const [draft, setDraft] = useState({ from: localToday(timezone), to: localToday(timezone), halves: [] })
  const [reason, setReason] = useState('')
  const [preview, setPreview] = useState(null)
  const [operationId] = useState(() => newOperationId())
  const previewAction = useAction(setPreview)
  const action = useAction(onSaved)
  function change(value) { setDraft({ ...value, halves: value.halves.filter(h => h.date >= value.from && h.date <= value.to) }); setPreview(null) }
  const dates = []
  let cursor = DateTime.fromISO(draft.from)
  const end = DateTime.fromISO(draft.to)
  while (cursor.isValid && cursor <= end && dates.length < 63) { dates.push(cursor); cursor = cursor.plus({ days: 1 }) }
  return <Modal title="Apply for compensation leave" description="Choose full or half days. Submission reserves your available leave until a manager or admin reviews it." onClose={() => { if (!action.busy && !previewAction.busy) onClose() }}>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); action.run(() => api('/leave/requests', { method: 'POST', body: { ...draft, reason, operationId, fingerprint: preview.fingerprint } })) }}>
      <div className="form-grid"><Field label="First leave date"><input type="date" required min={localToday(timezone)} value={draft.from} onChange={e => change({ ...draft, from: e.target.value })} /></Field><Field label="Last leave date"><input type="date" required min={draft.from} value={draft.to} onChange={e => change({ ...draft, to: e.target.value })} /></Field></div>
      <p className="settings-help">Weekends and subscribed public holidays are excluded. Morning is midnight–12:00; afternoon is 12:00–midnight, in {timezone}.</p>
      <div className="leave-date-list">{dates.filter(d => d.weekday < 6).map(d => { const date = d.toISODate(); return <Field key={date} label={d.toFormat('ccc, dd LLL yyyy')}><select value={draft.halves.find(h => h.date === date)?.part || 'full'} onChange={e => change({ ...draft, halves: [...draft.halves.filter(h => h.date !== date), ...(e.target.value === 'full' ? [] : [{ date, part: e.target.value }])] })}><option value="full">Full day</option><option value="am">Morning half day</option><option value="pm">Afternoon half day</option></select></Field> })}</div>
      <Field label="Reason"><textarea required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} rows={3} /></Field>
      <Button variant="secondary" disabled={previewAction.busy || action.busy} onClick={() => previewAction.run(() => api('/leave/preview', { method: 'POST', body: draft }))}>Preview leave and balance</Button>
      {preview && <div className="leave-preview"><p><strong>{days(preview.units)} days requested</strong> · Available {days(preview.available)} · Remaining {days(preview.remaining)}</p>{preview.dates.map(d => <p key={d.date}>{d.date} · {d.excluded || (d.part === 'full' ? 'Full day' : d.part === 'am' ? 'Morning' : 'Afternoon')} · {days(d.units)} days</p>)}</div>}
      <Status error={previewAction.error || action.error} /><div className="dialog-footer"><Button variant="secondary" disabled={action.busy} onClick={onClose}>Cancel</Button><Button type="submit" disabled={!preview || preview.remaining < 0 || action.busy || previewAction.busy}>Submit application</Button></div>
    </form>
  </Modal>
}

function ReviewDialog({ item, session, onClose, onSaved }) {
  const [reason, setReason] = useState('')
  const action = useAction(onSaved)
  const staff = ['admin', 'manager'].includes(session.user.role)
  const start = Math.min(...item.snapshot.dates.filter(d => d.units).map(d => d.start))
  function transition(kind) { action.run(() => api('/leave/requests/' + item.id + '/action', { method: 'POST', body: { version: item.version, action: kind, reason } })) }
  return <Modal title={'Leave application · ' + item.engineer_name} description="Review the requested dates and decision history." onClose={() => { if (!action.busy) onClose() }}>
    <div className="form-stack"><p><strong className="capitalize">{item.status}</strong> · {days(item.units)} days · {item.selection.from} to {item.selection.to}</p><p>{item.reason}</p>
      <div className="leave-date-list">{item.snapshot.dates.map(d => <p key={d.date}>{d.date} · {d.excluded || d.part} · {days(d.units)} days</p>)}</div>
      {item.review_note && <p>Last decision: {item.review_note}</p>}
      <Field label="Decision / cancellation reason"><textarea maxLength={500} value={reason} onChange={e => setReason(e.target.value)} rows={3} /></Field>
      <Status error={action.error} />
      <div className="dialog-footer"><Button variant="secondary" disabled={action.busy} onClick={onClose}>Close</Button>
        {item.status === 'pending' && (staff ? <><Button variant="danger" disabled={action.busy} onClick={() => transition('reject')}>Reject leave</Button><Button disabled={action.busy} onClick={() => transition('approve')}>Approve leave</Button></> : <Button variant="danger" disabled={action.busy} onClick={() => transition('withdraw')}>Withdraw application</Button>)}
        {item.status === 'approved' && (session.user.role === 'admin' || (item.engineer_id === session.user.id && start > Date.now())) && <Button variant="danger" disabled={action.busy || !reason.trim()} onClick={() => transition('cancel')}>{start <= Date.now() ? 'Correct / cancel started leave' : 'Cancel approved leave'}</Button>}
      </div>
    </div>
  </Modal>
}

export function LeaveApplicationsPage({ session }) {
  const resource = useResource(signal => api('/leave/requests', { signal }))
  const [applying, setApplying] = useState(false)
  const [selected, setSelected] = useState(null)
  const [filter, setFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [success, setSuccess] = useState('')
  const engineer = session.user.role === 'engineer'
  const rows = (resource.data || []).filter(r => (filter === 'all' || r.status === filter) && r.engineer_name.toLowerCase().includes(search.toLowerCase()))
  function saved() { setApplying(false); setSelected(null); resource.refresh(); setSuccess('Leave application updated.') }
  return <>
    <div className="page-heading"><div><h1>Leave applications</h1><p>{engineer ? 'Apply using your compensation balance and track decisions.' : 'Review engineer requests and approve compensation leave.'}</p></div>{engineer && <Button onClick={() => setApplying(true)}>Apply for leave</Button>}</div>
    <Status error={resource.error} success={success} />
    <section className="panel"><div className="panel-toolbar report-toolbar"><Button asChild variant="secondary"><a href="#compensation">View balances</a></Button>{!engineer && <Field label="Find engineer"><input type="search" value={search} onChange={e => setSearch(e.target.value)} /></Field>}<Field label="Application status"><select value={filter} onChange={e => setFilter(e.target.value)}>{['all', 'pending', 'approved', 'rejected', 'withdrawn', 'cancelled'].map(s => <option key={s} value={s}>{s === 'all' ? 'All statuses' : s}</option>)}</select></Field></div>
      {resource.loading ? <Loading /> : rows.length ? <div className="table-wrap"><table><thead><tr><th>Engineer</th><th>Dates</th><th>Days</th><th>Status</th><th>Actions</th></tr></thead><tbody>{rows.map(r => <tr key={r.id}><td>{r.engineer_name}</td><td>{r.selection.from} → {r.selection.to}</td><td>{days(r.units)}</td><td className="capitalize">{r.status}</td><td><Button variant="secondary" size="small" onClick={() => setSelected(r)}>View application</Button></td></tr>)}</tbody></table></div> : <Empty title="No leave applications" description="Applications and their decisions will appear here." />}
    </section>
    {applying && <ApplyDialog timezone={session.timezone} onClose={() => setApplying(false)} onSaved={saved} />}
    {selected && <ReviewDialog item={selected} session={session} onClose={() => setSelected(null)} onSaved={saved} />}
  </>
}
