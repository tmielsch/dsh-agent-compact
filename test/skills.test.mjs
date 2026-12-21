// R1: Erkennungsmodul für Skill-Lesungen (beide Pfade, Plan 2026-12-21).
// Die Event-Formen stammen aus real gemessenen Sessions (Zitate unten) und
// aus dem Harness-Code dsh-tool-skill/lib/index.js (Zeilen 135, 168-202).

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  detectSkillReads,
  skillCallNames,
  skillNameFromArguments,
  skillNameFromContent,
  skillPathFromContent,
  skillFooterLine,
} from '../lib/skills.js'

// --- Reale Formen (Zitate aus session-c9864336, vegetation, gemessen 2026-12-21) ---

// tool-call-Block in einer assistant/message (seq 124, turn 2, step 1):
const assistantWithSkillCall = (seq, callId, skillName, turn, step) => ({
  seq,
  type: 'assistant/message',
  data: {
    turn,
    step,
    message: {
      id: 'msg-' + seq,
      role: 'assistant',
      source: { kind: 'model', provider: 'p', model: 'm' },
      content: [
        { type: 'tool-call', id: callId, name: 'skill', arguments: JSON.stringify({ name: skillName }) },
      ],
    },
  },
})

// tool/result eines skill-Calls (seq 126, sourceEventSeqs [125]):
const rendered = (name, path) =>
  '<skill_content name="' + name + '">\n<skill_resources>\nBase directory for this skill: ' + path +
  '\nResolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.\n</skill_resources>\n\n<skill_instructions>\n# ' + name + ' Inhalt\n</skill_instructions>\n</skill_content>'

const toolResultOfSkill = (seq, callId, name, path) => ({
  seq,
  type: 'tool/result',
  data: {
    turn: 2,
    step: 2,
    message: {
      id: 'res-' + seq,
      role: 'tool',
      toolCallId: callId,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text: rendered(name, path) }],
    },
  },
})

// /name-Geste: user/message mit source.kind === "skill-invocation"
// (Form aus dsh-tool-skill:168-202: source {kind, name, form:"instructions"}).
const invocationMessage = (seq, name, path) => ({
  seq,
  type: 'user/message',
  data: {
    source: { kind: 'skill-invocation', name, form: 'instructions' },
    content: [{ type: 'text', text: rendered(name, path) }],
  },
})

// Ein normaler, NICHT-skill tool/result (anderer Aufrufer):
const normalResult = (seq, callId) => ({
  seq,
  type: 'tool/result',
  data: {
    message: {
      id: 'res-' + seq,
      role: 'tool',
      toolCallId: callId,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text: 'irgendein anderes Werkzeug' }],
    },
  },
})

test('skillNameFromArguments liest {"name":"…"}', () => {
  assert.equal(skillNameFromArguments('{"name":"vegetation"}'), 'vegetation')
  assert.equal(skillNameFromArguments('{"name":""}'), null)
  assert.equal(skillNameFromArguments('kaputt'), null)
  assert.equal(skillNameFromArguments(null), null)
})

test('Marker und Pfad aus dem gerenderten Skill-Text (renderSkillContent)', () => {
  const text = rendered('houdini', '/DATA/.dsh/skills/houdini')
  assert.equal(skillNameFromContent(text), 'houdini')
  assert.equal(skillPathFromContent(text), '/DATA/.dsh/skills/houdini')
  assert.equal(skillNameFromContent('kein marker'), null)
  assert.equal(skillPathFromContent('kein pfad'), null)
})

test('skillCallNames sammelt nur skill-Aufrufe (Pfad a)', () => {
  const nodes = [
    assistantWithSkillCall(124, 'call_a', 'vegetation', 2, 1),
    { seq: 125, type: 'tool/call', data: { callId: 'call_a' } },
    { seq: 130, type: 'assistant/message', data: { turn: 3, step: 1, message: { content: [{ type: 'tool-call', id: 'call_b', name: 'read', arguments: '{}' }] } } },
  ]
  const names = skillCallNames(nodes)
  assert.equal(names.get('call_a'), 'vegetation')
  assert.equal(names.get('call_b'), undefined)
})

