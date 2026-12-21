// @tmielsch/rolling-compaction: Skill-Lesungen auf der Surface erkennen (Plan R1, 2026-12-21).
//
// Ein Skill erreicht die Konversation auf ZWEI Wegen (Red-Team-Befund 2, im
// Harness-Code dsh-tool-skill/lib/index.js verifiziert):
//
//   (a) Werkzeug-Pfad: das Modell ruft das `skill`-Werkzeug auf. Der Name des
//       Werkzeugs steht NICHT im tool/result-Event (das traegt nur
//       data.message.source.callId), sondern im tool-call-Block der
//       assistant/message (`block.name === "skill"`, Argumente
//       `{"name":"<skill>"}`). Der Inhalt landet als tool/result mit dem
//       gerenderten Skill-Text (`renderSkillContent`: <skill_content name="…">
//       … <skill_instructions>…</skill_instructions></skill_content>).
//   (b) /name-Geste: der Mensch tippt `/name`. Der Pre-Step-Hook injiziert den
//       Skill-Text als user/message mit `source.kind === "skill-invocation"`
//       und `source.name`.
//
// Beide Muster werden HIER gesammelt, damit Naht- und Recall-Logik nie wieder
// auseinanderlaufen (Plan R1). Alles sind reine Funktionen von Oberflaechen-
// knoten, damit sie ohne laufenden Kern pruefbar sind (test/skills.test.mjs).
//
// G3 (Render-Pfad): beide Moeglichkeiten werden getestet — der Werkzeug-Pfad
// traegt den gerenderten Text (`<skill_content`-Marker, im Feld
// "Base directory for this skill:" steht der Pfad), der /name-Pfad ebenfalls
// (renderSkillContent ist derselbe Renderer). Die Erkennung liest den Pfad
// aus dem gerenderten Text, nie aus einer Annahme.

/** Eine erkannte Skill-Lesung auf der Surface. */
export interface SkillRead {
  /** 'tool' = skill-Werkzeug-Aufruf; 'invocation' = /name-Geste. */
  kind: 'tool' | 'invocation'
  /** Surface-Seq des Knotens, der den Skill-INHALT traegt (tool/result bzw. user/message). */
  seq: number
  /** Der Skill-Name, wenn er sicher bestimmbar ist (ArgumentJSON bzw. source.name bzw. Content-Marker). */
  skillName: string | null
  /** Der Dateipfad des Skills, aus dem gerenderten Text ("Base directory for this skill: …"), sonst null. */
  skillPath: string | null
}

/** Minimaler Oberflaechen-Knoten, den diese Funktionen lesen (die echte Form ist ein Session-Event). */
export interface SkillSurfaceNode {
  seq: number
  type?: string
  data?: unknown
}

const SKILL_CONTENT_NAME_RE = /<skill_content name="([^"]+)"/
const SKILL_BASE_DIR_RE = /Base directory for this skill:\s*(.+)/

/** Der Skill-Name aus den Argumente eines tool-call-Blocks (`{"name":"…"}`), sonst null. */
export function skillNameFromArguments(args: unknown): string | null {
  if (typeof args !== 'string') return null
  try {
    const parsed = JSON.parse(args) as { name?: unknown }
    return typeof parsed.name === 'string' && parsed.name ? parsed.name : null
  } catch {
    return null
  }
}

/** Der Skill-Name aus einem `<skill_content name="…">`-Marker, sonst null. */
export function skillNameFromContent(text: string): string | null {
  const m = SKILL_CONTENT_NAME_RE.exec(text)
  return m && m[1] ? m[1] : null
}

/** Der Skill-Dateipfad aus dem Resource-Hinweis des gerenderten Texts, sonst null. */
export function skillPathFromContent(text: string): string | null {
  const m = SKILL_BASE_DIR_RE.exec(text)
  return m && m[1] ? m[1].trim() : null
}

