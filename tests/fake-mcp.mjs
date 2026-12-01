// 只实现入口工具测试需要的 stdio 消息，不连接游戏。
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [trace, stalledHandshake, stalledMode, stalledTool] = process.argv.slice(2)
const mode = process.env.CIV_MCP_MODE
let control = process.env.CIV_MCP_CONTROL
const record = (event) => appendFileSync(trace, JSON.stringify({ mode, ...event }) + '\n')
record({
  method: 'spawn',
  control,
  hotseatName: process.env.CIV_MCP_HOTSEAT_NAME,
  aiPlayerId: process.env.CIV_MCP_AI_PLAYER_ID,
})

const tools = ['get_game_overview', 'unit_action', 'set_city_production', 'end_turn', (mode === 'versus' || mode === 'spversus') ? 'wait_for_my_turn' : 'set_control', 'quit']
  .map((name) => ({ name }))
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError })
const input = createInterface({ input: process.stdin })
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  record({ method, name: params?.name, args: params?.arguments })
  if (id === undefined || (method === stalledHandshake && mode === stalledMode)) return
  let result
  if (method === 'initialize') {
    result = { instructions: `测试规则：${mode} / ${process.env.CIV_MCP_EXTRA_INSTRUCTIONS}` }
  } else if (method === 'tools/list') {
    result = { tools }
  } else if (method === 'tools/call') {
    const { name, arguments: args = {} } = params
    if (name === stalledTool || args.stall) return
    if (name === 'quit') process.exit(3)
    if (args.replyText !== undefined) {
      result = textResult(String(args.replyText), Boolean(args.replyError))
    } else if (name === 'set_control') {
      const who = args.who?.trim().toLowerCase()
      const success = who === 'player' ? '已切换：玩家接管。' : '已切换：由你操作。'
      if (args.reply === 'error') result = textResult(success, true)
      else if (args.reply === 'rejected' || !['player', 'ai'].includes(who)) {
        result = textResult('who 只能是 "ai" 或 "player"。')
      } else {
        control = who
        result = textResult(success)
      }
    } else if (name === 'end_turn' && control === 'player') {
      result = textResult('玩家已接管，游戏操作被拒绝（没有执行）。')
    } else {
      result = textResult(`已执行 ${name}（操作权：${control}）`)
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
})
