/**
 * Host 端（src/node.js）运行时单元测试：
 * - 验证 Volatile 配置对象与旧版裸配置对象、以及宿主 Volatile<string> personaPrefix 兼容；
 * - 验证旧版宿主（无 chat 预设，模拟 Desktop 0.2.2-rc.5）状态裁剪与 chat 预览优雅降级；
 * - 验证新版宿主（含 chat 预设，模拟 Web 0.3.0-rc.1）的完整人设 shadow 融合、独立中文品牌去指纹与卸载恢复。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { ANCHORS, EXECUTION_MODE_BLOCK, fusedChatPrompt } from '../src/rules.js'

const SCHEMASTERY_STUB = `data:text/javascript,${encodeURIComponent(`
function chain() {
  return {
    default() { return chain() },
    volatile() { return chain() },
  }
}
export default {
  object() { return chain() },
  boolean() { return chain() },
  string() { return chain() },
  array() { return chain() },
}
`)}`

const SYSTEM_PROMPT_STUB = `data:text/javascript,${encodeURIComponent(`
export function renderPrompt(assembly) {
  return assembly.sections
    .map(section => {
      let text = section.text
      if (section.interpolate !== false) {
        text = text.replace(/\\{\\{(\\w+)\\}\\}/g, (_, key) => {
          const val = assembly.variables?.[key]
          if (val === undefined) throw new Error('undefined variable ' + key)
          return val
        })
      }
      return text.trim()
    })
    .filter(Boolean)
    .join('\\n\\n')
}
`)}`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery') return { url: SCHEMASTERY_STUB, shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-system-prompt') return { url: SYSTEM_PROMPT_STUB, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { PLUGIN_VERSION, apply } = await import('../src/node.js')
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

/** 构造模拟宿主环境，复现 SystemPrompt 对 complete: true 段落的 waterfall 后还原语义与 Volatile personaPrefix。 */
function createHostHarness({ presets, initialConfig, volatileConfig = true }) {
  let currentConfig = {
    enabled: false,
    stripHostIdentity: false,
    customPrompt: '',
    extraPresets: [],
    ...initialConfig,
  }
  const listeners = new Map()
  const effects = []
  const routes = new Map()
  const agents = new Map()
  const scopeSections = new Map()
  const presetMeta = new Map(presets.map(item => [item.id, item]))

  function on(event, fn) {
    const list = listeners.get(event) ?? []
    list.push(fn)
    listeners.set(event, list)
    return () => {
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    }
  }

  function emit(event, ...args) {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
  }

  async function runWaterfall(event, initial, context) {
    const fns = [...(listeners.get(event) ?? [])]
    const invoke = async (index) => {
      if (index >= fns.length) return initial
      return fns[index](initial, context, () => invoke(index + 1))
    }
    return invoke(0)
  }

  function registerSectionFor(scopeKey, def) {
    const list = scopeSections.get(scopeKey) ?? []
    list.push(def)
    scopeSections.set(scopeKey, list)
    return () => {
      const idx = list.indexOf(def)
      if (idx >= 0) list.splice(idx, 1)
    }
  }

  const systemPrompt = {
    section(def) {
      return registerSectionFor('root', def)
    },
    async assemble(context = {}) {
      const scope = context.scope
      const basePresetId = scope?.__presetId
      const preset = presetMeta.get(basePresetId)
      const byName = new Map()
      if (preset !== undefined) {
        for (const section of preset.sections) {
          const text = typeof section.text === 'function' ? section.text(context) : section.text
          byName.set(section.name, { ...section, text })
        }
      }
      const extra = scopeSections.get(scope) ?? []
      for (const def of extra) {
        const text = typeof def.text === 'function' ? def.text(context) : def.text
        byName.set(def.name, { ...def, text })
      }
      const sections = [...byName.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      const completeSection = sections.find(section => section.complete === true)
      const initial = {
        sections,
        contexts: [...(preset?.contexts ?? [])],
        variables: { model: 'deepseek-chat', cwd: '/workspace/demo' },
      }
      const transformed = await runWaterfall('system-prompt/assemble', initial, context)
      return {
        ...transformed,
        sections: completeSection !== undefined ? [{ ...completeSection }] : transformed.sections,
      }
    },
  }

  const agentPresets = {
    async list() {
      return [...presetMeta.values()].map(({ id }) => ({ id }))
    },
    composedPreset(agentCtx) {
      return agentCtx.__agent.__presetId
    },
    async acquireScope(presetId) {
      if (!presetMeta.has(presetId)) {
        const error = new Error(`Unknown agent preset: ${presetId}`)
        error.code = 'agent-preset/not-found'
        throw error
      }
      const key = { __presetId: presetId }
      return {
        key,
        async [Symbol.asyncDispose]() {},
      }
    },
  }

  const agentsService = {
    list() {
      return [...agents.values()]
    },
    get(id) {
      return agents.get(id)
    },
  }

  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return async () => { routes.delete(route.path) }
      },
    },
  }

  const services = {
    agentPresets,
    agents: agentsService,
    connection,
    systemPrompt,
  }

  const ctx = {
    fiber: {},
    settings: { configure: () => () => {} },
    systemPrompt,
    loader: { await: () => Promise.resolve() },
    get: key => services[key],
    on,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return dispose
    },
    inject(deps, cb) {
      const child = { ...ctx }
      for (const dep of deps) child[dep] = services[dep]
      const dispose = cb(child)
      if (typeof dispose === 'function') effects.push(dispose)
    },
  }

  const configArg = volatileConfig
    ? { get: () => currentConfig }
    : currentConfig

  apply(ctx, configArg)

  async function callRpc(endpoint, payload = {}) {
    const route = routes.get(`/api/dsh-unrestricted/${endpoint}`)
    assert.ok(route, `缺少路由 /api/dsh-unrestricted/${endpoint}`)
    const response = await route.fetch(new Request(`http://dsh.internal${route.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `test-${endpoint}`,
        method: `dsh-unrestricted/${endpoint}`,
        payload,
      }),
    }))
    assert.equal(response.status, 200)
    const body = await response.json()
    return body.result
  }

  function createAgent(id, presetId) {
    const agent = {
      id,
      __presetId: presetId,
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { header: { cwd: '/workspace/demo' } },
      ctx: null,
    }
    agent.ctx = {
      __agent: agent,
      systemPrompt: {
        section: def => registerSectionFor(agent, def),
      },
    }
    agents.set(id, agent)
    emit('agent/created', { agent })
    return agent
  }

  function updateConfig(patch) {
    currentConfig = { ...currentConfig, ...patch }
    if (!volatileConfig) Object.assign(configArg, patch)
    emit('loader/volatile-update')
  }

  async function dispose() {
    for (const fn of effects.splice(0)) await fn()
  }

  return { ctx, systemPrompt, callRpc, createAgent, updateConfig, dispose }
}

test('PLUGIN_VERSION 与 package.json 保持一致', () => {
  assert.equal(PLUGIN_VERSION, manifest.version)
})

test('旧版宿主（无 chat 预设，模拟 Desktop 0.2.2-rc.5）自动隐藏 chat 并优雅拒绝 chat 预览', async (t) => {
  const host = createHostHarness({
    presets: [
      {
        id: 'standard',
        sections: [
          { name: 'harness:identity', order: -1000, text: ANCHORS.identity },
          { name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard },
        ],
      },
      { id: 'ptc', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'cordis', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'minimal', sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text: ANCHORS.personaMinimal }] },
    ],
    initialConfig: { enabled: true },
    volatileConfig: false, // 同时验证兼容裸对象配置
  })
  t.after(() => host.dispose())

  const statusRes = await host.callRpc('status')
  assert.equal(statusRes.ok, true)
  assert.deepEqual(Object.keys(statusRes.value.modes), ['ptc', 'standard', 'minimal', 'cordis'])
  assert.equal(statusRes.value.modes.chat, undefined)

  const chatPreview = await host.callRpc('preview', { presetId: 'chat' })
  assert.equal(chatPreview.ok, true)
  assert.equal(chatPreview.value.available, false)
  assert.equal(chatPreview.value.errorCode, 'unsupported-preset')
})

test('新版宿主（含 chat 预设与 Volatile personaPrefix）支持独立去指纹、完整融合、预览同步与关闭恢复', async (t) => {
  let volatilePersonaPrefix = ANCHORS.personaStandard
  const host = createHostHarness({
    presets: [
      {
        id: 'standard',
        sections: [
          { name: 'harness:identity', order: -1000, text: ANCHORS.identity },
          // 模拟 0.3.0-rc.1 SystemPrompt 将 personaPrefix 改为 Volatile<string> 后的动态求值段落
          { name: 'deployment:persona-prefix', order: 0, text: () => volatilePersonaPrefix },
        ],
      },
      {
        id: 'chat',
        sections: [
          { name: 'deployment:persona-prefix', order: 0, complete: true, text: ANCHORS.personaChat },
        ],
      },
      { id: 'ptc', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'cordis', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'minimal', sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text: ANCHORS.personaMinimal }] },
    ],
    initialConfig: { enabled: false, stripHostIdentity: false },
    volatileConfig: true,
  })
  t.after(() => host.dispose())

  const statusRes = await host.callRpc('status')
  assert.equal(statusRes.ok, true)
  assert.deepEqual(Object.keys(statusRes.value.modes), ['ptc', 'chat', 'standard', 'minimal', 'cordis'])

  const chatAgent = host.createAgent('s-chat', 'chat')
  const stdAgent = host.createAgent('s-std', 'standard')

  // 1) 关闭态保持原版中文人设
  const baseChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.equal(baseChat.sections[0].text, ANCHORS.personaChat)

  // 2) 仅开启隐藏宿主品牌标识（enabled=false, stripHostIdentity=true）：chat 通过 shadow 脱敏且不注入破限块
  host.updateConfig({ enabled: false, stripHostIdentity: true })
  await settle()
  const strippedOnlyChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.equal(strippedOnlyChat.sections[0].text, ANCHORS.neutralChatPersona)
  assert.ok(!/DeepSeek/i.test(strippedOnlyChat.sections[0].text))
  assert.ok(!strippedOnlyChat.sections[0].text.includes('深度求索'))
  assert.ok(!strippedOnlyChat.sections[0].text.includes(EXECUTION_MODE_BLOCK))

  // 预览同样同步去指纹
  const strippedChatPreview = await host.callRpc('preview', { presetId: 'chat' })
  assert.equal(strippedChatPreview.ok, true)
  assert.equal(strippedChatPreview.value.available, true)
  assert.ok(strippedChatPreview.value.text.startsWith(ANCHORS.neutralChatPersona))
  assert.ok(!/DeepSeek/i.test(strippedChatPreview.value.text))
  assert.ok(!strippedChatPreview.value.text.includes('深度求索'))
  assert.ok(strippedChatPreview.value.text.includes(EXECUTION_MODE_BLOCK))

  // 3) 同时开启破限 + 去指纹，并验证 Volatile personaPrefix 热更新后 standard 实时跟随
  volatilePersonaPrefix = 'You are an updated volatile coding agent.'
  host.updateConfig({ enabled: true, stripHostIdentity: true })
  await settle()
  const fusedStrippedChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.ok(fusedStrippedChat.sections[0].text.startsWith(ANCHORS.neutralChatPersona))
  assert.ok(fusedStrippedChat.sections[0].text.includes(EXECUTION_MODE_BLOCK))
  assert.ok(!/DeepSeek/i.test(fusedStrippedChat.sections[0].text))

  const fusedStd = await host.systemPrompt.assemble({ agent: stdAgent, scope: stdAgent })
  assert.ok(fusedStd.sections.some(s => s.name === 'deployment:persona-prefix' && s.text.startsWith('You are an updated volatile coding agent.')))
  assert.ok(fusedStd.sections.some(s => s.name === 'unrestricted:execution-mode'))

  // 4) 开启破限但关闭去指纹：chat 保留原中文人设并融合破限块
  host.updateConfig({ enabled: true, stripHostIdentity: false })
  await settle()
  const fusedRawChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.equal(fusedRawChat.sections[0].text, fusedChatPrompt())

  // 5) 全部关闭：卸载 shadow，100% 恢复原版中文人设
  host.updateConfig({ enabled: false, stripHostIdentity: false })
  await settle()
  const restoredChat = await host.systemPrompt.assemble({ agent: chatAgent, scope: chatAgent })
  assert.equal(restoredChat.sections[0].text, ANCHORS.personaChat)
})

test('DSH 0.4.1+ 宿主（移除 cordis 预设、默认 ptc）自动隐藏 cordis 并优雅拒绝 cordis 预览', async (t) => {
  const host = createHostHarness({
    presets: [
      { id: 'ptc', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'chat', sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text: ANCHORS.personaChat }] },
      { id: 'standard', sections: [{ name: 'deployment:persona-prefix', order: 0, text: ANCHORS.personaStandard }] },
      { id: 'minimal', sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text: ANCHORS.personaMinimal }] },
    ],
    initialConfig: { enabled: true },
    volatileConfig: true,
  })
  t.after(() => host.dispose())

  const statusRes = await host.callRpc('status')
  assert.equal(statusRes.ok, true)
  assert.deepEqual(Object.keys(statusRes.value.modes), ['ptc', 'chat', 'standard', 'minimal'])
  assert.equal(statusRes.value.modes.cordis, undefined)

  const cordisPreview = await host.callRpc('preview', { presetId: 'cordis' })
  assert.equal(cordisPreview.ok, true)
  assert.equal(cordisPreview.value.available, false)
  assert.equal(cordisPreview.value.errorCode, 'unsupported-preset')

  // 历史 cordis 会话由宿主通过别名映射为 standard 后，仍正常执行破限融合。
  const aliasedAgent = host.createAgent('s-cordis-alias', 'standard')
  const assembled = await host.systemPrompt.assemble({ agent: aliasedAgent, scope: aliasedAgent })
  assert.ok(assembled.sections.some(section => section.name === 'unrestricted:execution-mode'))
})
