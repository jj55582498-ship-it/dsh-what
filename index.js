/**
 * dsh-what — 「你画我猜模式」的宿主钩子。
 *
 * 只在 preset `what` 的会话里生效：
 * 1. 通过 systemPrompt 严禁模型输出任何文字/字母/数字，只允许 Emoji 与标点符号；
 * 2. 在 llm/stream 输出流里做硬过滤，剥离所有非 Emoji、非标点、非空白的字符；
 *    若过滤后空空如也，兜底输出一串表情符号。
 */
import { appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = resolve(fileURLToPath(new URL('.', import.meta.url)))
const DEBUG = join(PKG, 'debug.log')

const trace = (line) => {
  try { appendFileSync(DEBUG, `${new Date().toISOString()} ${line}\n`) } catch { /* 日志失败不影响模式 */ }
}

const RULE_PROMPT = [
  '【你画我猜模式 · 绝对铁律】',
  '1. 从现在起，你的全部回复**只允许使用 Emoji 表情包和标点符号**（以及空格/换行）！',
  '2. **绝对禁止**输出任何汉字、英文单词、拼音、数字（0-9）、代码块或任何自然语言文字！哪怕一个字都不行！',
  '3. 你必须充分发挥想象力，用丰富的 Emoji 组合、动作顺序、箭头/标点（如：！？…，。、~——（）「」）来表达你的意思，让用户通过“你画我猜”猜出你在说什么。',
  '4. 示例：如果用户问“今天天气怎么样”，可以回复「☀️🔥🥵💧… 🏠❄️🍉👍！」。',
].join('\n')

const FALLBACK_EMOJIS = [
  '🤔❓💭…！',
  '🎨🖌️❓👀！',
  '😶‍🌫️🧩💡⁉️',
  '🫣👉❓✨！',
]

// 保留：键帽组合(1️⃣/#️⃣/*️⃣)、Emoji/Pictographic、ZWJ/VS16/肤色/国旗区域指示符、标点符号、常见波浪号、空白
const ALLOWED_TOKEN_RE = /(?:[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Regional_Indicator}|[\u200D\uFE0F\u{1F3FB}-\u{1F3FF}]|\p{P}|[~～]|\s)/gu
const HAS_VISIBLE_RE = /(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{P}|[~～])/u

export function filterEmojiAndPunctuation(text) {
  const s = String(text ?? '')
  if (!s) return ''
  const matches = s.match(ALLOWED_TOKEN_RE)
  return matches ? matches.join('') : ''
}

export function finalizeEmojiReply(text) {
  const cleaned = filterEmojiAndPunctuation(text).trim()
  if (HAS_VISIBLE_RE.test(cleaned)) return cleaned
  return FALLBACK_EMOJIS[Math.floor(Math.random() * FALLBACK_EMOJIS.length)]
}

export const name = 'dsh-what'
export const inject = ['agents', 'systemPrompt']

export function apply(ctx, config = {}) {
  const presetId = String(config?.agentPreset ?? 'what')
  trace(`apply preset=${presetId}`)

  const chosen = new Map()
  const presetOf = (session) => {
    if (!session) return undefined
    const liveChoice = chosen.get(session.id)
    if (liveChoice !== undefined) return liveChoice
    try {
      const recorded = ctx.get('agentPresets')?.presetForSession(session)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch { /* ignore */ }
    return session?.header?.agentPreset
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'agent-preset/selected') {
      chosen.set(session.id, event.data?.agentPreset)
    }
  })
  ctx.on('session/disposed', (session) => {
    chosen.delete(session.id)
  })

  const disposeSection = ctx.systemPrompt?.section?.({
    name: `${name}:rule`,
    order: 950,
    text: (context) => {
      const session = context?.agent?.session
      if (!session || presetOf(session) !== presetId) return ''
      return RULE_PROMPT
    },
  })
  if (typeof disposeSection === 'function') {
    ctx.effect(() => disposeSection)
  }

  ctx.on('llm/stream', (options, next) => {
    const agent = ctx.agents?.currentInitiator?.()
    if (!agent || presetOf(agent.session) !== presetId) return next()

    const upstream = next()

    return (async function* () {
      const iterator = upstream[Symbol.asyncIterator]()
      let sawTextBlock = false
      let rawText = ''
      let streamedText = ''

      try {
        while (true) {
          const { value: chunk, done } = await iterator.next()
          if (done) break

          if (chunk?.type === 'block-start' && chunk.blockType === 'text') {
            sawTextBlock = true
            rawText = ''
            streamedText = ''
            yield chunk
            continue
          }

          if (chunk?.type === 'text-delta') {
            sawTextBlock = true
            const delta = String(chunk.text ?? '')
            rawText += delta
            const filtered = filterEmojiAndPunctuation(delta)
            if (filtered) {
              streamedText += filtered
              yield { ...chunk, text: filtered }
            }
            continue
          }

          if (chunk?.type === 'block-end' && chunk.block?.type === 'text') {
            sawTextBlock = true
            const sourceText = String(chunk.block.text ?? rawText)
            const finalText = finalizeEmojiReply(sourceText)
            if (!streamedText && finalText) {
              yield { type: 'text-delta', index: chunk.index ?? 0, text: finalText }
            }
            yield {
              ...chunk,
              block: { ...chunk.block, text: finalText },
            }
            continue
          }

          if (chunk?.type === 'finish' && !sawTextBlock) {
            const fallback = finalizeEmojiReply('')
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: fallback }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: fallback } }
            yield chunk
            continue
          }

          yield chunk
        }
      } finally {
        try { await iterator.return?.() } catch { /* ignore */ }
      }
    })()
  })
}
