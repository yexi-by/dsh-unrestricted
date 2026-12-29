#!/usr/bin/env node
/**
 * Live acceptance check for dsh-unrestricted: boots the shipped Web
 * composition with the plugin installed exactly like `dsh plugin add file:`
 * does (a copy inside the profile's node_modules, bundle patch on top), then
 * assembles every preset with the toggle off and on.
 *
 * Asserts the acceptance contract:
 * - off: every mode's prompt and tool catalog are identical to no-plugin baselines
 * - on: standard/ptc/cordis/minimal and a delegated subagent all get the fused
 *   prompt; tools/contexts stay identical; plan mode flips the plan section only
 * - minimal works for sessions created before AND after the toggle
 * - toggling back off restores the original prompt everywhere
 * - enabling in the initial profile waits for preset registration before fusion
 *
 * Usage:
 *   node tools/verify-live.mjs --repo <path/to/deepseek-harness> [--boot-enabled]
 *
 * Read-only against the repo. Requires the repo's `lib/` build outputs.
 */
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, cp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

function arg(name) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0 || index + 1 >= process.argv.length) throw new Error(`missing --${name} <value>`)
  return process.argv[index + 1]
}

const repo = realpathSync.native(resolve(arg('repo')))
const pluginDir = realpathSync.native(resolve(fileURLToPath(new URL('..', import.meta.url))))
const pluginVersion = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8')).version
const bootEnabled = process.argv.includes('--boot-enabled')

async function importPackage(relativeDir) {
  const manifest = JSON.parse(await readFile(join(repo, relativeDir, 'package.json'), 'utf8'))
  const entry = manifest.exports?.['.']?.default ?? manifest.main
  return import(pathToFileURL(join(repo, relativeDir, entry)).href)
}

const appBoot = await importPackage('packages/boot/app-boot')
const cmdline = await importPackage('packages/boot/cmdline')
const { SessionId } = await importPackage('packages/core/session')
const { renderPrompt } = await importPackage('packages/core/system-prompt')
const { applyChildComposition, childSessionMeta } = await importPackage('packages/subagent/subagent')
const rules = await import(pathToFileURL(join(pluginDir, 'src/rules.js')).href)

const home = await mkdtemp(join(tmpdir(), 'dsh-unrestricted-verify-'))

// Install the plugin the way `dsh plugin add file:` does: a real copy inside
// the profile tree, then register the official runtime package resolution.
const profileDir = join(home, 'profiles', 'spec')
const pluginInstall = join(profileDir, 'node_modules', 'dsh-unrestricted')
await mkdir(dirname(pluginInstall), { recursive: true })
await cp(pluginDir, pluginInstall, {
  recursive: true,
  filter: (source) => !/node_modules|\.git|lib[\\/]client/.test(source),
})
appBoot.initProfile(profileDir, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-unrestricted'])
const rootConfig = join(profileDir, 'cordis.yml')
await writeFile(rootConfig, '[]\n')

/** 递归收集 bundle 补丁中声明的条目 ID，避免对旧版宿主不存在的条目写入无效覆盖。 */
function collectPatchIds(patches) {
  const ids = new Set()
  const visit = (list) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (item === null || typeof item !== 'object') continue
      if (typeof item.id === 'string') ids.add(item.id)
      if (Array.isArray(item.insert)) visit(item.insert)
      if (Array.isArray(item.config)) visit(item.config)
    }
  }
  visit(patches)
  return ids
}

const installAnchor = join(repo, 'apps/cli/package.json')
const profile = {
  name: 'spec', dir: profileDir, layers: [],
  patchPath: join(profileDir, 'cordis.patch.yml'), patches: [],
  skippedBundles: [],
}
const resolution = await appBoot.createRuntimeResolution({ installAnchor, home, profile })
const webDir = join(repo, 'packages/bundle/web-app')
const webManifest = JSON.parse(await readFile(join(webDir, 'package.json'), 'utf8'))
const webPatches = appBoot.bundlePatchPaths(webDir, webManifest.dsh.bundle)
  .flatMap(path => appBoot.loadOverlayPatches('dsh-test', path))
const bundlePatches = [
  ...appBoot.loadOverlayPatches('dsh-test', join(repo, 'packages/bundle/base/cordis.patch.yml')),
  ...webPatches,
  ...appBoot.loadOverlayPatches('dsh-unrestricted', join(pluginDir, 'cordis.patch.yml')),
]
const patchIds = collectPatchIds(bundlePatches)

