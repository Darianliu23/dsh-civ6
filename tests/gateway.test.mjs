// 入口工具的测试：用模拟 MCP 复现并发和异常，另保留真实后端的实测。
// 运行：node --test tests/gateway.test.mjs
// 需要本机有 civ6-mcp（默认 E:\Projects\civ6-mcp）和 uv；不需要游戏开着。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createGateway, describeTool, helpText, MODES, resolveCivMcpDir } from '../lib/index.js'

const civMcpDir = resolveCivMcpDir('')
const haveCivMcp = Boolean(civMcpDir) && existsSync(join(civMcpDir, 'pyproject.toml'))
const fakeMcp = fileURLToPath(new URL('./fake-mcp.mjs', import.meta.url))
const session = (id) => ({ agent: { session: { id } } })

function fakeGateway(t, config = {}, { stalledHandshake = '', stalledMode = '', stalledTool = '', handshakeTimeoutMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-civ6-test-'))
  const trace = join(dir, 'rpc.jsonl')
  const gateway = createGateway(config, undefined, {
    commandFor: () => ({ command: process.execPath, args: [fakeMcp, trace, stalledHandshake, stalledMode, stalledTool] }),
    handshakeTimeoutMs,
  })
  t.after(() => {
    gateway.dispose()
    rmSync(trace, { force: true })
    rmdirSync(dir)
  })
  const events = () => existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : []
  const waitFor = async (match) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (events().some(match)) return
      await delay(10)
    }
    assert.fail('模拟 MCP 没有收到预期的消息')
  }
  return { gateway, events, waitFor, run: (action, exec, args) => gateway.tool.execute(args === undefined ? { action } : { action, args }, exec) }
}

test('没找到 civ6-mcp 时入口工具直接说明，不去拉进程', async () => {
  const { tool, client } = createGateway({ civMcpDir: 'Z:\\definitely\\not\\here' })
  const out = await tool.execute({ action: 'help' }, {})
  assert.match(out, /失败/)
  assert.equal(client.running, false)
})

