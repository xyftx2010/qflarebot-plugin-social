import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockContext, createMockSession, runCommand } from '@qqbot/sdk/testing'
import plugin from '../src/index.js'
import { defaultConfig } from '../src/config.js'
import { ensureSchema, resetSchemaReadyForTest } from '../src/store/schema.js'
import { upsertGroupSettings } from '../src/store/db.js'
import { upsertLearningGroupSettings } from '../src/store/learning-db.js'
import { collectOnlineCorpusMessage, publishStyleProfileVersion, runGroupLearningJob } from '../src/learning/scheduler.js'
import { invalidateStyleCache } from '../src/learning/prompt-compiler.js'
import { buildSocialSystemPrompt, listAllPersonas, resolvePersona } from '../src/persona/manager.js'
import { handleGroupChatEvent, resetDedupForTest, resolveAskModelAlias, trimReplyToLimit } from '../src/chat/pipeline.js'
import { sanitizeLeakedToolMarkup } from '../src/agent/loop.js'
import { defangLinksForQQ, formatMarkdownForQQ, renderMarkdownToCardHtml } from '../src/format/markdown.js'
import type { LLMChatRequest, LLMModelInfo, LLMService, T2IService } from '../src/types.js'
import { createSqliteTestDB } from './helpers/sqlite-db.js'

function makeLlm(opts: {
  models?: LLMModelInfo[]
  onChat?: (req: LLMChatRequest) => Promise<{ text: string; reasoning?: string }>
}) {
  const seen: LLMChatRequest[] = []
  const models = opts.models ?? []
  const chat = vi.fn(async (req: LLMChatRequest) => {
    seen.push(req)
    const out = opts.onChat ? await opts.onChat(req) : { text: '收到啦' }
    return {
      text: out.text,
      reasoning: out.reasoning,
      alias: req.model ?? 'default-chat',
      provider: 'mock',
      model: req.model ?? 'mock-model',
      usage: { input_tokens: 100, output_tokens: 60 },
      latency_ms: 80,
    }
  })
  const llm: LLMService = {
    contractVersion: 1,
    listModels: async () => models,
    resolve: async (alias?: string) => {
      const target = alias ? models.find((m) => m.alias === alias) : models[0]
      return {
        alias: target?.alias ?? alias ?? 'default-chat',
        provider: target?.provider ?? 'mock',
        provider_name: 'Mock',
        model: target?.model ?? alias ?? 'mock-model',
        capabilities: target?.capabilities ?? ['text', 'tools'],
      }
    },
    chat,
  }
  return { llm, chat, seen }
}

