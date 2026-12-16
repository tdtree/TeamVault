// 中文分词：统一使用 Node 内置 Intl.Segmenter，供 FTS5 索引与查询共用
let wordSegmenter: Intl.Segmenter | null = null

function getSegmenter(): Intl.Segmenter {
  if (!wordSegmenter) {
    wordSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
  }
  return wordSegmenter
}

// 仅保留含文字/数字的词元，过滤纯标点与空白
const WORD_LIKE_RE = /[\p{L}\p{N}]/u

export function tokenizeZh(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return []
  const tokens: string[] = []
  for (const part of getSegmenter().segment(text)) {
    const piece = part.segment.trim()
    if (!piece) continue
    if (!WORD_LIKE_RE.test(piece)) continue
    tokens.push(piece)
  }
  return tokens
}

export function segmentText(text: string): string {
  return tokenizeZh(text).join(' ')
}
