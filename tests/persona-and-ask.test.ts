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
import { handleGroupChatEvent, resetDedupForTest, resolveAskModelAlias } from '../src/chat/pipeline.js'
import { sanitizeLeakedToolMarkup } from '../src/agent/loop.js'
import type { LLMChatRequest, LLMModelInfo, LLMService } from '../src/types.js'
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

describe('Persona optimization (custom + style distillation only) & /ask DeepSeek V4Pro thinking', () => {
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

  it('auto-selects DeepSeek V4Pro / configured ask_model_alias on /ask (/问), enlarges thinking budget, and strips <think> tags', async () => {
    const db = createSqliteTestDB()
    const models: LLMModelInfo[] = [
      { alias: 'chat-fast', provider: 'openai', model: 'gpt-4o-mini', capabilities: ['text', 'tools'] },
      { alias: 'ds-chat', provider: 'deepseek', model: 'deepseek-chat', capabilities: ['text', 'tools'] },
      { alias: 'ds-v4-pro', provider: 'deepseek', model: 'deepseek-v4-pro', capabilities: ['text', 'tools', 'reasoning'] },
    ]

    const { llm, seen } = makeLlm({
      models,
      onChat: async () => ({
        text: '<think>先分析时间复杂度和空间复杂度，再给结论。</think>\n快排平均时间复杂度是 O(n log n)，最坏情况是 O(n^2)。',
        reasoning: '内部推理过程',
      }),
    })

    // 1. ask_model_alias 留空时自动匹配 DeepSeek V4Pro
    const autoResolved = await resolveAskModelAlias(defaultConfig, llm)
    expect(autoResolved).toEqual({ alias: 'ds-v4-pro', matchedBy: 'auto-deepseek-v4pro' })

    // 2. 通过 /问（/ask 别名）命令触发深度思考
    const ctxOpts = {
      config: {
        ...defaultConfig,
        model_alias: 'chat-fast',
        custom_persona_prompt: '你是一个严谨且友好的技术伙伴。',
        enable_meme_reply: true,
        ask_max_output_tokens: 3072,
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
    expect(seen[0]?.model).toBe('ds-v4-pro')
    expect(seen[0]?.max_tokens).toBe(3072)
    expect(seen[0]?.temperature).toBeLessThanOrEqual(0.6)
    expect(String(seen[0]?.messages[0]?.content)).toContain('群友通过 /问 向你认真提问')
    expect(askSession.replies).toEqual(['快排平均时间复杂度是 O(n log n)，最坏情况是 O(n^2)。'])

    // 3. 显式配置 ask_model_alias 优先级最高
    const explicitResolved = await resolveAskModelAlias(
      { ...defaultConfig, ask_model_alias: 'my-deepseek-v4pro-thinking' },
      llm,
    )
    expect(explicitResolved).toEqual({ alias: 'my-deepseek-v4pro-thinking', matchedBy: 'configured' })

    // 4. 未闭合 <think> 也能安全清理
    expect(sanitizeLeakedToolMarkup('<think>正在深度思考中...')).toBe('')
    expect(sanitizeLeakedToolMarkup('<think>思考</think>最终答案')).toBe('最终答案')

    // 5. /social status 清晰展示深度思考模型状态
    const statusSession = await runCommand(plugin, 'social status', '', {
      session: { scene: 'group', targetId: 'grp-ask' },
      ctx: ctxOpts,
    })
    expect(String(statusSession.replies[0])).toContain('深度问答（/问）：正常（ds-v4-pro · 自动匹配 V4Pro）')
  })

  it('replies with a clear fallback hint instead of staying silent when /ask model call fails', async () => {
    const db = createSqliteTestDB()
    const { llm } = makeLlm({
      onChat: async () => {
        throw new Error('upstream timeout')
      },
    })
    const ctxOpts = {
      config: { ...defaultConfig, ask_model_alias: 'deepseek-v4-pro' },
      db,
      services: { llm },
    }
    const askSession = await runCommand(plugin, 'ask', '证明哥德巴赫猜想', {
      session: { scene: 'group', targetId: 'grp-err', userId: 'u-err' },
      ctx: ctxOpts,
    })
    expect(String(askSession.replies[0])).toContain('深度思考超时或模型暂时不可用')

    // 无自定义人格 + 开启群聊蒸馏时的精简系统提示词检查
    const prompt = buildSocialSystemPrompt(resolvePersona(defaultConfig, null), [], '团子', {
      hasStyleProfile: true,
    })
    expect(prompt).toContain('贴合下方的本群语言风格')
    expect(prompt).not.toContain('活泼群友')
  })
})
