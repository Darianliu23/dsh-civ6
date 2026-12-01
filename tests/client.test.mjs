import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Config, currentConfig } from '../lib/index.js'
import { buildClient, buildFields, savedMessage } from '../tools/build-client.mjs'

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('生成的配置卡片和 lib/client.js 一致', () => {
  const normalize = (text) => text.replaceAll('\r\n', '\n')
  assert.equal(normalize(client), normalize(buildClient()))
})

test('每个设置项都有明确的生效时间', () => {
  for (const field of buildFields()) {
    assert.ok(['live', 'restart', 'preset'].includes(field.applies), `${field.key} 的生效时间无效`)
  }
})

test('玩法下拉和设置卡片隐藏热座对战，保留单机对战', () => {
  const fields = Object.fromEntries(buildFields().map((field) => [field.key, field]))
  assert.ok(!fields.gatewayMode.options.some(({ value }) => value === 'versus'))
  assert.ok(fields.gatewayMode.options.some(({ value, label }) => value === 'spversus' && label === '和 AI 对战（单机）'))
  assert.doesNotMatch(fields.gatewayMode.description, /热座/)
  assert.equal(fields.hotseatName, undefined)

  assert.equal(fields.spVersusPlayerId.label, '单机对战里 AI 的文明编号')
  assert.equal(fields.spVersusPlayerId.kind, 'number')
  assert.equal(fields.spVersusPlayerId.min, 1)
  assert.equal(fields.spVersusPlayerId.max, 62)
  assert.equal(fields.spVersusPlayerId.applies, 'live')
  assert.match(fields.spVersusPlayerId.description, /1 是开局列表第二个文明/)
})

test('Config 仍兼容老配置里的热座设置', () => {
  const parsed = Config({ gatewayMode: 'versus', hotseatName: 'xx' })
  const resolved = currentConfig(parsed)
  assert.equal(resolved.gatewayMode, 'versus')
  assert.equal(resolved.hotseatName, 'xx')
})

test('保存提示按改动的设置项和生效时间分组', () => {
  const fields = Object.fromEntries(buildFields().map((field) => [field.key, field]))
  const message = (...keys) => savedMessage(keys.map((key) => fields[key]))

  assert.equal(message('gatewayMode', 'extraInstructions'), '已保存，马上生效，不用重启。')
  assert.equal(message('gatewayEnabled', 'coopEnabled'),
    '已保存。重启 DSH 后生效：在所有会话里提供 civ6 工具、创建“一起玩”预设。')
  assert.equal(message('coopName'), '已保存。重启 DSH 并新建会话后生效：“一起玩”预设的名字。')
  assert.equal(message('gatewayMode', 'gatewayEnabled'),
    '已保存。重启 DSH 后生效：在所有会话里提供 civ6 工具；其余的已经生效。')
  assert.equal(message('coopEnabled', 'coopName'),
    '已保存。重启 DSH 后生效：创建“一起玩”预设；重启 DSH 并新建会话后生效：“一起玩”预设的名字。')
  assert.equal(message('coopName', 'gatewayMode', 'coopEnabled'),
    '已保存。重启 DSH 后生效：创建“一起玩”预设；重启 DSH 并新建会话后生效：“一起玩”预设的名字；其余的已经生效。')
})

test('下拉选项有显式的文字颜色和背景颜色', () => {
  assert.match(client, /h\("option", \{[^\n]*style: \{ color: "#1f2328", background: "#ffffff" \}/)
})