test('detectSkillReads findet den Werkzeug-Pfad: tool/result nur bei skill-Call-Id', () => {
  const nodes = [
    assistantWithSkillCall(124, 'call_a', 'vegetation', 2, 1),
    { seq: 125, type: 'tool/call', data: { callId: 'call_a' } },
    toolResultOfSkill(126, 'call_a', 'vegetation', '/DATA/.dsh/skills/vegetation'),
    { seq: 129, type: 'assistant/message', data: { turn: 2, step: 2, message: { content: [{ type: 'tool-call', id: 'call_x', name: 'grep', arguments: '{}' }] } } },
    normalResult(130, 'call_x'),
  ]
  const reads = detectSkillReads(nodes)
  assert.equal(reads.length, 1)
  assert.equal(reads[0].kind, 'tool')
  assert.equal(reads[0].seq, 126)
  assert.equal(reads[0].skillName, 'vegetation')
  assert.equal(reads[0].skillPath, '/DATA/.dsh/skills/vegetation')
})

test('detectSkillReads findet den /name-Pfad (source.kind === "skill-invocation")', () => {
  const nodes = [
    { seq: 10, type: 'user/message', data: { content: [{ type: 'text', text: 'normale Nachricht' }] } },
    invocationMessage(12, 'houdini-mcp', '/DATA/.dsh/skills/houdini-mcp'),
  ]
  const reads = detectSkillReads(nodes)
  assert.equal(reads.length, 1)
  assert.equal(reads[0].kind, 'invocation')
  assert.equal(reads[0].seq, 12)
  assert.equal(reads[0].skillName, 'houdini-mcp')
  assert.equal(reads[0].skillPath, '/DATA/.dsh/skills/houdini-mcp')
})

test('detectSkillReads findet BEIDE Pfade in einer Surface und in Surface-Reihenfolge', () => {
  const nodes = [
    { seq: 5, type: 'user/message', data: { source: { kind: 'model' }, content: [{ type: 'text', text: 'hi' }] } },
    invocationMessage(8, 'vegetation', '/DATA/.dsh/skills/vegetation'),
    assistantWithSkillCall(20, 'c1', 'natsura', 3, 1),
    toolResultOfSkill(22, 'c1', 'natsura', '/DATA/.dsh/skills/natsura'),
  ]
  const reads = detectSkillReads(nodes)
  assert.equal(reads.length, 2)
  assert.equal(reads[0].kind, 'invocation')
  assert.equal(reads[0].seq, 8)
  assert.equal(reads[1].kind, 'tool')
  assert.equal(reads[1].seq, 22)
})

test('detectSkillReads ignoriert fremde tool/results und Nicht-Skill-Nachrichten', () => {
  const nodes = [
    { seq: 1, type: 'system/message', data: { content: [{ type: 'text', text: 'systemprompt' }] } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: 'cx', name: 'read', arguments: '{}' }] } } },
    normalResult(3, 'cx'),
    { seq: 4, type: 'user/message', data: { content: [{ type: 'text', text: '<skill_content name="faengung">' }] } },
  ]
  assert.equal(detectSkillReads(nodes).length, 0)
})

test('Ein Skill-Result OHNE passenden Aufruf zaehlt nicht (kein Name am Result)', () => {
  const nodes = [toolResultOfSkill(7, 'verwaist', 'vegetation', '/p')]
  assert.equal(detectSkillReads(nodes).length, 0)
})

test('skillFooterLine nennt Name + Pfad, keine Textkopien', () => {
  const reads = [
    { kind: 'tool', seq: 1, skillName: 'houdini', skillPath: '/DATA/.dsh/skills/houdini' },
    { kind: 'invocation', seq: 2, skillName: 'natsura', skillPath: null },
  ]
  const line = skillFooterLine(reads)
  assert.ok(line.includes('houdini'))
  assert.ok(line.includes('/DATA/.dsh/skills/houdini'))
  assert.ok(line.includes('natsura'))
  assert.ok(line.includes('skill tool'))
  assert.ok(!line.includes('# Houdini')) // kein Inhaltstext
  assert.equal(skillFooterLine([]), null)
})