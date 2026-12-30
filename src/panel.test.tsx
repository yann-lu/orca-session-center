import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { BoardSnapshot } from './protocol'
import { isWithinRecentWindow, RECENT_COMPLETED_WINDOW_MS } from './recent'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function sampleSnapshot(recentCompletedLimit = -1): BoardSnapshot {
  const now = Date.now()
  return {
    cards: [
      {
        id: 'c-review',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'review',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-1',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-1',
        title: '首页导航改版',
        replyPreview: '首屏方案已经改好，等你确认。',
        updatedAt: now - 60_000,
        stateStartedAt: null,
        reviewSinceAt: now - 60_000,
        completedAt: null,
        botHome: false,
        archived: false,
        archivedAt: null
      },
      {
        id: 'c-working',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        bucket: 'working',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-2',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-2',
        title: '自动化部署流水线重构',
        replyPreview: '',
        updatedAt: now - 10_000,
        stateStartedAt: now - 60_000,
        reviewSinceAt: null,
        completedAt: null,
        botHome: false,
        archived: false,
        archivedAt: null
      },
      {
        id: 'c-done',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        bucket: 'done',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-3',
        workspace: '运维脚本',
        repo: 'infra-ops',
        paneKey: 'p-3',
        title: '日志采集与告警复测',
        replyPreview: '已完成。',
        updatedAt: now - 100_000,
        stateStartedAt: null,
        reviewSinceAt: null,
        completedAt: now - 50_000,
        botHome: false,
        archived: false,
        archivedAt: null
      }
    ],
    workspaces: [
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 },
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 0, workingCount: 1 }
    ],
    focusedWorkspace: '前端改版',
    settings: {
      workspaceScope: 'all',
      followMode: 'manual',
      recentCompletedLimit,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 1, working: 1, done: 1, archived: 0 },
    refreshedAt: now,
    error: null
  }
}

function findSectionHeading(
  tree: unknown,
  title: string
): {
  level?: number
  textWeight?: string
  textTone?: string
  textMuted?: boolean
  textSize?: string
} | null {
  if (!tree || typeof tree !== 'object') return null
  const node = tree as {
    type?: string
    props?: Record<string, unknown>
    children?: unknown[]
  }
  if (node.type === 'Heading') {
    const child = (node.children ?? []).find((c) => {
      if (!c || typeof c !== 'object') return false
      const textNode = c as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
      return textNode.type === 'Text' && (textNode.children ?? []).some((part) => part === title)
    }) as { props?: Record<string, unknown> } | undefined
    if (child) {
      return {
        level: node.props?.level as number | undefined,
        textWeight: child.props?.weight as string | undefined,
        textTone: child.props?.tone as string | undefined,
        textMuted: child.props?.muted as boolean | undefined,
        textSize: child.props?.size as string | undefined
      }
    }
  }
  for (const child of node.children ?? []) {
    const hit = findSectionHeading(child, title)
    if (hit) return hit
  }
  return null
}

interface VisualNode {
  type?: string
  props?: Record<string, unknown>
  children?: Array<VisualNode | string>
}

function asVisualNode(value: unknown): VisualNode | null {
  return value && typeof value === 'object' ? (value as VisualNode) : null
}

function collectVisualNodes(
  root: unknown,
  predicate: (node: VisualNode) => boolean
): VisualNode[] {
  const node = asVisualNode(root)
  if (!node) return []
  const result = predicate(node) ? [node] : []
  for (const child of node.children ?? []) result.push(...collectVisualNodes(child, predicate))
  return result
}

function linearText(root: unknown): string {
  if (typeof root === 'string') return root
  const node = asVisualNode(root)
  if (!node) return ''
  return (node.children ?? []).map(linearText).join('\n')
}

function activeTabOf(testPanel: TestPanel): VisualNode | null {
  const tree = asVisualNode(testPanel.tree())
  if (!tree) return null
  const tabs = collectVisualNodes(tree, (node) => node.type === 'Tabs')[0]
  if (!tabs) return null
  const active = tabs.props?.value
  return (
    collectVisualNodes(
      tabs,
      (node) => node.type === 'Tab' && node.props?.value === active
    )[0] ?? null
  )
}

function rowControlLabels(root: unknown, title: string): string[] {
  const candidates = collectVisualNodes(root, (node) => {
    if (!linearText(node).includes(title)) return false
    return (
      collectVisualNodes(node, (child) => child.type === 'Button' || child.type === 'IconButton').length > 0
    )
  })
  if (candidates.length === 0) return []
  candidates.sort(
    (a, b) =>
      collectVisualNodes(a, () => true).length - collectVisualNodes(b, () => true).length
  )
  return collectVisualNodes(
    candidates[0],
    (node) => node.type === 'Button' || node.type === 'IconButton'
  ).map((node) => {
    if (node.type === 'Button') return linearText(node).trim()
    const label = String(node.props?.label ?? '')
    return label.startsWith('更多操作：') ? '更多' : label
  })
}

