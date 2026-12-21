// @tmielsch/rolling-compaction: die Naht (Seam) vor den geladenen Skills
// (Plan S1–S4, 2026-12-21, abgenommen vom Menschen).
//
// Der Mensch hat die Naht so beschrieben (kanalprobe.md, Abschnitt „Der
// Seam-Vorschlag des Menschen"): Es gibt eine Skill-Lese-Phase am Anfang;
// wenn nach dem ersten Skill-Read M Schritte ohne Skill-Read vergehen — oder
// das Fensterende erreicht ist —, ist die Init-Phase beendet, und die Naht
// wird auf den LETZTEN Skill-Read IM FENSTER gesetzt. Alles vor der Naht ist
// geschützt (never compact), alles danach ist frei für die Compaction.
//
// Drei Regeln aus dem Plan tragen diese Datei:
//
//  - S3 (hergeleitet, nie gespeichert): Die Naht wird bei JEDER Compaction
//    aus der Surface neu berechnet (letzter Skill-Read im Fenster). Es gibt
//    keinen Event-Typ, keine Persistenz, und der Neustart-Fall ist von
//    Natur aus erledigt (Red-Team-Befund 6).
//  - S2 (Fenster und Trigger): Das Fenster ist die ersten ~128–150k Token
//    der Surface (ab dem ersten Nicht-System-Knoten), gemessen über den
//    Token-Meter — heuristisch, nicht provider-exakt (das dokumentiert der
//    Plan so). Der Trigger ist M=4–5 Schritte ohne Skill-Read ODER
//    Fensterende.
//  - S4 (Trunk-Vorlag): Ein Fork-Kind leitet die Naht nur aus Skill-Lesungen
//    im EIGENEN Bereich (seq >= Fork-Cut) ab; der geerbte Trunk gehört der
//    Trunk-Mechanik (trunk.js) und wird nie einzeln compactet. Die Naht
//    greift erst danach.
//
// Alles sind reine Funktionen von Oberflächendaten, damit sie ohne laufenden
// Kern prüfbar sind (test/seam.test.mjs).

import { detectSkillReads, type SkillRead, type SkillSurfaceNode } from './skills.js'

/** Wie viele Schritte (turn/step-Paare) ohne Skill-Read die Init-Phase beenden. */
export const SEAM_QUIET_STEPS = 4

/**
 * Die Fenstergröße in Token: Mitte der im Plan genannten Spanne ~128–150k
 * (131072–153600). Heuristisch — der Plan sagt ausdrücklich, dass das Fenster
 * nicht provider-exakt ist.
 */
export const SEAM_WINDOW_TOKENS = 139264

/** Das Ergebnis der Naht-Ableitung. */
export interface SeamPlan {
  /**
   * Der ersteOberflächen-Index, an dem ein Schnitt beginnen darf: der erste
   * ausgleichsfähige Knoten NACH dem letzten Skill-Read im Fenster.
   */
  seamIndex: number
  /** Die Seq dieses Knotens (für Log und Clamp in cutOf). */
  seamSeq: number
  /** Alle Skill-Lesungen im Fenster, in Surface-Reihenfolge (für den Footer). */
  skillReads: SkillRead[]
  /** Warum die Naht gilt: 'quiet-steps' oder 'window-end' (der Trigger). */
  trigger: 'quiet-steps' | 'window-end'
}

/** Ein Schritt (turn/step-Paar) eines assistant/message-Knotens, wenn erfasst. */
function stepOf(n: SkillSurfaceNode): { turn: number; step: number } | null {
  const d = n.data as { turn?: unknown; step?: unknown; message?: unknown } | undefined
  const turn = d && typeof d.turn === 'number' ? d.turn : undefined
  const step = d && typeof d.step === 'number' ? d.step : undefined
  if (turn === undefined || step === undefined) return null
  return { turn, step }
}

/**
 * Die Anzahl der Schritte nach Position `fromIndex` (exklusiv), gezählt als
 * distintos (turn, step)-Paar der assistant/message-Knoten. Fehlen turn/step
 * (ältere Logs), zählt jeder assistant/message-Knoten als ein Schritt —
 * dokumentiert, weil der Plan „Schritt-Zählung aus turn+step der Events"
 * sagt und die Events beides tragen (im Harness-Code gemessen:
 * dsh-session setzt data.turn/data.step auf assistant/message).
 */
function stepsAfter(nodes: readonly SkillSurfaceNode[], fromIndex: number): number {
  const pairs = new Set<string>()
  let plain = 0
  for (let i = fromIndex; i < nodes.length; i++) {
    const n = nodes[i]
    if (n.type !== 'assistant/message') continue
    const s = stepOf(n)
    if (s) pairs.add(s.turn + ':' + s.step)
    else plain++
  }
  return pairs.size + plain
}

/** Ob ein Knoten ein tool/result ist (daran darf kein Schnitt beginnen). */
function isToolResult(n: SkillSurfaceNode): boolean {
  return n.type === 'tool/result'
}

/**
 * Der erste ausgleichsfähige Startindex ab `from`: tool/result-Knoten sind
 * Fortsetzungen einesfrüheren Aufrufs und dürfen keinen Schnitt beginnen
 * lassen; der erste Nicht-Tool-Result-Knoten ab `from` ist das erste
 * sichere Startzeichen. `-1`, wenn es keinen gibt.
 */