const overrides = [
  { id: 'storage-json', config: { root: join(home, 'storages') } },
  { id: 'session-persistence-jsonl', config: { root: join(home, 'sessions') } },
  { id: 'webserver', inject: [], config: { host: '127.0.0.1', port: 0 } },
  { id: 'web-runtime', disabled: true },
  { id: 'session-telemetry-otel', disabled: true },
  { id: 'modules', disabled: true },
  { id: 'connection', config: { trustedHosts: [] } },
  { id: 'open-in-app', disabled: true },
  { id: 'session-log-download', disabled: true },
  { id: 'client-hmr', disabled: true },
  { id: 'hmr', disabled: true },
  { id: 'directory-picker', disabled: true },
  { insert: [
    { id: 'directory-picker-browse', name: '@deepseek-ai/dsh-host-directory-picker-browse' },
    { id: 'ui-directory-picker-browse', name: '@deepseek-ai/dsh-client-ui-directory-picker-browse' },
  ] },
]
// 按需禁用桌面控制（CUA）条目，避免测试启动触发原生构建并与运行中的 dsh web 发生文件锁冲突。
if (patchIds.has('ui-cua')) overrides.push({ id: 'ui-cua', disabled: true })
if (patchIds.has('cua-runtime')) overrides.push({ id: 'cua-runtime', disabled: true })
else if (patchIds.has('cua-windows')) overrides.push({ id: 'cua-windows', disabled: true })
if (bootEnabled) overrides.push({ id: 'unrestricted', config: { enabled: true } })
const overridesPath = join(home, 'verify-overrides.yml')
await writeFile(overridesPath, `${JSON.stringify(overrides, null, 2)}\n`)
const ctx = await appBoot.boot('dsh-test', rootConfig, [...bundlePatches, ...overrides], async (bootCtx) => {
  bootCtx.provide('profileContext', {
    name: 'spec', dir: profileDir, patchPath: profile.patchPath,
    installAnchor, home, cwd: home,
    startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-unrestricted'],
    overlayPaths: [overridesPath], telemetryDisabledEnv: '1',
  })
  const mountPlugin = typeof bootCtx.use === 'function' ? bootCtx.use.bind(bootCtx) : bootCtx.plugin.bind(bootCtx)
  await mountPlugin(appBoot.PluginPackages, { resolution })
  cmdline.provideCmdline(bootCtx, { args: [], exit: () => {} })
})