describe('Persona optimization (custom + style distillation only) & /ask Flash max thinking', () => {
  beforeEach(() => {
    resetSchemaReadyForTest()
    resetDedupForTest()
    invalidateStyleCache()
  })

  it('disables builtin template personas by default and relies solely on custom persona + group style distillation', async () => {
    const db = createSqliteTestDB()
    const customPrompt = '你叫阿哲，是个嘴硬心软、思路很清醒的程序员群友，说话直接有观点，绝不装可爱。'
    const config = {
      ...defaultConfig,
      custom_persona_prompt: customPrompt,
      style_learning_enabled: true,
      style_learning_min_messages: 4,
      cooldown_seconds: 0,
      enable_meme_reply: false,
      trigger_threshold: 20,
      base_reply_probability: 1,
    }

    // 1. 默认不包含 lively / witty / warm 内置模板
    const all = listAllPersonas(config)
    expect(all.map((p) => p.id)).toEqual(['custom'])

    // 2. 即使群设置历史遗留了 personaId='lively'，也自动回退到自定义人格而不是内置模板
    const resolved = resolvePersona(config, {
      groupId: 'grp-custom',
      mode: 'auto',
      personaId: 'lively',
      cooldownSeconds: null,
      replyProbability: null,
      memoryTtlDays: null,
      updatedAt: 1,
    })
    expect(resolved.id).toBe('custom')
    expect(resolved.systemPrompt).toBe(customPrompt)

    // 3. 验证实时聊天注入的是「自定义人格 + 群聊蒸馏」，不包含呆板内置套话，也不含 (u_xxxx) 哈希后缀
    let callCount = 0
    const { llm, seen } = makeLlm({
      onChat: async (req) => {
        callCount += 1
        if (String(req.messages[0]?.content).includes('群聊语言文化分析器')) {
          return {
            text: JSON.stringify({
              style: {
                toneSummary: '简短犀利、爱用“绷不住”“确实”',
                humorPatterns: ['反讽自嘲'],
                responseHabits: ['直奔重点'],
                avoidPatterns: ['客服腔'],
              },
              behavior: { banterStrategy: '点到为止', seriousTopicBoundary: '认真回答' },
              memes: [{ name: '绷不住', meaning: '太好笑或太离谱', applicableContext: '吐槽时' }],
            }),
          }
        }
        return { text: '确实绷不住，这需求改得比天气还快。' }
      },
    })

    const ctx = createMockContext(plugin, { config, db, services: { llm } })
    await ensureSchema(ctx.db)
    await upsertGroupSettings(ctx.db, 'grp-custom', { personaId: 'lively' })
    const now = 1_765_000_000_000
    await upsertLearningGroupSettings(ctx.db, 'grp-custom', { authorized: true }, now)

    const samples = [
      { uid: 'u1', text: '今天产品又改原型了，真绷不住' },
      { uid: 'u2', text: '确实绷不住，上线前一天加需求' },
      { uid: 'u3', text: '我也绷不住了，直接摆烂算了' },
      { uid: 'u1', text: '晚点去吃烧烤回血吧' },
      { uid: 'u2', text: '行，七点楼下集合' },
      { uid: 'u3', text: '稳了，不见不散' },
    ]
    for (let i = 0; i < samples.length; i += 1) {
      await collectOnlineCorpusMessage({
        ctx,
        groupId: 'grp-custom',
        userId: samples[i]!.uid,
        messageId: `cm_${i}`,
        content: samples[i]!.text,
        now: now + i * 5000,
      })
    }
    const job = await runGroupLearningJob({ ctx, groupId: 'grp-custom', triggerType: 'manual', now: now + 40_000 })
    expect(job.ok).toBe(true)
    await publishStyleProfileVersion(ctx, 'grp-custom', job.candidateProfileId!, 'admin', now + 50_000)

    // 先写入一条前文，再发 @ 触发回复
    await handleGroupChatEvent(
      createMockSession({
        scene: 'group',
        event: 'qq.group.message',
        targetId: 'grp-custom',
        userId: 'u1',
        groupNickname: '老王',
        messageId: 'pre-1',
        content: '需求文档又多加了三个页面',
        atMe: false,
      }),
      ctx,
      { now: () => now + 60_000, random: () => 0.99, awaitBackground: true },
    )

    const replySession = createMockSession({
      scene: 'group',
      event: 'qq.group.at_message',
      targetId: 'grp-custom',
      userId: 'u2',
      groupNickname: '阿明',
      messageId: 'at-custom-1',
      content: '你怎么看这波改需求？',
      atMe: true,
    })
    const out = await handleGroupChatEvent(replySession, ctx, { now: () => now + 70_000, awaitBackground: true })
    expect(out.replied).toBe(true)
    expect(callCount).toBeGreaterThanOrEqual(2)

    const chatReq = seen[seen.length - 1]!
    const sys = String(chatReq.messages[0]?.content)
    const usr = String(chatReq.messages[1]?.content)
    expect(sys).toContain(customPrompt)
    expect(sys).toContain('本群语言风格档案 v1')
    expect(sys).not.toContain('活泼群友')
    expect(sys).not.toContain('优先 1~3 句')
    expect(usr).toContain('[老王]')
    expect(usr).not.toMatch(/\(u_[0-9a-f]+\)/)
  })

  it('stays on Flash for all traffic (ignoring DeepSeek V4Pro) and enables reasoning_effort=high on /ask (/问)', async () => {
    const db = createSqliteTestDB()
    const models: LLMModelInfo[] = [
      { alias: 'gemini-flash', provider: 'google', model: 'gemini-2.5-flash', capabilities: ['text', 'tools', 'reasoning'] },
      { alias: 'ds-v4-pro', provider: 'deepseek', model: 'deepseek-v4-pro', capabilities: ['text', 'tools', 'reasoning'] },
    ]

    const { llm, seen } = makeLlm({
      models,
      onChat: async () => ({
        text: '<think>先分析时间复杂度和空间复杂度，再给结论。</think>\n快排平均时间复杂度是 O(n log n)，最坏情况是 O(n^2)。',
        reasoning: '内部推理过程',
      }),
    })

    // 1. 即使存在 DeepSeek V4Pro，留空 ask_model_alias 时也只用 Flash，绝不切到 V4Pro
    const sameFlashResolved = await resolveAskModelAlias({ ...defaultConfig, model_alias: 'gemini-flash' }, llm)
    expect(sameFlashResolved).toEqual({ alias: 'gemini-flash', matchedBy: 'same-chat-model' })

    const autoFlashResolved = await resolveAskModelAlias(defaultConfig, llm)
    expect(autoFlashResolved).toEqual({ alias: 'gemini-flash', matchedBy: 'auto-flash' })

    // 2. 通过 /问（/ask 别名）命令触发最强深度思考（reasoning_effort: 'high'）
    const ctxOpts = {
      config: {
        ...defaultConfig,
        model_alias: 'gemini-flash',
        custom_persona_prompt: '你是一个严谨且友好的技术伙伴。',
        enable_meme_reply: true,
        ask_reasoning_effort: 'high' as const,
        ask_max_output_tokens: 6144,
        ask_max_reply_chars: 1800,
        ask_timeout_ms: 24_000,
      },
      db,
      services: { llm },
    }
    const askSession = await runCommand(plugin, '问', '快排的时间复杂度是多少？', {
      session: { scene: 'group', targetId: 'grp-ask', userId: 'u-ask', groupNickname: '小李' },
      ctx: ctxOpts,
    })

    expect(seen).toHaveLength(1)
    expect(seen[0]?.model).toBe('gemini-flash')
    expect(seen[0]?.reasoning_effort).toBe('high')
    expect(seen[0]?.max_tokens).toBe(6144)
    expect(seen[0]?.temperature).toBeLessThanOrEqual(0.6)
    expect(String(seen[0]?.messages[0]?.content)).toContain('群友通过 /问 向你认真提问')
    expect(String(seen[0]?.messages[0]?.content)).toContain('约 1800 字以内')
    expect(askSession.replies).toEqual(['快排平均时间复杂度是 O(n log n)，最坏情况是 O(n^2)。'])

    // 验证 /ask 超长回复按句末安全收尾，不直接截断半句话
    const longAnswer = `${'这是一段很详细的深度推理分析内容。'.repeat(30)}结尾补充说明。`
    const trimmed = trimReplyToLimit(longAnswer, 350)
    expect(trimmed.length).toBeLessThanOrEqual(350)
    expect(trimmed.endsWith('。…')).toBe(true)

    // 3. 普通群聊走 Flash 且不额外传 reasoning_effort（保持快响应）
    const normalCtx = createMockContext(plugin, {
      ...ctxOpts,
      config: { ...ctxOpts.config, cooldown_seconds: 0, enable_meme_reply: false },
    })
    await handleGroupChatEvent(
      createMockSession({
        scene: 'group',
        event: 'qq.group.at_message',
        targetId: 'grp-ask',
        userId: 'u-ask',
        messageId: 'normal-flash-1',
        content: '中午吃啥好',
        atMe: true,
      }),
      normalCtx,
      { now: () => 1_765_100_000_000, awaitBackground: true },
    )
    expect(seen[1]?.model).toBe('gemini-flash')
    expect(seen[1]?.reasoning_effort).toBeUndefined()

    // 4. 若存在专门的 Flash 强思考别名（如 flash-high），自动优先识别它；显式 ask_model_alias 优先级最高
    const { llm: llmWithFlashHigh } = makeLlm({
      models: [
        ...models,
        { alias: 'flash-high', provider: 'google', model: 'gemini-2.5-flash-thinking', capabilities: ['text', 'tools', 'reasoning'] },
      ],
    })
    const autoFlashHigh = await resolveAskModelAlias({ ...defaultConfig, model_alias: 'gemini-flash' }, llmWithFlashHigh)
    expect(autoFlashHigh).toEqual({ alias: 'flash-high', matchedBy: 'auto-flash-thinking' })

    const explicitResolved = await resolveAskModelAlias(
      { ...defaultConfig, ask_model_alias: 'my-flash-max' },
      llmWithFlashHigh,
    )
    expect(explicitResolved).toEqual({ alias: 'my-flash-max', matchedBy: 'configured' })

    // 5. 未闭合 <think> 也能安全清理
    expect(sanitizeLeakedToolMarkup('<think>正在深度思考中...')).toBe('')
    expect(sanitizeLeakedToolMarkup('<think>思考</think>最终答案')).toBe('最终答案')

    // 6. /social status 清晰展示 Flash 模型与最强思考深度
    const statusSession = await runCommand(plugin, 'social status', '', {
      session: { scene: 'group', targetId: 'grp-ask' },
      ctx: ctxOpts,
    })
    expect(String(statusSession.replies[0])).toContain('深度问答（/问）：正常（gemini-flash · 复用对话模型 / 思考深度:high）')
  })

  it('auto-falls back cleanly when /ask reasoning_effort fails, and surfaces safe diagnostic reason if retry also fails', async () => {
    const db = createSqliteTestDB()

    // 1. 首次带 reasoning_effort=high 报错（如上游 400 不支持参数）-> 自动降级去掉 reasoning_effort 与工具后成功回复
    let attempt = 0
    const { llm: recoverLlm, seen: recoverSeen } = makeLlm({
      onChat: async (req) => {
        attempt += 1
        if (attempt === 1) {
          expect(req.reasoning_effort).toBe('high')
          throw new Error('HTTP 400: unsupported parameter reasoning_effort')
        }
        expect(req.reasoning_effort).toBeUndefined()
        expect(req.tools).toBeUndefined()
        return { text: '迈腾200万辆纪念款搭载1.4T/2.0T动力，配备矩阵大灯与IQ.Drive智驾。' }
      },
    })
    const recoverSession = await runCommand(plugin, 'ask', '详细罗列一下迈腾200w纪念款属性规格', {
      session: { scene: 'group', targetId: 'grp-recover', userId: 'u-r' },
      ctx: {
        config: { ...defaultConfig, model_alias: 'gemini-flash' },
        db,
        services: { llm: recoverLlm },
      },
    })
    expect(recoverSeen).toHaveLength(2)
    expect(recoverSession.replies).toEqual(['迈腾200万辆纪念款搭载1.4T/2.0T动力，配备矩阵大灯与IQ.Drive智驾。'])

    // 2. 两次均超时失败 -> 回复包含安全脱敏的诊断原因，便于定位配置问题
    const { llm: failLlm } = makeLlm({
      onChat: async () => {
        throw new Error('upstream timeout after 20000ms')
      },
    })
    const ctxOpts = {
      config: { ...defaultConfig, ask_model_alias: 'gemini-flash' },
      db,
      services: { llm: failLlm },
    }
    const askSession = await runCommand(plugin, 'ask', '证明哥德巴赫猜想', {
      session: { scene: 'group', targetId: 'grp-err', userId: 'u-err' },
      ctx: ctxOpts,
    })
    expect(String(askSession.replies[0])).toContain('深度思考暂时失败：上游模型响应超时')

    // 无自定义人格 + 开启群聊蒸馏时的精简系统提示词检查
    const prompt = buildSocialSystemPrompt(resolvePersona(defaultConfig, null), [], '团子', {
      hasStyleProfile: true,
    })
    expect(prompt).toContain('贴合下方的本群语言风格')
    expect(prompt).not.toContain('活泼群友')
  })

  it('renders rich Markdown /ask answers into T2I image cards, falls back to clean QQ text, and defangs links on QQ reject', async () => {
    const db = createSqliteTestDB()
    const mdAnswer = [
      '### 迈腾 200 万辆纪念款核心规格',
      '',
      '| 项目 | 280TSI | 330TSI |',
      '| --- | --- | --- |',
      '| 发动机 | **1.4T** 150马力 | **2.0T** 186马力 |',
      '| 变速箱 | 7速干式双离合 | 7速湿式双离合 |',
      '',
      '- 更多详情见 [一汽大众官网](https://vw.faw-vw.com/magotan)',
    ].join('\n')

    // 1. 单元测试：Markdown -> 清爽纯文本 & HTML 卡片（含表格与 XSS 转义）
    const plain = formatMarkdownForQQ(mdAnswer)
    expect(plain).toContain('【迈腾 200 万辆纪念款核心规格】')
    expect(plain).toContain('• 发动机：280TSI 1.4T 150马力｜330TSI 2.0T 186马力')
    expect(plain).not.toContain('###')
    expect(plain).not.toContain('**')
    expect(plain).not.toContain('| --- |')

    const html = renderMarkdownToCardHtml({
      question: '详细罗列一下迈腾200w纪念款属性规格 <script>alert(1)</script>',
      markdown: mdAnswer,
      botName: '大肥銮',
      badge: '深度思考',
    })
    expect(html).toContain('<table>')
    expect(html).toContain('<strong>1.4T</strong>')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(defangLinksForQQ('详情看 https://vw.faw-vw.com/magotan 吧')).not.toContain('https://')

    // 2. 安装内置 t2i 服务时，/ask 含表格自动渲染为卡片图片发送（零 Worker Base64 CPU 开销）
    const renderUrl = vi.fn(async () => ({ url: 'https://t2i.example.com/text2img/card_001' }))
    const t2i: T2IService = {
      renderUrl,
      renderBase64: vi.fn(async () => ({ base64: 'AAA', byteSize: 3 })),
    }
    const { llm } = makeLlm({ onChat: async () => ({ text: mdAnswer }) })
    const ctx = createMockContext(plugin, {
      config: { ...defaultConfig, model_alias: 'gemini-flash', ask_render_mode: 'auto' },
      db,
      services: { llm, t2i },
    })
    const cardSession = createMockSession({
      scene: 'group',
      event: 'qq.group.at_message',
      targetId: 'grp-t2i',
      userId: 'u-1',
      content: '详细罗列一下迈腾200w纪念款属性规格',
      atMe: true,
    })
    const cardOut = await handleGroupChatEvent(cardSession, ctx, {
      forceReply: true,
      askMode: true,
      overrideText: '详细罗列一下迈腾200w纪念款属性规格',
      awaitBackground: true,
    })
    expect(cardOut.replied).toBe(true)
    expect(cardOut.renderedAsCard).toBe(true)
    expect(renderUrl).toHaveBeenCalledTimes(1)
    expect(cardSession.replies[0]).toEqual({ image: { url: 'https://t2i.example.com/text2img/card_001' } })

    // 3. T2I 失败 + QQ 首次拒收含链接文本 -> 自动降级清爽纯文本并脱链重试，杜绝无响应
    const failingT2i: T2IService = {
      renderUrl: vi.fn(async () => {
        throw new Error('T2I timeout')
      }),
      renderBase64: vi.fn(async () => {
        throw new Error('T2I timeout')
      }),
    }
    const fallbackCtx = createMockContext(plugin, {
      config: { ...defaultConfig, model_alias: 'gemini-flash', ask_render_mode: 'auto' },
      db,
      services: { llm, t2i: failingT2i },
    })
    const fbSession = createMockSession({
      scene: 'group',
      event: 'qq.group.at_message',
      targetId: 'grp-t2i-fb',
      userId: 'u-2',
      content: '详细罗列一下迈腾200w纪念款属性规格',
      atMe: true,
    })
    let replyCalls = 0
    const origReply = fbSession.reply.bind(fbSession)
    fbSession.reply = vi.fn(async (msg) => {
      replyCalls += 1
      if (replyCalls === 1 && typeof msg === 'string' && /https?:\/\//.test(msg)) {
        return { ok: false, status: 400, code: 40054005, error: 'not allow url' }
      }
      return origReply(msg)
    })

    const fbOut = await handleGroupChatEvent(fbSession, fallbackCtx, {
      forceReply: true,
      askMode: true,
      overrideText: '详细罗列一下迈腾200w纪念款属性规格',
      awaitBackground: true,
    })
    expect(fbOut.replied).toBe(true)
    expect(fbOut.renderedAsCard).toBe(false)
    expect(replyCalls).toBe(2)
    expect(String(fbSession.replies[0])).toContain('【迈腾 200 万辆纪念款核心规格】')
    expect(String(fbSession.replies[0])).not.toContain('https://')
    expect(String(fbSession.replies[0])).not.toContain('###')
  })
})