function firstBalancedStart(nodes: readonly SkillSurfaceNode[], from: number): number {
  for (let i = Math.max(0, from); i < nodes.length; i++) {
    if (!isToolResult(nodes[i])) return i
  }
  return -1
}

/**
 * Die Naht ableiten — bei jeder Compaction neu, nie gespeichert (S3).
 *
 * @param nodes - die ganze Surface (inklusive Systemkopf), in Surface-Reihenfolge.
 * @param tokensBySeq - Token je Surface-Seq (aus dem Token-Meter).
 * @param opts - windowTokens (Fenstergröße), quietSteps (M), forkCut (S4:
 *        nur Skill-Lesungen im eigenen Bereich eines Fork-Kindes zählen).
 * @returns der Naht-Plan, oder null, wenn keine Naht greift (keine
 *          Skill-Lesung im Fenster, oder der Trigger nicht erfüllt ist, oder
 *          hinter dem letzten Read nichts mehr Startbares liegt).
 */
export function deriveSeam(
  nodes: readonly SkillSurfaceNode[],
  tokensBySeq: ReadonlyMap<number, number>,
  opts: { windowTokens?: number; quietSteps?: number; forkCut?: number } = {},
): SeamPlan | null {
  const windowTokens = opts.windowTokens && opts.windowTokens > 0 ? opts.windowTokens : SEAM_WINDOW_TOKENS
  const quietSteps = opts.quietSteps && opts.quietSteps > 0 ? opts.quietSteps : SEAM_QUIET_STEPS
  const forkCut = opts.forkCut && opts.forkCut > 0 ? opts.forkCut : 0

  // Fenster: ab dem ersten Nicht-System-Knoten, bis die Token den Fenster-
  // wert erreichen ODER die Surface endet (bei Surface-Ende zählt das Ende
  // als Fensterende — der Plan nennt es ausdrücklich als einen der zwei
  // Trigger: „oder das Fensterende erreicht ist“).
  let first = 0
  while (first < nodes.length && nodes[first].type === 'system/message') first++
  if (first >= nodes.length) return null
  let windowEnd = first
  let acc = 0
  let windowReached = false
  for (let i = first; i < nodes.length; i++) {
    const seq = nodes[i].seq
    if (forkCut > 0 && seq < forkCut) continue // S4: geerbter Trunk zählt nicht für die Naht
    acc += tokensBySeq.get(seq) ?? 0
    windowEnd = i
    if (acc >= windowTokens) {
      windowReached = true
      break
    }
  }
  if (!windowReached) windowEnd = nodes.length - 1

  // Skill-Lesungen im Fenster (S4: im eigenen Bereich).
  const reads = detectSkillReads(nodes.slice(first, windowEnd + 1)).filter((r) => forkCut <= 0 || r.seq >= forkCut)
  if (!reads.length) return null
  const lastRead = reads[reads.length - 1]
  // Index des letzten Reads in den ganzen nodes (reads tragen Seq).
  let lastReadIndex = -1
  for (let i = first; i <= windowEnd; i++) {
    if (nodes[i].seq === lastRead.seq) {
      lastReadIndex = i
      break
    }
  }
  if (lastReadIndex < 0) return null

  // Trigger: Fensterende erreicht ODER M Schritte ohne Skill-Read nach dem
  // letzten Read. beides erfüllt → Naht; sonst keine (die Init-Phase läuft
  // noch, und ein Schnitt würde mitten in das Lesemuster hineinfallen).
  const steps = stepsAfter(nodes, lastReadIndex + 1)
  const trigger: 'quiet-steps' | 'window-end' | null = windowReached ? 'window-end' : steps >= quietSteps ? 'quiet-steps' : null
  if (!trigger) return null

  const seamIndex = firstBalancedStart(nodes, lastReadIndex + 1)
  if (seamIndex < 0) return null
  return { seamIndex, seamSeq: nodes[seamIndex].seq, skillReads: reads, trigger }
}

/**
 * Der Clamp für einen geplanten Schnitt: ein Schnitt darf nicht VOR der Naht
 * beginnen. Liegt sein Start vor der Naht, rutscht er auf den Naht-Knoten;
 * endet die Spanne vor der Naht, ist kein Schnitt möglich (`null`).
 *
 * Die Naht ist die GANZE Schutzzone: Ein Skill-Read HINTER der Naht zieht
 * die Naht nicht zurück (der Plan S3: „kein Naht-Wandern“; die späten
 * Ladungen deckt die Recall-Hälfte R ab). Deshalb bleibt der Naht-Punkt der
 * ERSTE ausgleichsfähige Knoten nach dem LETZTEN Skill-Read IM FENSTER, und
 * `clampStartToSeam` nimmt genau diesen einen Punkt.
 *
 * @param seamSeq - die Seq des Naht-Knotens (aus deriveSeam), oder null.
 * @param startSeq - geplanter Start.
 * @param endSeq - geplantes Ende (inklusive).
 * @returns gecclampter Start, oder null wenn die Spanne vor der Naht endet.
 */
export function clampStartToSeam(seamSeq: number | null, startSeq: number, endSeq: number): number | null {
  if (seamSeq === null || startSeq >= seamSeq) return startSeq
  return seamSeq <= endSeq ? seamSeq : null
}