/** Der Text aller Text-Bloecke eines Knotens (fuer die Marker-Suche). */
function nodeText(n: SkillSurfaceNode): string {
  const d = (n.data as { message?: { content?: unknown }; content?: unknown } | undefined) ?? undefined
  let blocks: unknown = null
  if (n.type === 'assistant/message' || n.type === 'tool/result') {
    const m = d?.message
    if (m && Array.isArray(m.content)) blocks = m.content
  } else if (d && Array.isArray(d.content)) {
    blocks = d.content
  }
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b): b is { type?: unknown; text?: string } => !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')
    .map((b) => b.text as string)
    .join('\n')
}

/**
 * Call-Id → Skill-Name ueber alle skill-Werkzeug-Aufrufe der Surface (Pfad a).
 * Der Name steht nur im tool-call-Block; das tool/result traegt ihn nicht.
 */
export function skillCallNames(nodes: readonly SkillSurfaceNode[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const n of nodes) {
    if (n.type !== 'assistant/message') continue
    const content = (n.data as { message?: { content?: unknown } } | undefined)?.message?.content
    if (!Array.isArray(content)) continue
    for (const b of content) {
      const blk = b as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }
      if (!blk || blk.type !== 'tool-call' || blk.name !== 'skill' || typeof blk.id !== 'string') continue
      const name = skillNameFromArguments(blk.arguments)
      if (name) out.set(blk.id, name)
    }
  }
  return out
}

/**
 * Alle Skill-Lesungen der Surface, in Surface-Reihenfolge — beide Pfade in
 * EINEM Modul (Plan R1). Ein tool/result zaehlt nur, wenn ein skill-Aufruf
 * seine Call-Id bestaetigt; ein user/message zaehlt nur bei
 * source.kind === "skill-invocation".
 */
export function detectSkillReads(nodes: readonly SkillSurfaceNode[]): SkillRead[] {
  const names = skillCallNames(nodes)
  const out: SkillRead[] = []
  for (const n of nodes) {
    if (n.type === 'tool/result') {
      const msg = (n.data as { message?: { toolCallId?: unknown; source?: { callId?: unknown } } } | undefined)?.message
      const callId = (typeof msg?.toolCallId === 'string' && msg.toolCallId) || (typeof msg?.source?.callId === 'string' ? msg.source.callId : null)
      if (!callId || !names.has(callId)) continue
      const text = nodeText(n)
      out.push({
        kind: 'tool',
        seq: n.seq,
        skillName: names.get(callId) ?? skillNameFromContent(text),
        skillPath: skillPathFromContent(text),
      })
    } else if (n.type === 'user/message') {
      const source = (n.data as { source?: { kind?: unknown; name?: unknown } } | undefined)?.source
      if (!source || source.kind !== 'skill-invocation') continue
      const text = nodeText(n)
      out.push({
        kind: 'invocation',
        seq: n.seq,
        skillName: typeof source.name === 'string' && source.name ? source.name : skillNameFromContent(text),
        skillPath: skillPathFromContent(text),
      })
    }
  }
  return out
}

/**
 * Die Recall-Zeile fuer einen Checkpoint, der Skill-Lesungengefaltet hat
 * (Plan R2+R3): Name + Dateipfad, KEINE Textkopien — der Inhalt liegt auf der
 * Platte (Skill-Datei) und im Span-Archiv; der Experte laedt bei Bedarf nach.
 * Null, wenn keine Uebergabe noetig ist.
 */
export function skillFooterLine(reads: readonly SkillRead[]): string | null {
  if (!reads.length) return null
  const parts = reads.map((r) => {
    const name = r.skillName ?? 'unbekannt'
    return r.skillPath ? name + ' (read ' + r.skillPath + ' or reload with the skill tool)' : name + ' (reload with the skill tool)'
  })
  return '[Skills folded into this checkpoint: ' + parts.join('; ') + ']'
}