test('region headings have distinct emphasis while counts live only in the inbox tabs', async () => {
  const snap = sampleSnapshot()
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  const working = findSectionHeading(panel.tree(), '进行中')
  const review = findSectionHeading(panel.tree(), '待我审查')
  const done = findSectionHeading(panel.tree(), '最近完成')

  assert.ok(working, '进行中 heading present')
  assert.ok(review, '待我审查 heading present')
  assert.ok(done, '最近完成 heading present')
  assert.equal(working!.textWeight, 'semibold')
  assert.equal(review!.textWeight, 'semibold')
  assert.equal(done!.textWeight, 'semibold')
  assert.equal(working!.textSize, 'sm')
  assert.equal(review!.textSize, 'md')
  assert.equal(done!.textSize, 'xs')
  assert.equal(working!.textMuted, undefined)
  assert.equal(review!.textMuted, undefined)
  assert.equal(done!.textMuted, true)
  assert.equal(panel.find({ text: /^1 条$/ }), null)
  for (const label of ['全部 3', '进行中 1', '待我审查 1', '最近完成 1']) {
    assert.ok(panel.find({ role: 'tab', label }), `tab count ${label} present`)
  }
  const active = activeTabOf(panel)
  assert.equal(
    collectVisualNodes(
      active,
      (node) => node.type === 'Card' || node.type === 'Badge' || node.type === 'EmptyState'
    ).length,
    0
  )
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('does not repeat the host title and keeps workspace, help, and refresh in one compact toolbar', async () => {
  let boardCalls = 0
  panel = await mount(panelModule, {
    host: mockHost({
      requests: {
        'board.get': () => {
          boardCalls += 1
          return sampleSnapshot()
        }
      }
    })
  })

  assert.equal(panel.find({ text: '会话中心' }), null)
  assert.equal(panel.find({ text: '审查看板' }), null)
  assert.equal(panel.find({ text: '对话审查看板' }), null)
  const tabs = panel.findAll({ type: 'Tab' })
  assert.deepEqual(
    tabs.map((tab) => tab.props.label),
    ['全部 3', '进行中 1', '待我审查 1', '最近完成 1']
  )
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'all')
  assert.ok(panel.find({ label: '筛选工作区' }))
  assert.ok(panel.find({ role: 'button', label: '使用说明' }))
  assert.ok(panel.find({ role: 'button', label: '刷新会话中心' }))
  assert.equal(panel.find({ text: /运行中的对话自动显示/ }), null)
  assert.equal(panel.find({ text: /子任务显示在主对话中/ }), null)
  assert.equal(boardCalls, 1)

  await panel.press({ role: 'button', label: '使用说明' })
  assert.ok(
    panel.find({
      text: '运行中的对话自动显示。结束后，已关注的进入待审，未关注的移出会话中心。'
    })
  )
  assert.ok(panel.find({ text: '子任务显示在主对话中。' }))
  await panel.press({ role: 'button', label: '使用说明' })
  assert.equal(panel.find({ text: /运行中的对话自动显示/ }), null)

  await panel.press({ role: 'button', label: '刷新会话中心' })
  assert.equal(boardCalls, 2)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('toolbar gear switches 手动关注 / 自动关注 through the persisted plugin setting without changing local filters', async () => {
  const base = sampleSnapshot()
  let current: BoardSnapshot = base
  const modeCalls: string[] = []
  const host = mockHost({
    requests: {
      'board.get': () => current,
      'settings.setFollowMode': (input: unknown) => {
        const { mode } = input as { mode: 'manual' | 'auto' }
        modeCalls.push(mode)
        current = {
          ...current,
          settings: { ...current.settings, followMode: mode }
        }
        return {
          ok: true,
          message: mode === 'auto' ? '已切换为自动关注' : '已切换为手动关注',
          snapshot: current
        }
      }
    }
  })
  panel = await mount(panelModule, { host })

  const gear = panel.find({ role: 'button', text: '手动关注' })
  assert.ok(gear)
  assert.ok(String(gear!.props.tooltip).includes('当前为手动关注'))
  assert.equal(panel.find({ text: '进行中任务关注方式' }), null)
  assert.equal(panel.find({ text: /自动关注：/ }), null)

  await panel.select({ label: '筛选工作区' }, '前端改版')
  await panel.select({ type: 'Tabs' }, 'working')

  await panel.press({ role: 'button', text: '手动关注' })
  assert.ok(panel.find({ text: '进行中任务关注方式' }))
  assert.ok(panel.find({ role: 'button', text: '自动关注' }))
  assert.ok(panel.find({ text: /当前为手动关注：需要你在「进行中」逐个点「后续关注」，结束后才会进入「待我审查」/ }))

  await panel.press({ role: 'button', text: '自动关注' })
  assert.deepEqual(modeCalls, ['auto'])
  assert.ok(panel.find({ text: /当前为自动关注：当前及此后进入「进行中」的主任务会自动关注，结束后进入「待我审查」/ }))
  assert.ok(panel.findAll({ role: 'button', text: '自动关注' }).length >= 2)
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'working')
  assert.equal(panel.find({ label: '筛选工作区' })!.props.value, '前端改版')

  await panel.press({ role: 'button', text: '手动关注' })
  assert.deepEqual(modeCalls, ['auto', 'manual'])
  assert.ok(panel.find({ text: /当前为手动关注：需要你在「进行中」逐个点「后续关注」/ }))
  assert.ok(panel.find({ role: 'button', text: '手动关注' }))
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'working')
  assert.equal(panel.find({ label: '筛选工作区' })!.props.value, '前端改版')

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('all view preserves group order with distinct working, review, and timeline treatments', async () => {
  const snap = sampleSnapshot()
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  const active = activeTabOf(panel)
  assert.ok(active)
  const text = linearText(active)
  const positions = [
    text.indexOf('进行中'),
    text.indexOf('自动化部署流水线重构'),
    text.indexOf('待我审查'),
    text.indexOf('首页导航改版'),
    text.indexOf('最近完成'),
    text.indexOf('日志采集与告警复测')
  ]
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(positions[index - 1] >= 0 && positions[index - 1] < positions[index])
  }
  assert.equal(
    collectVisualNodes(
      active,
      (node) => node.type === 'Card' || node.type === 'Badge' || node.type === 'EmptyState'
    ).length,
    0
  )
  const workingSurface = collectVisualNodes(
    active,
    (node) =>
      node.type === 'Box' &&
      node.props?.background === 'accent' &&
      linearText(node).includes('自动化部署流水线重构')
  )
  assert.equal(workingSurface.length, 1)
  assert.equal(workingSurface[0].props?.border, undefined)
  const reviewHeadingBand = collectVisualNodes(
    active,
    (node) =>
      node.type === 'Box' &&
      node.props?.background === 'warning' &&
      linearText(node).includes('待我审查')
  )
  assert.equal(reviewHeadingBand.length, 1)
  const reviewTray = collectVisualNodes(
    active,
    (node) =>
      node.type === 'Box' &&
      node.props?.border === 'warning' &&
      linearText(node).includes('首页导航改版')
  )
  assert.equal(reviewTray.length, 1)
  const timelineRows = collectVisualNodes(
    active,
    (node) =>
      node.type === 'Box' &&
      node.props?.direction === 'row' &&
      linearText(node).includes('日志采集与告警复测') &&
      collectVisualNodes(node, (child) => child.props?.width === 88).length === 1
  )
  assert.equal(timelineRows.length, 1)

  assert.equal(panel.findAll({ type: 'EmptyState' }).length, 0)
  for (const title of ['自动化部署流水线重构', '首页导航改版', '日志采集与告警复测']) {
    assert.ok(panel.find({ text: title }))
  }
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('empty views each show one compact message instead of multiple large EmptyState blocks', async () => {
  const base = sampleSnapshot(20)
  const snap: BoardSnapshot = {
    ...base,
    cards: [],
    counts: { review: 0, working: 0, done: 0, archived: 0 }
  }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  assert.equal(panel.findAll({ type: 'EmptyState' }).length, 0)
  for (const label of ['全部 0', '进行中 0', '待我审查 0', '最近完成 0']) {
    assert.ok(panel.find({ role: 'tab', label }))
  }
  let text = linearText(activeTabOf(panel))
  assert.ok(text.includes('暂无会话'))
  assert.ok(text.includes('运行中的对话会自动显示在这里。'))
  assert.equal(text.includes('当前没有正在运行的对话'), false)
  assert.equal(text.includes('暂无待审查对话'), false)
  assert.equal(text.includes('暂无已完成的对话'), false)

  await panel.select({ type: 'Tabs' }, 'working')
  text = linearText(activeTabOf(panel))
  assert.ok(text.includes('当前没有正在运行的对话'))
  assert.ok(text.includes('新开始的运行会自动出现在这里。'))
  assert.equal(text.includes('暂无待审查对话'), false)

  await panel.select({ type: 'Tabs' }, 'review')
  text = linearText(activeTabOf(panel))
  assert.ok(text.includes('暂无待审查对话'))
  assert.ok(text.includes('在「进行中」点「后续关注」，结束后会出现在这里。'))
  assert.equal(text.includes('暂无会话'), false)

  await panel.select({ type: 'Tabs' }, 'recent')
  text = linearText(activeTabOf(panel))
  assert.ok(text.includes('暂无已完成的对话'))
  assert.ok(text.includes('确认完成后的对话会出现在这里。'))
  assert.equal(text.includes('当前没有正在运行的对话'), false)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('long titles and Bot names truncate while subtasks stay in an indented relation row', async () => {
  const base = sampleSnapshot(20)
  const longBot = '北极星开发助手企业版智能审查与排障专用机器人'
  const snap: BoardSnapshot = {
    ...base,
    cards: [
      {
        ...base.cards[1],
        id: 'c-long-working',
        workspace: 'sample-service-enterprise-ops',
        botName: longBot,
        title: '重构工作台筛选与分页导出：按工作区拆分查询，补齐权限过滤并验证大数据量分页',
        followed: true,
        runningSubtaskCount: 2,
        runningSubtaskTitles: ['补齐鉴权中间件回归测试', '更新多环境部署脚本与告警规则']
      }
    ],
    counts: { review: 0, working: 1, done: 0, archived: 0 }
  }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  const title = panel.find({ text: /重构工作台筛选与分页导出/ })
  assert.ok(title, 'long title rendered')
  assert.equal(title!.props.truncate, true)
  assert.equal(title!.props.weight, 'semibold')

  const subtitle = panel.find({
    text: /^sample-service-enterprise-ops \/ 来自 北极星开发助手企业版智能审查与排障专用机器人/
  })
  assert.ok(subtitle, 'long Bot subtitle rendered')
  assert.equal(subtitle!.props.truncate, true)
  const botHighlight = panel.find({ text: `来自 ${longBot}` })
  assert.ok(botHighlight)
  assert.equal(botHighlight!.props.tone, 'accent')
  assert.equal(botHighlight!.props.weight, 'semibold')

  assert.ok(panel.find({ text: '↳' }))
  assert.ok(panel.find({ text: '2 个子任务运行中' }))
  assert.ok(panel.find({ text: '补齐鉴权中间件回归测试' }))
  assert.ok(panel.find({ text: '更新多环境部署脚本与告警规则' }))
  assert.ok(panel.find({ text: '├─' }))
  assert.ok(panel.find({ text: '└─' }))
  const connectorMarks = collectVisualNodes(
    activeTabOf(panel),
    (node) =>
      node.type === 'Box' &&
      node.props?.shrink === false &&
      /^[├└]─$/.test(linearText(node).trim())
  )
  assert.equal(connectorMarks.length, 2, 'subtask connectors keep their own width on narrow panels')
  const subtaskRows = collectVisualNodes(
    activeTabOf(panel),
    (node) =>
      node.type === 'Box' &&
      node.props?.direction === 'column' &&
      node.props?.paddingX === 'sm' &&
      linearText(node).includes('2 个子任务运行中')
  )
  assert.equal(subtaskRows.length, 1)
  assert.ok(panel.find({ role: 'button', text: /已关注 · 取消/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('defaults to 全部 with 最近完成 visible and completes a review card from its primary action', async () => {
  let completedCalled: string | null = null
  const snap = sampleSnapshot()
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.complete': (input: unknown) => {
        const { id } = input as { id: string }
        completedCalled = id
        const next: BoardSnapshot = {
          ...snap,
          cards: snap.cards.map((c) => (c.id === id ? { ...c, bucket: 'done', completedAt: Date.now() } : c)),
          counts: { review: 0, working: 1, done: 2, archived: 0 }
        }
        return { ok: true, message: '已确认完成', snapshot: next }
      }
    }
  })

  panel = await mount(panelModule, { host })

  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'all')
  for (const label of ['全部 3', '进行中 1', '待我审查 1', '最近完成 1']) {
    assert.ok(panel.find({ role: 'tab', label }))
  }
  // Working, Review, and the persistent 最近完成 block (with the done card) are all visible.
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))
  assert.ok(panel.find({ text: /最近完成/ }))
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))

  // Press 确认完成 -> leaves the review queue (no more 确认完成 button) and lands in 最近完成 without a stale banner.
  await panel.press({ role: 'button', text: /确认完成/ })
  assert.equal(completedCalled, 'c-review')
  assert.equal(panel.find({ role: 'button', text: /确认完成/ }), null)
  assert.equal(panel.find({ text: /已确认完成/ }), null)
  // Two done cards are now listed in 最近完成 (the newly completed one + the sample done card).
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))
  assert.ok(panel.find({ role: 'tab', label: '待我审查 0' }))
  assert.ok(panel.find({ role: 'tab', label: '最近完成 2' }))
  assert.equal(panel.find({ role: 'button', text: /彻底关闭/ }), null)
  await panel.press({ role: 'button', label: '更多操作：首页导航改版' })
  assert.equal(panel.find({ role: 'button', text: /彻底关闭/ })?.text, '彻底关闭')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('filters cards by workspace selection inside the recent-completed block', async () => {
  const snap = sampleSnapshot()
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /最近完成/ }))
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))

  await panel.select({ label: '筛选工作区' }, '前端改版')
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)
  // The done card lives in another workspace, so it drops out of the filtered list.
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)

  // Selecting a workspace with 0 review cards shows quick jump back to all workspaces.
  await panel.select({ label: '筛选工作区' }, '后端接口服务')
  assert.ok(panel.find({ role: 'button', text: /查看全部工作区（1）/ }))
  await panel.press({ role: 'button', text: /查看全部工作区（1）/ })
  assert.ok(panel.find({ text: /首页导航改版/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('main cards prominently annotate running subtasks and Home Chats render like ordinary cards', async () => {
  const base = sampleSnapshot(20)
  const homeRunning = {
    ...base.cards[1],
    id: 'c-bot-home-running',
    title: '主聊天',
    workspace: '协作辅助助手',
    botName: '协作辅助助手',
    repo: 'Bots',
    paneKey: 'p-bot-home-running',
    botHome: true,
    activeChildCount: 0,
    runningSubtaskCount: 2,
    runningSubtaskTitles: ['接口回归', '日志排查']
  }
  const homeIdle = {
    ...base.cards[1],
    id: 'c-bot-home-idle',
    title: '无子任务主聊天',
    workspace: '知识学习助手',
    botName: '知识学习助手',
    repo: 'Bots',
    paneKey: 'p-bot-home-idle',
    botHome: true
  }
  const homeDone = {
    ...base.cards[2],
    id: 'c-bot-home-done',
    title: '已完成主聊天',
    workspace: '日常协作助手',
    botName: '日常协作助手',
    repo: 'Bots',
    paneKey: 'p-bot-home-done',
    botHome: true,
    completedAt: Date.now() - 120_000,
    updatedAt: Date.now() - 120_000
  }
  const ordinaryWithWorker = {
    ...base.cards[1],
    activeChildCount: 0,
    runningSubtaskCount: 1,
    runningSubtaskTitles: ['单元测试补全']
  }
  const snap: BoardSnapshot = {
    ...base,
    cards: [homeRunning, homeIdle, homeDone, ordinaryWithWorker],
    counts: { review: 0, working: 2, done: 1, archived: 0 }
  }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  // Home Chat with running subtasks surfaces as the main card with the prominent count + title list.
  assert.ok(panel.find({ text: /^主聊天$/ }))
  assert.ok(panel.find({ text: '2 个子任务运行中' }))
  assert.ok(panel.find({ text: '接口回归' }))
  assert.ok(panel.find({ text: '日志排查' }))
  assert.ok(panel.find({ role: 'button', label: '更多操作：主聊天' }))
  // Home Chat without running subtasks and completed Home rows render like ordinary cards now.
  assert.ok(panel.find({ text: /无子任务主聊天/ }))
  assert.ok(panel.find({ text: /已完成主聊天/ }))
  // Ordinary workspace main conversation keeps its annotation too.
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))
  assert.ok(panel.find({ text: '1 个子任务运行中' }))
  assert.ok(panel.find({ text: '单元测试补全' }))
  assert.ok(panel.find({ role: 'tab', label: '进行中 3' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('Bot home chats appear in every board section like ordinary cards', async () => {
  const base = sampleSnapshot(20)
  const botHomeWorking = {
    ...base.cards[1],
    id: 'c-bot-home-working',
    title: '主聊天',
    workspace: '日常协作助手',
    botName: '日常协作助手',
    repo: 'Bots',
    paneKey: 'p-bot-home-working',
    botHome: true
  }
  const botHomeDone = {
    ...base.cards[2],
    id: 'c-bot-home',
    title: '主聊天已完成',
    workspace: '日常协作助手',
    botName: '日常协作助手',
    repo: 'Bots',
    paneKey: 'p-bot-home',
    completedAt: Date.now() - 120_000,
    updatedAt: Date.now() - 120_000,
    botHome: true
  }
  const snap: BoardSnapshot = {
    ...base,
    cards: [
      base.cards[0],
      { ...botHomeDone, id: 'c-bot-home-review', title: '主聊天待审', bucket: 'review', completedAt: null, reviewSinceAt: Date.now() - 120_000 },
      botHomeWorking,
      botHomeDone,
      base.cards[2]
    ],
    counts: { review: 2, working: 1, done: 2, archived: 0 }
  }
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })
  panel = await mount(panelModule, { host })

  // Bot home chats render in 待我审查 / 进行中 / 最近完成 just like ordinary cards.
  assert.ok(panel.find({ text: /主聊天待审/ }))
  assert.ok(panel.find({ text: /^主聊天$/ }))
  assert.ok(panel.find({ text: /主聊天已完成/ }))
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))
  assert.ok(panel.find({ text: /最近完成/ }))
  // Bot source highlight works on home cards too, and counts include them.
  assert.ok(panel.find({ text: /来自 日常协作助手/ }))
  assert.ok(panel.find({ role: 'tab', label: '待我审查 2' }))
  assert.ok(panel.find({ role: 'tab', label: '进行中 1' }))
  assert.ok(panel.find({ role: 'tab', label: '最近完成 2' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('archiving a recent-completed card hides it and exposes the 已关闭 list with 恢复', async () => {
  let archivedId: string | null = null
  let unarchivedId: string | null = null
  const snap = sampleSnapshot()
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.archive': (input: unknown) => {
        const { id } = input as { id: string }
        archivedId = id
        const archivedAt = Date.now()
        const next: BoardSnapshot = {
          ...snap,
          cards: snap.cards.map((c) => (c.id === id ? { ...c, archived: true, archivedAt } : c)),
          counts: { ...snap.counts, archived: 1 }
        }
        return { ok: true, message: '已彻底关闭', snapshot: next }
      },
      'card.unarchive': (input: unknown) => {
        const { id } = input as { id: string }
        unarchivedId = id
        return { ok: true, message: '已恢复', snapshot: snap }
      }
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))

  await panel.press({ role: 'button', label: '更多操作：日志采集与告警复测' })
  await panel.press({ role: 'button', text: /彻底关闭/ })
  assert.equal(archivedId, 'c-done')
  // Quiet success: no notice banner, card gone from 最近完成, 已关闭 counter shown.
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)
  assert.equal(panel.find({ text: /已彻底关闭/ }), null)
  assert.ok(panel.find({ role: 'button', text: /已关闭 1 条/ }))
  // Archived rows only appear after expanding.
  assert.equal(panel.find({ role: 'button', text: /恢复/ }), null)

  await panel.press({ role: 'button', text: /已关闭 1 条/ })
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))
  assert.ok(panel.find({ role: 'button', text: /恢复/ }))
  await panel.press({ role: 'button', text: /恢复/ })
  assert.equal(unarchivedId, 'c-done')
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))
  assert.equal(panel.find({ role: 'button', text: /已关闭 1 条/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('recentCompletedLimit 0 hides the 最近完成 tab and keeps other inbox views intact', async () => {
  const snap = sampleSnapshot(0)
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })

  panel = await mount(panelModule, { host })
  assert.equal(panel.find({ text: /最近完成/ }), null)
  assert.equal(panel.find({ role: 'tab', label: /最近完成/ }), null)
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ role: 'tab', label: '全部 2' }))
  assert.ok(panel.find({ role: 'tab', label: '进行中 1' }))
  assert.ok(panel.find({ role: 'tab', label: '待我审查 1' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

function manyDoneSnapshot(count: number, limit = -1, now = Date.now(), ageMs = 0): BoardSnapshot {
  const cards: BoardSnapshot['cards'] = []
  for (let i = 0; i < count; i += 1) {
    const completedAt = now - ageMs - i * 1000
    cards.push({
      id: `c-done-${i}`,
      kind: 'chat',
      agent: 'claude',
      rawState: 'done',
      bucket: 'done',
      needsDecision: false,
      activeChildCount: 0,
      waitingForChildren: false,
      worktreeId: `wt-${i}`,
      workspace: `工作区 ${i}`,
      repo: 'acme-platform',
      paneKey: `p-${i}`,
      title: `已完成对话 ${i}`,
      replyPreview: '已完成。',
      updatedAt: completedAt,
      stateStartedAt: null,
      reviewSinceAt: null,
      completedAt,
      botHome: false,
      archived: false,
      archivedAt: null
    })
  }
  return {
    cards,
    workspaces: [],
    focusedWorkspace: null,
    settings: {
      workspaceScope: 'all',
      followMode: 'manual',
      recentCompletedLimit: limit,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, working: 0, done: count, archived: 0 },
    refreshedAt: now,
    error: null
  }
}

function findScrollBox(tree: unknown, maxHeight: number, scroll: 'y'): boolean {
  if (!tree || typeof tree !== 'object') return false
  const node = tree as { props?: Record<string, unknown>; children?: unknown[] }
  if (node.props?.maxHeight === maxHeight && node.props?.scroll === scroll) return true
  return (node.children ?? []).some((child) => findScrollBox(child, maxHeight, scroll))
}

test('近3天 is the default: over 20 completed cards stay in the window and the standalone tab has no nested scroll', async () => {
  const now = Date.now()
  const snap = manyDoneSnapshot(28, -1, now)
  const host = mockHost({ requests: { 'board.get': () => snap } })

  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ text: /最近完成/ }))
  assert.ok(panel.find({ text: '近3天' }))
  assert.ok(panel.find({ role: 'tab', label: '全部 28' }))
  assert.ok(panel.find({ role: 'tab', label: '最近完成 28' }))
  assert.ok(panel.find({ text: /已完成对话 0/ }))
  assert.ok(panel.find({ text: /已完成对话 27/ }))
  assert.equal(panel.findAll({ text: /已完成对话 \d+/ }).length, 28)
  // The all-in-one view keeps its bounded section; the standalone tab removes it.
  assert.ok(findScrollBox(panel.tree(), 320, 'y'))
  // The archived list is collapsed, so its own scroll area does not exist yet.
  assert.equal(findScrollBox(panel.tree(), 200, 'y'), false)

  await panel.select({ type: 'Tabs' }, 'recent')
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'recent')
  assert.equal(panel.findAll({ text: /已完成对话 \d+/ }).length, 28)
  assert.ok(panel.find({ text: /已完成对话 27/ }))
  assert.equal(findScrollBox(activeTabOf(panel), 320, 'y'), false)
  assert.equal(findScrollBox(activeTabOf(panel), 200, 'y'), false)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('最近完成 counts and workspace filtering use the same inclusive 72-hour window', async () => {
  const now = Date.now()
  const base = sampleSnapshot()
  const makeDone = (
    id: string,
    title: string,
    workspace: string,
    completedAt: number,
    archived = false
  ): BoardSnapshot['cards'][number] => ({
    ...base.cards[2],
    id,
    title,
    workspace,
    completedAt,
    updatedAt: completedAt,
    archived,
    archivedAt: archived ? now - 10 * 60 * 1000 : null
  })
  const fresh = makeDone('fresh', '近三天内完成', '前端改版', now - 71 * 60 * 60 * 1000)
  const expired = makeDone('expired', '过期完成记录', '后端接口服务', now - RECENT_COMPLETED_WINDOW_MS - 60_000)
  const archivedOld = makeDone('archived-old', '已关闭旧记录', '前端改版', now - 90 * 60 * 60 * 1000, true)
  const snap: BoardSnapshot = {
    ...base,
    cards: [fresh, expired, archivedOld],
    counts: { review: 0, working: 0, done: 3, archived: 1 }
  }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  for (const label of ['全部 1', '进行中 0', '待我审查 0', '最近完成 1']) {
    assert.ok(panel.find({ role: 'tab', label }), `expected tab ${label}`)
  }
  assert.ok(panel.find({ text: /近三天内完成/ }))
  assert.equal(panel.find({ text: /过期完成记录/ }), null)
  assert.equal(panel.find({ text: /已关闭旧记录/ }), null)
  assert.ok(panel.find({ role: 'button', text: /已关闭 1 条/ }))
  await panel.press({ role: 'button', text: /已关闭 1 条/ })
  assert.ok(panel.find({ text: /已关闭旧记录/ }))

  await panel.select({ label: '筛选工作区' }, '前端改版')
  assert.ok(panel.find({ role: 'tab', label: '全部 1' }))
  assert.ok(panel.find({ role: 'tab', label: '最近完成 1' }))
  assert.ok(panel.find({ text: /近三天内完成/ }))
  assert.equal(panel.find({ text: /过期完成记录/ }), null)

  await panel.select({ label: '筛选工作区' }, '后端接口服务')
  assert.ok(panel.find({ role: 'tab', label: '全部 0' }))
  assert.ok(panel.find({ role: 'tab', label: '最近完成 0' }))
  assert.equal(panel.find({ text: /近三天内完成/ }), null)
  assert.equal(panel.find({ text: /过期完成记录/ }), null)
  await panel.select({ type: 'Tabs' }, 'recent')
  assert.ok(panel.find({ text: '暂无已完成的对话' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('72-hour window boundary is inclusive and legacy records fall back to updatedAt', () => {
  const now = 1_800_000_000_000
  const base = manyDoneSnapshot(1, -1, now).cards[0]
  assert.equal(isWithinRecentWindow({ ...base, completedAt: now - RECENT_COMPLETED_WINDOW_MS }, now), true)
  assert.equal(isWithinRecentWindow({ ...base, completedAt: now - RECENT_COMPLETED_WINDOW_MS - 1 }, now), false)
  assert.equal(isWithinRecentWindow({ ...base, completedAt: now - 1 }, now), true)
  assert.equal(isWithinRecentWindow({ ...base, completedAt: null, updatedAt: now - 1000 }, now), true)
  assert.equal(
    isWithinRecentWindow({ ...base, completedAt: null, updatedAt: now - RECENT_COMPLETED_WINDOW_MS - 1 }, now),
    false
  )
})

test('positive 最近完成条数上限 still caps only the 72-hour window', async () => {
  const snap = manyDoneSnapshot(8, 5)
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  assert.ok(panel.find({ role: 'tab', label: '全部 5' }))
  assert.ok(panel.find({ role: 'tab', label: '最近完成 5' }))
  assert.ok(panel.find({ text: /已完成对话 0/ }))
  assert.ok(panel.find({ text: /已完成对话 4/ }))
  assert.equal(panel.find({ text: /已完成对话 5/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('expanded 已关闭 list is wrapped in its own scroll area', async () => {
  const base = manyDoneSnapshot(3)
  const snap: BoardSnapshot = {
    ...base,
    cards: base.cards.map((c, i) => (i === 0 ? { ...c, archived: true, archivedAt: Date.now() } : c)),
    counts: { ...base.counts, archived: 1 }
  }
  const host = mockHost({ requests: { 'board.get': () => snap } })

  panel = await mount(panelModule, { host })
  assert.equal(findScrollBox(panel.tree(), 200, 'y'), false)

  await panel.press({ role: 'button', text: /已关闭 1 条/ })
  assert.ok(panel.find({ role: 'button', text: /恢复/ }))
  assert.ok(findScrollBox(panel.tree(), 200, 'y'))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('card subtitle drops the duplicated workspace name when the title falls back to the Bot name', async () => {
  const base = manyDoneSnapshot(1, 20)
  const botCard = { ...base.cards[0], title: '日常协作助手', workspace: '日常协作助手', agent: 'cursor' }
  const host = mockHost({
    requests: {
      'board.get': () => ({
        ...base,
        cards: [botCard],
        counts: { review: 0, working: 0, done: 1, archived: 0 }
      })
    }
  })

  panel = await mount(panelModule, { host })

  // Title is drawn once; the subtitle only carries the Agent, never `日常协作助手 / Cursor`.
  assert.equal(panel.find({ text: /日常协作助手 \/ Cursor/ }), null)
  assert.ok(panel.find({ text: /^Cursor$/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('Bot cards show 来自 <Bot> once and keep workspace only when it differs from the Bot name', async () => {
  const base = sampleSnapshot(20)
  const botSameWorkspace = {
    ...base.cards[0],
    id: 'c-bot-review',
    agent: 'claude',
    workspace: '北极星开发助手',
    title: '报表联动',
    botName: '北极星开发助手'
  }
  const botOtherWorkspace = {
    ...base.cards[1],
    id: 'c-bot-working',
    agent: 'claude',
    workspace: 'sample-service',
    title: '示例接口排查',
    botName: '北极星开发助手'
  }
  const botDone = {
    ...base.cards[2],
    id: 'c-bot-done',
    agent: 'claude',
    workspace: '北极星开发助手',
    title: '巡检验收',
    botName: '北极星开发助手'
  }
  const botArchived = {
    ...base.cards[2],
    id: 'c-bot-archived',
    agent: 'cursor',
    workspace: '北极星开发助手',
    title: '已关闭旧任务',
    botName: '北极星开发助手',
    archived: true,
    archivedAt: Date.now() - 10_000
  }
  const ordinary = { ...base.cards[0], id: 'c-ordinary' }
  const snap: BoardSnapshot = {
    ...base,
    cards: [botSameWorkspace, botOtherWorkspace, botDone, botArchived, ordinary],
    counts: { review: 2, working: 1, done: 2, archived: 1 }
  }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  const sameWorkspaceSubtitles = panel.findAll({ text: /^来自 北极星开发助手 \/ Claude$/ })
  assert.equal(sameWorkspaceSubtitles.length, 2)
  for (const node of sameWorkspaceSubtitles) {
    assert.equal(node.props.truncate, true)
  }
  const otherWorkspaceSubtitle = panel.find({ text: /sample-service \/ 来自 北极星开发助手 \/ Claude/ })
  assert.ok(otherWorkspaceSubtitle)
  assert.equal(otherWorkspaceSubtitle!.props.truncate, true)
  assert.equal(panel.find({ text: /北极星开发助手 \/ 来自 北极星开发助手/ }), null)
  assert.ok(panel.find({ text: /^前端改版 \/ Antigravity$/ }))
  const boardHighlights = panel.findAll({ text: '来自 北极星开发助手' })
  assert.equal(boardHighlights.length, 3)
  for (const node of boardHighlights) {
    assert.equal(node.type, 'Text')
    assert.equal(node.props.tone, 'accent')
    assert.equal(node.props.weight, 'semibold')
  }
  const workspaceNodes = panel.findAll({ text: 'sample-service /' })
  assert.equal(workspaceNodes.length, 1)
  assert.equal(workspaceNodes[0].props.muted, true)
  assert.equal(workspaceNodes[0].props.tone, undefined)
  const agentNodes = panel.findAll({ text: '/ Claude' })
  assert.ok(agentNodes.length > 0)
  for (const node of agentNodes) {
    assert.equal(node.props.muted, true)
    assert.equal(node.props.tone, undefined)
  }

  await panel.press({ role: 'button', text: /已关闭 1 条/ })
  assert.ok(panel.find({ text: /^来自 北极星开发助手 \/ Cursor$/ }))
  const allHighlights = panel.findAll({ text: '来自 北极星开发助手' })
  assert.equal(allHighlights.length, 4)
  for (const node of allHighlights) {
    assert.equal(node.props.tone, 'accent')
    assert.equal(node.props.weight, 'semibold')
  }

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('ordinary rows keep muted 工作区 / Agent subtitles without Bot highlighting and truncate long lines', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => sampleSnapshot() } }) })

  const reviewSubtitle = panel.find({ text: '前端改版 / Antigravity' })
  const workingSubtitle = panel.find({ text: '后端接口服务 / Codex' })
  const doneSubtitle = panel.find({ text: '运维脚本 / Claude' })

  for (const subtitle of [reviewSubtitle, workingSubtitle, doneSubtitle]) {
    assert.ok(subtitle)
    assert.equal(subtitle!.props.muted, true)
    assert.equal(subtitle!.props.tone, undefined)
    assert.equal(subtitle!.props.weight, undefined)
    assert.equal(subtitle!.props.truncate, true)
  }
  assert.ok(panel.find({ text: /已运行/ }))
  assert.equal(panel.findAll({ text: /^来自 / }).length, 0)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

function workingSnapshot(cardOverrides: Record<string, unknown> = {}): BoardSnapshot {
  const base = sampleSnapshot()
  const working = { ...base.cards[1], ...cardOverrides }
  return {
    ...base,
    cards: [working],
    counts: { review: 0, working: 1, done: 0, archived: 0 }
  }
}

test('working card shows 已运行 from the stable stateStartedAt instead of a jittering 几秒前', async () => {
  const startedAt = Date.now() - 125_000
  const snap = workingSnapshot({ stateStartedAt: startedAt, updatedAt: Date.now() - 2000 })
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  assert.ok(panel.find({ text: '已运行' }), 'working card renders the 已运行 duration label')
  // The duration is derived from stateStartedAt (2m), never from the heartbeat updatedAt ("几秒前").
  const duration = panel.find({ type: 'RelativeTime' })
  assert.ok(duration)
  assert.equal(duration!.props.at, startedAt)
  assert.ok(duration!.text.includes('2m'), `expected a 2m duration, got: ${duration!.text}`)
  assert.equal(panel.find({ text: /几秒前/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('working card falls back to updatedAt when stateStartedAt is missing', async () => {
  const updatedAt = Date.now() - 65_000
  const snap = workingSnapshot({ stateStartedAt: null, updatedAt })
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  assert.ok(panel.find({ text: '已运行' }), 'working card still renders 已运行 from updatedAt')
  const duration = panel.find({ type: 'RelativeTime' })
  assert.ok(duration)
  assert.equal(duration!.props.at, updatedAt)
  assert.ok(duration!.text.includes('1m'), `expected a 1m duration, got: ${duration!.text}`)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('移出会话中心 is kept in the more menu, calls card.remove, and shows the removal notice', async () => {
  const base = sampleSnapshot()
  const snap: BoardSnapshot = {
    ...base,
    cards: [base.cards[0]],
    workspaces: [base.workspaces[0]],
    counts: { review: 1, working: 0, done: 0, archived: 0 }
  }
  let removedId: string | null = null
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.remove': (input: unknown) => {
        const { id } = input as { id: string }
        removedId = id
        return {
          ok: true,
          message: '已移出会话中心',
          snapshot: { ...snap, cards: [], counts: { review: 0, working: 0, done: 0, archived: 0 } }
        }
      }
    }
  })
  panel = await mount(panelModule, { host })

  assert.equal(panel.find({ role: 'button', text: /移出会话中心/ }), null)
  await panel.press({ role: 'button', label: '更多操作：首页导航改版' })
  assert.ok(panel.find({ role: 'button', text: /移出会话中心/ }))
  await panel.press({ role: 'button', text: /移出会话中心/ })
  assert.equal(removedId, 'c-review')
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.ok(panel.find({ text: /已移出会话中心/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('working card toggles 后续关注 via card.follow and reflects the persisted state', async () => {
  const base = sampleSnapshot()
  let followCalls: { id: string; followed: boolean }[] = []
  const host = mockHost({
    requests: {
      'board.get': () => base,
      'card.follow': (input: unknown) => {
        const { id, followed } = input as { id: string; followed: boolean }
        followCalls.push({ id, followed })
        const snapshot: BoardSnapshot = {
          ...base,
          cards: base.cards.map((c) => (c.id === id ? { ...c, followed } : c))
        }
        return {
          ok: true,
          message: followed ? '已设为「后续关注」，跑完后将进入「待我审查」' : '已取消「后续关注」，跑完后不会进入「待我审查」',
          snapshot
        }
      }
    }
  })
  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ role: 'button', text: /后续关注/ }))
  await panel.press({ role: 'button', text: /后续关注/ })
  assert.deepEqual(followCalls, [{ id: 'c-working', followed: true }])
  const followedButton = panel.find({ role: 'button', text: /已关注 · 取消/ })
  assert.ok(followedButton)
  assert.ok(String(followedButton!.props.tooltip).includes('点击取消关注'))
  assert.ok(panel.find({ text: /跑完后将进入/ }))

  await panel.press({ role: 'button', text: /已关注 · 取消/ })
  assert.deepEqual(followCalls, [
    { id: 'c-working', followed: true },
    { id: 'c-working', followed: false }
  ])
  assert.ok(panel.find({ role: 'button', text: /后续关注/ }))
  assert.ok(panel.find({ text: /跑完后不会进入/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('switches inbox tabs locally without refetching, persisting, or mixing row sets', async () => {
  let boardCalls = 0
  const host = mockHost({
    requests: {
      'board.get': () => {
        boardCalls += 1
        return sampleSnapshot()
      }
    }
  })
  panel = await mount(panelModule, { host })

  const persistedBefore = JSON.stringify(panel.persisted)
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'all')
  assert.ok(linearText(activeTabOf(panel)).includes('首页导航改版'))

  await panel.select({ type: 'Tabs' }, 'working')
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'working')
  let activeText = linearText(activeTabOf(panel))
  assert.ok(activeText.includes('自动化部署流水线重构'))
  assert.equal(activeText.includes('首页导航改版'), false)
  assert.equal(activeText.includes('日志采集与告警复测'), false)

  await panel.select({ type: 'Tabs' }, 'review')
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'review')
  activeText = linearText(activeTabOf(panel))
  assert.ok(activeText.includes('首页导航改版'))
  assert.equal(activeText.includes('自动化部署流水线重构'), false)
  assert.equal(activeText.includes('日志采集与告警复测'), false)

  await panel.select({ type: 'Tabs' }, 'recent')
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'recent')
  activeText = linearText(activeTabOf(panel))
  assert.ok(activeText.includes('日志采集与告警复测'))
  assert.equal(activeText.includes('自动化部署流水线重构'), false)
  assert.equal(activeText.includes('首页导航改版'), false)

  await panel.select({ type: 'Tabs' }, 'all')
  assert.equal(boardCalls, 1)
  assert.equal(JSON.stringify(panel.persisted), persistedBefore)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('review rows hide secondary actions until requested and preserve full text, reply, open, and removal', async () => {
  const base = sampleSnapshot(20)
  let current: BoardSnapshot = {
    ...base,
    cards: [base.cards[0]],
    workspaces: [base.workspaces[0]],
    counts: { review: 1, working: 0, done: 0, archived: 0 }
  }
  const calls: {
    detail: string | null
    open: string | null
    reply: { id: string; text: string } | null
    remove: string | null
  } = { detail: null, open: null, reply: null, remove: null }
  const host = mockHost({
    requests: {
      'board.get': () => current,
      'card.detail': (input: unknown) => {
        const { id } = input as { id: string }
        calls.detail = id
        return { ok: true, text: '## 完整回复\n\n所有细节已核对。' }
      },
      'card.open': (input: unknown) => {
        const { id } = input as { id: string }
        calls.open = id
        return { ok: true }
      },
      'card.reply': (input: unknown) => {
        const { id, text } = input as { id: string; text: string }
        calls.reply = { id, text }
        current = {
          ...current,
          cards: current.cards.map((card) =>
            card.id === id
              ? {
                  ...card,
                  bucket: 'working',
                  reviewSinceAt: null,
                  stateStartedAt: Date.now(),
                  updatedAt: Date.now()
                }
              : card
          ),
          counts: { review: 0, working: 1, done: 0, archived: 0 }
        }
        return { ok: true, snapshot: current }
      },
      'card.remove': (input: unknown) => {
        const { id } = input as { id: string }
        calls.remove = id
        current = {
          ...current,
          cards: [],
          counts: { review: 0, working: 0, done: 0, archived: 0 }
        }
        return { ok: true, message: '已移出会话中心', snapshot: current }
      }
    }
  })
  panel = await mount(panelModule, { host })

  const openButton = panel.find({ role: 'button', text: '去查看' })
  assert.ok(openButton, '去查看 is visible without opening the more tray')
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 1)
  assert.equal(panel.find({ role: 'button', text: /看全文/ }), null)
  assert.equal(panel.find({ role: 'button', text: /回复/ }), null)
  assert.equal(panel.find({ role: 'button', text: /移出会话中心/ }), null)
  assert.equal(panel.find({ type: 'Input' }), null)
  assert.equal(panel.find({ type: 'Markdown' }), null)

  await panel.press({ role: 'button', label: '更多操作：首页导航改版' })
  for (const action of ['回复', '看全文', '移出会话中心']) {
    assert.ok(panel.find({ role: 'button', text: action }), `${action} available in the action tray`)
  }
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 1, 'no duplicate 去查看 in the more tray')

  await panel.press({ role: 'button', text: /看全文/ })
  assert.equal(calls.detail, 'c-review')
  const markdown = panel.find({ type: 'Markdown' })
  assert.ok(markdown)
  assert.equal(markdown!.props.content, '## 完整回复\n\n所有细节已核对。')
  await panel.press({ role: 'button', text: /收起摘要/ })
  assert.equal(panel.find({ type: 'Markdown' }), null)

  await panel.press({ role: 'button', text: '去查看' })
  assert.equal(calls.open, 'c-review')

  if (!panel.find({ role: 'button', text: /移出会话中心/ })) {
    await panel.press({ role: 'button', label: '更多操作：首页导航改版' })
  }
  await panel.press({ role: 'button', text: '回复' })
  assert.ok(panel.find({ label: '快捷回复' }))
  await panel.type({ label: '快捷回复' }, '请补充集成测试', { submit: true })
  assert.deepEqual(calls.reply, { id: 'c-review', text: '请补充集成测试' })
  assert.equal(panel.find({ type: 'Input' }), null)
  assert.ok(panel.find({ text: /首页导航改版/ }))

  let removeButton = panel.find({ role: 'button', text: /移出会话中心/ })
  if (!removeButton) {
    await panel.press({ role: 'button', label: '更多操作：首页导航改版' })
    removeButton = panel.find({ role: 'button', text: /移出会话中心/ })
  }
  assert.ok(removeButton)
  await panel.press({ role: 'button', text: /移出会话中心/ })
  assert.equal(calls.remove, 'c-review')
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.ok(panel.find({ text: /已移出会话中心/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('needs-decision rows lead with 去处理 and keep reply and full text in the more tray', async () => {
  const base = sampleSnapshot(20)
  const decision = { ...base.cards[0], rawState: 'waiting', needsDecision: true }
  let openedId: string | null = null
  const snap: BoardSnapshot = {
    ...base,
    cards: [decision],
    counts: { review: 1, working: 0, done: 0, archived: 0 }
  }
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.open': (input: unknown) => {
        openedId = (input as { id: string }).id
        return { ok: true }
      }
    }
  })
  panel = await mount(panelModule, { host })

  const decisionCallout = panel.find({ type: 'Callout' })
  assert.ok(decisionCallout)
  assert.equal(decisionCallout!.props.tone, 'danger')
  assert.equal(decisionCallout!.props.title, '需你拍板')
  assert.equal(decisionCallout!.props.icon, 'warning')
  assert.ok(panel.find({ text: '助手已停下等待你的决定，请先到对话中处理。' }))
  assert.ok(panel.find({ role: 'button', text: /去处理/ }))
  assert.equal(panel.find({ role: 'button', text: /确认完成/ }), null)
  assert.equal(panel.find({ role: 'button', text: '去查看' }), null)
  await panel.press({ role: 'button', text: /去处理/ })
  assert.equal(openedId, 'c-review')

  const more = panel.find({ role: 'button', label: '更多操作：首页导航改版' })
  assert.ok(more)
  assert.ok(String(more!.props.tooltip).includes('回复'))
  assert.ok(String(more!.props.tooltip).includes('看全文'))
  assert.equal(String(more!.props.tooltip).includes('去查看'), false)
  await panel.press({ role: 'button', label: '更多操作：首页导航改版' })
  for (const action of ['回复', '看全文', '移出会话中心']) {
    assert.ok(panel.find({ role: 'button', text: action }))
  }
  assert.equal(panel.find({ role: 'button', text: '去查看' }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('recent rows show a visible text 去查看 next to 更多 while keeping secondary actions in the tray', async () => {
  const base = sampleSnapshot()
  const done = base.cards[2]
  let current: BoardSnapshot = {
    ...base,
    cards: [done],
    workspaces: [base.workspaces[0]],
    counts: { review: 0, working: 0, done: 1, archived: 0 }
  }
  let openedId: string | null = null
  let reopenedId: string | null = null
  const host = mockHost({
    requests: {
      'board.get': () => current,
      'card.open': (input: unknown) => {
        openedId = (input as { id: string }).id
        return { ok: true }
      },
      'card.reopen': (input: unknown) => {
        const { id } = input as { id: string }
        reopenedId = id
        current = {
          ...current,
          cards: current.cards.map((card) =>
            card.id === id
              ? {
                  ...card,
                  bucket: 'review',
                  reviewSinceAt: Date.now(),
                  completedAt: null
                }
              : card
          ),
          counts: { review: 1, working: 0, done: 0, archived: 0 }
        }
        return { ok: true, snapshot: current }
      }
    }
  })
  panel = await mount(panelModule, { host })

  const open = panel.find({ role: 'button', text: '去查看' })
  assert.ok(open)
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 1)
  assert.equal(panel.find({ role: 'button', label: '去查看：日志采集与告警复测' }), null)
  for (const secondary of ['移回待审', '移出会话中心', '彻底关闭']) {
    assert.equal(panel.find({ role: 'button', text: secondary }), null)
  }
  await panel.press({ role: 'button', text: '去查看' })
  assert.equal(openedId, 'c-done')

  await panel.press({ role: 'button', label: '更多操作：日志采集与告警复测' })
  for (const secondary of ['移回待审', '移出会话中心', '彻底关闭']) {
    assert.ok(panel.find({ role: 'button', text: secondary }))
  }
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 1, 'no duplicate 去查看 in the more tray')
  await panel.press({ role: 'button', text: /移回待审/ })
  assert.equal(reopenedId, 'c-done')
  assert.ok(panel.find({ role: 'tab', label: '待我审查 1' }))
  assert.ok(panel.find({ role: 'tab', label: '最近完成 0' }))
  assert.ok(panel.find({ role: 'button', text: /确认完成/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('working, review, recent, and archived rows each expose one visible 去查看 button adjacent to 更多', async () => {
  const base = sampleSnapshot()
  const [reviewCard, workingCard, doneCard] = base.cards
  const archivedCard = {
    ...doneCard,
    id: 'c-archived',
    title: '已关闭的巡检记录',
    archived: true,
    archivedAt: Date.now() - 5 * 60 * 1000
  }
  const current: BoardSnapshot = {
    ...base,
    cards: [workingCard, reviewCard, doneCard, archivedCard],
    counts: { review: 1, working: 1, done: 2, archived: 1 }
  }
  const opened: string[] = []
  const completed: string[] = []
  const removed: string[] = []
  const host = mockHost({
    requests: {
      'board.get': () => current,
      'card.open': (input: unknown) => {
        opened.push((input as { id: string }).id)
        return { ok: true }
      },
      'card.complete': (input: unknown) => {
        completed.push((input as { id: string }).id)
        return { ok: true, snapshot: current }
      },
      'card.remove': (input: unknown) => {
        removed.push((input as { id: string }).id)
        return { ok: true, message: '已移出会话中心', snapshot: current }
      }
    }
  })
  panel = await mount(panelModule, { host })

  await panel.press({ role: 'button', text: /已关闭 1 条/ })
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 4)

  for (const [title, expectedControls] of [
    ['自动化部署流水线重构', ['后续关注', '去查看', '更多']],
    ['首页导航改版', ['确认完成', '去查看', '更多']],
    ['日志采集与告警复测', ['去查看', '更多']],
    ['已关闭的巡检记录', ['恢复', '去查看', '更多']]
  ] as const) {
    const controls = rowControlLabels(panel.tree(), title)
    assert.equal(
      controls.join(' | '),
      expectedControls.join(' | '),
      `${title} controls should keep 去查看 next to 更多`
    )
  }

  for (const button of panel.findAll({ role: 'button', text: '去查看' })) {
    await panel.press(button)
  }
  assert.deepEqual(new Set(opened), new Set(['c-working', 'c-review', 'c-done', 'c-archived']))
  assert.deepEqual(completed, [])
  assert.deepEqual(removed, [])

  // The more tray never repeats the 去查看 action.
  await panel.press({ role: 'button', label: '更多操作：已关闭的巡检记录' })
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 4)
  assert.ok(panel.find({ role: 'button', text: /移出会话中心/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('a live snapshot with recentCompletedLimit 0 returns a locally selected 最近完成 view to 全部', async () => {
  panel = await mount(panelModule, {
    host: mockHost({ requests: { 'board.get': () => sampleSnapshot() } })
  })

  await panel.select({ type: 'Tabs' }, 'recent')
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'recent')

  await panel.post('board.changed', sampleSnapshot(0))
  assert.equal(panel.find({ type: 'Tabs' })!.props.value, 'all')
  assert.equal(panel.find({ role: 'tab', label: /最近完成/ }), null)
  assert.ok(linearText(activeTabOf(panel)).includes('首页导航改版'))
  assert.equal(linearText(activeTabOf(panel)).includes('日志采集与告警复测'), false)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})
