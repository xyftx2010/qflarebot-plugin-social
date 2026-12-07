/**
 * 零依赖 Markdown 解析与双出口格式化模块：
 * 1. formatMarkdownForQQ：将 Markdown 清洗为手机 QQ 易读的清爽纯文本（去 ### / ** / 表格乱线）；
 * 2. renderMarkdownToCardHtml：将 Markdown 渲染为适配 AstrBot T2I（1280px 视口）的高清大字卡片 HTML；
 * 3. shouldRenderAskCard：智能判断回答是否适合渲染成图片卡片；
 * 4. defangLinksForQQ：当 QQ 官方接口因含链接拒收纯文本时，安全打断链接用于降级重试。
 */

export interface RenderCardInput {
  question?: string
  markdown: string
  botName?: string
  badge?: string
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 检测文本是否包含显著 Markdown 结构（表格、标题、代码块、列表、加粗） */
export function hasRichMarkdownStructure(text: string): boolean {
  const s = text.trim()
  if (!s) return false
  if (/```[\s\S]*?```/.test(s)) return true
  if (/^\s*\|.+\|\s*\n\s*\|[\s:|-]+\|\s*$/m.test(s)) return true
  if (/^\s{0,3}#{1,6}\s+\S/m.test(s)) return true
  if ((s.match(/^\s*(?:[-*+•]|\d+\.)\s+\S/gm) ?? []).length >= 3) return true
  if ((s.match(/\*\*[^*\n]{1,60}\*\*/g) ?? []).length >= 2) return true
  return false
}

export function shouldRenderAskCard(
  text: string,
  mode: 'auto' | 'always' | 'text',
  minChars: number,
): boolean {
  if (!text.trim()) return false
  if (mode === 'text') return false
  if (mode === 'always') return true
  if (text.trim().length >= Math.max(60, minChars)) return true
  return hasRichMarkdownStructure(text)
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  const cells = stripped.split('|').map((c) => c.trim())
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((c) => c.trim())
}

function cleanInlineMarkdownPlain(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) => (alt ? `[图片:${alt}]` : '[图片]'))
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1（$2）')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s)），。！？、；：]|$)/g, '$1$2')
    .replace(/~~([^~\n]+)~~/g, '$1')
}

/**
 * 方案一：将 Markdown 转换为 QQ 群聊易读的清爽纯文本。
 * - 标题 `### 动力系统` -> `【动力系统】`
 * - 表格自动展平为清晰条目，彻底去掉 `|---|---|` 乱线
 * - 去掉 `**` / `__` / `---` / 代码围栏等噪点符号
 */
export function formatMarkdownForQQ(raw: string): string {
  if (!raw || !raw.trim()) return ''
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let inCodeBlock = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (/^```/.test(trimmed)) {
      inCodeBlock = !inCodeBlock
      continue
    }
    if (inCodeBlock) {
      out.push(`  ${line}`)
      continue
    }

    // Markdown 表格 -> 展平为清晰条目
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1]!)
    ) {
      const headers = splitTableRow(trimmed).map(cleanInlineMarkdownPlain)
      i += 1 // 跳过分隔行
      while (i + 1 < lines.length && lines[i + 1]!.trim().includes('|')) {
        i += 1
        const row = splitTableRow(lines[i]!).map(cleanInlineMarkdownPlain)
        if (row.every((c) => !c)) continue
        if (headers.length === 2) {
          out.push(`• ${row[0] || ''}${row[1] ? `：${row[1]}` : ''}`)
        } else {
          const head = row[0] || ''
          const details: string[] = []
          for (let col = 1; col < Math.max(headers.length, row.length); col += 1) {
            const val = row[col]
            if (!val) continue
            const h = headers[col]
            details.push(h ? `${h} ${val}` : val)
          }
          out.push(`• ${head}${details.length ? `：${details.join('｜')}` : ''}`)
        }
      }
      continue
    }

    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('')
      continue
    }

    const heading = trimmed.match(/^#{1,6}\s+(.+?)\s*#*$/)
    if (heading) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('')
      out.push(`【${cleanInlineMarkdownPlain(heading[1]!.trim())}】`)
      continue
    }

    const quote = trimmed.match(/^>\s?(.*)$/)
    if (quote) {
      out.push(`｜${cleanInlineMarkdownPlain(quote[1] ?? '')}`)
      continue
    }

    const ul = line.match(/^(\s*)[-*+]\s+(.+)$/)
    if (ul) {
      const indent = (ul[1]?.length ?? 0) >= 2 ? '  ' : ''
      out.push(`${indent}• ${cleanInlineMarkdownPlain(ul[2]!)}`)
      continue
    }

    const ol = line.match(/^(\s*)(\d+)\.\s+(.+)$/)
    if (ol) {
      const indent = (ol[1]?.length ?? 0) >= 2 ? '  ' : ''
      out.push(`${indent}${ol[2]}. ${cleanInlineMarkdownPlain(ol[3]!)}`)
      continue
    }

    out.push(cleanInlineMarkdownPlain(line))
  }

  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * QQ 官方群机器人纯文本消息常因包含未备案 URL 或裸域名被直接拒收。
 * 仅在普通发信失败后降级重试时调用，安全打断链接确保消息能够送达。
 */
export function defangLinksForQQ(text: string): string {
  return text
    .replace(/https?:\/\/([^\s)）>]+)/gi, (_, rest: string) => rest.replace(/\./g, ' . '))
    .replace(
      /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.(com|cn|net|org|io|gov|edu|cc|me|tv|gg|ai|dev|app|xyz|top|vip|info|co)\b/gi,
      '$1 . $2',
    )
}

function renderInlineHtml(raw: string): string {
  const codeTokens: string[] = []
  const withCodePlaceholders = raw.replace(/`([^`\n]+)`/g, (_, code: string) => {
    const idx = codeTokens.length
    codeTokens.push(`<code>${escapeHtml(code)}</code>`)
    return `\u0000CODE${idx}\u0000`
  })

  let html = escapeHtml(withCodePlaceholders)
  html = html.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    '<span class="link">$1</span>',
  )
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
  html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  html = html.replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s)），。！？、；：]|$)/g, '$1<em>$2</em>')

  return html.replace(/\u0000CODE(\d+)\u0000/g, (_, n: string) => codeTokens[Number(n)] ?? '')
}

