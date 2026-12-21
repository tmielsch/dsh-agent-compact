// S1–S4: die Naht (Seam) — hergeleitet, nie gespeichert (Plan 2026-12-21).
// Die Event-Formen stems from real gemessenen Sessions; die Testdaten bilden
// das im Plan beschriebene Lesemuster ab (Skills am Anfang, dann Arbeit).

import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveSeam, clampStartToSeam, SEAM_QUIET_STEPS, SEAM_WINDOW_TOKENS } from '../lib/seam.js'

const sys = (seq) => ({ seq, type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } })
const userMsg = (seq, text) => ({ seq, type: 'user/message', data: { content: [{ type: 'text', text }] } })
const assistantMsg = (seq, turn, step, text = 'antwort') => ({
  seq, type: 'assistant/message',
  data: { turn, step, message: { content: [{ type: 'text', text }] } },
})
const skillCall = (seq, callId, name, turn, step) => ({
  seq, type: 'assistant/message',
  data: { turn, step, message: { content: [{ type: 'tool-call', id: callId, name: 'skill', arguments: JSON.stringify({ name }) }] } },
})
const skillResult = (seq, callId, name, path) => ({
  seq, type: 'tool/result',
  data: { message: { toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text: '<skill_content name="' + name + '">\nBase directory for this skill: ' + path + '\n</skill_content>' }] } },
})

// Ein Surface-Aufbau wie das im Plan beschriebene Lesemuster.
// Seq-Vergabe bei reads=R und quietSteps=Q:
//   seq0 = sys | seq1 = user | je Read: seq(2+2i)=call, seq(3+2i)=result
//   → letzter Read = seq(1+2R) | Schritte: seq(2+2R) .. seq(1+2R+Q)
function warmUpSurface({ reads = 2, quietSteps = 4, tokenEach = 1000 } = {}) {
  const nodes = [sys(0)]
  const tokens = new Map([[0, 5000]])
  let seq = 1
  nodes.push(userMsg(seq++, 'Aufgabe')); tokens.set(seq - 1, 100)
  for (let i = 0; i < reads; i++) {
    const t = seq++
    nodes.push(skillCall(t, 'c' + i, 'skill' + i, 1, i + 1)); tokens.set(t, tokenEach)
    const r = seq++
    nodes.push(skillResult(r, 'c' + i, 'skill' + i, '/skills/skill' + i)); tokens.set(r, tokenEach)
  }
  for (let i = 0; i < quietSteps; i++) {
    const a = seq++
    nodes.push(assistantMsg(a, 2, i + 1)); tokens.set(a, 100)
  }
  return { nodes, tokens }
}

test('Konstanten: M=4 und Fenster 139264 (Mitte der Plan-Spanne 128–150k)', () => {
  assert.equal(SEAM_QUIET_STEPS, 4)
  assert.equal(SEAM_WINDOW_TOKENS, 139264)
})

test('Kein Skill-Read auf der Surface: keine Naht', () => {
  const { nodes, tokens } = warmUpSurface({ reads: 0, quietSteps: 6 })
  assert.equal(deriveSeam(nodes, tokens), null)
})

test('Trigger quiet-steps: M Schritte ohne Skill-Read nach dem letzten Read', () => {
  const { nodes, tokens } = warmUpSurface({ reads: 2, quietSteps: 4 })
  const plan = deriveSeam(nodes, tokens)
  assert.ok(plan, 'Naht muss gelten')
  assert.equal(plan.trigger, 'quiet-steps')
  // Seq-Rechnung: seq1=user, Read 0: seq2=call, seq3=result; Read 1: seq4=call, seq5=result.
  // Letzter Read = seq5. Erste Schritte danach: seq6..seq9 (4 Stück).
  assert.equal(plan.seamSeq, 6)
  assert.equal(plan.skillReads.length, 2)
  assert.equal(plan.skillReads[1].skillName, 'skill1')
  assert.equal(plan.skillReads[1].skillPath, '/skills/skill1')
})