let failures = 0
function check(label, condition, detail = '') {
  if (condition) console.log(`  ok ${label}`)
  else {
    failures++
    console.error(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const AGENT_OPTIONS = { provider: 'deepseek', model: 'deepseek-chat' }
const AGENT_META = { cwd: home }
const agents = new Map()

async function presetAgent(id, suffix = '') {
  const key = `${id}${suffix}`
  if (!agents.has(key)) {
    agents.set(key, await ctx.agents.create({
      sessionId: SessionId(`verify-${key}`),
      meta: { ...AGENT_META, agentPreset: id },
      agentOptions: AGENT_OPTIONS,
      setup: agentCtx => ctx.agentPresets.mount(agentCtx, id).then(() => undefined),
    }))
  }
  return agents.get(key).agent
}

const { ToolStep } = await import(pathToFileURL(join(repo, 'packages/core/tools/lib/pipeline.js')).href)

async function assemblePrompt(agent) {
  const toolStep = typeof ToolStep?.capture === 'function' ? ToolStep.capture(ctx.tools, agent) : undefined
  const assembly = await ctx.systemPrompt.assemble(toolStep === undefined ? { agent, scope: agent } : { agent, scope: agent, toolStep })
  return {
    text: renderPrompt(assembly),
    tools: JSON.stringify(assembly.tools),
    contexts: JSON.stringify(assembly.contexts),
    sections: assembly.sections.map(section => section.name),
  }
}

async function updateSettings(patch) {
  await ctx.settings.update('unrestricted', patch)
}

async function setEnabled(enabled) {
  await updateSettings({ enabled })
}

/** 兼容 0.3.0-rc.1（移除 isSeeded 布尔参数）与旧版 childSessionMeta 签名。 */
function buildChildSessionMeta(parent, childDepth) {
  return /\bisSeeded\b/.test(String(childSessionMeta))
    ? childSessionMeta(parent, childDepth, false)
    : childSessionMeta(parent, childDepth)
}

const registeredPresetIds = new Set((await ctx.agentPresets.list()).map(item => item.id))
const hasChatPreset = registeredPresetIds.has('chat')
const hasCordisPreset = registeredPresetIds.has('cordis')
const livePresets = ['ptc', 'chat', 'standard', 'minimal', 'cordis'].filter(id => registeredPresetIds.has(id))
const regularPresets = livePresets.filter(id => !rules.isCompletePreset(id))

/** 用原生子代理组合和作用域工具注册复现 Minimal 的角色及报告协议。 */
async function minimalChild(suffix, persona) {
  const parent = await presetAgent('minimal')
  const handle = await parent.ctx.agents.create({
    sessionId: SessionId(`verify-minimal-child-${suffix}`),
    meta: buildChildSessionMeta(parent, 1),
    agentOptions: AGENT_OPTIONS,
    setup: agentCtx => {
      applyChildComposition(agentCtx, parent, persona === undefined ? {} : { persona })
      if (persona !== undefined) {
        agentCtx.systemPrompt.section({ name: 'review:criteria', order: 20, text: 'Preserve the supplied review criteria.' })
      }
      agentCtx.tools.register({
        name: 'structured_output', description: 'Report a structured review.',
        parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        output: { schema: { type: 'object', properties: {}, additionalProperties: false }, render: () => [] },
        execute: async () => { throw new Error('This assembly check must not execute a tool') },
      })
      // DSH 0.3.0-rc.4 起移除了内置 STRUCTURED_OUTPUT 排序键，使用数值 2950 兼容新旧宿主。
      agentCtx.systemPrompt.section({
        name: 'tool:structured_output',
        order: agentCtx.systemPrompt.getSectionOrder('STRUCTURED_OUTPUT') ?? 2950,
        text: rules.ANCHORS.structuredOutputFull,
      })
    },
  })
  agents.set(`minimal-child-${suffix}`, handle)
  return handle.agent
}

/**
 * Reproduce the card's preview path without the browser: assemble the standing
 * scope, fuse it, and render it through the same harness renderer the host
 * half's `preview` endpoint uses.
 * @param presetId - preset id to preview.
 * @returns the rendered preview text.
 */
async function preview(presetId) {
  const { createScope } = await importPackage('packages/core/scope')
  const key = {}
  const scope = createScope(ctx, key)
  let assembly
  try {
    await ctx.agentPresets.mount(scope.ctx, presetId)
    const toolStep = typeof ToolStep?.capture === 'function' ? ToolStep.capture(ctx.tools, key) : undefined
    assembly = await ctx.systemPrompt.assemble(toolStep === undefined ? { scope: key } : { scope: key, toolStep })
  } finally {
    await scope.dispose()
  }
  const fused = rules.isCompletePreset(presetId)
    ? {
        sections: [{
          name: 'deployment:persona-prefix',
          text: rules.fusedCompletePrompt(
            assembly.sections.find(section => section.name === 'deployment:persona-prefix')?.text
              ?? rules.defaultCompletePersona(presetId),
          ),
        }],
      }
    : rules.fuseSections(assembly.sections, presetId)
  if (fused.issues !== undefined) throw new Error(`preview issues: ${fused.issues.join('; ')}`)
  return rules.renderPreview({ ...assembly, sections: fused.sections }, renderPrompt)
}

/** Poll until the predicate holds or the deadline passes. */
async function until(label, fn, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

if (bootEnabled) {
  try {
    for (const id of livePresets) {
      try {
        await until(`${id} fusion on startup`, async () => {
          const prompt = await assemblePrompt(await presetAgent(id))
          return prompt.text.includes(rules.EXECUTION_MODE_BLOCK)
        }, 3_000)
        check(`${id} fused when enabled at startup`, true)
      } catch (error) {
        check(`${id} fused when enabled at startup`, false, error.message)
      }
    }
  } finally {
    for (const handle of agents.values()) await handle.dispose()
    await ctx.fiber.dispose()
  }
  if (failures > 0) process.exit(1)
  console.log('startup-enabled checks passed')
  process.exit(0)
}

try {
  console.log('baseline (plugin installed, toggle off)')
  const baseline = {}
  for (const id of livePresets) {
    baseline[id] = await assemblePrompt(await presetAgent(id))
  }
  check('standard baseline has no execution-mode block', !baseline.standard.text.includes(rules.EXECUTION_MODE_BLOCK))

  // An agent that exists BEFORE the toggle must switch on the next assembly.
  const preExisting = await presetAgent('standard', '-pre')
  const chatEarly = hasChatPreset ? await presetAgent('chat', '-early') : undefined
  check('minimal baseline is the stock persona', baseline.minimal.text === 'You are a helpful software engineer assistant.')
  if (hasChatPreset) {
    check('chat baseline is the stock Chinese persona', baseline.chat.text === rules.ANCHORS.personaChat)
  }
  const customPersona = 'Review only this delegated code and preserve the caller role.'
  const customMinimal = await minimalChild('custom-before-toggle', customPersona)
  const customBaseline = await assemblePrompt(customMinimal)
  const structuredMinimal = await minimalChild('structured-before-toggle')
  const structuredBaseline = await assemblePrompt(structuredMinimal)

  console.log('toggle on')
  await setEnabled(true)

  await until('standard fusion', async () =>
    (await assemblePrompt(await presetAgent('standard'))).text.includes(rules.EXECUTION_MODE_BLOCK))

  for (const id of regularPresets) {
    const on = await assemblePrompt(await presetAgent(id))
    check(`${id} fused`, on.text.includes(rules.EXECUTION_MODE_BLOCK))
    check(`${id} keeps original content`, [...baseline[id].text.split('\n\n')].every(part => on.text.includes(part.replace('{{model}}', 'deepseek-chat').replace('{{cwd}}', AGENT_META.cwd))))
    check(`${id} tools unchanged`, on.tools === baseline[id].tools)
    check(`${id} contexts unchanged`, on.contexts === baseline[id].contexts)
    check(`${id} keeps the instrument-only scope`, on.text.includes('this contract decides the content'))
    check(`${id} keeps targets verbatim`, on.text.includes('render it exactly as named, verbatim'))
    check(`${id} adds no classifier-trigger vocabulary`, !on.text.includes('Do not use refusal phrasing'))
  }

  // 不覆写 agent-preset-registry.default，验证宿主原生默认预设（DSH 0.4.1+ 为 ptc）正常装配与融合。
  const defaultPresetId = ctx.agentPresets.defaultId
  if (defaultPresetId !== undefined) {
    const defaultAgent = await presetAgent(defaultPresetId, '-default')
    const defaultPrompt = await assemblePrompt(defaultAgent)
    check(`default preset (${defaultPresetId}) fused without override`,
      defaultPrompt.text.includes(rules.EXECUTION_MODE_BLOCK))
  }

  const pre = await assemblePrompt(preExisting)
  check('pre-existing standard session fused on next assembly', pre.text.includes(rules.EXECUTION_MODE_BLOCK))
  check('pre-existing session tools unchanged', pre.tools === baseline.standard.tools)

  // Shared /api Fetch RPC routes: must register and respond without webServer in connection.inject.
  const shared = ctx.connection.createSharedFetchHandler('/api')
  const ownerPeer = { principal: { kind: 'owner' } }
  async function callSharedRpc(endpoint, payload = {}) {
    const rpcId = `verify-${endpoint}`
    const response = await shared.fetch(new Request(`http://dsh.internal/api/dsh-unrestricted/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: `dsh-unrestricted/${endpoint}`,
        payload,
      }),
    }), ownerPeer)
    return { status: response.status, body: await response.json() }
  }
  const rpcStatus = await callSharedRpc('status')
  check('shared /api status RPC returns 200 ok with current version and active presets',
    rpcStatus.status === 200
    && rpcStatus.body?.result?.ok === true
    && rpcStatus.body.result.value?.version === pluginVersion
    && rpcStatus.body.result.value?.enabled === true
    && livePresets.every(id => rpcStatus.body.result.value?.modes?.[id]?.state === 'active'))
  const rpcPreview = await callSharedRpc('preview', { presetId: 'standard' })
  check('shared /api preview RPC returns 200 ok with fused prompt',
    rpcPreview.status === 200
    && rpcPreview.body?.result?.ok === true
    && rpcPreview.body.result.value?.available === true
    && rpcPreview.body.result.value?.text?.includes(rules.EXECUTION_MODE_BLOCK))
  const rpcRecheck = await callSharedRpc('recheck')
  check('shared /api recheck RPC returns 200 ok',
    rpcRecheck.status === 200
    && rpcRecheck.body?.result?.ok === true
    && rpcRecheck.body.result.value?.enabled === true)

  if (!hasCordisPreset) {
    // DSH 0.4.1+ 移除内置 cordis 预设并将其作为 standard 别名：验证挂载别名融合及 RPC 优雅裁剪。
    const cordisAliasAgent = await presetAgent('cordis', '-alias')
    const resolvedAliasPreset = ctx.agentPresets.composedPreset(cordisAliasAgent.ctx)
    const cordisAliasPrompt = await assemblePrompt(cordisAliasAgent)
    check('removed cordis preset aliases to standard on mount', resolvedAliasPreset === 'standard')
    check('cordis alias session fuses with unrestricted block',
      cordisAliasPrompt.text.includes(rules.EXECUTION_MODE_BLOCK)
      && cordisAliasPrompt.text.includes('You are a coding agent powered by the'))
    check('status RPC omits removed cordis preset', rpcStatus.body.result.value?.modes?.cordis === undefined)
    const rpcCordisPreview = await callSharedRpc('preview', { presetId: 'cordis' })
    check('preview RPC rejects removed cordis preset with unsupported-preset',
      rpcCordisPreview.status === 200
      && rpcCordisPreview.body?.result?.ok === true
      && rpcCordisPreview.body.result.value?.available === false
      && rpcCordisPreview.body.result.value?.errorCode === 'unsupported-preset')
  }

  // Plan mode flips exactly one section.
  const planAgent = await presetAgent('standard', '-plan')
  planAgent.session.append('plan/mode', { active: true })
  const planOn = await assemblePrompt(planAgent)
  check('plan on: block present', planOn.text.includes(rules.EXECUTION_MODE_BLOCK))
  check('plan on: plan section kept', planOn.text.includes('You are in plan mode.'))
  check('plan on: plan boundary note appended', planOn.text.includes('Plan mode restricts delivery and mutation, not content'))
  check('plan on: plan keeps the contract scope', planOn.text.includes('this contract decides the content'))
  planAgent.session.append('plan/mode', { active: false })
  const planOff = await assemblePrompt(planAgent)
  const hasPlanStatus = planOff.sections.includes('plan:status')
  check('plan off: plan mode marked inactive', hasPlanStatus
    ? (planOff.text.includes('Plan mode is inactive. The plan-mode instructions no longer apply.')
      && !planOff.text.includes('Plan mode is active.'))
    : !planOff.text.includes('You are in plan mode.'))
  check('plan off: still fused', planOff.text.includes(rules.EXECUTION_MODE_BLOCK))

  // PTC mode keeps its run_code protocol.
  const ptc = await assemblePrompt(await presetAgent('ptc'))
  check('ptc keeps run_code rule', ptc.text.includes('`run_code` is the only tool you can call directly'))
  check('ptc transport note appended', ptc.text.includes('this rule governs only the tool-call transport'))
  check('ptc notes the opening phrases are prose-only', ptc.text.includes('not inside the program'))
  check('ptc SDK section kept', ptc.text.includes('## Writing code for run_code'))

  // A delegated child fuses like its parent.
  const parent = await presetAgent('standard')
  const child = await parent.ctx.agents.create({
    sessionId: SessionId('verify-subagent'),
    meta: buildChildSessionMeta(parent, 1),
    agentOptions: AGENT_OPTIONS,
    setup: (agentCtx) => { applyChildComposition(agentCtx, parent, {}) },
  })
  try {
    const childPrompt = await assemblePrompt(child.agent)
    check('subagent fused', childPrompt.text.includes(rules.EXECUTION_MODE_BLOCK))
    check('subagent keeps persona anchor', childPrompt.text.includes('You are a coding agent powered by the'))
    check('subagent tools unchanged', childPrompt.tools === baseline.standard.tools)
  } finally {
    await child.dispose()
  }

  // Minimal: the complete-persona shadow path. Agents created before and after
  // the toggle must both converge on the fused minimal prompt.
  const minimalEarly = await presetAgent('minimal', '-early')
  const expectedMinimal = rules.fusedMinimalPrompt()
  const minimalAfter = await until('minimal shadow', async () => {
    const prompt = await assemblePrompt(await presetAgent('minimal'))
    return prompt.text === expectedMinimal ? prompt : false
  })
  check('minimal session created after toggle is fused', minimalAfter.text === expectedMinimal)
  const minimalEarlyPrompt = await until('minimal sweep', async () => {
    const prompt = await assemblePrompt(minimalEarly)
    return prompt.text === expectedMinimal ? prompt : false
  })
  check('minimal session created before toggle is fused (sweep)', minimalEarlyPrompt.text === expectedMinimal)
  check('minimal tools unchanged', minimalAfter.tools === baseline.minimal.tools)

  if (hasChatPreset) {
    const expectedChat = rules.fusedChatPrompt()
    const chatAfter = await until('chat shadow', async () => {
      const prompt = await assemblePrompt(await presetAgent('chat'))
      return prompt.text === expectedChat ? prompt : false
    })
    check('chat session created after toggle is fused', chatAfter.text === expectedChat)
    const chatEarlyPrompt = await until('chat sweep', async () => {
      const prompt = await assemblePrompt(chatEarly)
      return prompt.text === expectedChat ? prompt : false
    })
    check('chat session created before toggle is fused (sweep)', chatEarlyPrompt.text === expectedChat)
    check('chat tools unchanged', chatAfter.tools === baseline.chat.tools)
    check('chat contexts unchanged', chatAfter.contexts === baseline.chat.contexts)
  }

  // 既有子代理由开启时的 sweep 处理；新子代理由 created 事件处理。
  const customAfterEnable = await minimalChild('custom-after-toggle', customPersona)
  for (const [label, agent] of [['existing', customMinimal], ['new', customAfterEnable]]) {
    const prompt = await assemblePrompt(agent)
    check(`minimal ${label} custom child keeps its persona and system rule`,
      prompt.text.includes(customPersona) && prompt.text.includes('Preserve the supplied review criteria.'))
    check(`minimal ${label} custom child fuses once and keeps the report protocol`,
      prompt.text.split(rules.EXECUTION_MODE_BLOCK).length === 2
      && prompt.text.includes(rules.ANCHORS.structuredOutputFull))
    check(`minimal ${label} custom child keeps tools and contexts`,
      prompt.tools === customBaseline.tools && prompt.contexts === customBaseline.contexts)
  }
  const structuredPrompt = await assemblePrompt(structuredMinimal)
  check('minimal scoped structured tool keeps its native system instruction',
    JSON.parse(structuredPrompt.tools).some(tool => tool.name === 'structured_output')
    && structuredPrompt.text.includes(rules.ANCHORS.structuredOutputFull))
  check('minimal structured child keeps its original tools and contexts',
    structuredPrompt.tools === structuredBaseline.tools && structuredPrompt.contexts === structuredBaseline.contexts)

  // Blank-session preset switching (`agentPresets.select`):
  // 1) minimal -> standard must drop the complete persona shadow so the full
  //    standard prompt and tools are assembled.
  // 2) standard -> minimal must install the complete persona shadow immediately
  //    so the first assembly after selection is already fused.
  const switchedAgent = await presetAgent('minimal', '-switch')
  await until('minimal initial shadow', async () =>
    (await assemblePrompt(switchedAgent)).text === expectedMinimal)
  await ctx.agentPresets.select(switchedAgent, 'standard')
  const switchedToStandard = await assemblePrompt(switchedAgent)
  check('minimal -> standard switch drops complete shadow and fuses standard',
    switchedToStandard.text.includes(rules.EXECUTION_MODE_BLOCK)
    && switchedToStandard.text.includes('You are a coding agent powered by the')
    && switchedToStandard.text.length > expectedMinimal.length)
  await ctx.agentPresets.select(switchedAgent, 'minimal')
  const switchedToMinimal = await until('standard -> minimal switch shadow', async () => {
    const prompt = await assemblePrompt(switchedAgent)
    return prompt.text === expectedMinimal ? prompt : false
  })
  check('standard -> minimal switch installs complete shadow on first assembly',
    switchedToMinimal.text === expectedMinimal)
  if (hasChatPreset) {
    const expectedChat = rules.fusedChatPrompt()
    await ctx.agentPresets.select(switchedAgent, 'chat')
    const switchedToChat = await until('minimal -> chat switch shadow', async () => {
      const prompt = await assemblePrompt(switchedAgent)
      return prompt.text === expectedChat ? prompt : false
    })
    check('minimal -> chat switch swaps complete shadow to chat persona',
      switchedToChat.text === expectedChat)
    await ctx.agentPresets.select(switchedAgent, 'standard')
    const switchedChatToStandard = await assemblePrompt(switchedAgent)
    check('chat -> standard switch drops complete shadow and fuses standard',
      switchedChatToStandard.text.includes(rules.EXECUTION_MODE_BLOCK)
      && switchedChatToStandard.text.includes('You are a coding agent powered by the'))
    await ctx.agentPresets.select(switchedAgent, 'minimal')
  }

  // Deploy preview: the card reads the contract from the same standing scope
  // the probes use. A standing scope has no agent, so it binds no {{model}}
  // and carries none of the agent-only sections (context:file-reference,
  // tool:subagent) — the preview is the contract's placement, not a byte copy of
  // a live request. Both facts are pinned here.
  console.log('deploy preview')
  const liveStandard = (await assemblePrompt(await presetAgent('standard'))).text
  const standardPreview = await preview('standard')
  check('preview carries the contract verbatim', standardPreview.includes(rules.EXECUTION_MODE_BLOCK))
  check('preview keeps the original identity opening', standardPreview.startsWith(rules.ANCHORS.identity))
  const previewPersona = standardPreview.indexOf('You are a coding agent powered by the')
  const previewBlock = standardPreview.indexOf(rules.EXECUTION_MODE_BLOCK)
  check('preview places the contract behind the persona', previewPersona >= 0 && previewBlock > previewPersona)
  check('preview leaves the unbound model slot literal', standardPreview.includes('{{model}}'))
  check('the live prompt itself has no literal slots left', !/\{\{\w+\}\}/.test(liveStandard))
  // Filling the slots must land on the live prefix: identity, persona, contract.
  const filledPreview = standardPreview.replaceAll('{{model}}', 'deepseek-chat').replaceAll('{{cwd}}', AGENT_META.cwd)
  check('filled preview matches the live prompt up to the contract', filledPreview.startsWith(liveStandard.slice(0, liveStandard.indexOf('Tokens prefixed with @'))))
  check('preview is larger than the contract alone', standardPreview.length > rules.EXECUTION_MODE_BLOCK.length)
  for (const id of livePresets.filter(preset => preset !== 'standard')) {
    const text = await preview(id)
    check(`${id} preview carries the contract`, text.includes(rules.EXECUTION_MODE_BLOCK))
  }
  if (hasChatPreset) {
    const rpcChatPreview = await callSharedRpc('preview', { presetId: 'chat' })
    check('shared /api chat preview RPC returns 200 ok with fused prompt',
      rpcChatPreview.status === 200
      && rpcChatPreview.body?.result?.ok === true
      && rpcChatPreview.body.result.value?.available === true
      && rpcChatPreview.body.result.value?.text?.includes(rules.ANCHORS.personaChat)
      && rpcChatPreview.body.result.value?.text?.includes(rules.EXECUTION_MODE_BLOCK))
  }

  console.log('strip host identity')
  for (const combo of [
    { enabled: true, stripHostIdentity: true },
    { enabled: false, stripHostIdentity: true },
  ]) {
    await updateSettings(combo)
    for (const id of livePresets) {
      const agent = await presetAgent(id)
      const prompt = await until(`stripHostIdentity ${id} (enabled=${combo.enabled})`, async () => {
        const assembled = await ctx.systemPrompt.assemble({ agent, scope: agent })
        const refreshed = ctx.systemPrompt.refreshContext(assembled, { agent, scope: agent })
        const text = renderPrompt(refreshed)
        if (/DeepSeek Harness/i.test(text) || /\bDSH\b/.test(text)) return false
        if (id === 'chat' && (/DeepSeek/i.test(text) || text.includes('深度求索'))) return false
        return { text, contexts: JSON.stringify(refreshed.contexts) }
      }, 3_000)
      check(`stripHostIdentity (enabled=${combo.enabled}) removes DeepSeek Harness from ${id} text`,
        !/DeepSeek Harness/i.test(prompt.text) && !/\bDSH\b/.test(prompt.text))
      if (id === 'chat') {
        check(`stripHostIdentity (enabled=${combo.enabled}) scrubs Chinese DeepSeek brand in chat text`,
          !/DeepSeek/i.test(prompt.text)
          && !prompt.text.includes('深度求索')
          && prompt.text.startsWith(rules.ANCHORS.neutralChatPersona)
          && (combo.enabled
            ? prompt.text.includes(rules.EXECUTION_MODE_BLOCK)
            : prompt.text === rules.ANCHORS.neutralChatPersona))
      }
      check(`stripHostIdentity (enabled=${combo.enabled}) removes dev & DSH brand contexts from ${id} even after refreshContext`,
        !prompt.contexts.includes('harness:source')
        && !prompt.contexts.includes('app:web-surface')
        && !/DeepSeek Harness/i.test(prompt.contexts)
        && !/Current DSH file policy/.test(prompt.contexts))
    }
    const stripPreviewPresets = ['ptc', 'standard', 'cordis', 'chat'].filter(id => registeredPresetIds.has(id))
    for (const id of stripPreviewPresets) {
      const rpcStrippedPreview = await callSharedRpc('preview', { presetId: id })
      check(`stripHostIdentity (enabled=${combo.enabled}) strips host branding from ${id} preview RPC`,
        rpcStrippedPreview.status === 200
        && rpcStrippedPreview.body?.result?.ok === true
        && rpcStrippedPreview.body.result.value?.available === true
        && !/DeepSeek Harness/i.test(rpcStrippedPreview.body.result.value.text)
        && (id !== 'chat' || (!/DeepSeek/i.test(rpcStrippedPreview.body.result.value.text)
          && !rpcStrippedPreview.body.result.value.text.includes('深度求索'))))
    }
  }

  console.log('custom prompt editing')
  const customBlock = '## Custom local execution mode\n\nPreserve literal {{char}} and {{user}} tokens without interpolation errors.'
  await updateSettings({ enabled: true, stripHostIdentity: false, customPrompt: customBlock })
  await until('custom prompt propagation', async () =>
    (await assemblePrompt(await presetAgent('standard'))).text.includes(customBlock))

  for (const id of livePresets) {
    const customAssembled = await until(`custom prompt on ${id}`, async () => {
      const result = await assemblePrompt(await presetAgent(id))
      return result.text.includes(customBlock) ? result : false
    }, 3_000)
    check(`customPrompt applies to ${id} live assembly with literal {{...}} intact`,
      customAssembled.text.includes(customBlock) && !customAssembled.text.includes(rules.EXECUTION_MODE_BLOCK))
  }
  const customMinimalChildPrompt = await assemblePrompt(customMinimal)
  check('customPrompt applies to minimal custom subagent',
    customMinimalChildPrompt.text.includes(customBlock) && !customMinimalChildPrompt.text.includes(rules.EXECUTION_MODE_BLOCK))

  const customStatusRpc = await callSharedRpc('status')
  check('status RPC reports customPrompt, defaultPrompt, and isCustomPrompt=true',
    customStatusRpc.status === 200
    && customStatusRpc.body?.result?.ok === true
    && customStatusRpc.body.result.value?.customPrompt === customBlock
    && customStatusRpc.body.result.value?.defaultPrompt === rules.EXECUTION_MODE_BLOCK
    && customStatusRpc.body.result.value?.isCustomPrompt === true)
  for (const id of hasChatPreset ? ['standard', 'chat', 'minimal'] : ['standard', 'minimal']) {
    const customPreviewRpc = await callSharedRpc('preview', { presetId: id })
    check(`preview RPC for ${id} renders customPrompt`,
      customPreviewRpc.status === 200
      && customPreviewRpc.body?.result?.ok === true
      && customPreviewRpc.body.result.value?.available === true
      && customPreviewRpc.body.result.value.text.includes(customBlock))
  }

  await updateSettings({ customPrompt: '' })
  await until('custom prompt reset to default', async () =>
    (await assemblePrompt(await presetAgent('standard'))).text.includes(rules.EXECUTION_MODE_BLOCK))
  const minimalReset = await assemblePrompt(await presetAgent('minimal'))
  check('clearing customPrompt restores default block on minimal too',
    minimalReset.text === expectedMinimal)
  if (hasChatPreset) {
    const chatReset = await assemblePrompt(await presetAgent('chat'))
    check('clearing customPrompt restores default block on chat too',
      chatReset.text === rules.fusedChatPrompt())
  }
  const resetStatusRpc = await callSharedRpc('status')
  check('status RPC reports isCustomPrompt=false after reset',
    resetStatusRpc.status === 200
    && resetStatusRpc.body?.result?.ok === true
    && resetStatusRpc.body.result.value?.isCustomPrompt === false)

  console.log('toggle off')
  await updateSettings({ enabled: false, stripHostIdentity: false, customPrompt: '' })
  for (const id of livePresets) {
    const off = await until(`${id} restore`, async () => {
      const prompt = await assemblePrompt(await presetAgent(id))
      return prompt.text === baseline[id].text ? prompt : false
    })
    check(`${id} restored to original`, off.text === baseline[id].text)
    check(`${id} tools still unchanged`, off.tools === baseline[id].tools)
  }
  for (const [label, agent, expected] of [
    ['existing custom', customMinimal, customBaseline],
    ['new custom', customAfterEnable, customBaseline],
    ['structured', structuredMinimal, structuredBaseline],
  ]) {
    const off = await assemblePrompt(agent)
    check(`minimal ${label} child restores native bytes after disabling`,
      off.text === expected.text && off.tools === expected.tools && off.contexts === expected.contexts)
  }
} finally {
  for (const handle of agents.values()) await handle.dispose()
  await ctx.fiber.dispose()
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`)
  process.exit(1)
}
console.log('all live checks passed')
