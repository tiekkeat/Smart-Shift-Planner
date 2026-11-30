import { randomUUID, createHash } from 'node:crypto'
import { DateTime } from 'luxon'
import { z } from 'zod'
import { query, rosterWrite } from './db.js'
import { httpError, rosterTimeZone } from './domain.js'
import { holidayOccurrences } from './holiday-feed.js'
import { id, parse, version } from './validation.js'

const json = value => typeof value === 'string' ? JSON.parse(value) : value
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
const today = () => DateTime.now().setZone(rosterTimeZone).toISODate()
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => DateTime.fromISO(value, { zone: rosterTimeZone }).isValid, 'Choose a valid date.')
const reason = z.string().trim().min(1).max(500)
const units = z.number().int().min(0).max(7300)
const selection = z.object({ from: date, to: date, halves: z.array(z.object({ date, part: z.enum(['am', 'pm']) })).max(63).default([]) })
const setupInput = z.object({ from: date, openingDebits: z.array(z.object({ engineerId: id, units })).max(1000).default([]) })
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
function role(user, roles) { if (!roles.includes(user.role)) throw httpError(403, 'Your role does not allow this leave action.') }
function own(user, engineerId) { role(user, ['admin', 'manager', 'engineer']); if (user.role === 'engineer' && engineerId !== user.id) throw httpError(403, 'You can only access your own leave.') }
async function log(run, actor, action, entity, detail) {
  await run('INSERT INTO audit_log (id,actor_id,action,entity_id,detail,created_at) VALUES (?,?,?,?,?,?)', [randomUUID(), actor.id, action, entity, JSON.stringify(detail), Date.now()])
}
async function notify(run, userId, title, body) {
  await run('INSERT INTO notifications (id,user_id,title,body,created_at) VALUES (?,?,?,?,?)', [randomUUID(), userId, title, body, Date.now()])
}
async function activeEngineer(run, engineerId) {
  const [user] = await run("SELECT id FROM users WHERE id=? AND role='engineer' AND active=1 AND deleted_at IS NULL", [engineerId])
  if (!user) throw httpError(400, 'Choose an active engineer.')
}
async function ledger(run, engineerId, amount, kind, key, note, actor = null) {
  if (!amount) return
  await run('INSERT INTO leave_ledger (id,engineer_id,units,kind,source_key,reason,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?)', [randomUUID(), engineerId, amount, kind, key, note, actor?.id || null, Date.now()])
  await notify(run, engineerId, 'Compensation leave updated', `${amount > 0 ? '+' : ''}${amount / 2} days · ${note}`)
}
async function settings(run) { const [row] = await run('SELECT * FROM leave_settings WHERE id=1'); return row || null }
async function rules(run) { return run('SELECT r.*, t.name AS template_name, t.archived_at FROM leave_rules r JOIN shift_templates t ON t.id=r.template_id ORDER BY r.effective_on DESC, r.id') }
export function dutyEntitlement(shift, allRules, startOn, now = Date.now(), projected = false) {
  const day = DateTime.fromMillis(Number(shift.starts_at), { zone: rosterTimeZone }).toISODate()
  if (shift.cancelled || day < startOn || (!projected && Number(shift.ends_at) > now)) return { units: 0, ruleId: null }
  const rule = allRules.filter(rule => rule.template_id === shift.template_id && rule.effective_on <= day).sort((a, b) => b.effective_on.localeCompare(a.effective_on))[0]
  return { units: rule && rule.deleted_at == null ? Number(rule.units) : 0, ruleId: rule?.id || null }
}
async function policyRows(run) {
  return run('SELECT p.*,t.name AS template_name,t.archived_at FROM leave_earning_policies p JOIN shift_templates t ON t.id=p.template_id ORDER BY p.template_id')
}
async function earningContext(run) { return { config: await settings(run), rules: await rules(run), policies: await policyRows(run) } }
export function policyEntitlement(shift, context, now = Date.now(), projected = false) {
  const policy = context.policies.find(p => p.template_id === shift.template_id)
  if (!policy) return context.config ? dutyEntitlement(shift, context.rules, context.config.starts_on, now, projected) : { units: 0, ruleId: null }
  const day = DateTime.fromMillis(Number(shift.starts_at), { zone: rosterTimeZone }).toISODate()
  const eligible = policy.active && !shift.cancelled && day >= policy.starts_on && (projected || Number(shift.ends_at) <= now)
  return { units: eligible ? Number(policy.units) : 0, ruleId: policy.id }
}
export async function reconcileDuty(run, shift, actor = null, context = null) {
  const ctx = context || await earningContext(run)
  if (!ctx.config && !ctx.policies.length) return
  const desired = policyEntitlement(shift, ctx, context?.now ?? Date.now())
  const [before] = await run('SELECT * FROM leave_duty_credits WHERE shift_id=?', [shift.id])
  if (!before && !desired.units) return
  if (before && Number(before.units) === desired.units && before.engineer_id === shift.engineer_id) {
    if (before.rule_id !== desired.ruleId) await run('UPDATE leave_duty_credits SET rule_id=?,revision=revision+1 WHERE shift_id=?', [desired.ruleId, shift.id])
    return
  }
  const revision = Number(before?.revision || 0) + 1
  if (before?.units) await ledger(run, before.engineer_id, -Number(before.units), 'duty_reversal', `duty:${shift.id}:${revision}:reverse`, 'Correction to previously credited duty', actor)
  if (desired.units) await ledger(run, shift.engineer_id, desired.units, 'duty_credit', `duty:${shift.id}:${revision}:credit`, 'Completed duty · ' + ([...ctx.policies, ...ctx.rules].find(rule => rule.id === desired.ruleId)?.template_name || 'Saved template'), actor)
  if (before) await run('UPDATE leave_duty_credits SET engineer_id=?,units=?,rule_id=?,revision=? WHERE shift_id=?', [shift.engineer_id, desired.units, desired.ruleId, revision, shift.id])
  else await run('INSERT INTO leave_duty_credits (shift_id,engineer_id,units,rule_id,revision) VALUES (?,?,?,?,?)', [shift.id, shift.engineer_id, desired.units, desired.ruleId, revision])
}
export async function syncLeave(run, actor = null, now = Date.now()) {
  const ctx = await earningContext(run)
  if (!ctx.config && !ctx.policies.length) return
  const rows = await run('SELECT s.* FROM shifts s WHERE s.ends_at<=? OR EXISTS (SELECT 1 FROM leave_duty_credits c WHERE c.shift_id=s.id)', [now])
  for (const shift of rows) await reconcileDuty(run, shift, actor, { ...ctx, now })
}
export function accrueLeave() { return rosterWrite(run => syncLeave(run)) }
async function balance(run, engineerId) {
  const [earned] = await run('SELECT COALESCE(SUM(units),0) AS units FROM leave_ledger WHERE engineer_id=?', [engineerId])
  const [held] = await run("SELECT COALESCE(SUM(units),0) AS units FROM leave_requests WHERE engineer_id=? AND status='pending'", [engineerId])
  const ctx = await earningContext(run)
  let projected = 0
  for (const shift of await run('SELECT * FROM shifts WHERE engineer_id=? AND cancelled=0 AND ends_at>?', [engineerId, Date.now()])) projected += policyEntitlement(shift, ctx, Date.now(), true).units
  return { balance: Number(earned.units), reserved: Number(held.units), available: Number(earned.units) - Number(held.units), projected }
}
export async function leaveOverview(user) {
  role(user, ['admin', 'manager', 'engineer'])
  return rosterWrite(async run => {
    await syncLeave(run)
    const people = await run("SELECT id,name,active,deleted_at FROM users WHERE role='engineer'" + (user.role === 'engineer' ? ' AND id=?' : '') + ' ORDER BY name', user.role === 'engineer' ? [user.id] : [])
    const result = []
    for (const person of people) result.push({ ...person, ...await balance(run, person.id) })
    const ctx = await earningContext(run)
    return { enabled: ctx.policies.some(p => p.active) || Boolean(ctx.config), people: result }
  })
}
export async function leaveHistory(user, engineerId) {
  own(user, engineerId)
  return query('SELECT l.*, u.name AS actor_name FROM leave_ledger l LEFT JOIN users u ON u.id=l.actor_id WHERE l.engineer_id=? ORDER BY l.created_at DESC,l.id DESC LIMIT 500', [engineerId])
}
export function adjustLeave(user, input) {
  role(user, ['admin', 'manager'])
  const fields = parse(z.object({ engineerId: id, units: z.number().int().min(-7300).max(7300).refine(n => n !== 0), reason, operationId: id }), input)
  if (fields.units < 0) role(user, ['admin'])
  return rosterWrite(async run => {
    await activeEngineer(run, fields.engineerId)
    const key = 'manual:' + fields.operationId
    const [previous] = await run('SELECT * FROM leave_ledger WHERE source_key=?', [key])
    if (previous) {
      if (previous.actor_id !== user.id || previous.engineer_id !== fields.engineerId || Number(previous.units) !== fields.units || previous.reason !== fields.reason) throw httpError(409, 'This operation was already used for a different adjustment.')
      return balance(run, fields.engineerId)
    }
    await ledger(run, fields.engineerId, fields.units, 'manual', key, fields.reason, user)
    await log(run, user, 'leave.adjusted', fields.engineerId, fields)
    return balance(run, fields.engineerId)
  })
}
export async function leaveSettings(user) {
  role(user, ['admin'])
  const ctx = await earningContext(query)
  const templates = await query('SELECT id,name,archived_at FROM shift_templates ORDER BY name')
  const policies = templates.map(t => {
    const p = ctx.policies.find(p => p.template_id === t.id)
    const legacy = ctx.rules.filter(r => r.template_id === t.id && r.deleted_at == null)
    const current = legacy.find(r => r.effective_on <= today()) || legacy.at(-1)
    const startsOn = current ? [current.effective_on, ctx.config?.starts_on || current.effective_on].sort().at(-1) : today()
    return { templateId: t.id, templateName: t.name, archived: t.archived_at != null, configured: p ? Boolean(p.active) : Boolean(current), needsReview: !p && ctx.rules.some(r => r.template_id === t.id),
      startsOn: p?.starts_on || startsOn, units: p ? Number(p.units) : Number(current?.units || 0), revision: p?.revision || 0 }
  }).filter(p => !p.archived || p.configured || p.needsReview)
  return { config: ctx.config, rules: ctx.rules.filter(r => r.deleted_at == null), templates: templates.filter(t => t.archived_at == null), policies }
}
const policyChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save'), templateId: id, startsOn: date, units }),
  z.object({ action: z.literal('delete'), templateId: id }),
])
function parsePolicyChange(input) {
  if (input?.action === 'start' || input?.effectiveOn || input?.ruleId) throw httpError(409, 'Refresh the page. Earning rules now use one counting date per template.')
  return parse(policyChange, input)
}
async function policyChangeState(run, change) {
  const ctx = await earningContext(run), now = Date.now()
  const [template] = await run('SELECT id,name,archived_at FROM shift_templates WHERE id=?', [change.templateId])
  const before = ctx.policies.find(p => p.template_id === change.templateId) || null
  const legacy = ctx.rules.filter(r => r.template_id === change.templateId)
  if (!template || (template.archived_at != null && !before && !legacy.length)) throw httpError(400, 'Choose an available shift template.')
  if (change.action === 'delete' && (before ? !before.active : !legacy.length)) throw httpError(404, 'This template has no earning rule to remove.')
  const candidate = legacy.find(r => r.deleted_at == null && r.effective_on <= today()) || legacy.filter(r => r.deleted_at == null).at(-1)
  const legacyStart = candidate ? [candidate.effective_on, ctx.config?.starts_on || candidate.effective_on].sort().at(-1) : today()
  const after = { id: before?.id || 'new-policy', template_id: template.id, template_name: template.name,
    starts_on: change.action === 'save' ? change.startsOn : before?.starts_on || legacyStart,
    units: change.action === 'save' ? change.units : Number(before?.units || candidate?.units || 0), active: change.action === 'save', revision: Number(before?.revision || 0) + 1 }
  const next = { ...ctx, policies: [...ctx.policies.filter(p => p.template_id !== template.id), after] }
  const shifts = await run('SELECT s.*,u.name AS engineer_name FROM shifts s JOIN users u ON u.id=s.engineer_id ORDER BY s.id')
  const credits = await run('SELECT * FROM leave_duty_credits ORDER BY shift_id')
  const people = await run('SELECT id,name FROM users ORDER BY id')
  const totals = await run('SELECT engineer_id,SUM(units) AS units FROM leave_ledger GROUP BY engineer_id ORDER BY engineer_id')
  const held = await run("SELECT engineer_id,SUM(units) AS units FROM leave_requests WHERE status='pending' GROUP BY engineer_id ORDER BY engineer_id")
  const delta = new Map(), add = (key, amount) => delta.set(key, (delta.get(key) || 0) + amount)
  for (const c of credits) add(c.engineer_id, -Number(c.units))
  for (const s of shifts) add(s.engineer_id, policyEntitlement(s, next, now).units)
  const affected = people.map(p => {
    const balance = Number(totals.find(t => t.engineer_id === p.id)?.units || 0), reserved = Number(held.find(t => t.engineer_id === p.id)?.units || 0)
    const change = delta.get(p.id) || 0
    return { engineerId: p.id, name: p.name, delta: change, availableBefore: balance - reserved, availableAfter: balance + change - reserved }
  }).filter(p => p.delta !== 0)
  const duties = shifts.filter(s => s.template_id === template.id && !s.cancelled && Number(s.ends_at) <= now).map(s => {
    const current = credits.find(c => c.shift_id === s.id), desired = policyEntitlement(s, next, now).units
    return { shiftId: s.id, engineerId: s.engineer_id, name: s.engineer_name, start: Number(s.starts_at), end: Number(s.ends_at), beforeUnits: Number(current?.units || 0), units: desired, counted: after.active && DateTime.fromMillis(Number(s.starts_at), { zone: rosterTimeZone }).toISODate() >= after.starts_on }
  }).filter(d => d.beforeUnits || d.units || d.counted)
  const countedDuties = shifts.filter(s => s.template_id === template.id && !s.cancelled && Number(s.ends_at) <= now && after.active && DateTime.fromMillis(Number(s.starts_at), { zone: rosterTimeZone }).toISODate() >= after.starts_on).length
  const snapshot = { change, ctx, credits, people, totals, held, shifts: shifts.map(s => ({ ...s, completed: Number(s.ends_at) <= now })) }
  return { before, after, now, preview: { change, templateName: template.name, needsReview: !before && legacy.length > 0, startsOn: after.starts_on, units: Number(after.units), countedDuties, duties, affected,
    addedUnits: affected.reduce((n, p) => n + Math.max(0, p.delta), 0), deductedUnits: affected.reduce((n, p) => n + Math.max(0, -p.delta), 0), fingerprint: digest(snapshot) }, legacyIds: legacy.map(r => r.id) }
}
export function previewEarningPolicy(user, input) {
  role(user, ['admin']); const change = parsePolicyChange(input)
  return rosterWrite(async run => (await policyChangeState(run, change)).preview)
}
export function applyEarningPolicy(user, input) {
  role(user, ['admin'])
  const change = parsePolicyChange(input?.change), token = parse(fingerprint, input?.fingerprint)
  return rosterWrite(async run => {
    const state = await policyChangeState(run, change), { before, after, preview } = state
    if (preview.fingerprint !== token) throw httpError(409, 'Duties, rules, or balances changed. Refresh and review the preview again.')
    const policyId = before?.id || randomUUID(), updatedAt = Date.now()
    if (before) await run('UPDATE leave_earning_policies SET starts_on=?,units=?,active=?,revision=revision+1,updated_by=?,updated_at=? WHERE id=?', [after.starts_on, after.units, after.active, user.id, updatedAt, policyId])
    else await run('INSERT INTO leave_earning_policies (id,template_id,starts_on,units,active,revision,updated_by,updated_at) VALUES (?,?,?,?,?,?,?,?)', [policyId, after.template_id, after.starts_on, after.units, after.active, after.revision, user.id, updatedAt])
    await syncLeave(run, user, state.now)
    await log(run, user, change.action === 'delete' ? 'leave.policy_removed' : 'leave.policy_saved', policyId, { before, after: { ...after, id: policyId, updated_by: user.id, updated_at: updatedAt }, supersededLegacyRules: state.legacyIds, affected: preview.affected })
    return { policyId, affected: preview.affected, addedUnits: preview.addedUnits, deductedUnits: preview.deductedUnits }
  })
}

