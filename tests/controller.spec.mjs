import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_MODE_ROWS,
  MODE_ROWS,
  createUnrestrictedController,
  resolveVisibleModeRows,
} from '../src/client/controller.ts'
import { en, ja, zh } from '../src/client/locales.ts'

const settle = () => new Promise(setImmediate)
const DEFAULT_PROMPT = '## Default execution contract'
const status = (version, enabled = true, extra = {}) => ({
  enabled,
  defaultPrompt: DEFAULT_PROMPT,
  version,
  modes: {},
  ...extra,
})

/** 保留真实控制器，仅控制设置提交、配置事件和 RPC 的完成时序。 */
async function fixture({ supportsUnset = true } = {}) {
  let value = { enabled: true }
  const subscribers = new Set()
  const events = new Map()
  const pending = {
    status: [],
    recheck: [],
    preview: [],
    write: [],
    unset: [],
  }
  function defer(endpoint, payload) {
    return new Promise((resolve, reject) => pending[endpoint].push({ payload, resolve, reject }))
  }
  const settings = {
    getSnapshot: () => ({ status: 'ready', writable: true, value }),
    subscribe(listener) {
      subscribers.add(listener)
      return () => subscribers.delete(listener)
    },
    set: (field, next) => defer('write', { field, next }),
    ...(supportsUnset ? { unset: field => defer('unset', { field }) } : {}),
  }
  const ctx = {
    get: () => ({
      rpc: {
        call: (channel, method, payload) => {
          assert.equal(channel, '/api')
          assert.match(method, /^dsh-unrestricted\//)
          return defer(method.slice('dsh-unrestricted/'.length), payload)
        },
      },
    }),
    configForms: { get: () => settings },
    remote: { $on(event, listener) { events.set(event, listener); return () => events.delete(event) } },
    effect: effect => effect(),
  }
  const face = createUnrestrictedController(ctx).face()
  const take = endpoint => {
    const request = pending[endpoint].shift()
    assert.ok(request, `missing ${endpoint} request`)
    return request
  }
  const answer = (request, value) => request.resolve({ ok: true, value })
  answer(take('status'), status('0.2.6'))
  await settle()
  return {
    face, take, answer,
    view: () => face.hooks.view.getSnapshot(),
    documentUpdated: () => events.get('settings/document-updated')('unrestricted'),
    commitEnabled(enabled) {
      value = { ...value, enabled }
      for (const listener of subscribers) listener()
      events.get('settings/document-updated')('unrestricted')
    },
    commitSettings(patch) {
      value = { ...value, ...patch }
      for (const listener of subscribers) listener()
      events.get('settings/document-updated')('unrestricted')
    },
  }
}

test('刷新或重检后，迟到的旧预览不能覆盖已显示的新正文', async () => {
  for (const action of ['refresh', 'recheck']) {
    const f = await fixture()
    const previous = f.face.loadPreview('standard')
    const previousRequest = f.take('preview')
    assert.equal(f.view().busy, false, '加载预览时界面允许刷新和重检')
    const updating = f.face[action]()
    f.answer(f.take(action === 'refresh' ? 'status' : 'recheck'), status('0.2.6'))
    await updating
    assert.equal(f.view().previews.standard, undefined)

    // 卡片在打开的预览失效后通过 effect 自动发起这一请求。
    const current = f.face.loadPreview('standard')
    f.answer(f.take('preview'), { available: true, text: 'current prompt' })
    await current
    f.answer(previousRequest, { available: true, text: 'obsolete prompt' })
    await previous
    assert.equal(f.view().previews.standard.preview.text, 'current prompt', action)
  }
})

test('失效预览的迟到错误不影响新请求，不同预设分别接收自己的结果', async () => {
  const f = await fixture()
  const previous = f.face.loadPreview('standard')
  const previousRequest = f.take('preview')
  const updating = f.face.refresh()
  f.answer(f.take('status'), status('0.2.6'))
  await updating
  const current = f.face.loadPreview('standard')
  const currentRequest = f.take('preview')
  const otherPreset = f.face.loadPreview('ptc')
  f.answer(f.take('preview'), { available: true, text: 'ptc prompt' })
  await otherPreset
  previousRequest.reject(new Error('obsolete preview failure'))
  await previous
  assert.equal(f.view().previews.standard.status, 'loading')
  assert.equal(f.view().previews.ptc.preview.text, 'ptc prompt')
  f.answer(currentRequest, { available: true, text: 'standard prompt' })
  await current
  assert.equal(f.view().previews.standard.preview.text, 'standard prompt')
})

test('配置事件与手动刷新重叠时保留新状态，所有请求结束后才解除忙碌', async () => {
  for (const outcome of ['success', 'failure']) {
    const f = await fixture()
    const older = f.face.refresh()
    const olderRequest = f.take('status')
    f.documentUpdated()
    f.answer(f.take('status'), status('0.2.6'))
    await settle()
    assert.equal(f.view().busy, true)
    if (outcome === 'success') f.answer(olderRequest, status('0.2.5'))
    else olderRequest.reject(new Error('obsolete status failure'))
    await older
    assert.equal(f.view().status.version, '0.2.6')
    assert.equal(f.view().message, undefined)
    assert.equal(f.view().busy, false)
  }
})

test('开关提交立即使旧预览失效，配置事件刷新不能提前结束尚未完成的写入', async () => {
  const f = await fixture()
  const preview = f.face.loadPreview('standard')
  const previewRequest = f.take('preview')
  const writing = f.face.setEnabled(false)
  const writeRequest = f.take('write')
  f.commitEnabled(false)
  assert.equal(f.view().enabled, false)
  assert.equal(f.view().previews.standard, undefined)
  f.answer(previewRequest, { available: true, text: 'before toggle' })
  await preview
  assert.equal(f.view().previews.standard, undefined)
  f.answer(f.take('status'), status('0.2.6', false))
  await settle()
  assert.equal(f.view().busy, true, '配置事件的读取结束后，写入仍在等待应答')
  writeRequest.resolve(true)
  await settle()
  assert.equal(f.view().busy, true)
  f.answer(f.take('status'), status('0.2.6', false))
  await writing
  assert.equal(f.view().busy, false)
  assert.equal(f.view().status.enabled, false)
})

test('切换隐藏宿主品牌标识立即使旧预览失效并在提交后同步状态', async () => {
  const f = await fixture()
  const preview = f.face.loadPreview('standard')
  f.answer(f.take('preview'), { available: true, text: 'with brand' })
  await preview
  assert.equal(f.view().previews.standard.preview.text, 'with brand')
  assert.equal(f.view().stripHostIdentity, false)

  const writing = f.face.setStripHostIdentity(true)
  const writeRequest = f.take('write')
  assert.deepEqual(writeRequest.payload, { field: 'stripHostIdentity', next: true })
  f.commitSettings({ stripHostIdentity: true })
  assert.equal(f.view().stripHostIdentity, true)
  assert.equal(f.view().previews.standard, undefined)

  f.answer(f.take('status'), { ...status('0.2.12', true), stripHostIdentity: true })
  writeRequest.resolve(true)
  await settle()
  f.answer(f.take('status'), { ...status('0.2.12', true), stripHostIdentity: true })
  await writing
  assert.equal(f.view().busy, false)
  assert.equal(f.view().status.stripHostIdentity, true)
})

test('保存与重置自定义提示词：规范换行、清理预览并在恢复默认时卸载字段', async () => {
  const f = await fixture()
  assert.equal(f.view().defaultPrompt, DEFAULT_PROMPT)
  assert.equal(f.view().customPrompt, '')
  assert.equal(f.view().isCustomPrompt, false)

  const preview = f.face.loadPreview('standard')
  f.answer(f.take('preview'), { available: true, text: 'default preview' })
  await preview
  assert.equal(f.view().previews.standard.preview.text, 'default preview')

  const saving = f.face.setCustomPrompt('## Custom\r\nLine 2')
  const writeRequest = f.take('write')
  assert.deepEqual(writeRequest.payload, { field: 'customPrompt', next: '## Custom\nLine 2' })
  f.commitSettings({ customPrompt: '## Custom\nLine 2' })
  assert.equal(f.view().customPrompt, '## Custom\nLine 2')
  assert.equal(f.view().isCustomPrompt, true)
  assert.equal(f.view().previews.standard, undefined)

  f.answer(f.take('status'), status('0.2.17', true, { customPrompt: '## Custom\nLine 2', isCustomPrompt: true }))
  writeRequest.resolve(true)
  await settle()
  f.answer(f.take('status'), status('0.2.17', true, { customPrompt: '## Custom\nLine 2', isCustomPrompt: true }))
  assert.equal(await saving, true)
  assert.equal(f.view().busy, false)

  // 保存与内置默认一致的内容时直接 unset，恢复默认状态。
  const matchingDefault = f.face.setCustomPrompt(`${DEFAULT_PROMPT}\r`.replace('\r', ''))
  const unsetRequest = f.take('unset')
  assert.deepEqual(unsetRequest.payload, { field: 'customPrompt' })
  f.commitSettings({ customPrompt: '' })
  assert.equal(f.view().isCustomPrompt, false)
  f.answer(f.take('status'), status('0.2.17', true, { customPrompt: '', isCustomPrompt: false }))
  unsetRequest.resolve(true)
  await settle()
  f.answer(f.take('status'), status('0.2.17', true, { customPrompt: '', isCustomPrompt: false }))
  assert.equal(await matchingDefault, true)
})

test('缺少 settings.unset 时重置自定义提示词回退为空串，写入拒绝或异常返回 false', async () => {
  const f = await fixture({ supportsUnset: false })
  const resetting = f.face.resetCustomPrompt()
  const writeRequest = f.take('write')
  assert.deepEqual(writeRequest.payload, { field: 'customPrompt', next: '' })
  writeRequest.resolve(false)
  await settle()
  f.answer(f.take('status'), status('0.2.17', true))
  assert.equal(await resetting, false)

  const failing = f.face.setCustomPrompt('## Fail case')
  f.take('write').reject(new Error('disk full'))
  assert.equal(await failing, false)
  assert.equal(f.view().message, 'disk full')
})

test('支持 5 预设（含 chat）状态同步与预览加载，并兼容旧宿主 4 预设模式映射', async () => {
  const f = await fixture()
  const updating = f.face.refresh()
  f.answer(f.take('status'), status('0.2.22', true, {
    modes: {
      ptc: { state: 'active', issues: [] },
      chat: { state: 'active', issues: [] },
      standard: { state: 'active', issues: [] },
      minimal: { state: 'active', issues: [] },
      cordis: { state: 'active', issues: [] },
    },
  }))
  await updating
  assert.deepEqual(Object.keys(f.view().status.modes), ['ptc', 'chat', 'standard', 'minimal', 'cordis'])

  const chatPreview = f.face.loadPreview('chat')
  const request = f.take('preview')
  assert.deepEqual(request.payload, { presetId: 'chat' })
  f.answer(request, { presetId: 'chat', available: true, source: 'standing', text: 'chat fused prompt', bytes: 17, lines: 1 })
  await chatPreview
  assert.equal(f.view().previews.chat.status, 'ready')
  assert.equal(f.view().previews.chat.preview.text, 'chat fused prompt')
})

test('前端模式列表顺序、默认隐藏 cordis 与双端动态渲染及中英日三语词典完整一致', () => {
  // 默认列表对齐 0.4.1+ 顺序，不硬放已移除的 cordis
  assert.deepEqual(DEFAULT_MODE_ROWS.map(row => row.id), ['ptc', 'chat', 'standard', 'minimal'])
  assert.deepEqual(MODE_ROWS.map(row => row.id), ['ptc', 'chat', 'standard', 'minimal', 'cordis'])
  assert.deepEqual(resolveVisibleModeRows(null).map(row => row.id), ['ptc', 'chat', 'standard', 'minimal'])

  // DSH 0.4.1+ Web：仅返回 ptc / chat / standard / minimal
  assert.deepEqual(
    resolveVisibleModeRows(status('0.2.22', true, {
      modes: {
        ptc: { state: 'active', issues: [] },
        chat: { state: 'active', issues: [] },
        standard: { state: 'active', issues: [] },
        minimal: { state: 'active', issues: [] },
      },
    })).map(row => row.id),
    ['ptc', 'chat', 'standard', 'minimal'],
  )

  // 旧版 Desktop 0.2.2-rc.5：无 chat，含 cordis，动态保留 cordis 文案并隐藏 chat
  assert.deepEqual(
    resolveVisibleModeRows(status('0.2.22', true, {
      modes: {
        standard: { state: 'active', issues: [] },
        ptc: { state: 'active', issues: [] },
        cordis: { state: 'active', issues: [] },
        minimal: { state: 'active', issues: [] },
      },
    })).map(row => row.id),
    ['ptc', 'standard', 'minimal', 'cordis'],
  )

  // 中英日三语字典键集完全一致且对齐上游 ui-agent-preset 术语
  const zhKeys = Object.keys(zh).sort()
  assert.deepEqual(Object.keys(en).sort(), zhKeys)
  assert.deepEqual(Object.keys(ja).sort(), zhKeys)
  assert.equal(zh.modePtc, '智能体模式')
  assert.equal(zh.modeChat, '聊天模式')
  assert.equal(zh.modeStandard, '传统模式')
  assert.equal(zh.modeMinimal, '极简模式')
  assert.equal(en.modePtc, 'Agent Mode')
  assert.equal(en.modeStandard, 'Legacy Mode')
  assert.equal(ja.modePtc, 'エージェントモード')
  assert.equal(ja.modeStandard, 'レガシーモード')
})