test('helpText / describeTool 不依赖进程', () => {
  const tools = [
    { name: 'get_units', description: 'List all your units.\nMore text', inputSchema: { properties: {} } },
    { name: 'set_research', description: 'Choose a tech. Details', inputSchema: { properties: { tech_or_civic: {}, category: {} }, required: ['tech_or_civic'] } },
  ]
  const help = helpText('# 模式说明', tools, 'coop')
  assert.match(help, /一起玩/)
  assert.match(help, /set_research\(tech_or_civic, category\?\)/)
  assert.match(help, /# 模式说明/)
  assert.match(describeTool(tools, 'set_research'), /tech_or_civic/)
  assert.match(describeTool(tools, 'nope'), /没有叫/)
})

test('单机对战和热座的 help 都提醒 run_code 的 timeoutMs', () => {
  for (const mode of ['spversus', 'versus']) {
    const help = helpText('# 模式说明', [], mode)
    assert.match(help, /如果在 run_code 里调用 wait_for_my_turn，把 run_code 的 timeoutMs 设成 600000（10 分钟）左右，否则默认 2 分钟就会被打断。/)
  }
})

test('热座玩法走入口工具，切换座位会换后端并要求重读规则', async (t) => {
  const config = { gatewayMode: 'coop', toolTimeoutMinutes: 1 }
  const { run, events } = fakeGateway(t, config)
  const who = session('热座')
  assert.deepEqual(MODES.map(({ mode }) => mode), ['auto', 'advisor', 'coop'])
  await run('help', who)
  config.gatewayMode = 'versus'
  assert.match(await run('end_turn', who), /改成了“和 AI 对战（热座）”.*先调.*help/)
  const help = await run('help', who)
  assert.match(help, /模式：和 AI 对战（热座）/)
  assert.match(help, /wait_for_my_turn/)
  assert.doesNotMatch(help, /set_control/)
  assert.match(await run('wait_for_my_turn', who), /已执行 wait_for_my_turn/)
  assert.equal(events().find((event) => event.name === 'wait_for_my_turn').args.timeout_seconds, 55)

  config.hotseatName = { get: () => '  文明对手  ' }
  assert.match(await run('get_game_overview', who), /改了热座里 AI 的名字.*先调.*help/)
  await run('help', who)
  config.toolTimeoutMinutes = 40
  await run('wait_for_my_turn', who, { timeout_seconds: 2000 })
  assert.deepEqual(
    events().filter(({ method, mode }) => method === 'spawn' && mode === 'versus').map(({ hotseatName }) => hotseatName),
    ['AI', '文明对手'],
  )
  assert.equal(events().findLast((event) => event.name === 'wait_for_my_turn').args.timeout_seconds, 1800)
})

test('单机对战玩法走入口工具，修改 AI 文明编号会换后端并要求重读规则', async (t) => {
  const config = { gatewayMode: 'coop', toolTimeoutMinutes: 1 }
  const { run, events } = fakeGateway(t, config)
  const who = session('单机对战')
  await run('help', who)
  config.gatewayMode = 'spversus'
  assert.match(await run('end_turn', who), /改成了“和 AI 对战（单机）”.*先调.*help/)
  const help = await run('help', who)
  assert.match(help, /模式：和 AI 对战（单机）/)
  assert.match(help, /wait_for_my_turn/)
  assert.match(help, /左上角和顶栏会显示 AI 的数据/)
  assert.match(help, /自动存档/)
  assert.match(help, /第一次开局时，先让 AI 调用 wait_for_my_turn/)
  assert.match(help, /会由游戏自己的 AI 答复，不经过你/)
  assert.doesNotMatch(help, /set_control/)
  assert.match(await run('wait_for_my_turn', who), /已执行 wait_for_my_turn/)
  assert.equal(events().find((event) => event.name === 'wait_for_my_turn').args.timeout_seconds, 55)

  config.spVersusPlayerId = { get: () => 3 }
  assert.match(await run('get_game_overview', who), /改了单机对战里 AI 的文明编号.*先调.*help/)
  await run('help', who)
  assert.deepEqual(
    events().filter(({ method, mode }) => method === 'spawn' && mode === 'spversus').map(({ aiPlayerId }) => aiPlayerId),
    ['1', '3'],
  )
})

test('有会话 ID 且没读过 help 时，只在首次动作结果后提醒当前玩法', async (t) => {
  const { run } = fakeGateway(t, { gatewayMode: 'advisor' })
  const who = session('新会话')
  const first = await run('get_game_overview', who)
  assert.match(first, /^已执行 get_game_overview/)
  assert.match(first, /\n\n（提醒：现在的玩法是“AI 当助理”。.*先调 \{"action":"help"\} 读一遍再继续。\）$/)
  assert.doesNotMatch(await run('get_game_overview', who), /提醒：现在的玩法/)

  const alreadyRead = session('读过 help')
  const help = await run('help', alreadyRead)
  assert.match(help, /模式：AI 当助理/)
  assert.doesNotMatch(help, /提醒：现在的玩法/)
  assert.doesNotMatch(await run('get_game_overview', alreadyRead), /提醒：现在的玩法/)
  assert.doesNotMatch(await run('get_game_overview'), /提醒：现在的玩法/)
})

test('首次动作的报错、describe 和未知动作结果也附上玩法提醒', async (t) => {
  const { run } = fakeGateway(t, { gatewayMode: 'coop' })
  const reminder = /\n\n（提醒：现在的玩法是“一起玩”/
  const error = await run('set_control', session('报错'), { who: 'player', reply: 'error' })
  assert.match(error, /^失败：/)
  assert.match(error, reminder)
  const description = await run('describe', session('查看动作'), { name: 'end_turn' })
  assert.match(description, /^# end_turn/)
  assert.match(description, reminder)
  const unknown = await run('nope', session('未知动作'))
  assert.match(unknown, /^失败：没有叫“nope”的动作/)
  assert.match(unknown, reminder)
})

test('握手期间换后端，旧动作不发送，旧 help 不返回规则，旧进程不能再启动', async (t) => {
  const config = { gatewayMode: 'coop' }
  const { gateway, run, waitFor, events } = fakeGateway(t, config, { stalledHandshake: 'tools/list', stalledMode: 'coop' })
  const oldClient = gateway.client
  const oldHelp = run('help', session('甲'))
  const oldAction = run('end_turn', session('乙'))
  await waitFor((event) => event.mode === 'coop' && event.method === 'tools/list')

  config.gatewayMode = 'auto'
  assert.match(await run('help', session('甲')), /测试规则：auto/)
  const staleAction = await oldAction
  assert.match(staleAction, /这一步（end_turn）没有执行.*先调 \{"action":"help"\}/)
  assert.doesNotMatch(staleAction, /提醒：现在的玩法/)
  const staleHelp = await oldHelp
  assert.match(staleHelp, /先调 \{"action":"help"\}/)
  assert.doesNotMatch(staleHelp, /测试规则：coop/)
  await assert.rejects(oldClient.ensure(), { code: 'STALE' })
  await assert.rejects(oldClient.request('tools/list'), { code: 'STALE' })
  await assert.rejects(oldClient.callTool('end_turn'), { code: 'STALE' })
  assert.equal(oldClient.running, false)
  const oldEvents = events().filter((event) => event.mode === 'coop')
  assert.equal(oldEvents.filter((event) => event.method === 'spawn').length, 1)
  assert.doesNotMatch(JSON.stringify(oldEvents), /tools\/call/)

  const activeClient = gateway.client
  gateway.dispose()
  await assert.rejects(activeClient.ensure(), { code: 'STALE' })
  config.gatewayMode = 'advisor'
  assert.match(await run('help'), /入口工具已关闭/)
})

test('每次启动都恢复操作权，只记住成功切换的结果', async (t) => {
  const config = { gatewayMode: 'coop' }
  const { gateway, run, events } = fakeGateway(t, config)
  const who = session('同一个玩家')
  const initialClient = gateway.client
  assert.match(await run('end_turn', who), /已执行 end_turn/)
  assert.match(await run('set_control', who, { who: ' PLAYER ' }), /已切换：玩家接管/)
  assert.equal(gateway.client, initialClient)
  assert.match(await run('set_control', who, { who: 'ai', reply: 'error' }), /失败/)
  assert.match(await run('set_control', who, { who: 'ai', reply: 'rejected' }), /who 只能是/)
  assert.match(await run('set_control', who, { who: 'other' }), /who 只能是/)

  config.gatewayMode = 'auto'
  await run('help', who)
  const replacement = gateway.client
  assert.notEqual(replacement, initialClient)
  assert.match(await run('end_turn', who), /玩家已接管/)
  assert.match(await run('quit', who), /进程退出了/)
  assert.match(await run('end_turn', who), /玩家已接管/)
  assert.equal(gateway.client, replacement)

  assert.match(await run('set_control', who, { who: 'ai' }), /已切换：由你操作/)
  assert.match(await run('quit', who), /进程退出了/)
  assert.match(await run('end_turn', who), /已执行 end_turn/)
  assert.deepEqual(events().filter((event) => event.method === 'spawn').map(({ control }) => control), ['ai', 'player', 'player', 'ai'])
})

test('发动作前现读设置，关闭时已发送的请求以失败结束', async (t) => {
  let reads = 0
  const config = { gatewayMode: { get: () => ++reads === 1 ? 'coop' : 'auto' } }
  const { gateway, run, waitFor, events } = fakeGateway(t, config, { stalledTool: 'end_turn' })

  assert.match(await run('end_turn', session('甲')), /没有执行.*先调 \{"action":"help"\}/)
  assert.ok(events().every((event) => event.method !== 'tools/call'))
  await run('help', session('甲'))
  const pending = run('end_turn', session('甲'))
  await waitFor((event) => event.mode === 'auto' && event.name === 'end_turn')
  gateway.dispose()
  assert.match(await pending, /失败：civ6-mcp 进程已关闭/)
})

test('help 握手超时提示重调 help，规则拦截仍有效，握手可再次尝试', async (t) => {
  const config = { gatewayMode: 'auto' }
  const { run, events } = fakeGateway(t, config, { stalledHandshake: 'initialize', stalledMode: 'coop', handshakeTimeoutMs: 400 })
  const who = session('甲')
  assert.match(await run('help', who), /测试规则：auto/)
  config.gatewayMode = 'coop'
  for (let i = 0; i < 2; i++) {
    const failed = await run('help', who)
    assert.match(failed, /启动或握手超时.*还没执行任何游戏操作/)
    assert.match(failed, /检查后再调 \{"action":"help"\} 重试/)
    assert.match(failed, /civ6-mcp 文件夹.*uv 能不能用/)
    assert.doesNotMatch(failed, /操作可能还在进行|先用 get_game_overview/)
    assert.match(await run('get_game_overview', who), /从“AI 自己玩”改成了“一起玩”.*没有执行/)
  }
  const firstAction = await run('get_game_overview', session('新会话'))
  assert.match(firstAction, /启动或握手超时.*检查后再调 \{"action":"help"\} 重试/)
  assert.doesNotMatch(firstAction, /提醒：现在的玩法/)
  assert.equal(events().filter((event) => event.mode === 'coop' && event.method === 'spawn').length, 3)
  assert.ok(events().every((event) => event.method !== 'tools/call'))
})

test('已发送的动作超时，有新规则待确认时先读 help', async (t) => {
  const config = { gatewayMode: 'coop', toolTimeoutMinutes: 0.01 }
  const { run, waitFor, events } = fakeGateway(t, config, { stalledTool: 'end_turn' })
  const who = session('甲')
  await run('help', who)
  const unchanged = await run('end_turn', who)
  assert.match(unchanged, /游戏里的操作可能还在进行.*先用 get_game_overview/)

  const previousEvents = events().length
  const pending = run('end_turn', who)
  await waitFor((event, index) => index >= previousEvents && event.name === 'end_turn')
  config.gatewayMode = 'auto'
  const changed = await pending
  assert.match(changed, /游戏里的操作可能还在进行.*先调 \{"action":"help"\}/)
  assert.doesNotMatch(changed, /先用 get_game_overview/)
  assert.match(await run('get_game_overview', who), /没有执行/)
})

test('会话各自确认规则，新会话可以直接调用，额外要求按去除首尾空白后的文字比较', async (t) => {
  const config = { gatewayMode: 'coop', extraInstructions: '优先铺城' }
  const { run, gateway } = fakeGateway(t, config)
  const first = session('甲')
  const second = session('乙')
  await run('help', first)
  await run('help', second)
  const original = gateway.client
  config.extraInstructions = '  优先铺城\n'
  assert.match(await run('get_game_overview', first), /已执行/)
  assert.equal(gateway.client, original)

  config.gatewayMode = 'auto'
  config.extraInstructions = '优先科技'
  config.baseGame = false
  const blocked = await run('end_turn', first)
  assert.match(blocked, /从“一起玩”改成了“AI 自己玩”，还改了额外要求和原版规则设置/)
  assert.match(await run('get_game_overview', session('新会话')), /已执行/)
  assert.match(await run('help', first), /测试规则：auto \/ 优先科技/)
  assert.match(await run('end_turn', session('甲')), /已执行/)
  assert.match(await run('end_turn', second), /没有执行/)
  await run('help', second)
  assert.match(await run('end_turn', second), /已执行/)
})

test('会话记录超过 200 条时丢弃最旧的一条', async (t) => {
  const config = { gatewayMode: 'coop' }
  const { run } = fakeGateway(t, config)
  for (let i = 0; i <= 200; i++) await run('help', session(String(i)))
  config.gatewayMode = 'auto'
  assert.match(await run('end_turn', session('200')), /没有执行/)
  assert.match(await run('end_turn', session('0')), /已执行/)
})

test('没有会话 ID 时沿用共用规则拦截', async (t) => {
  const config = { gatewayMode: 'coop' }
  const { run } = fakeGateway(t, config)
  await run('help', {})
  await run('help', session('有会话 ID'))
  config.gatewayMode = 'auto'
  assert.match(await run('get_game_overview', { callId: '一次调用的 ID' }), /从“一起玩”改成了“AI 自己玩”.*没有执行/)
  await run('help', session('有会话 ID'))
  assert.match(await run('get_game_overview'), /没有执行/)
  await run('help', {})
  assert.match(await run('get_game_overview'), /已执行/)
})

test('batch 正常三步按顺序执行，参数用 key=value 展示，MOVING_TO 不算失败', async (t) => {
  const { gateway, run, events } = fakeGateway(t, { gatewayMode: 'coop' })
  const who = session('批量正常')
  await run('help', who)
  assert.match(gateway.tool.description, /"action":"batch"/)
  const help = await run('help', who)
  assert.match(help, /## 批量执行/)
  assert.match(help, /最多 20 步/)
  assert.match(help, /set_control/)

  const out = await run('batch', who, {
    steps: [
      { action: 'unit_action', args: { unit_id: 131073, action: 'move', target_x: 38, target_y: 20, replyText: 'MOVING_TO|38,20|partial' } },
      { action: 'unit_action', args: { unit_id: 131073, action: 'improve', improvement: 'IMPROVEMENT_FARM', replyText: 'IMPROVING|FARM' } },
      { action: 'set_city_production', args: { city_id: 65536, item_type: 'UNIT', item_name: 'UNIT_BUILDER', replyText: 'PRODUCING|BUILDER' } },
    ],
  })
  const lines = out.split('\n')
  assert.equal(lines[0], '批量执行：共 3 步，完成 3 步。')
  assert.match(lines[1], /^\[1\] unit_action unit_id=131073 action=move target_x=38 target_y=20/)
  assert.equal(lines[2], 'MOVING_TO|38,20|partial')
  assert.match(lines[3], /^\[2\] unit_action unit_id=131073 action=improve improvement=IMPROVEMENT_FARM/)
  assert.equal(lines[4], 'IMPROVING|FARM')
  assert.match(lines[5], /^\[3\] set_city_production city_id=65536 item_type=UNIT item_name=UNIT_BUILDER/)
  assert.equal(lines[6], 'PRODUCING|BUILDER')

  const calls = events().filter((e) => e.method === 'tools/call')
  assert.deepEqual(calls.map((c) => c.name), ['unit_action', 'unit_action', 'set_city_production'])
  assert.equal(calls[0].args.action, 'move')
  assert.equal(calls[1].args.action, 'improve')
  assert.equal(calls[2].args.item_name, 'UNIT_BUILDER')
})

test('batch 遇到 Error、isError 或拒绝提示即停，后续步骤不发给后端', async (t) => {
  const { run, events } = fakeGateway(t, { gatewayMode: 'coop' })
  const who = session('批量失败')
  await run('help', who)

  // 1) 第 2 步返回 Error: ...
  const errOut = await run('batch', who, {
    steps: [
      { action: 'get_game_overview', args: { replyText: 'OK|TURN1' } },
      { action: 'unit_action', args: { unit_id: 1, action: 'move', replyText: 'Error: target tile blocked' } },
      { action: 'set_city_production', args: { city_id: 2, item_name: 'UNIT_SCOUT' } },
    ],
  })
  assert.match(errOut, /^批量执行：共 3 步，第 2 步失败，后面 1 步没有执行。/)
  assert.match(errOut, /\[1\] get_game_overview[\s\S]*OK\|TURN1/)
  assert.match(errOut, /\[2\] unit_action unit_id=1 action=move[\s\S]*Error: target tile blocked/)
  assert.match(errOut, /未执行：\n\[3\] set_city_production city_id=2 item_name=UNIT_SCOUT$/)
  assert.deepEqual(events().filter((e) => e.method === 'tools/call').map((c) => c.name), ['get_game_overview', 'unit_action'])

  // 2) isError 为真
  const beforeIsError = events().length
  const isErrOut = await run('batch', who, {
    steps: [
      { action: 'unit_action', args: { unit_id: 10, replyText: '游戏内部异常', replyError: true } },
      { action: 'get_game_overview' },
    ],
  })
  assert.match(isErrOut, /^批量执行：共 2 步，第 1 步失败，后面 1 步没有执行。/)
  assert.match(isErrOut, /失败：游戏内部异常/)
  assert.match(isErrOut, /未执行：\n\[2\] get_game_overview/)
  assert.equal(events().slice(beforeIsError).filter((e) => e.method === 'tools/call').length, 1)

  // 3) 拒绝提示“现在轮到玩家”
  const beforeReject = events().length
  const rejectOut = await run('batch', who, {
    steps: [
      { action: 'get_game_overview', args: { replyText: 'OK' } },
      { action: 'unit_action', args: { unit_id: 20, replyText: '现在轮到玩家操作，不能替玩家行动。' } },
      { action: 'set_city_production', args: { city_id: 30 } },
    ],
  })
  assert.match(rejectOut, /^批量执行：共 3 步，第 2 步失败，后面 1 步没有执行。/)
  assert.match(rejectOut, /现在轮到玩家操作/)
  assert.match(rejectOut, /未执行：\n\[3\] set_city_production city_id=30/)
  assert.equal(events().slice(beforeReject).filter((e) => e.method === 'tools/call').length, 2)
})

test('batch 参数非法、超限、含禁用动作或未知动作时整批不执行', async (t) => {
  const { run, events } = fakeGateway(t, { gatewayMode: 'coop' })
  const who = session('批量校验')
  await run('help', who)

  const cases = [
    [{ steps: 'not-array' }, /非空数组/],
    [{ steps: [] }, /非空数组/],
    [{ steps: Array.from({ length: 21 }, () => ({ action: 'get_game_overview' })) }, /最多 20 步/],
    [{ steps: [{ action: 'get_game_overview' }, { action: 'end_turn' }] }, /第 2 步.*end_turn.*不能放进 batch/],
    [{ steps: [{ action: 'batch', args: { steps: [] } }] }, /第 1 步.*batch.*不能放进 batch/],
    [{ steps: [{ action: 'help' }] }, /第 1 步.*help.*不能放进 batch/],
    [{ steps: [{ action: 'describe', args: { name: 'get_game_overview' } }] }, /第 1 步.*describe.*不能放进 batch/],
    [{ steps: [{ action: 'wait_for_my_turn' }] }, /第 1 步.*wait_for_my_turn.*不能放进 batch/],
    [{ steps: [{ action: 'set_control', args: { who: 'player' } }] }, /第 1 步.*set_control.*不能放进 batch/],
    [{ steps: [{ action: 'get_game_overview' }, { action: 'no_such_tool' }] }, /第 2 步没有叫“no_such_tool”的动作/],
    [{ steps: [{ action: 123 }] }, /第 1 步缺少有效的 action/],
    [{ steps: [{ action: 'get_game_overview', args: [1, 2] }] }, /第 1 步.*args 必须是对象/],
  ]

  for (const [batchArgs, pattern] of cases) {
    const out = await run('batch', who, batchArgs)
    assert.match(out, pattern)
  }
  assert.equal(events().filter((e) => e.method === 'tools/call').length, 0)
})

test('batch 遇规则变更整批不执行；会话首次调用玩法提醒只出现一次', async (t) => {
  const config = { gatewayMode: 'coop' }
  const { run, events } = fakeGateway(t, config)
  const fresh = session('批量新会话')

  const first = await run('batch', fresh, {
    steps: [
      { action: 'get_game_overview', args: { replyText: 'STEP1' } },
      { action: 'unit_action', args: { unit_id: 1, replyText: 'STEP2' } },
    ],
  })
  assert.match(first, /^批量执行：共 2 步，完成 2 步。/)
  const reminders = first.match(/提醒：现在的玩法是“一起玩”/g) ?? []
  assert.equal(reminders.length, 1)

  const second = await run('batch', fresh, {
    steps: [{ action: 'get_game_overview', args: { replyText: 'STEP3' } }],
  })
  assert.doesNotMatch(second, /提醒：现在的玩法/)

  const callsBeforeChange = events().filter((e) => e.method === 'tools/call').length
  config.gatewayMode = 'auto'
  const blocked = await run('batch', fresh, {
    steps: [{ action: 'get_game_overview' }],
  })
  assert.match(blocked, /从“一起玩”改成了“AI 自己玩”.*没有执行.*先调 \{"action":"help"\}/)
  assert.equal(events().filter((e) => e.method === 'tools/call').length, callsBeforeChange)
})

test('batch 执行期间超时或取消时停下并保留已执行部分', async (t) => {
  const config = { gatewayMode: 'coop', toolTimeoutMinutes: 0.005 }
  const { run, waitFor, events } = fakeGateway(t, config)
  const who = session('批量中断')
  await run('help', who)

  // 第 2 步超时
  const timedOut = await run('batch', who, {
    steps: [
      { action: 'get_game_overview', args: { replyText: 'DONE_1' } },
      { action: 'unit_action', args: { unit_id: 9, stall: true } },
      { action: 'set_city_production', args: { city_id: 8 } },
    ],
  })
  assert.match(timedOut, /^批量执行：共 3 步，第 2 步超时，已放弃等待（游戏里的操作可能还在进行），后面 1 步没有执行。/)
  assert.match(timedOut, /DONE_1/)
  assert.match(timedOut, /未执行：\n\[3\] set_city_production city_id=8/)
  assert.deepEqual(events().filter((e) => e.method === 'tools/call').map((c) => c.name), ['get_game_overview', 'unit_action'])

  // 第 2 步执行期间取消
  config.toolTimeoutMinutes = 5
  const ac = new AbortController()
  const beforeAbort = events().length
  const pending = run('batch', { ...who, signal: ac.signal }, {
    steps: [
      { action: 'get_game_overview', args: { replyText: 'DONE_BEFORE_ABORT' } },
      { action: 'unit_action', args: { unit_id: 11, stall: true } },
      { action: 'set_city_production', args: { city_id: 12 } },
    ],
  })
  await waitFor((e, idx) => idx >= beforeAbort && e.name === 'unit_action')
  ac.abort()
  const aborted = await pending
  assert.match(aborted, /^批量执行：共 3 步，已完成 1 步，已取消，后面 2 步没有执行。/)
  assert.match(aborted, /DONE_BEFORE_ABORT/)
  assert.match(aborted, /未执行：\n\[2\] unit_action unit_id=11 stall=true\n\[3\] set_city_production city_id=12/)
})

test('batch 执行期间设置改变时，已完成部分保留、后续步骤不执行并提示重读 help', async (t) => {
  let step1Done = false
  const config = { gatewayMode: { get: () => (step1Done ? 'auto' : 'coop') } }
  const { run, events } = fakeGateway(t, config)
  const who = session('批量切设置')
  await run('help', who)
  // 第 1 步发出后会写进 trace；我们在第 2 步发送前切换设置
  const modeGetter = config.gatewayMode
  config.gatewayMode = {
    get: () => {
      if (events().some((e) => e.method === 'tools/call' && e.name === 'get_game_overview')) step1Done = true
      return modeGetter.get()
    },
  }
  const out = await run('batch', who, {
    steps: [
      { action: 'get_game_overview', args: { replyText: 'STEP1_OK' } },
      { action: 'unit_action', args: { unit_id: 77, action: 'move' } },
      { action: 'set_city_production', args: { city_id: 88 } },
    ],
  })
  assert.match(out, /^批量执行：共 3 步，已完成 1 步，玩家刚在设置里把玩法从“一起玩”改成了“AI 自己玩”，后面 2 步没有执行。先调 \{"action":"help"\}/)
  assert.match(out, /STEP1_OK/)
  assert.match(out, /未执行：\n\[2\] unit_action unit_id=77 action=move\n\[3\] set_city_production city_id=88/)
  assert.deepEqual(events().filter((e) => e.method === 'tools/call').map((c) => c.name), ['get_game_overview'])
})

test('真实拉起 civ6-mcp：help、describe、调用、未知动作', { skip: !haveCivMcp && `没找到 civ6-mcp：${civMcpDir}`, timeout: 180_000 }, async () => {
  const { tool, client } = createGateway({ civMcpDir, gatewayMode: 'coop', toolTimeoutMinutes: 2 })
  try {
    assert.equal(tool.name, 'civ6')

    const help = await tool.execute({ action: 'help' }, {})
    assert.match(help, /模式：一起玩/)
    assert.match(help, /文明6 · 一起玩/, '应包含 civ6-mcp 的模式说明')
    assert.match(help, /set_control/, '一起玩模式应开放接管开关')
    assert.doesNotMatch(help, /- run_lua\(/, '不应开放任意 Lua')
    const count = Number(help.match(/全部动作（(\d+) 个）/)?.[1])
    assert.ok(count > 50, `动作数 ${count}`)
    console.log(`  help：${help.length} 字，${count} 个动作`)

    const desc = await tool.execute({ action: 'describe', args: { name: 'set_research' } }, {})
    assert.match(desc, /tech_or_civic/)

    // 游戏开没开都行：开着返回局面，没开返回“连不上”的说明，都不能抛异常
    const ov = await tool.execute({ action: 'get_game_overview' }, {})
    assert.ok(typeof ov === 'string' && ov.length > 0)
    console.log('  get_game_overview：' + ov.split('\n')[0].slice(0, 100))

    const unknown = await tool.execute({ action: 'run_lua', args: { code: 'print(1)' } }, {})
    assert.match(unknown, /没有叫“run_lua”的动作/)

    // 被中止的调用要立刻返回，不能挂住
    const ac = new AbortController()
    ac.abort()
    const aborted = await tool.execute({ action: 'get_units' }, { signal: ac.signal })
    assert.match(aborted, /已取消/)

    // 进程被意外结束后，下一次调用要能自动重新拉起
    client.dispose()
    const again = await tool.execute({ action: 'help' }, {})
    assert.match(again, /全部动作/)
  } finally {
    client.dispose()
  }
})

test('设置页改了玩法，下一次动作就换 civ6-mcp，并先让 AI 重读规则', { skip: !haveCivMcp && `没找到 civ6-mcp：${civMcpDir}`, timeout: 180_000 }, async () => {
  // 模拟 DSH 的活引用设置（volatile）：每次 get() 取当前值
  let mode = 'coop'
  const gateway = createGateway({ civMcpDir, toolTimeoutMinutes: 2, gatewayMode: { get: () => mode } })
  const { tool } = gateway
  try {
    assert.match(await tool.execute({ action: 'help' }, {}), /模式：一起玩/)
    const coopClient = gateway.client

    mode = 'advisor'
    const blocked = await tool.execute({ action: 'get_units' }, {})
    assert.match(blocked, /从“一起玩”改成了“AI 当助理”/)
    assert.match(blocked, /没有执行/)
    assert.notEqual(gateway.client, coopClient, '应换了新进程')
    assert.equal(coopClient.running, false, '旧进程应已结束')

    const help = await tool.execute({ action: 'help' }, {})
    assert.match(help, /模式：AI 当助理/)
    assert.doesNotMatch(help, /- set_control\(/, '助理模式不开放接管开关')
    const write = await tool.execute({ action: 'end_turn' }, {})
    assert.match(write, /没有叫“end_turn”的动作/)
    // 重读规则后正常执行
    const units = await tool.execute({ action: 'get_units' }, {})
    assert.doesNotMatch(units, /没有执行/)
  } finally {
    gateway.dispose()
  }
})

test('设置页改了额外要求或原版规则，下一次动作先让 AI 重读规则', { skip: !haveCivMcp && `没找到 civ6-mcp：${civMcpDir}`, timeout: 180_000 }, async () => {
  let mode = 'coop'
  let extraInstructions = ''
  let baseGame = true
  let toolTimeoutMinutes = 2
  const gateway = createGateway({
    civMcpDir,
    gatewayMode: { get: () => mode },
    extraInstructions: { get: () => extraInstructions },
    baseGame: { get: () => baseGame },
    toolTimeoutMinutes: { get: () => toolTimeoutMinutes },
  })
  const { tool } = gateway
  try {
    assert.match(await tool.execute({ action: 'help' }, {}), /模式：一起玩/)

    extraInstructions = '优先走科技胜利。'
    const extraBlocked = await tool.execute({ action: 'get_units' }, {})
    assert.match(extraBlocked, /改了额外要求/)
    assert.match(extraBlocked, /没有执行/)
    assert.match(await tool.execute({ action: 'help' }, {}), /优先走科技胜利/)
    // 用接管开关确认动作执行成功，不需要游戏开着
    assert.match(await tool.execute({ action: 'set_control', args: { who: 'player' } }, {}), /已切换：玩家接管/)

    toolTimeoutMinutes = 3
    assert.match(await tool.execute({ action: 'set_control', args: { who: 'ai' } }, {}), /已切换：由你操作/)

    baseGame = false
    const baseBlocked = await tool.execute({ action: 'get_units' }, {})
    assert.match(baseBlocked, /改了原版规则/)
    assert.match(baseBlocked, /没有执行/)

    extraInstructions = '优先走文化胜利。'
    const bothBlocked = await tool.execute({ action: 'get_units' }, {})
    assert.match(bothBlocked, /改了额外要求和原版规则设置/)

    mode = 'advisor'
    baseGame = true
    const modeAndRulesBlocked = await tool.execute({ action: 'get_units' }, {})
    assert.match(modeAndRulesBlocked, /把玩法从“一起玩”改成了“AI 当助理”，还改了额外要求/)

    mode = 'coop'
    extraInstructions = '优先走科技胜利。'
    assert.match(await tool.execute({ action: 'set_control', args: { who: 'player' } }, {}), /已切换：玩家接管/)
  } finally {
    gateway.dispose()
  }
})