test('Trigger fehlt: weniger als M Schritte ohne Skill-Read', () => {
  const { nodes, tokens } = warmUpSurface({ reads: 2, quietSteps: 3 })
  assert.equal(deriveSeam(nodes, tokens), null, 'bei 3 Schritten (< M=4) läuft die Init-Phase noch')
})

test('Trigger window-end: grosses Fenster erreicht, auch mit wenigen Schritten', () => {
  const nodes = [sys(0)]
  const tokens = new Map([[0, 10]])
  let seq = 1
  nodes.push(userMsg(seq++, 'hi')); tokens.set(seq - 1, 10)
  // Ein Skill-Read mit riesigem Inhalt, der das Fenster schliesst:
  const call = seq++
  nodes.push(skillCall(call, 'c1', 'gross', 1, 1)); tokens.set(call, SEAM_WINDOW_TOKENS - 50)
  const res = seq++
  nodes.push(skillResult(res, 'c1', 'gross', '/skills/gross')); tokens.set(res, 100)
  // Nur EIN Schritt danach — weniger als M=4, aber das Fenster ist erreicht:
  const a = seq++
  nodes.push(assistantMsg(a, 2, 1)); tokens.set(a, 1)
  const plan = deriveSeam(nodes, tokens)
  assert.ok(plan, 'Fensterende ist erreicht')
  assert.equal(plan.trigger, 'window-end')
  // Seq-Rechnung: seq1=user, seq2=call, seq3=result, dann der Schritt seq4:
  assert.equal(a, 4)
  assert.equal(plan.seamSeq, 4)
})

test('S3: die Naht wird bei jeder Compaction neu abgeleitet (kein gespeichertes Fenster)', () => {
  // Fall 1: zwei Skill-Lesungen im Fenster, M=4 Schritte nach dem ZWEITEN —
  // die Naht steht hinter dem zweiten Read (sie wurde neu abgeleitet).
  // Layout: sys0 | user1 | call2 res3 (Read1) | steps 4-7 (M erreicht)
  //         | call8 res9 (Read2) | steps 10-13 (M erreicht)
  const nodes = [sys(0)]
  const tokens = new Map([[0, 100]])
  let seq = 1
  nodes.push(userMsg(seq++, 'hi')); tokens.set(seq - 1, 10)
  nodes.push(skillCall(seq, 'c1', 'eins', 1, 1)); tokens.set(seq, 1000); seq++
  nodes.push(skillResult(seq, 'c1', 'eins', '/skills/eins')); tokens.set(seq, 1000); seq++
  for (let i = 0; i < 4; i++) { nodes.push(assistantMsg(seq, 2, i + 1)); tokens.set(seq, 100); seq++ }
  nodes.push(skillCall(seq, 'c2', 'zwei', 3, 1)); tokens.set(seq, 1000); seq++
  nodes.push(skillResult(seq, 'c2', 'zwei', '/skills/zwei')); tokens.set(seq, 1000); seq++
  for (let i = 0; i < 4; i++) { nodes.push(assistantMsg(seq, 4, i + 1)); tokens.set(seq, 100); seq++ }
  const planBoth = deriveSeam(nodes, tokens)
  assert.ok(planBoth)
  assert.equal(planBoth.skillReads.length, 2)
  assert.equal(planBoth.trigger, 'quiet-steps')
  // Letzter Read = seq9, erster ausgleichsfähiger Knoten danach = seq10:
  assert.equal(planBoth.seamSeq, 10)

  // Fall 2: dasselbe Muster, aber das Fenster ist KLEIN (2500 Token):
  // der zweite Read liegt ausserhalb, die Naht steht hinter dem ERSTEN —
  // keine Naht-Wanderung über das Fenster hinaus (das ist der S3-Punkt).
  // Fenster-Zählung: user1(10)+call2(1000)+res3(1000)+steps4-7(400)=2410,
  // dann call8(1000) → 3410 ≥ 2500: Fenster endet vor res9.
  const small = deriveSeam(nodes, tokens, { windowTokens: 2500 })
  assert.ok(small, 'mit Fenster 2500 liegt nur der erste Read im Fenster')
  assert.equal(small.skillReads.length, 1)
  assert.equal(small.skillReads[0].skillName, 'eins')
  // Erster Read = seq3, erster ausgleichsfähiger Knoten danach = seq4:
  assert.equal(small.seamSeq, 4)
})