// Legacy helpers remain for existing installations and regression coverage.
// Public configuration writes use the single-template policy endpoints above.
export function saveLeaveRule(user, input) {
  role(user, ['admin'])
  const fields = parse(z.object({ templateId: id, effectiveOn: date, units }), input)
  return rosterWrite(async run => {
    const config = await settings(run)
    if (config) throw httpError(409, 'Preview the balance changes before saving an active earning rule.')
    const [template] = await run('SELECT id FROM shift_templates WHERE id=? AND archived_at IS NULL', [fields.templateId])
    if (!template) throw httpError(400, 'Choose an active template.')
    const [existing] = await run('SELECT id FROM leave_rules WHERE template_id=? AND effective_on=?', [fields.templateId, fields.effectiveOn])
    const ruleId = existing?.id || randomUUID()
    if (existing) await run('UPDATE leave_rules SET units=?,created_by=?,created_at=?,deleted_at=NULL WHERE id=?', [fields.units, user.id, Date.now(), ruleId])
    else await run('INSERT INTO leave_rules (id,template_id,effective_on,units,created_by,created_at) VALUES (?,?,?,?,?,?)', [ruleId, fields.templateId, fields.effectiveOn, fields.units, user.id, Date.now()])
    await log(run, user, 'leave.rule_saved', ruleId, fields)
    return { id: ruleId }
  })
}
const ruleChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save'), ruleId: id.optional(), templateId: id, effectiveOn: date, units }),
  z.object({ action: z.literal('delete'), ruleId: id }),
  z.object({ action: z.literal('start'), startsOn: date }),
])

