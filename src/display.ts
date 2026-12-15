// 508px 安全宽度、18px 字号。每页最多 150 个全宽字（6 行 × 25 字），保留字距和字形余量。
export const PAGE_ROWS = 6
export const ROW_UNITS = 50

export function pages(text: string): string[] {
  const rows: string[] = []
  let row = ''
  let used = 0
  function flush() {
    if (row.trim()) rows.push(row.trim())
    row = ''
    used = 0
  }
  for (const char of text.replace(/\r/g,'').replace(/[ \t]+/g,' ')) {
    if (char === '\n') { flush(); continue }
    const width = /[ -~]/.test(char) && !/[MWmw@%#&]/.test(char) ? 1.25 : 2
    if (used + width > ROW_UNITS) flush()
    if (!row && char === ' ') continue
    row += char
    used += width
  }
  flush()
  const result: string[] = []
  for (let i=0; i<rows.length; i+=PAGE_ROWS) result.push(rows.slice(i,i+PAGE_ROWS).join('\n'))
  return result.length ? result : ['']
}

export function batchReady(chunk: string): boolean {
  return chunk.length >= 24 || /[。！？!?；\n]|\.(?:\s|$)/.test(chunk)
}

export function glassesBatchReady(chunk: string, firstChunk = false): boolean {
  if (!chunk) return false
  if (firstChunk) return batchReady(chunk)
  return chunk.length >= 80 || (chunk.length >= 40 && /\n/.test(chunk))
}