test('S4: Fork-Kind — Skill-Lesungen IM TRUNK zaehlen nicht für die Naht', () => {
  const { nodes, tokens } = warmUpSurface({ reads: 2, quietSteps: 4 })
  // Der gesamte Verlauf sei geerbt (Fork-Cut am Ende der Surface):
  const maxSeq = nodes[nodes.length - 1].seq
  const plan = deriveSeam(nodes, tokens, { forkCut: maxSeq + 1 })
  assert.equal(plan, null, 'keine Skill-Lesung im eigenen Bereich → keine Naht')
})

test('S4: Skill-Lesung IM EIGENEN Bereich eines Fork-Kindes zieht die Naht', () => {
  const nodes = [sys(0)]
  const tokens = new Map([[0, 100]])
  // Geerbter Trunk mit einem Skill-Read (seq 1,2 < cut):
  nodes.push(skillCall(1, 'c0', 'geerbt', 1, 1)); tokens.set(1, 100)
  nodes.push(skillResult(2, 'c0', 'geerbt', '/skills/geerbt')); tokens.set(2, 100)
  // Eigener Bereich (seq >= 10): Aufgabe, Skill, Result, 4 Schritte:
  nodes.push(userMsg(10, 'eigene Aufgabe')); tokens.set(10, 10)
  nodes.push(skillCall(11, 'c1', 'eigen', 2, 1)); tokens.set(11, 100)
  nodes.push(skillResult(12, 'c1', 'eigen', '/skills/eigen')); tokens.set(12, 100)
  for (let i = 0; i < 4; i++) { const a = 13 + i; nodes.push(assistantMsg(a, 3, i + 1)); tokens.set(a, 10) }
  const plan = deriveSeam(nodes, tokens, { forkCut: 10 })
  assert.ok(plan, 'der eigene Skill-Read muss die Naht tragen')
  // Letzter eigener Read = seq12, erster Schritt danach = seq13:
  assert.equal(plan.seamSeq, 13)
  assert.equal(plan.skillReads.length, 1)
  assert.equal(plan.skillReads[0].skillName, 'eigen')
})

test('Naht startet nicht auf einem tool/result (Ausgleich)', () => {
  const { nodes, tokens } = warmUpSurface({ reads: 1, quietSteps: 4 })
  // Seq-Rechnung reads=1: seq1=user, seq2=call, seq3=result, Schritte seq4..seq7.
  // Wir haengen einen fremden tool/result hinter den letzten Read:
  const extra = { seq: 4, type: 'tool/result', data: { message: { toolCallId: 'fremd', source: { kind: 'tool', callId: 'fremd' }, content: [{ type: 'text', text: 'x' }] } } }
  // existing: [sys0, user1, call2, res3, a4, a5, a6, a7] — extra wird zum neuen seq4
  // und die alten seq4..seq7 rutschen in der Seq-Nr. hoch:
  nodes.splice(4, 0, extra)
  tokens.set(4, 1)
  // Die Naht muss auf den ersten Nicht-Tool-Result-Knoten springen —
  // das ist der alte seq4 (jetzt seq5):
  const plan = deriveSeam(nodes, tokens)
  assert.ok(plan)
  assert.notEqual(nodes[plan.seamIndex].type, 'tool/result')
})

test('clampStartToSeam: Start vor der Naht rutscht darauf; Ende vor der Naht → null', () => {
  assert.equal(clampStartToSeam(50, 10, 60), 50)
  assert.equal(clampStartToSeam(50, 60, 80), 60)
  assert.equal(clampStartToSeam(50, 10, 20), null)
  assert.equal(clampStartToSeam(null, 10, 20), 10)
})