function markdownBodyToHtml(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const blocks: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // 代码块
    if (/^```/.test(trimmed)) {
      const lang = trimmed.slice(3).trim()
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      const langBadge = lang ? `<div class="code-lang">${escapeHtml(lang)}</div>` : ''
      blocks.push(`<div class="code-wrap">${langBadge}<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`)
      continue
    }

    // 表格
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headers = splitTableRow(trimmed)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.trim().includes('|')) {
        const row = splitTableRow(lines[i]!)
        if (row.some(Boolean)) rows.push(row)
        i += 1
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineHtml(h)}</th>`).join('')}</tr></thead>`
      const tbody = `<tbody>${rows
        .map((r) => {
          const cells: string[] = []
          for (let c = 0; c < headers.length; c += 1) {
            cells.push(`<td>${renderInlineHtml(r[c] ?? '')}</td>`)
          }
          return `<tr>${cells.join('')}</tr>`
        })
        .join('')}</tbody>`
      blocks.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`)
      continue
    }

    // 分割线
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push('<hr />')
      i += 1
      continue
    }

    // 标题
    const hMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/)
    if (hMatch) {
      const level = Math.min(4, Math.max(1, hMatch[1]!.length))
      blocks.push(`<h${level}>${renderInlineHtml(hMatch[2]!.trim())}</h${level}>`)
      i += 1
      continue
    }

    // 引用块
    if (/^>\s?/.test(trimmed)) {
      const qLines: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push(`<blockquote>${qLines.map((q) => `<p>${renderInlineHtml(q)}</p>`).join('')}</blockquote>`)
      continue
    }

    // 无序列表
    if (/^\s*[-*+•]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+•]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineHtml(lines[i]!.replace(/^\s*[-*+•]\s+/, ''))}</li>`)
        i += 1
      }
      blocks.push(`<ul>${items.join('')}</ul>`)
      continue
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineHtml(lines[i]!.replace(/^\s*\d+\.\s+/, ''))}</li>`)
        i += 1
      }
      blocks.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    // 普通段落（合并连续非特殊行）
    const pLines: string[] = []
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^```/.test(lines[i]!.trim()) &&
      !/^(#{1,6})\s+/.test(lines[i]!.trim()) &&
      !/^>\s?/.test(lines[i]!.trim()) &&
      !/^\s*[-*+•]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !/^(?:[-*_]\s*){3,}$/.test(lines[i]!.trim()) &&
      !(lines[i]!.trim().includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!))
    ) {
      pLines.push(renderInlineHtml(lines[i]!.trim()))
      i += 1
    }
    if (pLines.length > 0) {
      blocks.push(`<p>${pLines.join('<br />')}</p>`)
    }
  }

  return blocks.join('\n')
}

/**
 * 方案二：将 Markdown 渲染为适配 AstrBot T2I（1280px 视口、手机 QQ 清晰大字阅读）的现代卡片 HTML。
 */
export function renderMarkdownToCardHtml(input: RenderCardInput): string {
  const question = (input.question ?? '').trim()
  const botName = (input.botName ?? '').trim() || 'AI 助手'
  const badge = (input.badge ?? '').trim() || '深度思考'
  const bodyHtml = markdownBodyToHtml(input.markdown)

  const headerHtml = question
    ? `<div class="header">
        <div class="meta">
          <span class="badge">${escapeHtml(badge)}</span>
          <span class="bot">${escapeHtml(botName)}</span>
        </div>
        <div class="question">${escapeHtml(question.slice(0, 120))}</div>
      </div>`
    : `<div class="header compact">
        <div class="meta">
          <span class="badge">${escapeHtml(badge)}</span>
          <span class="bot">${escapeHtml(botName)}</span>
        </div>
      </div>`

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: linear-gradient(160deg, #eef2ff 0%, #f8fafc 45%, #f1f5f9 100%);
    color: #1e293b;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .page {
    width: 100%;
    padding: 36px 40px;
  }
  .card {
    max-width: 1180px;
    margin: 0 auto;
    background: #ffffff;
    border-radius: 26px;
    border: 1px solid #e2e8f0;
    box-shadow: 0 18px 40px rgba(15, 23, 42, 0.08);
    overflow: hidden;
  }
  .header {
    padding: 34px 44px 28px;
    background: linear-gradient(135deg, #1d4ed8 0%, #2563eb 55%, #3b82f6 100%);
    color: #ffffff;
  }
  .header.compact {
    padding: 24px 44px;
  }
  .meta {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 14px;
  }
  .header.compact .meta { margin-bottom: 0; }
  .badge {
    display: inline-block;
    padding: 6px 16px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.2);
    font-size: 22px;
    font-weight: 600;
    letter-spacing: 0.5px;
  }
  .bot {
    font-size: 22px;
    opacity: 0.9;
  }
  .question {
    font-size: 34px;
    font-weight: 700;
    line-height: 1.4;
    word-break: break-word;
  }
  .content {
    padding: 38px 44px 34px;
    font-size: 28px;
    line-height: 1.75;
    word-break: break-word;
  }
  .content > *:first-child { margin-top: 0; }
  .content > *:last-child { margin-bottom: 0; }
  h1, h2, h3, h4 {
    color: #0f172a;
    font-weight: 700;
    line-height: 1.4;
    margin: 30px 0 14px;
  }
  h1 { font-size: 36px; border-bottom: 2px solid #e2e8f0; padding-bottom: 10px; }
  h2 { font-size: 32px; border-left: 7px solid #2563eb; padding-left: 16px; }
  h3 { font-size: 30px; color: #1e40af; }
  h4 { font-size: 28px; color: #334155; }
  p { margin: 14px 0; }
  ul, ol { margin: 14px 0; padding-left: 38px; }
  li { margin: 9px 0; }
  strong { color: #0f172a; font-weight: 700; }
  em { color: #334155; }
  .link { color: #2563eb; text-decoration: underline; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: #f1f5f9;
    color: #b91c1c;
    padding: 3px 9px;
    border-radius: 7px;
    font-size: 24px;
  }
  .code-wrap {
    margin: 20px 0;
    border-radius: 16px;
    overflow: hidden;
    background: #0f172a;
    color: #e2e8f0;
  }
  .code-lang {
    padding: 8px 20px;
    background: #1e293b;
    color: #94a3b8;
    font-size: 20px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  pre {
    margin: 0;
    padding: 20px 24px;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }
  pre code {
    background: transparent;
    color: #e2e8f0;
    padding: 0;
    font-size: 23px;
    line-height: 1.6;
  }
  blockquote {
    margin: 18px 0;
    padding: 14px 22px;
    border-left: 6px solid #60a5fa;
    background: #eff6ff;
    border-radius: 0 12px 12px 0;
    color: #1e3a8a;
  }
  blockquote p { margin: 6px 0; }
  hr {
    border: none;
    border-top: 2px solid #e2e8f0;
    margin: 24px 0;
  }
  .table-wrap {
    margin: 20px 0;
    border-radius: 16px;
    overflow: hidden;
    border: 1px solid #cbd5e1;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 25px;
    line-height: 1.55;
  }
  thead th {
    background: #eff6ff;
    color: #1e3a8a;
    font-weight: 700;
    text-align: left;
    padding: 16px 18px;
    border-bottom: 2px solid #bfdbfe;
  }
  tbody td {
    padding: 14px 18px;
    border-top: 1px solid #e2e8f0;
    vertical-align: top;
  }
  tbody tr:nth-child(even) td {
    background: #f8fafc;
  }
  .footer {
    padding: 18px 44px 26px;
    border-top: 1px solid #f1f5f9;
    display: flex;
    justify-content: space-between;
    color: #94a3b8;
    font-size: 20px;
  }
</style>
</head>
<body>
  <div class="page">
    <div class="card">
      ${headerHtml}
      <div class="content">${bodyHtml}</div>
      <div class="footer">
        <span>${escapeHtml(botName)} · ${escapeHtml(badge)}</span>
        <span>文字卡片自动排版</span>
      </div>
    </div>
  </div>
</body>
</html>`
}
