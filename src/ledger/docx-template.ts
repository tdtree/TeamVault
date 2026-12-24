import { createZipBuffer, readZipEntries, type ZipEntryInput } from '../perf/zip-util.js'

const TARGET_XML_RE = /^word\/(document|header\d*|footer\d*)\.xml$/i
const PARA_TOKEN_RE = /<w:p(?:\s[^>]*?)?(\/)?>|<\/w:p>/g
const TEXT_TOKEN_RE = /<w:t(?:\s[^>]*?)?(\/)?>|<\/w:t>/g
const VAR_RE = /\{([^{}\r\n]{1,64})\}/g
// 值内换行先标记为占位哨兵，输出 XML 时再展开为 <w:br/>
const NL_SENTINEL = '\u0001'

interface TextNode {
  openStart: number
  openTag: string
  contentStart: number
  contentEnd: number
  text: string
  start: number
  end: number
  modified: boolean
}

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    switch (body) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      default: return whole
    }
  })
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function ensurePreserve(openTag: string): string {
  if (/xml:space\s*=/.test(openTag)) {
    return openTag.replace(/xml:space\s*=\s*["'][^"']*["']/, 'xml:space="preserve"')
  }
  return openTag.replace(/>$/, ' xml:space="preserve">')
}

// 仅取最内层 <w:p> 段落范围（跳过自闭合 <w:p/> 并正确忽略嵌套段落边界）
function sentenceRanges(xml: string): Array<[number, number]> {
  const stack: Array<{ start: number; hasChild: boolean }> = []
  const ranges: Array<[number, number]> = []
  PARA_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PARA_TOKEN_RE.exec(xml)) !== null) {
    const token = m[0]
    if (token.startsWith('</')) {
      const frame = stack.pop()
      if (frame && !frame.hasChild) ranges.push([frame.start, m.index + token.length])
    } else if (m[1] !== '/') {
      if (stack.length > 0) stack[stack.length - 1].hasChild = true
      stack.push({ start: m.index, hasChild: false })
    }
  }
  return ranges
}

function collectTextNodes(paraXml: string): TextNode[] {
  const nodes: TextNode[] = []
  let current: { openStart: number; openTag: string; contentStart: number } | null = null
  TEXT_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TEXT_TOKEN_RE.exec(paraXml)) !== null) {
    const token = m[0]
    if (token.startsWith('</')) {
      if (!current) continue
      nodes.push({
        openStart: current.openStart,
        openTag: current.openTag,
        contentStart: current.contentStart,
        contentEnd: m.index,
        text: '',
        start: 0,
        end: 0,
        modified: false,
      })
      current = null
    } else if (m[1] !== '/') {
      current = { openStart: m.index, openTag: token, contentStart: m.index + token.length }
    }
  }
  let cursor = 0
  for (const node of nodes) {
    node.text = decodeXml(paraXml.slice(node.contentStart, node.contentEnd))
    node.start = cursor
    node.end = cursor + node.text.length
    cursor = node.end
  }
  return nodes
}

function fillParagraph(paraXml: string, values: Record<string, string>): string {
  const nodes = collectTextNodes(paraXml)
  if (nodes.length === 0) return paraXml
  const logical = nodes.map((n) => n.text).join('')

  const matches: Array<{ name: string; pStart: number; pEnd: number }> = []
  VAR_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = VAR_RE.exec(logical)) !== null) {
    const name = m[1].trim()
    if (name) matches.push({ name, pStart: m.index, pEnd: m.index + m[0].length })
  }
  if (matches.length === 0) return paraXml

  // 从右往左替换，避免左侧占位符偏移失效
  for (let i = matches.length - 1; i >= 0; i--) {
    const { name, pStart, pEnd } = matches[i]
    if (!Object.prototype.hasOwnProperty.call(values, name)) continue
    const raw = values[name]
    if (raw === undefined || raw === null) continue
    const span = nodes.filter((n) => n.end > pStart && n.start < pEnd)
    if (span.length === 0) continue
    const first = span[0]
    const last = span[span.length - 1]
    const replacement = String(raw).replace(/\r\n|\r|\n/g, NL_SENTINEL)
    const prefix = first.text.slice(0, pStart - first.start)
    const suffix = last.text.slice(pEnd - last.start)
    if (first === last) {
      first.text = prefix + replacement + suffix
    } else {
      first.text = prefix + replacement
      last.text = suffix
      for (let j = 1; j < span.length - 1; j++) span[j].text = ''
    }
    for (const node of span) node.modified = true
  }

  let out = paraXml
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]
    if (!node.modified) continue
    const openTag = ensurePreserve(node.openTag)
    const content = escapeXml(node.text).split(NL_SENTINEL).join('</w:t><w:br/><w:t xml:space="preserve">')
    out = out.slice(0, node.openStart) + openTag + content + out.slice(node.contentEnd)
  }
  return out
}

function fillXml(xml: string, values: Record<string, string>): string {
  const ranges = sentenceRanges(xml)
  let out = xml
  for (let i = ranges.length - 1; i >= 0; i--) {
    const [start, end] = ranges[i]
    const filled = fillParagraph(out.slice(start, end), values)
    out = out.slice(0, start) + filled + out.slice(end)
  }
  return out
}

function placeholderNames(xml: string): string[] {
  const names: string[] = []
  for (const [start, end] of sentenceRanges(xml)) {
    const logical = collectTextNodes(xml.slice(start, end)).map((n) => n.text).join('')
    VAR_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = VAR_RE.exec(logical)) !== null) {
      const name = m[1].trim()
      if (name) names.push(name)
    }
  }
  return names
}

export function findLeftoverPlaceholders(xmlTexts: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const xml of xmlTexts) {
    for (const name of placeholderNames(xml)) {
      if (!seen.has(name)) {
        seen.add(name)
        out.push(name)
      }
    }
  }
  return out
}

export async function scanDocxVariables(docxBuffer: Buffer): Promise<string[]> {
  const entries = await readZipEntries(docxBuffer)
  const xmls = entries.filter((e) => TARGET_XML_RE.test(e.name)).map((e) => e.data.toString('utf8'))
  return findLeftoverPlaceholders(xmls)
}

export async function fillDocxTemplate(
  docxBuffer: Buffer,
  values: Record<string, string>,
): Promise<{ buffer: Buffer; leftoverPlaceholders: string[] }> {
  const entries = await readZipEntries(docxBuffer)
  const outEntries: ZipEntryInput[] = []
  const xmlTexts: string[] = []
  for (const entry of entries) {
    // ZIP 目录条目无实体内容，跳过以免 createZipBuffer 拒绝尾部 /
    if (entry.name.endsWith('/')) continue
    const method = entry.method === 0 ? 'store' : 'deflate'
    if (TARGET_XML_RE.test(entry.name)) {
      const filled = fillXml(entry.data.toString('utf8'), values)
      xmlTexts.push(filled)
      outEntries.push({ name: entry.name, data: Buffer.from(filled, 'utf8'), method })
    } else {
      // 非目标部件（styles/rels/图片等）原样保留
      outEntries.push({ name: entry.name, data: entry.data, method })
    }
  }
  const leftoverPlaceholders = findLeftoverPlaceholders(xmlTexts)
  return { buffer: createZipBuffer(outEntries), leftoverPlaceholders }
}