// Preview and apply share the same calculation, protected by the roster lock.
// Deleted versions remain zero-rate boundaries so an older rate cannot reappear.
async function ruleChangeState(run, change) {
  const config = await settings(run), allRules = await rules(run)
  let nextRules = allRules.map(r => ({ ...r })), nextConfig = config && { ...config }, before = null, after = null
  if (change.action === 'start') {
    if (!config) throw httpError(409, 'Use historical setup to activate earning first.')
    if (change.startsOn > today()) throw httpError(400, 'Choose today or an earlier earning start date.')
    nextConfig.starts_on = change.startsOn
  } else if (change.action === 'delete') {
    before = allRules.find(r => r.id === change.ruleId && r.deleted_at == null)
    if (!before) throw httpError(404, 'This earning rule is no longer available.')
    after = { ...before, deleted_at: 1 }
    nextRules = nextRules.map(r => r.id === before.id ? after : r)
  } else {
    before = change.ruleId ? allRules.find(r => r.id === change.ruleId && r.deleted_at == null) : allRules.find(r => r.template_id === change.templateId && r.effective_on === change.effectiveOn)
    if (change.ruleId && !before) throw httpError(404, 'This earning rule is no longer available.')
    if (before && before.template_id !== change.templateId) throw httpError(400, 'A rule must keep its original template.')
    const [template] = await run('SELECT id,name,archived_at FROM shift_templates WHERE id=?', [change.templateId])
    if (!template || (template.archived_at != null && !before)) throw httpError(400, 'Choose an active template.')
    if (allRules.some(r => r.id !== before?.id && r.template_id === change.templateId && r.effective_on === change.effectiveOn)) throw httpError(409, 'A rule already uses this template and effective date.')
    after = { ...before, id: before?.id || 'new-rule', template_id: change.templateId, template_name: template.name, effective_on: change.effectiveOn, units: change.units, deleted_at: null }
    nextRules = before ? nextRules.map(r => r.id === before.id ? after : r) : [...nextRules, after]
  }
  const now = Date.now()
  const shifts = await run('SELECT s.*,u.name AS engineer_name FROM shifts s JOIN users u ON u.id=s.engineer_id ORDER BY s.id')
  const credits = await run('SELECT * FROM leave_duty_credits ORDER BY shift_id')
  const people = await run('SELECT id,name FROM users ORDER BY id')
  const ledgerTotals = await run('SELECT engineer_id,SUM(units) AS units FROM leave_ledger GROUP BY engineer_id ORDER BY engineer_id')
  const reservations = await run("SELECT engineer_id,SUM(units) AS units FROM leave_requests WHERE status='pending' GROUP BY engineer_id ORDER BY engineer_id")
  const delta = new Map(), projectedBefore = new Map(), projectedAfter = new Map()
  const add = (map, key, amount) => map.set(key, (map.get(key) || 0) + amount)
  for (const credit of credits) add(delta, credit.engineer_id, -Number(credit.units))
  if (nextConfig) for (const shift of shifts) add(delta, shift.engineer_id, dutyEntitlement(shift, nextRules, nextConfig.starts_on, now).units)
  for (const shift of shifts.filter(s => Number(s.ends_at) > now)) {
    if (config) add(projectedBefore, shift.engineer_id, dutyEntitlement(shift, allRules, config.starts_on, now, true).units)
    if (nextConfig) add(projectedAfter, shift.engineer_id, dutyEntitlement(shift, nextRules, nextConfig.starts_on, now, true).units)
  }
  const affected = people.map(p => {
    const balance = Number(ledgerTotals.find(l => l.engineer_id === p.id)?.units || 0)
    const reserved = Number(reservations.find(r => r.engineer_id === p.id)?.units || 0)
    return { engineerId: p.id, name: p.name, balance, reserved, delta: delta.get(p.id) || 0,
      resultingBalance: balance + (delta.get(p.id) || 0), resultingAvailable: balance + (delta.get(p.id) || 0) - reserved,
      projectedBefore: projectedBefore.get(p.id) || 0, projectedAfter: projectedAfter.get(p.id) || 0 }
  }).filter(p => p.delta || p.projectedBefore !== p.projectedAfter)
  const snapshot = { change, config, allRules, credits, people, ledgerTotals, reservations, shifts: shifts.map(s => ({ ...s, completed: Number(s.ends_at) <= now })) }
  return { before, after, config, now, preview: { change, earningStart: nextConfig?.starts_on || null, enabled: Boolean(config), templateName: after?.template_name || null, effectiveOn: after?.effective_on || null,
    beforeStart: config?.starts_on || null, affected, fingerprint: digest(snapshot) } }
}
export function previewRuleChange(user, input) {
  role(user, ['admin']); const change = parse(ruleChange, input)
  return rosterWrite(async run => (await ruleChangeState(run, change)).preview)
}
export function applyRuleChange(user, input) {
  role(user, ['admin'])
  const fields = parse(z.object({ change: ruleChange, fingerprint }), input)
  return rosterWrite(async run => {
    const state = await ruleChangeState(run, fields.change), { before, after, config, preview } = state
    if (preview.fingerprint !== fields.fingerprint) throw httpError(409, 'Rules, duties, or balances changed. Review a fresh preview before applying.')
    let entityId = user.id
    const changedAt = Date.now()
    if (fields.change.action === 'start') await run('UPDATE leave_settings SET starts_on=? WHERE id=1', [fields.change.startsOn])
    else if (fields.change.action === 'delete') {
      entityId = before.id
      await run('UPDATE leave_rules SET deleted_at=? WHERE id=?', [changedAt, before.id])
      after.deleted_at = changedAt
    } else {
      entityId = before?.id || randomUUID()
      if (before) await run('UPDATE leave_rules SET effective_on=?,units=?,deleted_at=NULL,created_by=?,created_at=? WHERE id=?', [after.effective_on, after.units, user.id, changedAt, entityId])
      else await run('INSERT INTO leave_rules (id,template_id,effective_on,units,created_by,created_at) VALUES (?,?,?,?,?,?)', [entityId, after.template_id, after.effective_on, after.units, user.id, changedAt])
      Object.assign(after, { id: entityId, created_by: user.id, created_at: changedAt })
    }
    await syncLeave(run, user, state.now)
    await log(run, user, fields.change.action === 'delete' ? 'leave.rule_deleted' : fields.change.action === 'start' ? 'leave.start_changed' : 'leave.rule_saved', entityId, { before: fields.change.action === 'start' ? config : before, after: fields.change.action === 'start' ? { ...config, starts_on: fields.change.startsOn } : after, affected: preview.affected })
    return { id: entityId, affected: preview.affected }
  })
}

async function setupPreview(run, input) {
  if (await settings(run)) throw httpError(409, 'Automatic earning is already activated.')
  if (input.from > today()) throw httpError(400, 'Choose today or an earlier earning start date.')
  if (new Set(input.openingDebits.map(x => x.engineerId)).size !== input.openingDebits.length) throw httpError(400, 'Choose each engineer once.')
  const allRules = await rules(run)
  const shifts = await run('SELECT s.*,u.name AS engineer_name,t.name AS template_name FROM shifts s JOIN users u ON u.id=s.engineer_id LEFT JOIN shift_templates t ON t.id=s.template_id WHERE s.cancelled=0 AND s.ends_at<=? ORDER BY s.starts_at,s.id', [Date.now()])
  const duties = shifts.filter(s => DateTime.fromMillis(Number(s.starts_at), { zone: rosterTimeZone }).toISODate() >= input.from).map(s => ({ id: s.id, engineerId: s.engineer_id, name: s.engineer_name, templateId: s.template_id, templateName: s.template_name || null, start: Number(s.starts_at), end: Number(s.ends_at), version: s.version, ...dutyEntitlement(s, allRules, input.from) }))
  for (const debit of input.openingDebits) await activeEngineer(run, debit.engineerId)
  const prior = await run('SELECT id,engineer_id,units FROM leave_ledger ORDER BY id')
  return { ...input, duties, fingerprint: digest({ input, duties, rules: allRules, prior }) }
}
export function previewLeaveSetup(user, input) { role(user, ['admin']); const fields = parse(setupInput, input); return rosterWrite(run => setupPreview(run, fields)) }
export function activateLeave(user, input) {
  role(user, ['admin'])
  const fields = parse(setupInput.extend({ fingerprint }), input)
  return rosterWrite(async run => {
    const p = await setupPreview(run, { from: fields.from, openingDebits: fields.openingDebits })
    if (p.fingerprint !== fields.fingerprint) throw httpError(409, 'Setup changed. Review a new preview before activating.')
    await run('INSERT INTO leave_settings (id,starts_on,activated_at,activated_by) VALUES (1,?,?,?)', [fields.from, Date.now(), user.id])
    for (const debit of fields.openingDebits) await ledger(run, debit.engineerId, -debit.units, 'opening_usage', 'opening:' + debit.engineerId, 'Compensation leave already taken since ' + fields.from, user)
    await syncLeave(run, user)
    await log(run, user, 'leave.activated', user.id, { from: fields.from, openingDebits: fields.openingDebits })
    return { activated: true }
  })
}

export function leaveDays(input, holidays = new Set(), now = Date.now()) {
  const fields = parse(selection, input)
  const start = DateTime.fromISO(fields.from, { zone: rosterTimeZone }), end = DateTime.fromISO(fields.to, { zone: rosterTimeZone })
  if (end < start || end.diff(start, 'days').days > 62) throw httpError(400, 'Choose a leave range of up to 63 days.')
  if (fields.from < DateTime.fromMillis(now, { zone: rosterTimeZone }).toISODate()) throw httpError(400, 'Leave must start today or later.')
  const parts = new Map()
  for (const half of fields.halves) {
    if (parts.has(half.date) || half.date < fields.from || half.date > fields.to) throw httpError(400, 'Choose one half-day option per date within the range.')
    parts.set(half.date, half.part)
  }
  const dates = []
  for (let d = start; d <= end; d = d.plus({ days: 1 })) {
    const day = d.toISODate(), part = parts.get(day) || 'full'
    const excluded = d.weekday > 5 ? 'Weekend' : holidays.has(day) ? 'Public holiday' : null
    const from = part === 'pm' ? d.set({ hour: 12 }) : d
    const to = part === 'am' ? d.set({ hour: 12 }) : d.plus({ days: 1 })
    dates.push({ date: day, part, excluded, units: excluded ? 0 : part === 'full' ? 2 : 1, start: from.toMillis(), end: to.toMillis() })
  }
  return { selection: fields, dates, units: dates.reduce((n, d) => n + d.units, 0) }
}
async function holidayDates(run, input) {
  const holidays = new Set()
  const end = DateTime.fromISO(input.to, { zone: rosterTimeZone }).plus({ days: 1 }).toISODate()
  for (const feed of await run('SELECT calendar_data FROM holiday_feeds')) {
    let events
    try { events = holidayOccurrences(feed.calendar_data, input.from, end) } catch { throw httpError(409, 'A public holiday calendar cannot be read. Ask an admin to refresh it before applying.') }
    for (const event of events) {
      let d = DateTime.fromISO(event.start.slice(0, 10) < input.from ? input.from : event.start.slice(0, 10), { zone: rosterTimeZone })
      const until = DateTime.fromISO(event.end.slice(0, 10), { zone: rosterTimeZone })
      while (d < until && d.toISODate() <= input.to) { if (d.toISODate() >= input.from) holidays.add(d.toISODate()); d = d.plus({ days: 1 }) }
    }
  }
  return holidays
}
export async function assertNoLeave(run, engineerId, start, end) {
  const [conflict] = await run("SELECT i.id FROM leave_intervals i JOIN leave_requests r ON r.id=i.request_id WHERE i.engineer_id=? AND r.status='approved' AND i.starts_at<? AND i.ends_at>? LIMIT 1", [engineerId, end, start])
  if (conflict) throw httpError(409, 'This engineer has approved leave during the duty. Reassign the duty or cancel the leave first.')
}
async function checkRequestConflicts(run, engineerId, dates, requestId = '') {
  for (const d of dates.filter(d => d.units)) {
    const [duty] = await run('SELECT id FROM shifts WHERE engineer_id=? AND cancelled=0 AND starts_at<? AND ends_at>? LIMIT 1', [engineerId, d.end, d.start])
    if (duty) throw httpError(409, 'Requested leave overlaps assigned duty on ' + d.date + '. Reassign it first.')
    const [other] = await run("SELECT i.id FROM leave_intervals i JOIN leave_requests r ON r.id=i.request_id WHERE i.engineer_id=? AND r.status IN ('pending','approved') AND r.id<>? AND i.starts_at<? AND i.ends_at>? LIMIT 1", [engineerId, requestId, d.end, d.start])
    if (other) throw httpError(409, 'You already have pending or approved leave on ' + d.date + '.')
  }
}
async function applicationPreview(run, user, input) {
  await activeEngineer(run, user.id)
  const p = leaveDays(input, await holidayDates(run, input))
  if (!p.units) throw httpError(400, 'The selected range has no chargeable working days.')
  await checkRequestConflicts(run, user.id, p.dates)
  const b = await balance(run, user.id)
  return { ...p, ...b, remaining: b.available - p.units, fingerprint: digest(p) }
}
export function previewLeave(user, input) {
  role(user, ['engineer']); const fields = parse(selection, input)
  return rosterWrite(async run => { await syncLeave(run); return applicationPreview(run, user, fields) })
}
export function submitLeave(user, input) {
  role(user, ['engineer'])
  const fields = parse(selection.extend({ reason, fingerprint, operationId: id }), input)
  return rosterWrite(async run => {
    const [previous] = await run('SELECT * FROM leave_requests WHERE id=?', [fields.operationId])
    if (previous) {
      if (previous.engineer_id !== user.id || previous.reason !== fields.reason || digest(json(previous.selection_json)) !== digest({ from: fields.from, to: fields.to, halves: fields.halves })) throw httpError(409, 'This operation was already submitted with different details.')
      return { id: previous.id }
    }
    await syncLeave(run)
    const p = await applicationPreview(run, user, fields)
    if (p.fingerprint !== fields.fingerprint) throw httpError(409, 'Dates or holidays changed. Preview the request again.')
    if (p.remaining < 0) throw httpError(409, 'Insufficient available compensation leave.')
    const rid = fields.operationId
    await run('INSERT INTO leave_requests (id,engineer_id,reason,status,units,selection_json,snapshot_json,created_at) VALUES (?,?,?,?,?,?,?,?)', [rid, user.id, fields.reason, 'pending', p.units, JSON.stringify(p.selection), JSON.stringify(p), Date.now()])
    for (const d of p.dates.filter(d => d.units)) await run('INSERT INTO leave_intervals (id,request_id,engineer_id,starts_at,ends_at) VALUES (?,?,?,?,?)', [randomUUID(), rid, user.id, d.start, d.end])
    for (const staff of await run("SELECT id FROM users WHERE active=1 AND deleted_at IS NULL AND role IN ('admin','manager')")) await notify(run, staff.id, 'Leave application submitted', user.name + ' requested compensation leave.')
    await log(run, user, 'leave.submitted', rid, { units: p.units })
    return { id: rid }
  })
}
export async function listLeave(user) {
  role(user, ['engineer', 'admin', 'manager'])
  const rows = await query('SELECT r.*,u.name AS engineer_name FROM leave_requests r JOIN users u ON u.id=r.engineer_id' + (user.role === 'engineer' ? ' WHERE r.engineer_id=?' : '') + ' ORDER BY r.created_at DESC,r.id DESC LIMIT 500', user.role === 'engineer' ? [user.id] : [])
  return rows.map(r => ({ ...r, selection: json(r.selection_json), snapshot: json(r.snapshot_json) }))
}
export function transitionLeave(user, requestId, input) {
  const fields = parse(z.object({ version, action: z.enum(['approve', 'reject', 'withdraw', 'cancel']), reason: z.string().trim().max(500).default('') }), input)
  return rosterWrite(async run => {
    role(user, ['engineer', 'admin', 'manager'])
    const [r] = await run('SELECT * FROM leave_requests WHERE id=?', [requestId])
    if (!r) throw httpError(404, 'Leave application not found.')
    own(user, r.engineer_id)
    const expected = { approve: 'approved', reject: 'rejected', withdraw: 'withdrawn', cancel: 'cancelled' }[fields.action]
    if (r.status === expected && r.reviewed_by === user.id && Number(r.version) === fields.version + 1) return { status: r.status }
    if (Number(r.version) !== fields.version) throw httpError(409, 'The application changed. Refresh before continuing.')
    const snapshot = json(r.snapshot_json)
    const dates = snapshot.dates.filter(d => d.units)
    if (fields.action === 'approve' || fields.action === 'reject') {
      role(user, ['admin', 'manager'])
      if (r.status !== 'pending') throw httpError(409, 'Only pending applications can be reviewed.')
      if (fields.action === 'approve') {
        await activeEngineer(run, r.engineer_id)
        await syncLeave(run)
        const selected = json(r.selection_json)
        const current = leaveDays(selected, await holidayDates(run, selected))
        if (digest(current.dates) !== digest(snapshot.dates)) throw httpError(409, 'Public holidays changed. Reject this request and ask the engineer to preview and submit again.')
        await checkRequestConflicts(run, r.engineer_id, dates, r.id)
        const b = await balance(run, r.engineer_id)
        if (b.available < 0) throw httpError(409, 'The reserved balance is no longer covered. Add credit or reject the request.')
        await ledger(run, r.engineer_id, -Number(r.units), 'leave_taken', 'request:' + r.id + ':approved', 'Approved compensation leave', user)
      }
    } else if (fields.action === 'withdraw') {
      role(user, ['engineer'])
      if (r.status !== 'pending') throw httpError(409, 'Only pending applications can be withdrawn.')
    } else {
      if (r.status !== 'approved') throw httpError(409, 'Only approved leave can be cancelled.')
      if (user.role !== 'admin' && (user.id !== r.engineer_id || Math.min(...dates.map(d => d.start)) <= Date.now())) throw httpError(403, 'Only the engineer can cancel future leave; started leave requires an admin correction.')
      if (!fields.reason) throw httpError(400, 'Provide a cancellation reason.')
      await ledger(run, r.engineer_id, Number(r.units), 'leave_refund', 'request:' + r.id + ':cancelled', fields.reason, user)
    }
    await run('UPDATE leave_requests SET status=?,version=version+1,reviewed_by=?,review_note=?,reviewed_at=? WHERE id=?', [expected, user.id, fields.reason, Date.now(), r.id])
    await log(run, user, 'leave.' + expected, r.id, { reason: fields.reason })
    await notify(run, r.engineer_id, 'Leave application ' + expected, fields.reason || 'Open Leave applications for details.')
    return { status: expected }
  })
}
export function registerLeave(app, authenticated) {
  const allowed = fn => authenticated(['admin', 'manager', 'engineer'], fn)
  app.get('/api/app/leave/balances', allowed(user => leaveOverview(user)))
  app.get('/api/app/leave/history/:id', allowed((user, req) => leaveHistory(user, parse(id, req.params.id))))
  app.post('/api/app/leave/adjustments', allowed((user, req) => adjustLeave(user, req.body)))
  app.get('/api/app/leave/settings', allowed(user => leaveSettings(user)))
  app.post('/api/app/leave/rules/preview', allowed((user, req) => previewEarningPolicy(user, req.body)))
  app.post('/api/app/leave/rules/apply', allowed((user, req) => applyEarningPolicy(user, req.body)))
  const retired = allowed(user => { role(user, ['admin']); throw httpError(409, 'Refresh the page and configure one earning rule per template. Separate activation is no longer needed.') })
  for (const path of ['rules', 'setup-preview', 'activate']) app.post('/api/app/leave/' + path, retired)
  app.post('/api/app/leave/preview', allowed((user, req) => previewLeave(user, req.body)))
  app.post('/api/app/leave/requests', allowed((user, req) => submitLeave(user, req.body)))
  app.get('/api/app/leave/requests', allowed(user => listLeave(user)))
  app.post('/api/app/leave/requests/:id/action', allowed((user, req) => transitionLeave(user, parse(id, req.params.id), req.body)))
}
