import { assert, describe, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import {
  applyBotChatTitles,
  applyWorktreeHierarchy,
  bareSessionId,
  buildWorktreeCompletedArgs,
  extractSessionIdFromPaneKey,
  findChatElementInTree,
  findChatElementsInTree,
  formatSessionRef,
  isBotChatTitleCacheFresh,
  isOrcaWorkerPreamble,
  normalizeWorktreeSelector,
  parseBotChatTitles,
  parseDelegatedLaunchPrompt,
  parseInterAgentPrompt,
  parseWorkerCoordinatorSessionId,
  shouldFallbackToNextClickCandidate,
  shouldRetryClickWithRestoreWindow
} from './orcaCli'
import {
  collectDispatchLinkProbeTasks,
  extractIncarnationSessionId,
  isSupervisedWorkerRowRunning,
  isSupervisedWorkerRowSettled,
  parseWorkerDispatchLink,
  workerSessionIdFromRow
} from './dispatchLinks'
import {
  archiveCard,
  buildCards,
  compactReply,
  computeRunningSubtasksByParent,
  emptyStore,
  hashText,
  isBotSideChatSession,
  isSubtaskSession,
  isWorkerSubtaskSession,
  markCardDone,
  markCardWorking,
  markStoredCardDone,
  normalizeStore,
  parseHiddenWorkspaces,
  reconcileSessions,
  removeCardFromBoard,
  reopenCardToReview,
  reopenStoredCardToReview,
  setCardFollowed,
  snapshotFromSession,
  STORAGE_SOFT_LIMIT_BYTES,
  storeSerializedByteLength,
  trimStoreForStorage,
  unarchiveCard,
  type PersistedReviewStore,
  type StoredSessionRecord
} from './state'

/** Seeds every listed conversation as an already「后续关注」record, preserving legacy flows. */
function followedStore(
  sessions: LiveSession[],
  now = 1000,
  base: PersistedReviewStore = emptyStore(),
  bucket: 'working' | 'done' | 'review' = 'working'
): PersistedReviewStore {
  const records: Record<string, StoredSessionRecord> = { ...base.records }
  for (const s of sessions) {
    if (records[s.id]) continue
    const replyHash = hashText(s.lastAssistantMessage)
    records[s.id] = {
      id: s.id,
      bucket,
      snapshot: snapshotFromSession({
        ...s,
        rawState: bucket === 'working' ? 'working' : 'done',
        lastAssistantMessage: bucket === 'working' ? '' : s.lastAssistantMessage
      }),
      lastRawState: bucket === 'working' ? 'working' : 'done',
      lastUpdatedAt: s.updatedAt,
      lastReplyHash: replyHash,
      reviewSinceAt: bucket === 'review' ? s.updatedAt : null,
      completedAt: bucket === 'done' ? now : null,
      completedTurnAt: bucket === 'done' ? s.updatedAt : null,
      completedReplyHash: bucket === 'done' ? replyHash : null,
      followed: true,
      lastSeenAt: now
    }
  }
  return { ...base, bootstrapped: true, delegationMigrationV3: true, records }
}

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'sess-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: '后端接口服务',
    repo: 'acme-platform',
    paneKey: 'pane-1',
    title: '登录鉴权中间件重构',
    lastAssistantMessage: '方案已写完，请审查。',
    updatedAt: 1000,
    ...overrides
  }
}

describe('review state machine', () => {
  test('first run tracks running and waiting sessions while leaving unfollowed idle done chats off the board', () => {
    const res = reconcileSessions(
      emptyStore(),
      [
        session({ id: 'old-done', rawState: 'done', updatedAt: 100 }),
        session({ id: 'active-work', rawState: 'working', updatedAt: 200 }),
        session({ id: 'needs-me', rawState: 'waiting', updatedAt: 300 })
      ],
      { now: 500, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(res.store.bootstrapped, true)
    assert.equal(res.store.records['old-done'], undefined)
    assert.equal(res.store.records['active-work'].bucket, 'working')
    assert.equal(res.store.records['active-work'].followed, false)
    assert.equal(res.store.records['needs-me'].bucket, 'review')
    assert.equal(res.newlyInReview.length, 0)
  })

  test('working -> done enters review only after 后续关注 and stays there across refreshes', () => {
    const sWorking = session({ id: 'task-1', rawState: 'working', updatedAt: 1000, lastAssistantMessage: '' })
    const step1 = reconcileSessions(emptyStore(), [sWorking], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(step1.store.records['task-1'].bucket, 'working')
    assert.equal(step1.store.records['task-1'].followed, false)

    // Unfollowed run finishes -> disappears completely (no record, no notification).
    const sReplied = session({ id: 'task-1', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '已完成初稿' })
    const unfollowed = reconcileSessions(step1.store, [sReplied], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(unfollowed.store.records['task-1'], undefined)
    assert.equal(unfollowed.newlyInReview.length, 0)

    // A new run starts, user clicks「后续关注」-> finishing enters persistent review.
    const sRun2 = session({ id: 'task-1', rawState: 'working', updatedAt: 2500, lastAssistantMessage: '' })
    const rerun = reconcileSessions(unfollowed.store, [sRun2], { now: 2500, seedExistingDoneOnFirstRun: true })
    assert.equal(rerun.store.records['task-1'].bucket, 'working')
    assert.equal(rerun.store.records['task-1'].followed, false)
    const followed = setCardFollowed(rerun.store, 'task-1', true, sRun2, 2600)
    const sReplied2 = session({ id: 'task-1', rawState: 'done', updatedAt: 3000, lastAssistantMessage: '已完成二稿' })
    const step2 = reconcileSessions(followed, [sReplied2], { now: 3000, seedExistingDoneOnFirstRun: true })
    assert.equal(step2.store.records['task-1'].bucket, 'review')
    assert.equal(step2.store.records['task-1'].followed, true)
    assert.equal(step2.newlyInReview.length, 1)

    // Subsequent refreshes never auto-clear review.
    const step3 = reconcileSessions(step2.store, [sReplied2], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(step3.store.records['task-1'].bucket, 'review')
    assert.equal(step3.newlyInReview.length, 0)
  })

  test('manual done persists until a newer reply arrives or user reopens', () => {
    const s1 = session({ id: 'task-2', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '第一版回复' })
    const seeded = reconcileSessions(followedStore([s1], 1500), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    assert.equal(seeded.store.records['task-2'].bucket, 'review')

    const doneStore = markCardDone(seeded.store, s1, 3000)
    assert.equal(doneStore.records['task-2'].bucket, 'done')

    // Same reply stays done.
    const stillDone = reconcileSessions(doneStore, [s1], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(stillDone.store.records['task-2'].bucket, 'done')

    // New reply automatically wakes back into review.
    const s2 = session({ id: 'task-2', rawState: 'done', updatedAt: 5000, lastAssistantMessage: '第二版修改已完成' })
    const backToReview = reconcileSessions(stillDone.store, [s2], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(backToReview.store.records['task-2'].bucket, 'review')
    assert.equal(backToReview.newlyInReview.length, 1)

    // Manual complete then manual reopen.
    const doneAgain = markCardDone(backToReview.store, s2, 6000)
    const reopened = reopenCardToReview(doneAgain, s2, 7000)
    assert.equal(reopened.records['task-2'].bucket, 'review')
  })

  test('archiveCard keeps a completed card out of 最近完成 until a new reply arrives', () => {
    const s1 = session({ id: 'task-arch', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '第一版回复' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const doneStore = markCardDone(init.store, s1, 3000)
    const archived = archiveCard(doneStore, s1, 4000)

    const rec = archived.records['task-arch']
    assert.equal(rec.bucket, 'done')
    assert.equal(rec.archivedAt, 4000)
    assert.equal(rec.completedAt, 3000)
    // Archive must not disturb the completion fingerprint used by the next reconcile.
    assert.equal(rec.completedTurnAt, doneStore.records['task-arch'].completedTurnAt)
    assert.equal(rec.completedReplyHash, doneStore.records['task-arch'].completedReplyHash)

    // Repeated reconcile of the same session with no new reply keeps the archive marker.
    const stillArchived = reconcileSessions(archived, [s1], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(stillArchived.store.records['task-arch'].bucket, 'done')
    assert.equal(stillArchived.store.records['task-arch'].archivedAt, 4000)
    assert.equal(stillArchived.newlyInReview.length, 0)

    // A brand-new reply wakes it back into review and clears the archive marker.
    const s2 = session({ id: 'task-arch', rawState: 'done', updatedAt: 6000, lastAssistantMessage: '第二版回复' })
    const backToReview = reconcileSessions(stillArchived.store, [s2], { now: 6000, seedExistingDoneOnFirstRun: true })
    assert.equal(backToReview.store.records['task-arch'].bucket, 'review')
    assert.equal(backToReview.store.records['task-arch'].archivedAt, null)
    assert.equal(backToReview.newlyInReview.length, 1)
  })

  test('unarchiveCard restores an archived done card into 最近完成 without touching completion fingerprint', () => {
    const s1 = session({ id: 'task-undo', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '回复内容' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const archived = archiveCard(markCardDone(init.store, s1, 3000), s1, 4000)
    assert.equal(archived.records['task-undo'].archivedAt, 4000)

    const restored = unarchiveCard(archived, 'task-undo', 5000)
    assert.equal(restored.records['task-undo'].archivedAt, null)
    assert.equal(restored.records['task-undo'].bucket, 'done')
    assert.equal(restored.records['task-undo'].completedAt, 3000)
    assert.equal(restored.records['task-undo'].lastSeenAt, 5000)

    // Unknown ids are a no-op.
    assert.deepEqual(unarchiveCard(restored, 'missing-id', 6000), restored)
  })

  test('buildCards exposes archived flags and counts archived done cards without dropping them', () => {
    const sessions = [
      session({ id: 'keep', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '保留' }),
      session({ id: 'closed', rawState: 'done', updatedAt: 3000, lastAssistantMessage: '关闭' })
    ]
    const init = reconcileSessions(followedStore(sessions, 2500, emptyStore(), 'done'), sessions, {
      now: 3000,
      seedExistingDoneOnFirstRun: true
    })
    const archivedStore = archiveCard(init.store, sessions[1], 4000)
    const { cards, counts } = buildCards(archivedStore, sessions, [])

    assert.equal(cards.length, 2)
    const closed = cards.find((c) => c.id === 'closed')!
    assert.equal(closed.archived, true)
    assert.equal(closed.archivedAt, 4000)
    const kept = cards.find((c) => c.id === 'keep')!
    assert.equal(kept.archived, false)
    assert.equal(kept.archivedAt, null)
    assert.equal(counts.done, 2)
    assert.equal(counts.archived, 1)
  })

  test('Bot home chats enter the board like ordinary main conversations while ordinary Bot and workspace sessions stay unchanged', () => {
    const sessions = [
      session({
        id: 'bot-home',
        botName: '知识学习助手',
        workspace: '知识学习助手',
        repo: 'Bots',
        title: '主聊天',
        rawState: 'done',
        updatedAt: 2000,
        lastAssistantMessage: '常驻主聊天'
      }),
      session({
        id: 'bot-normal',
        botName: '日常协作助手',
        workspace: '日常协作助手',
        repo: 'Bots',
        title: '报表联动收尾',
        rawState: 'done',
        updatedAt: 2500,
        lastAssistantMessage: '普通 Bot 对话'
      }),
      session({ id: 'normal', rawState: 'done', updatedAt: 3000, lastAssistantMessage: '普通会话' })
    ]
    const homeSessions = [{ ...sessions[0], id: 'bot-home-marked', isBotHomeChat: true }, sessions[1], sessions[2]]
    const rec = reconcileSessions(followedStore(homeSessions, 2500, emptyStore(), 'done'), homeSessions, {
      now: 3000,
      seedExistingDoneOnFirstRun: true
    })
    const { cards, counts, workspaces } = buildCards(rec.store, homeSessions, [])

    assert.equal(rec.store.records['bot-home-marked'].bucket, 'done')
    assert.equal(cards.find((c) => c.id === 'bot-home-marked')!.botHome, true)
    assert.equal(cards.find((c) => c.id === 'bot-home-marked')!.botName, '知识学习助手')
    assert.equal(cards.find((c) => c.id === 'bot-normal')!.botName, '日常协作助手')
    assert.equal(cards.find((c) => c.id === 'normal')!.botName, undefined)
    assert.equal(counts.done, 3)
    assert.equal(workspaces.some((w) => w.name === '知识学习助手'), true)
    assert.equal(workspaces.some((w) => w.name === '日常协作助手'), true)
  })

  test('Bot home live sessions reconcile normally and persisted home records are kept', () => {
    const home = session({
      id: 'bot-home-old',
      botName: '知识学习助手',
      workspace: '知识学习助手',
      repo: 'Bots',
      title: '主聊天',
      rawState: 'done',
      updatedAt: 1500,
      lastAssistantMessage: '旧主聊天回复'
    })
    const persistedHomeStore = markCardDone(emptyStore(), home, 1600)
    assert.ok(persistedHomeStore.records['bot-home-old'])

    const homeNow = {
      ...home,
      isBotHomeChat: true,
      rawState: 'waiting' as const,
      updatedAt: 2000,
      lastAssistantMessage: '主聊天新回复'
    }
    const normal = session({ id: 'normal', rawState: 'done', updatedAt: 2500, lastAssistantMessage: '普通会话回复' })
    const rec = reconcileSessions(followedStore([normal], 2000, persistedHomeStore), [homeNow, normal], {
      now: 3000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(rec.store.records['bot-home-old'].bucket, 'review')
    assert.equal(rec.newlyInReview.some((s) => s.id === 'bot-home-old'), true)
    assert.equal(rec.store.records['normal'].bucket, 'review')

    const archivedHome = { ...home, id: 'bot-home-archived', isBotHomeChat: true }
    const archivedStore = archiveCard(markCardDone(emptyStore(), archivedHome, 1700), 'bot-home-archived', 1800)
    assert.ok(archivedStore.records['bot-home-archived'].archivedAt)
    const kept = reconcileSessions(archivedStore, [], { now: 20_000, seedExistingDoneOnFirstRun: true })
    assert.equal(kept.store.records['bot-home-archived'].archivedAt, 1800)
    const keptCards = buildCards(kept.store, [], []).cards
    assert.equal(keptCards.length, 1)
    assert.equal(keptCards[0].id, 'bot-home-archived')
    assert.equal(keptCards[0].archived, true)
    assert.equal(keptCards[0].botHome, true)

    // First-run bootstrap still records that Orca was reachable; a later ordinary reply enters review.
    const onlyHomeFirstRun = reconcileSessions(emptyStore(), [{ ...home, isBotHomeChat: true }], {
      now: 1000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(onlyHomeFirstRun.store.bootstrapped, true)
    assert.deepEqual(onlyHomeFirstRun.store.records, {})
    assert.equal(onlyHomeFirstRun.newlyInReview.length, 0)
    const later = reconcileSessions(followedStore([normal], 3500, onlyHomeFirstRun.store), [normal], {
      now: 4000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(later.store.records['normal'].bucket, 'review')
  })

  test('buildCards propagates botName from live sessions and persisted snapshots', () => {
    const liveBot = session({
      id: 'bot-live',
      botName: '北极星开发助手',
      workspace: '北极星开发助手',
      repo: 'Bots',
      title: '报表联动',
      rawState: 'done',
      updatedAt: 2000,
      lastAssistantMessage: '已回复'
    })
    const offlineBot = session({
      id: 'bot-offline',
      botName: '北极星排障助手',
      workspace: 'sample-service',
      repo: 'Bots',
      title: '示例接口排查',
      rawState: 'done',
      updatedAt: 1500,
      lastAssistantMessage: '已排查'
    })
    const ordinary = session({ id: 'ordinary', rawState: 'done', updatedAt: 1000, lastAssistantMessage: '普通回复' })
    const init = reconcileSessions(followedStore([liveBot, offlineBot, ordinary], 1500), [liveBot, offlineBot, ordinary], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    const persistedOffline = markCardDone(init.store, offlineBot, 2100)

    const { cards } = buildCards(persistedOffline, [liveBot, ordinary], [])
    assert.equal(cards.find((c) => c.id === 'bot-live')!.botName, '北极星开发助手')
    assert.equal(cards.find((c) => c.id === 'bot-offline')!.botName, '北极星排障助手')
    assert.equal(cards.find((c) => c.id === 'ordinary')!.botName, undefined)
  })

  test('worktree selectors normalize folder and git worktrees for native completion sync', () => {
    const folder = 'folder:18f54b63-3cb2-4b9d-9ee1-fa22bc5aec3c'
    const git = '8f9b97ca-b3dc-43f0-ad52-f6f635a15230::/workspace/orca-session-center-demo'
    assert.equal(normalizeWorktreeSelector(folder), folder)
    assert.equal(normalizeWorktreeSelector(git), `id:${git}`)
    assert.deepEqual(buildWorktreeCompletedArgs(folder), [
      'worktree',
      'set',
      '--worktree',
      folder,
      '--workspace-status',
      'completed',
      '--read',
      '--json'
    ])
    assert.deepEqual(buildWorktreeCompletedArgs(git), [
      'worktree',
      'set',
      '--worktree',
      `id:${git}`,
      '--workspace-status',
      'completed',
      '--read',
      '--json'
    ])
    assert.equal(buildWorktreeCompletedArgs('   '), null)
  })

  test('archive survives repeated reconcile of an agent-reviewed done card and drops on its next reply', () => {
    // Agent-reviewed turns on main conversations (e.g. a session that reported status back to a coordinator)
    // still enter `done` first; the archive marker must survive identical replies and drop on a newer reply.
    const main = session({ id: 'main-arch', rawState: 'working', updatedAt: 1500, lastAssistantMessage: '' })
    const working = reconcileSessions(emptyStore(), [main], { now: 1500, seedExistingDoneOnFirstRun: true }).store
    const reported = session({
      id: 'main-arch',
      rawState: 'done',
      updatedAt: 2000,
      lastAssistantMessage: '已回报主控',
      lastOutgoingAgentReplyAt: 2000
    })
    const step1 = reconcileSessions(working, [reported], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(step1.store.records['main-arch'].bucket, 'done')

    // Rule C rebuilds the record on every poll, but the archive marker must survive identical replies.
    const archived = archiveCard(step1.store, reported, 3000)
    const polled = reconcileSessions(archived, [reported], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(polled.store.records['main-arch'].bucket, 'done')
    assert.equal(polled.store.records['main-arch'].archivedAt, 3000)

    // A newer reply still clears it (and, for a delegated turn, stays out of the human review queue).
    const replied = session({
      id: 'main-arch',
      rawState: 'done',
      updatedAt: 12_000,
      lastAssistantMessage: '补充了回归结果',
      lastOutgoingAgentReplyAt: 12_000
    })
    const afterReply = reconcileSessions(polled.store, [replied], { now: 12_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterReply.store.records['main-arch'].archivedAt, null)
  })

  test('sending a reply moves card back to working and next done enters review', () => {
    const s1 = session({ id: 'task-3', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '初稿完成' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)
    assert.equal(workingStore.records['task-3'].bucket, 'working')

    const s2 = session({ id: 'task-3', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '按反馈改好了' })
    const back = reconcileSessions(workingStore, [s2], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(back.store.records['task-3'].bucket, 'review')
  })

  test('buildCards filters hidden workspaces and prioritizes needs-decision cards', () => {
    const sessions = [
      session({ id: 'a', workspace: '前端改版', rawState: 'done', updatedAt: 5000 }),
      session({ id: 'b', workspace: '前端改版', rawState: 'blocked', updatedAt: 1000 }),
      session({ id: 'c', workspace: '归档项目', rawState: 'done', updatedAt: 9000 })
    ]
    const rec = reconcileSessions(followedStore(sessions, 8000), sessions, { now: 9000, seedExistingDoneOnFirstRun: false })
    const { cards, counts } = buildCards(rec.store, sessions, parseHiddenWorkspaces('归档项目，其他'))
    assert.equal(cards.length, 2)
    assert.equal(cards[0].id, 'b')
    assert.equal(cards[0].needsDecision, true)
    assert.equal(counts.review, 2)
  })

  test('quick-reply grace window prevents premature bounce back to review before Orca flips working', () => {
    const s1 = session({ id: 'task-race', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '旧回复内容' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)

    // 500ms later, Orca CLI still shows old `done` reply -> stays `working`!
    const stalePoll = reconcileSessions(workingStore, [s1], { now: 3500, seedExistingDoneOnFirstRun: true })
    assert.equal(stalePoll.store.records['task-race'].bucket, 'working')
    assert.equal(stalePoll.newlyInReview.length, 0)

    // Once new reply arrives even quickly, immediately moves to `review`.
    const s2 = session({ id: 'task-race', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '新回复内容' })
    const freshPoll = reconcileSessions(stalePoll.store, [s2], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(freshPoll.store.records['task-race'].bucket, 'review')
    assert.equal(freshPoll.newlyInReview.length, 1)
  })

  test('empty cold-boot list does not poison bootstrapped state', () => {
    const cold = reconcileSessions(emptyStore(), [], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(cold.store.bootstrapped, false)

    const hydrated = reconcileSessions(cold.store, [session({ id: 'old-1', rawState: 'done', updatedAt: 500 })], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(hydrated.store.bootstrapped, true)
    assert.equal(hydrated.store.records['old-1'], undefined)
    assert.equal(hydrated.newlyInReview.length, 0)
  })

  test('completed session with missing updatedAt (0) does not resurrect into review', () => {
    const s = session({ id: 'no-ts', rawState: 'done', updatedAt: 0, lastAssistantMessage: '稳定回复' })
    const init = reconcileSessions(emptyStore(), [s], { now: 1000, seedExistingDoneOnFirstRun: false })
    const done = markCardDone(init.store, s, 2000)

    const next = reconcileSessions(done, [s], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(next.store.records['no-ts'].bucket, 'done')
    assert.equal(next.newlyInReview.length, 0)
  })

  test('quick-reply grace expiry restores review quietly without duplicate notification', () => {
    const s1 = session({ id: 'task-exp', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '旧回复' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)

    const afterExpiry = reconcileSessions(workingStore, [s1], { now: 30_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterExpiry.store.records['task-exp'].bucket, 'review')
    assert.equal(afterExpiry.newlyInReview.length, 0)
  })

  test('all running conversations appear automatically (including Bot home) and unfollowed finished chats vanish', () => {
    const running = session({
      id: 'auto-run',
      rawState: 'working',
      updatedAt: 1000,
      stateStartedAt: 900,
      lastAssistantMessage: ''
    })
    const home = session({
      id: 'auto-home',
      rawState: 'working',
      isBotHomeChat: true,
      botName: '助手',
      workspace: '助手',
      repo: 'Bots',
      updatedAt: 1000
    })
    const step1 = reconcileSessions(emptyStore(), [running, home], {
      now: 1000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(step1.store.records['auto-home'].bucket, 'working')
    assert.equal(step1.store.records['auto-home'].followed, false)
    assert.equal(step1.store.records['auto-run'].bucket, 'working')
    assert.equal(step1.store.records['auto-run'].followed, false)
    const cards1 = buildCards(step1.store, [running, home], [])
    assert.deepEqual(
      cards1.cards.map((c) => c.id).sort(),
      ['auto-home', 'auto-run']
    )
    const homeCard1 = cards1.cards.find((c) => c.id === 'auto-home')!
    assert.equal(homeCard1.bucket, 'working')
    assert.equal(homeCard1.botHome, true)
    assert.equal(homeCard1.followed, false)
    assert.equal(cards1.cards.find((c) => c.id === 'auto-run')!.bucket, 'working')
    assert.equal(cards1.counts.working, 2)

    // Finishing without clicking「后续关注」removes the conversation everywhere (including 最近完成/已关闭).
    const finished = session({
      ...running,
      rawState: 'done',
      updatedAt: 2000,
      lastAssistantMessage: '已完成但未关注'
    })
    const homeFinished = { ...home, rawState: 'done' as const, updatedAt: 2000, lastAssistantMessage: '主聊天完成' }
    const step2 = reconcileSessions(step1.store, [finished, homeFinished], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(step2.store.records['auto-run'], undefined)
    assert.equal(step2.store.records['auto-home'], undefined)
    assert.equal(step2.newlyInReview.length, 0)
    const cards2 = buildCards(step2.store, [finished, homeFinished], [])
    assert.equal(cards2.cards.length, 0)
    assert.equal(cards2.counts.done, 0)
    assert.equal(cards2.counts.archived, 0)
  })

  test('后续关注 flag survives child tasks, blocked/waiting flapping, and storage round-trips', () => {
    const running = session({
      id: 'follow-1',
      rawState: 'working',
      stateStartedAt: 1000,
      updatedAt: 1000,
      lastAssistantMessage: ''
    })
    const step0 = reconcileSessions(emptyStore(), [running], { now: 1000, seedExistingDoneOnFirstRun: true })
    let store = setCardFollowed(step0.store, 'follow-1', true, running, 1100)
    assert.equal(store.records['follow-1'].followed, true)

    // Child worker still running while coordinator emits an interim reply -> stays working and keeps the flag.
    const withChild = session({
      ...running,
      rawState: 'done',
      activeChildCount: 2,
      updatedAt: 2000,
      lastAssistantMessage: '子任务进行中'
    })
    store = reconcileSessions(store, [withChild], { now: 2000, seedExistingDoneOnFirstRun: true }).store
    assert.equal(store.records['follow-1'].bucket, 'working')
    assert.equal(store.records['follow-1'].followed, true)

    // Blocked/waiting flapping carries the flag too.
    const blocked = session({ ...running, rawState: 'blocked', updatedAt: 2500 })
    store = reconcileSessions(store, [blocked], { now: 2500, seedExistingDoneOnFirstRun: true }).store
    assert.equal(store.records['follow-1'].bucket, 'review')
    assert.equal(store.records['follow-1'].followed, true)
    const workingAgain = session({ ...running, rawState: 'working', updatedAt: 3000, stateStartedAt: 3000 })
    store = reconcileSessions(store, [workingAgain], { now: 3000, seedExistingDoneOnFirstRun: true }).store
    assert.equal(store.records['follow-1'].bucket, 'working')
    assert.equal(store.records['follow-1'].followed, true)

    // Persisted storage round-trip keeps the flag.
    const normalized = normalizeStore(JSON.parse(JSON.stringify(store)))
    assert.equal(normalized.records['follow-1'].followed, true)

    const finalDone = session({
      ...workingAgain,
      rawState: 'done',
      activeChildCount: 0,
      updatedAt: 4000,
      lastAssistantMessage: '最终总结'
    })
    const res = reconcileSessions(normalized, [finalDone], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(res.store.records['follow-1'].bucket, 'review')
    assert.equal(res.store.records['follow-1'].followed, true)
    assert.equal(res.newlyInReview.length, 1)
  })

  test('cancelling 后续关注 keeps the flag false across flapping and the finished run disappears', () => {
    const running = session({ id: 'cancel-1', rawState: 'working', updatedAt: 1000, lastAssistantMessage: '' })
    let store = reconcileSessions(emptyStore(), [running], { now: 1000, seedExistingDoneOnFirstRun: true }).store
    store = setCardFollowed(store, 'cancel-1', true, running, 1100)
    store = setCardFollowed(store, 'cancel-1', false, running, 1200)
    assert.equal(store.records['cancel-1'].followed, false)

    const withChild = session({ ...running, rawState: 'done', activeChildCount: 1, updatedAt: 2000 })
    store = reconcileSessions(store, [withChild], { now: 2000, seedExistingDoneOnFirstRun: true }).store
    assert.equal(store.records['cancel-1'].bucket, 'working')
    assert.equal(store.records['cancel-1'].followed, false)

    const finished = session({ ...running, rawState: 'done', updatedAt: 3000, lastAssistantMessage: '跑完了' })
    const res = reconcileSessions(store, [finished], { now: 3000, seedExistingDoneOnFirstRun: true })
    assert.equal(res.store.records['cancel-1'], undefined)
    assert.equal(res.newlyInReview.length, 0)
  })

  test('auto-follow covers current and new main runs, keeps worker subtasks off the board, and manual switch preserves followed state', () => {
    const running1 = session({
      id: 'auto-1',
      rawState: 'working',
      updatedAt: 1000,
      stateStartedAt: 1000,
      lastAssistantMessage: '',
      prompt: '第一项任务'
    })
    const manualStore = reconcileSessions(emptyStore(), [running1], {
      now: 1000,
      followMode: 'manual'
    }).store
    assert.equal(manualStore.records['auto-1'].followed, false)

    // Switching to auto covers the currently running main task.
    const auto1 = reconcileSessions(manualStore, [running1], { now: 1100, followMode: 'auto' })
    assert.equal(auto1.store.records['auto-1'].followed, true)
    assert.equal(auto1.store.records['auto-1'].bucket, 'working')

    // Newly running main tasks follow automatically; derived worker subtasks never become cards.
    const running2 = session({
      id: 'auto-2',
      rawState: 'working',
      updatedAt: 1200,
      stateStartedAt: 1200,
      lastAssistantMessage: '',
      prompt: '第二项任务'
    })
    const worker = session({
      id: 'auto-worker',
      rawState: 'working',
      updatedAt: 1200,
      parentSessionId: 'auto-1',
      lastAssistantMessage: '',
      prompt: ''
    })
    const auto2 = reconcileSessions(auto1.store, [running1, running2, worker], {
      now: 1200,
      followMode: 'auto'
    })
    assert.equal(auto2.store.records['auto-1'].followed, true)
    assert.equal(auto2.store.records['auto-2'].followed, true)
    assert.equal(auto2.store.records['auto-worker'], undefined)
    assert.equal(buildCards(auto2.store, [running1, running2, worker], []).cards.length, 2)

    // Normal completion enters 待我审查 through the existing followed path, notifying once.
    const done1 = {
      ...running1,
      rawState: 'done' as const,
      lastAssistantMessage: '任务一完成',
      updatedAt: 2000
    }
    const done2 = {
      ...running2,
      rawState: 'done' as const,
      lastAssistantMessage: '任务二完成',
      updatedAt: 2000
    }
    const finished = reconcileSessions(auto2.store, [done1, done2], { now: 2000, followMode: 'auto' })
    assert.equal(finished.store.records['auto-1'].bucket, 'review')
    assert.equal(finished.store.records['auto-2'].bucket, 'review')
    assert.equal(finished.store.records['auto-1'].followed, true)
    assert.deepEqual(
      finished.newlyInReview.map((s) => s.id).sort(),
      ['auto-1', 'auto-2']
    )

    // Switching back to manual preserves already followed tasks/history and starts new tasks unfollowed.
    const doneStore = markCardDone(finished.store, done1, 2100)
    const running3 = session({
      id: 'manual-3',
      rawState: 'working',
      updatedAt: 2200,
      stateStartedAt: 2200,
      lastAssistantMessage: '',
      prompt: '手动任务'
    })
    const backManual = reconcileSessions(doneStore, [done1, done2, running3], {
      now: 2200,
      followMode: 'manual'
    })
    assert.equal(backManual.store.records['auto-1'].bucket, 'done')
    assert.equal(backManual.store.records['auto-1'].followed, true)
    assert.equal(backManual.store.records['auto-2'].bucket, 'review')
    assert.equal(backManual.store.records['auto-2'].followed, true)
    assert.equal(backManual.store.records['manual-3'].followed, false)
    assert.equal(buildCards(backManual.store, [done1, done2, running3], []).counts.done, 1)
  })

  test('explicit unfollow in auto mode sticks across refresh/restart/completion and next independent run auto-follows again', () => {
    const running = session({
      id: 'opt-1',
      rawState: 'working',
      updatedAt: 1000,
      stateStartedAt: 1000,
      lastAssistantMessage: '',
      prompt: '取消关注任务'
    })
    let store = reconcileSessions(emptyStore(), [running], { now: 1000, followMode: 'auto' }).store
    assert.equal(store.records['opt-1'].followed, true)
    store = setCardFollowed(store, 'opt-1', false, running, 1100)
    assert.equal(store.records['opt-1'].followed, false)
    assert.equal(store.records['opt-1'].followOptOut, true)

    // Refresh and restart both keep the explicit opt-out.
    let res = reconcileSessions(store, [running], { now: 1200, followMode: 'auto' })
    assert.equal(res.store.records['opt-1'].followed, false)
    const reload = normalizeStore(JSON.parse(JSON.stringify(res.store)))
    res = reconcileSessions(reload, [running], { now: 1300, followMode: 'auto' })
    assert.equal(res.store.records['opt-1'].followed, false)

    // Completing the same run drops it quietly instead of auto-adding it to 待我审查.
    const finished = {
      ...running,
      rawState: 'done' as const,
      lastAssistantMessage: '完成',
      updatedAt: 2000
    }
    const afterFinish = reconcileSessions(res.store, [finished], { now: 2000, followMode: 'auto' })
    assert.equal(afterFinish.store.records['opt-1'], undefined)
    assert.equal(afterFinish.newlyInReview.length, 0)

    // The next independent prompt auto-follows again.
    const nextRun = session({
      id: 'opt-1',
      rawState: 'working',
      updatedAt: 3000,
      stateStartedAt: 3000,
      lastAssistantMessage: '',
      prompt: '下一次独立任务'
    })
    const next = reconcileSessions(afterFinish.store, [nextRun], { now: 3000, followMode: 'auto' })
    assert.equal(next.store.records['opt-1'].followed, true)
    assert.equal(next.store.records['opt-1'].followOptOut, undefined)

    // An explicit cancel is not undone by blocked -> working flapping with the same prompt.
    let state = setCardFollowed(next.store, 'opt-1', false, nextRun, 3100)
    const blocked = {
      ...nextRun,
      rawState: 'blocked' as const,
      updatedAt: 3200,
      lastAssistantMessage: '需要确认'
    }
    state = reconcileSessions(state, [blocked], { now: 3200, followMode: 'auto' }).store
    assert.equal(state.records['opt-1'].bucket, 'review')
    assert.equal(state.records['opt-1'].followed, false)
    const resumed = { ...nextRun, rawState: 'working' as const, updatedAt: 3300, stateStartedAt: 3300 }
    const resumedRes = reconcileSessions(state, [resumed], { now: 3300, followMode: 'auto' })
    assert.equal(resumedRes.store.records['opt-1'].followed, false)

    // A genuinely new prompt clears the opt-out.
    const newPrompt = { ...resumed, prompt: '真正的新一轮', updatedAt: 3400, stateStartedAt: 3400 }
    const freshRes = reconcileSessions(resumedRes.store, [newPrompt], { now: 3400, followMode: 'auto' })
    assert.equal(freshRes.store.records['opt-1'].followed, true)
  })

  test('explicit removal of a running card keeps a hidden tombstone for this run and next independent run can reappear', () => {
    const running = session({
      id: 'rm-1',
      rawState: 'working',
      updatedAt: 1000,
      stateStartedAt: 1000,
      lastAssistantMessage: '',
      prompt: '移出任务'
    })
    let store = reconcileSessions(emptyStore(), [running], { now: 1000, followMode: 'auto' }).store
    assert.equal(store.records['rm-1'].followed, true)
    store = removeCardFromBoard(store, 'rm-1', 1100, { keepTombstone: true, session: running })
    assert.equal(store.records['rm-1'].dismissedForRun, true)
    assert.equal(store.records['rm-1'].followed, false)
    assert.equal(buildCards(store, [running], []).cards.length, 0)
    assert.equal(buildCards(store, [running], []).counts.working, 0)

    // Refresh and restart keep the removed run hidden and do not auto-follow it.
    let res = reconcileSessions(store, [running], { now: 1200, followMode: 'auto' })
    assert.equal(res.store.records['rm-1'].dismissedForRun, true)
    assert.equal(res.store.records['rm-1'].followed, false)
    assert.equal(buildCards(res.store, [running], []).cards.length, 0)
    const reload = normalizeStore(JSON.parse(JSON.stringify(res.store)))
    res = reconcileSessions(reload, [running], { now: 1300, followMode: 'auto' })
    assert.equal(res.store.records['rm-1'].dismissedForRun, true)
    assert.equal(buildCards(res.store, [running], []).cards.length, 0)

    // Completion in the same run drops it quietly (no review, no notification).
    const finished = {
      ...running,
      rawState: 'done' as const,
      lastAssistantMessage: '完成',
      updatedAt: 2000
    }
    const afterFinish = reconcileSessions(res.store, [finished], { now: 2000, followMode: 'auto' })
    assert.equal(afterFinish.store.records['rm-1'], undefined)
    assert.equal(afterFinish.newlyInReview.length, 0)

    // Next independent run follows the current mode again and is visible.
    const nextRun = session({
      id: 'rm-1',
      rawState: 'working',
      updatedAt: 3000,
      stateStartedAt: 3000,
      lastAssistantMessage: '',
      prompt: '下一轮任务'
    })
    const next = reconcileSessions(afterFinish.store, [nextRun], { now: 3000, followMode: 'auto' })
    assert.equal(next.store.records['rm-1'].followed, true)
    assert.equal(next.store.records['rm-1'].dismissedForRun, undefined)
    assert.equal(buildCards(next.store, [nextRun], []).cards.length, 1)

    // Manual mode also respects explicit removal for this run.
    let manual = reconcileSessions(emptyStore(), [running], { now: 1000, followMode: 'manual' }).store
    manual = removeCardFromBoard(manual, 'rm-1', 1100, { keepTombstone: true, session: running })
    assert.equal(buildCards(manual, [running], []).cards.length, 0)
    const manualRefresh = reconcileSessions(manual, [running], { now: 1200, followMode: 'manual' })
    assert.equal(buildCards(manualRefresh.store, [running], []).cards.length, 0)
  })

  test('formatSessionRef normalizes bare and prefixed session ids', () => {
    assert.equal(formatSessionRef('abc-123'), 'orca_session_id:abc-123')
    assert.equal(formatSessionRef('orca_session_id:abc-123'), 'orca_session_id:abc-123')
  })

  test('findChatElementInTree prefers top tab bar sortable and falls back to sidebar outline row without matching panel cards', () => {
    const sampleTree = [
      '69 outline row 完成 · 未读 自动化部署流水线 - 子模块 B 已交卷 model-pro 5m, Text: 自动化部署流水线 - 子模块 B...',
      '257 sortable 未读的代理完成 自动化部署流水线 关闭选项卡 自动化部署流水线',
      '550 text 自动化部署流水线'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(sampleTree, '自动化部署流水线'), { index: 257, via: 'tab' })

    const sidebarOnlyTree = [
      '69 outline row 完成 自动化部署流水线 - 已交卷',
      '550 text 自动化部署流水线'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(sidebarOnlyTree, '自动化部署流水线'), { index: 69, via: 'sidebar' })

    const panelCardOnly = '550 text 自动化部署流水线'
    assert.equal(findChatElementInTree(panelCardOnly, '自动化部署流水线'), null)
  })

  test('coordinator with active child workers stays in working during interim progress replies until final synthesis finishes', () => {
    // 1. Coordinator finishes an interim turn while child worker is still running -> stays in working, NOT review!
    const interimCoord = session({
      id: 'coord-1',
      rawState: 'done',
      activeChildCount: 1,
      updatedAt: 2000,
      lastAssistantMessage: '模块 B 已交卷，继续等待模块 A 交卷。'
    })
    const step1 = reconcileSessions(followedStore([interimCoord], 1500), [interimCoord], { now: 2000, seedExistingDoneOnFirstRun: false })
    assert.equal(step1.store.records['coord-1'].bucket, 'working')
    assert.equal(step1.newlyInReview.length, 0)

    // 2. Child just finished (activeChildCount -> 0), before coordinator wakes up -> handoff grace keeps it in working!
    const handoffGap = session({ ...interimCoord, activeChildCount: 0 })
    const step2 = reconcileSessions(step1.store, [handoffGap], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(step2.store.records['coord-1'].bucket, 'working')
    assert.equal(step2.newlyInReview.length, 0)

    // 3. Coordinator wakes up (working), then finishes final consolidated summary -> NOW enters review!
    const waking = session({ ...handoffGap, rawState: 'working', updatedAt: 7000 })
    const step3 = reconcileSessions(step2.store, [waking], { now: 7000, seedExistingDoneOnFirstRun: true })
    assert.equal(step3.store.records['coord-1'].bucket, 'working')

    const finalDone = session({
      ...waking,
      rawState: 'done',
      updatedAt: 9000,
      lastAssistantMessage: '全部模块已完成合并与三方终审，交付汇总如下。'
    })
    const step4 = reconcileSessions(step3.store, [finalDone], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(step4.store.records['coord-1'].bucket, 'review')
    assert.equal(step4.newlyInReview.length, 1)
  })

  test('subordinate dispatched worker subtasks are filtered out of every automatic entry (working/done/blocked)', () => {
    const workerRunning = session({ id: 'sub-1', rawState: 'working', hasLiveParent: true, updatedAt: 1000 })
    const s1 = reconcileSessions(emptyStore(), [workerRunning], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(s1.store.records['sub-1'], undefined)
    assert.equal(buildCards(s1.store, [workerRunning], []).cards.length, 0)

    // Subordinate finishes: no review/最近完成 record and no notification.
    const workerDone = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, updatedAt: 2000, lastAssistantMessage: '已交卷' })
    const s2 = reconcileSessions(s1.store, [workerDone], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(s2.store.records['sub-1'], undefined)
    assert.equal(s2.newlyInReview.length, 0)

    // Blocked subtasks stay filtered too (owner wants every subtask out of automatic board entries).
    const workerBlocked = session({ id: 'sub-1', rawState: 'blocked', hasLiveParent: true, updatedAt: 3000 })
    const s3 = reconcileSessions(s2.store, [workerBlocked], { now: 3000, seedExistingDoneOnFirstRun: true })
    assert.equal(s3.store.records['sub-1'], undefined)
    assert.equal(s3.newlyInReview.length, 0)
    assert.equal(buildCards(s3.store, [workerBlocked], []).cards.length, 0)
  })

  test('Bot side chats are main conversations while worker subtasks are filtered out of the board', () => {
    const home = session({
      id: 'bot-home-main',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      isBotHomeChat: true
    })
    const side = session({
      id: 'bot-side-chat',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '问题排查助手'
    })
    const worker = session({ id: 'worker-1', isSupervisedWorker: true, parentSessionId: 'ordinary-main' })
    const dispatched = session({ id: 'worker-2', isDispatchedWorkerPrompt: true })
    const ordinaryMain = session({ id: 'ordinary-main', title: '普通主对话' })

    assert.equal(isBotSideChatSession(home), false)
    assert.equal(isBotSideChatSession(side), true)
    assert.equal(isWorkerSubtaskSession(worker), true)
    assert.equal(isWorkerSubtaskSession(dispatched), true)
    // Bot side chats are ordinary main conversations, not derived subtasks.
    assert.equal(isSubtaskSession(side), false)
    assert.equal(isSubtaskSession(worker), true)
    assert.equal(isSubtaskSession(ordinaryMain), false)
    assert.equal(isSubtaskSession(home), false)
  })

  test('Bot side chat is an independent main card, never counted as Home Chat subtask; only worker subtasks annotate it', () => {
    const home = session({
      id: 'home-1',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '主聊天',
      rawState: 'done',
      updatedAt: 1000,
      lastAssistantMessage: '',
      isBotHomeChat: true
    })
    const side = session({
      id: 'side-1',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '问题排查助手',
      rawState: 'working',
      updatedAt: 1100,
      lastAssistantMessage: ''
    })
    const worker = session({
      id: 'worker-under-side',
      workspace: 'demo_workspace',
      repo: 'demo_workspace',
      title: '用 TraceBot 验证排障题',
      rawState: 'working',
      updatedAt: 1200,
      lastAssistantMessage: '',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      parentSessionId: 'side-1'
    })

    const r1 = reconcileSessions(emptyStore(), [home, side, worker], { now: 2000, seedExistingDoneOnFirstRun: true })
    // Side chat becomes its own main record; Home Chat stays off (no worker subtasks of its own); worker never auto-enters.
    assert.equal(r1.store.records['home-1'], undefined)
    assert.equal(r1.store.records['side-1'].bucket, 'working')
    assert.equal(r1.store.records['worker-under-side'], undefined)
    const cards1 = buildCards(r1.store, [home, side, worker], []).cards
    assert.equal(cards1.length, 1)
    assert.equal(cards1[0].id, 'side-1')
    assert.equal(cards1[0].bucket, 'working')
    assert.equal(cards1[0].botHome, false)
    assert.equal(cards1[0].runningSubtaskCount, 1)
    assert.deepEqual(cards1[0].runningSubtaskTitles, ['用 TraceBot 验证排障题'])

    // Worker finishes -> side chat main card drops its subtask annotation.
    const workerDone = { ...worker, rawState: 'done' as const, updatedAt: 2200, lastAssistantMessage: '完成' }
    const r2 = reconcileSessions(r1.store, [home, side, workerDone], { now: 2400, seedExistingDoneOnFirstRun: true })
    const cards2 = buildCards(r2.store, [home, side, workerDone], []).cards
    assert.equal(cards2.length, 1)
    assert.equal(cards2[0].id, 'side-1')
    assert.equal(cards2[0].runningSubtaskCount, undefined)

    // Side chat finishes unfollowed -> disappears quietly; Home Chat never surfaces.
    const sideDone = { ...side, rawState: 'done' as const, updatedAt: 2600, lastAssistantMessage: '完成' }
    const r3 = reconcileSessions(r2.store, [home, sideDone, workerDone], { now: 2800, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records['home-1'], undefined)
    assert.equal(r3.store.records['side-1'], undefined)
    assert.equal(buildCards(r3.store, [home, sideDone, workerDone], []).cards.length, 0)
  })

  test('ordinary workspace main conversation stays and annotates running workers, then clears the count when they finish', () => {
    const main = session({
      id: 'main-1',
      workspace: '后端接口服务',
      repo: 'acme-platform',
      title: '重构登录鉴权',
      rawState: 'done',
      updatedAt: 1000,
      lastAssistantMessage: '等两个子任务'
    })
    const w1 = session({
      id: 'worker-a',
      workspace: '后端接口服务',
      repo: 'acme-platform',
      title: '接口回归',
      rawState: 'working',
      updatedAt: 1100,
      lastAssistantMessage: '',
      isSupervisedWorker: true,
      parentSessionId: 'main-1'
    })
    const w2 = session({
      id: 'worker-b',
      workspace: '后端接口服务',
      repo: 'acme-platform',
      title: '日志排查',
      rawState: 'working',
      updatedAt: 1200,
      lastAssistantMessage: '',
      isSupervisedWorker: true,
      parentSessionId: 'main-1'
    })

    const r1 = reconcileSessions(emptyStore(), [main, w1, w2], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records['worker-a'], undefined)
    assert.equal(r1.store.records['worker-b'], undefined)
    // Main conversation is kept (working because it has active children) even though its own state is done.
    assert.equal(r1.store.records['main-1'].bucket, 'working')
    const cards1 = buildCards(r1.store, [main, w1, w2], []).cards
    assert.equal(cards1.length, 1)
    assert.equal(cards1[0].id, 'main-1')
    assert.equal(cards1[0].bucket, 'working')
    assert.equal(cards1[0].runningSubtaskCount, 2)
    assert.deepEqual(cards1[0].runningSubtaskTitles, ['接口回归', '日志排查'])

    // User follows the main card; subtasks finish one by one, count drops 2 -> 1 -> 0.
    const followed = setCardFollowed(r1.store, 'main-1', true, main, 2100)
    const w1Done = { ...w1, rawState: 'done' as const, updatedAt: 2200, lastAssistantMessage: '回归通过' }
    const r2 = reconcileSessions(followed, [main, w1Done, w2], { now: 2400, seedExistingDoneOnFirstRun: true })
    const cards2 = buildCards(r2.store, [main, w1Done, w2], []).cards
    assert.equal(cards2[0].bucket, 'working')
    assert.equal(cards2[0].runningSubtaskCount, 1)
    assert.deepEqual(cards2[0].runningSubtaskTitles, ['日志排查'])

    const w2Done = { ...w2, rawState: 'done' as const, updatedAt: 2500, lastAssistantMessage: '排查完毕' }
    const mainFinal = { ...main, rawState: 'done' as const, updatedAt: 3000, lastAssistantMessage: '两个子任务都完成，总结如下。' }
    const r3 = reconcileSessions(r2.store, [mainFinal, w1Done, w2Done], { now: 3000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records['main-1'].bucket, 'review')
    assert.equal(r3.store.records['main-1'].followed, true)
    const cards3 = buildCards(r3.store, [mainFinal, w1Done, w2Done], []).cards
    const mainCard = cards3.find((c) => c.id === 'main-1')!
    assert.equal(mainCard.runningSubtaskCount, undefined)
    assert.equal(mainCard.runningSubtaskTitles, undefined)
    assert.equal(cards3.some((c) => c.id === 'worker-a' || c.id === 'worker-b'), false)
  })

  test('old followed worker subtask records are dropped, while old followed Bot side chats and main records stay on the board', () => {
    const oldSide = session({
      id: 'old-followed-side',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '问题排查助手',
      rawState: 'done',
      updatedAt: 2000,
      lastAssistantMessage: '已排查完，等你验收。'
    })
    const oldWorker = session({
      id: 'old-followed-worker',
      workspace: 'demo_workspace',
      repo: 'demo_workspace',
      title: '旧 worker 子任务',
      rawState: 'done',
      updatedAt: 2000,
      lastAssistantMessage: '已交卷。',
      hasLiveParent: true,
      isSupervisedWorker: true
    })
    const ordinaryLegacy = session({
      id: 'old-followed-main',
      workspace: '后端接口服务',
      repo: 'acme-platform',
      title: '旧普通主对话',
      rawState: 'done',
      updatedAt: 2000,
      lastAssistantMessage: '旧主对话回复'
    })
    const newSide = session({
      id: 'new-side',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '评测项目',
      rawState: 'working',
      updatedAt: 2000,
      lastAssistantMessage: ''
    })
    const newWorker = session({
      id: 'new-worker',
      workspace: 'demo_workspace',
      repo: 'demo_workspace',
      title: '新派发的 worker',
      rawState: 'working',
      updatedAt: 2000,
      lastAssistantMessage: '',
      isSupervisedWorker: true,
      parentSessionId: 'new-side'
    })

    // Seed legacy followed records exactly as 0.2.15 did (oldSide, oldWorker, ordinaryLegacy already tracked).
    let legacy = followedStore([oldSide, oldWorker, ordinaryLegacy], 1500, emptyStore(), 'review')
    legacy = markCardDone(legacy, oldWorker, 1600)
    legacy = archiveCard(legacy, 'old-followed-worker', 1700)

    const live = [oldSide, oldWorker, ordinaryLegacy, newSide, newWorker]
    const rec = reconcileSessions(legacy, live, { now: 2200, seedExistingDoneOnFirstRun: true })
    // Old followed worker record is dropped; old side chat and ordinary main stay; new worker gets no record.
    assert.equal(rec.store.records['old-followed-worker'], undefined)
    assert.equal(rec.store.records['old-followed-side'].bucket, 'review')
    assert.equal(rec.store.records['old-followed-side'].followed, true)
    assert.equal(rec.store.records['old-followed-main'].bucket, 'review')
    assert.equal(rec.store.records['new-worker'], undefined)
    assert.equal(rec.store.records['new-side'].bucket, 'working')

    const { cards } = buildCards(rec.store, live, [])
    assert.equal(cards.some((c) => c.id === 'old-followed-worker'), false)
    assert.equal(cards.some((c) => c.id === 'new-worker'), false)
    const sideCard = cards.find((c) => c.id === 'old-followed-side')!
    assert.equal(sideCard.bucket, 'review')
    assert.equal(sideCard.followed, true)
    const mainCard = cards.find((c) => c.id === 'old-followed-main')!
    assert.equal(mainCard.bucket, 'review')
    const newSideCard = cards.find((c) => c.id === 'new-side')!
    assert.equal(newSideCard.bucket, 'working')
    assert.equal(newSideCard.runningSubtaskCount, 1)
    assert.deepEqual(newSideCard.runningSubtaskTitles, ['新派发的 worker'])
  })

  test('old auto-created unfollowed worker records stay filtered while main and Bot side chat keep annotating', () => {
    const main = session({
      id: 'main-old-worker',
      workspace: 'demo_workspace',
      repo: 'demo_workspace',
      title: '普通主对话',
      rawState: 'working',
      updatedAt: 2000,
      lastAssistantMessage: ''
    })
    const worker = session({
      id: 'worker-old-auto',
      workspace: 'demo_workspace',
      repo: 'demo_workspace',
      title: '旧 worker 自动记录',
      rawState: 'working',
      updatedAt: 2000,
      lastAssistantMessage: '',
      isSupervisedWorker: true,
      parentSessionId: 'main-old-worker'
    })
    const side = session({
      id: 'side-old-auto',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '旧支线聊天自动记录',
      rawState: 'working',
      updatedAt: 2000,
      lastAssistantMessage: ''
    })
    // Simulate 0.2.15 auto-created working bookkeeping records (followed=false) on subtasks.
    let store = followedStore([main, worker, side], 1500, emptyStore(), 'working')
    store = setCardFollowed(store, 'worker-old-auto', false, worker, 1600)
    store = setCardFollowed(store, 'side-old-auto', false, side, 1600)

    const rec = reconcileSessions(store, [main, worker, side], { now: 2000, seedExistingDoneOnFirstRun: true })
    const { cards } = buildCards(rec.store, [main, worker, side], [])
    // Worker subtask record is filtered; Bot side chat stays as its own main card.
    assert.deepEqual(cards.map((c) => c.id).sort(), ['main-old-worker', 'side-old-auto'])
    const mainCard = cards.find((c) => c.id === 'main-old-worker')!
    assert.equal(mainCard.runningSubtaskCount, 1)
    assert.deepEqual(mainCard.runningSubtaskTitles, ['旧 worker 自动记录'])
    const sideCard = cards.find((c) => c.id === 'side-old-auto')!
    assert.equal(sideCard.bucket, 'working')
    assert.equal(sideCard.followed, false)
  })

  test('old followed Bot side chat running stays an independent main card, never a Home Chat subtask', () => {
    const home = session({
      id: 'home-side-main',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '主聊天',
      rawState: 'working',
      updatedAt: 1500,
      lastAssistantMessage: '',
      isBotHomeChat: true
    })
    const side = session({
      id: 'old-side-running',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '问题排查助手',
      rawState: 'working',
      updatedAt: 1600,
      lastAssistantMessage: ''
    })
    let store = emptyStore()
    store = reconcileSessions(store, [home, side], { now: 1550, seedExistingDoneOnFirstRun: true }).store
    store = setCardFollowed(store, 'old-side-running', true, side, 1650)
    // Re-running against the legacy followed working record: side chat keeps flowing as a main card.
    const rec = reconcileSessions(store, [home, side], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(rec.store.records['old-side-running'].bucket, 'working')
    assert.equal(rec.store.records['old-side-running'].followed, true)
    // Home Chat is a main conversation too (working), and the side chat is never counted as its subtask.
    assert.equal(rec.store.records['home-side-main'].bucket, 'working')
    const { cards } = buildCards(rec.store, [home, side], [])
    assert.deepEqual(cards.map((c) => c.id).sort(), ['home-side-main', 'old-side-running'])
    const sideCard = cards.find((c) => c.id === 'old-side-running')!
    const homeCard = cards.find((c) => c.id === 'home-side-main')!
    assert.equal(sideCard.bucket, 'working')
    assert.equal(sideCard.runningSubtaskCount, undefined)
    assert.equal(sideCard.followed, true)
    assert.equal(homeCard.bucket, 'working')
    assert.equal(homeCard.botHome, true)
    assert.equal(homeCard.runningSubtaskCount, undefined)

    // Side chat finishes after following: enters 待我审查 as an ordinary main conversation.
    const sideDone = { ...side, rawState: 'done' as const, updatedAt: 2100, lastAssistantMessage: '排查完成。' }
    const rec2 = reconcileSessions(rec.store, [home, sideDone], { now: 2200, seedExistingDoneOnFirstRun: true })
    assert.equal(rec2.store.records['old-side-running'].bucket, 'review')
    const cards2 = buildCards(rec2.store, [home, sideDone], []).cards
    assert.equal(cards2.find((c) => c.id === 'old-side-running')!.bucket, 'review')
    assert.equal(cards2.find((c) => c.id === 'home-side-main')!.bucket, 'working')
  })

  test('Home Chat surfaces with running worker subtasks while Bot side chats are independent main cards', () => {
    const home = session({
      id: 'home-worker-main',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '主聊天',
      rawState: 'done',
      updatedAt: 1000,
      lastAssistantMessage: '',
      isBotHomeChat: true
    })
    const side = session({
      id: 'side-independent',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '团队单打印接口问题',
      rawState: 'working',
      updatedAt: 1100,
      lastAssistantMessage: ''
    })
    const homeWorker = session({
      id: 'worker-under-home',
      workspace: 'demo_workspace',
      repo: 'demo_workspace',
      title: '日志排查',
      rawState: 'working',
      updatedAt: 1200,
      lastAssistantMessage: '',
      isSupervisedWorker: true,
      parentSessionId: 'home-worker-main'
    })
    const rec = reconcileSessions(emptyStore(), [home, side, homeWorker], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(rec.store.records['home-worker-main'].bucket, 'working')
    assert.equal(rec.store.records['side-independent'].bucket, 'working')
    assert.equal(rec.store.records['worker-under-home'], undefined)
    const { cards } = buildCards(rec.store, [home, side, homeWorker], [])
    const homeCard = cards.find((c) => c.id === 'home-worker-main')!
    const sideCard = cards.find((c) => c.id === 'side-independent')!
    assert.equal(homeCard.runningSubtaskCount, 1)
    assert.deepEqual(homeCard.runningSubtaskTitles, ['日志排查'])
    // The Bot side chat is an independent main card and is NOT listed as a Home Chat subtask.
    assert.equal(sideCard.bucket, 'working')
    assert.equal(sideCard.runningSubtaskCount, undefined)
    assert.equal(sideCard.botHome, false)
  })

  test('Home Chat follows the ordinary main-chat flow: working -> 后续关注 -> review -> done, cancel/remove behave the same', () => {
    const home = session({
      id: 'home-lifecycle',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '主聊天',
      rawState: 'working',
      updatedAt: 1000,
      stateStartedAt: 900,
      lastAssistantMessage: '',
      isBotHomeChat: true
    })
    let store = reconcileSessions(emptyStore(), [home], { now: 1000, seedExistingDoneOnFirstRun: true }).store
    assert.equal(store.records['home-lifecycle'].bucket, 'working')
    let cards = buildCards(store, [home], []).cards
    assert.equal(cards.length, 1)
    assert.equal(cards[0].botHome, true)
    assert.equal(cards[0].bucket, 'working')
    assert.equal(cards[0].followed, false)

    // Click「后续关注」while running.
    store = setCardFollowed(store, 'home-lifecycle', true, home, 1100)
    const homeDone = { ...home, rawState: 'done' as const, updatedAt: 2000, lastAssistantMessage: '主聊天已回复。' }
    const rec = reconcileSessions(store, [homeDone], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(rec.store.records['home-lifecycle'].bucket, 'review')
    assert.equal(rec.newlyInReview.some((s) => s.id === 'home-lifecycle'), true)
    cards = buildCards(rec.store, [homeDone], []).cards
    assert.equal(cards.length, 1)
    assert.equal(cards[0].bucket, 'review')
    assert.equal(cards[0].botHome, true)

    // Confirm done -> 最近完成; archive/unarchive still work.
    store = markCardDone(rec.store, homeDone, 3000)
    assert.equal(store.records['home-lifecycle'].bucket, 'done')
    store = archiveCard(store, 'home-lifecycle', 4000)
    assert.equal(store.records['home-lifecycle'].archivedAt, 4000)
    cards = buildCards(store, [homeDone], []).cards
    assert.equal(cards[0].bucket, 'done')
    assert.equal(cards[0].archived, true)
    store = unarchiveCard(store, 'home-lifecycle', 5000)
    assert.equal(store.records['home-lifecycle'].archivedAt, null)

    // Cancelling「后续关注」while running means the finished run vanishes like any other chat.
    const running2 = { ...home, rawState: 'working' as const, updatedAt: 6000, stateStartedAt: 6000, lastAssistantMessage: '' }
    let s2 = reconcileSessions(emptyStore(), [running2], { now: 6000, seedExistingDoneOnFirstRun: true }).store
    s2 = setCardFollowed(s2, 'home-lifecycle', true, running2, 6100)
    s2 = setCardFollowed(s2, 'home-lifecycle', false, running2, 6200)
    const finished2 = { ...running2, rawState: 'done' as const, updatedAt: 7000, lastAssistantMessage: '未关注完成' }
    const r2 = reconcileSessions(s2, [finished2], { now: 7000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records['home-lifecycle'], undefined)
    assert.equal(r2.newlyInReview.length, 0)
    assert.equal(buildCards(r2.store, [finished2], []).cards.length, 0)

    // 移出看板 removes the record like any other chat.
    let s3 = reconcileSessions(emptyStore(), [running2], { now: 8000, seedExistingDoneOnFirstRun: true }).store
    s3 = removeCardFromBoard(s3, 'home-lifecycle', 8100)
    assert.equal(s3.records['home-lifecycle'], undefined)
  })

  test('blocked Home Chat enters 待我审查 with needsDecision like an ordinary chat', () => {
    const home = session({
      id: 'home-blocked',
      repo: 'Bots',
      isBotWorkspace: true,
      botName: '知识学习助手',
      workspace: '知识学习助手',
      title: '主聊天',
      rawState: 'blocked',
      updatedAt: 2000,
      lastAssistantMessage: '需要你确认权限。',
      isBotHomeChat: true
    })
    const rec = reconcileSessions(emptyStore(), [home], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(rec.store.records['home-blocked'].bucket, 'review')
    const cards = buildCards(rec.store, [home], []).cards
    assert.equal(cards.length, 1)
    assert.equal(cards[0].bucket, 'review')
    assert.equal(cards[0].needsDecision, true)
    assert.equal(cards[0].botHome, true)
  })

  test('old followed worker subtask finishing never returns to 待审/最近完成/已关闭, including legacy offline snapshots', () => {
    const main = session({
      id: 'main-legacy-worker',
      workspace: '后端接口服务',
      repo: 'acme-platform',
      title: '普通主对话',
      rawState: 'done',
      updatedAt: 1000,
      lastAssistantMessage: '等子任务'
    })
    const worker = session({
      id: 'old-followed-worker-run',
      workspace: 'demo_workspace',
      repo: 'demo_workspace',
      title: '旧 followed worker',
      rawState: 'working',
      updatedAt: 1100,
      lastAssistantMessage: '',
      isSupervisedWorker: true,
      parentSessionId: 'main-legacy-worker'
    })
    // Seed an already followed working record exactly like 0.2.15 could have stored it (snapshot without isSubtask).
    const legacyWorkerRec: StoredSessionRecord = {
      id: worker.id,
      bucket: 'working',
      snapshot: {
        kind: 'chat',
        agent: 'claude',
        worktreeId: 'wt-1',
        workspace: worker.workspace,
        repo: worker.repo,
        paneKey: 'pane-old-worker',
        title: worker.title,
        replyPreview: '',
        updatedAt: 1100,
        stateStartedAt: 1100,
        botName: '知识学习助手'
      },
      lastRawState: 'working',
      lastUpdatedAt: 1100,
      lastReplyHash: hashText(''),
      reviewSinceAt: null,
      completedAt: null,
      completedTurnAt: null,
      completedReplyHash: null,
      followed: true,
      lastSeenAt: 1100
    }
    const legacy: PersistedReviewStore = {
      version: 1,
      bootstrapped: true,
      delegationMigrationV3: true,
      records: { 'old-followed-worker-run': legacyWorkerRec }
    }

    // While running: the worker is dropped and the main card annotates it.
    const running = reconcileSessions(legacy, [main, worker], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(running.store.records['old-followed-worker-run'], undefined)
    const runningCards = buildCards(running.store, [main, worker], []).cards
    const mainRunning = runningCards.find((c) => c.id === 'main-legacy-worker')!
    assert.equal(mainRunning.bucket, 'working')
    assert.equal(mainRunning.runningSubtaskCount, 1)
    assert.deepEqual(mainRunning.runningSubtaskTitles, ['旧 followed worker'])

    // After finishing: still no independent card in review/recent completed/closed.
    const workerDone = { ...worker, rawState: 'done' as const, updatedAt: 3000, lastAssistantMessage: '已交卷。' }
    const finished = reconcileSessions(running.store, [main, workerDone], { now: 3100, seedExistingDoneOnFirstRun: true })
    assert.equal(finished.store.records['old-followed-worker-run'], undefined)
    assert.equal(finished.newlyInReview.some((s) => s.id === 'old-followed-worker-run'), false)
    const finishedCards = buildCards(finished.store, [main, workerDone], []).cards
    assert.equal(finishedCards.some((c) => c.id === 'old-followed-worker-run'), false)

    // Offline legacy snapshots of old followed worker subtasks (flagged or Bot-owned code worktree) never render.
    const offlineLegacy = {
      ...legacy,
      records: {
        'old-followed-worker-run': {
          ...legacyWorkerRec,
          bucket: 'done' as const,
          snapshot: { ...legacyWorkerRec.snapshot!, isSubtask: true }
        }
      }
    }
    const offlineCards = buildCards(offlineLegacy, [], []).cards
    assert.equal(offlineCards.length, 0)
    const offlineLegacyDone = {
      ...legacy,
      records: { 'old-followed-worker-run': { ...legacyWorkerRec, bucket: 'review' as const } }
    }
    assert.equal(buildCards(offlineLegacyDone, [], []).cards.some((c) => c.id === 'old-followed-worker-run'), false)
  })

  test('parseWorkerCoordinatorSessionId extracts the coordinator from the Orca worker preamble only', () => {
    assert.equal(
      parseWorkerCoordinatorSessionId(
        "You are working inside Orca, a multi-agent IDE. Your task ID is: task_abc\nYour coordinator's Orca session ID is: orca_session_id:A57FF3E1-EDFC-4789-9FBE-5F029E64E954\n=== TASK ==="
      ),
      'a57ff3e1-edfc-4789-9fbe-5f029e64e954'
    )
    assert.equal(
      parseWorkerCoordinatorSessionId(
        "Your coordinator’s Orca session ID is: orca_session_id:a57ff3e1-edfc-4789-9fbe-5f029e64e954"
      ),
      undefined
    )
    assert.equal(
      parseWorkerCoordinatorSessionId(
        "You are working inside Orca, a multi-agent IDE. Your task ID is: task_abc\nYou are the coordinator's worker."
      ),
      undefined
    )
    assert.equal(
      parseWorkerCoordinatorSessionId(
        "普通对话里引用 Your coordinator's Orca session ID is: orca_session_id:a57ff3e1-edfc-4789-9fbe-5f029e64e954"
      ),
      undefined
    )
  })

  test('applyWorktreeHierarchy derives structured parentSessionId, Bot workspace, Home Chat fallback and childOf links', () => {
    const mainId = 'b0000001-1111-4111-8111-000000000001'
    const sideId = 'b0000001-1111-4111-8111-000000000002'
    const workerId = 'b0000001-1111-4111-8111-000000000003'
    const homeId = 'b0000001-1111-4111-8111-000000000004'
    const sidePane = `structured-agent-session-${sideId}:conv-1`
    const workerPane = `structured-agent-session-${workerId}:conv-1`
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: mainId, paneKey: 'p-main', workspace: '后端接口服务', title: '普通主对话' }),
        session({ id: sideId, paneKey: sidePane, workspace: '知识学习助手', repo: 'Bots', title: '评测项目' }),
        session({ id: workerId, paneKey: workerPane, workspace: 'demo_workspace', repo: 'demo_workspace', title: 'worker 子任务' }),
        session({ id: homeId, paneKey: 'p-home', workspace: '知识学习助手', repo: 'Bots', title: '知识学习助手' })
      ],
      [
        { repo: 'acme-platform', agents: [{ orcaSessionId: mainId, paneKey: 'p-main', parentPaneKey: null, state: 'done' }] },
        {
          repo: 'Bots',
          bot: '知识学习助手',
          agents: [
            { orcaSessionId: sideId, paneKey: sidePane, parentPaneKey: null, state: 'working', activity: { title: '评测项目' } },
            { orcaSessionId: homeId, paneKey: 'p-home', parentPaneKey: null, state: 'done', activity: { title: 'Home' } }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: workerId,
              paneKey: workerPane,
              // parentPaneKey cleared, but activity.childOf still points at the Bot side chat pane.
              parentPaneKey: null,
              state: 'working',
              prompt: `You are working inside Orca, a multi-agent IDE. Your task ID is: task_x\nYour coordinator's Orca session ID is: orca_session_id:${mainId}`,
              activity: { title: 'worker 子任务', childOf: sidePane, foldedChild: true }
            }
          ]
        }
      ]
    )
    const main = enriched.find((s) => s.id === mainId)!
    const side = enriched.find((s) => s.id === sideId)!
    const worker = enriched.find((s) => s.id === workerId)!
    const home = enriched.find((s) => s.id === homeId)!
    assert.equal(main.isBotWorkspace, undefined)
    assert.equal(side.isBotWorkspace, true)
    assert.equal(home.isBotWorkspace, true)
    assert.equal(home.isBotHomeChat, true)
    assert.equal(side.isBotHomeChat, undefined)
    assert.equal(side.parentSessionId, undefined)
    // The Bot side chat is attached to Home Chat by computeRunningSubtasksByParent (same botName).
    assert.equal(worker.parentSessionId, sideId)
    assert.equal(worker.hasLiveParent, true)
    assert.equal(isBotSideChatSession(side), true)
    assert.equal(isWorkerSubtaskSession(worker), true)
    assert.equal(isSubtaskSession(home), false)
  })

  test('applyWorktreeHierarchy links orchestrated child workers via parentPaneKey and counts live in-session children', () => {
    const coord = session({ id: 'coord', paneKey: 'pane-coord', rawState: 'done' })
    const child = session({ id: 'child', paneKey: 'pane-child', rawState: 'working' })
    const enriched = applyWorktreeHierarchy(
      [coord, child],
      [
        {
          agents: [
            { orcaSessionId: 'coord', paneKey: 'pane-coord', parentPaneKey: null, state: 'done', children: [] },
            {
              orcaSessionId: 'child',
              paneKey: 'pane-child',
              parentPaneKey: 'pane-coord',
              state: 'working',
              children: [
                { state: 'working', membership: 'live' },
                { state: 'done', membership: 'completed' }
              ]
            }
          ]
        }
      ]
    )
    const eCoord = enriched.find((x) => x.id === 'coord')!
    const eChild = enriched.find((x) => x.id === 'child')!
    assert.equal(eCoord.activeChildCount, 1)
    assert.equal(eCoord.hasLiveParent, false)
    assert.equal(eChild.activeChildCount, 1)
    assert.equal(eChild.hasLiveParent, true)
  })

  test('applyWorktreeHierarchy attaches botName and activityTitle and findChatElementInTree matches bot home tab', () => {
    const botSession = session({ id: 'bot-s1', paneKey: 'pane-bot', workspace: '总控助手', title: '总控助手', rawState: 'done' })
    const enriched = applyWorktreeHierarchy(
      [botSession],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [
            {
              orcaSessionId: 'bot-s1',
              paneKey: 'pane-bot',
              state: 'done',
              activity: { title: '日常统筹主聊天' }
            }
          ]
        }
      ]
    )
    assert.equal(enriched[0].botName, '总控助手')
    assert.equal(enriched[0].activityTitle, '日常统筹主聊天')

    const botTabTree = `
      746 sortable 日常统筹主聊天, 主聊天：bot 的主要对话。它的记忆、自动化以及他人的请求都会汇集到这里
    `
    assert.deepEqual(findChatElementInTree(botTabTree, '日常统筹主聊天'), { index: 746, via: 'tab' })
  })

  test('parseInterAgentPrompt extracts sender session id, bot name, and mail type', () => {
    const statusEnv =
      '──── From: ORCA_SESSION_ID:11111111-1111-4111-8111-111111111111 (orca_session_id:11111111-1111-4111-8111-111111111111) (status) ──── Subject: Re: test'
    const p1 = parseInterAgentPrompt(statusEnv)
    assert.equal(p1?.mailType, 'status')
    assert.equal(p1?.fromSessionId, '11111111-1111-4111-8111-111111111111')

    const workerEnv =
      '──── From: STRUCTWORKER_22222222-2222-4222-8222-222222222222 (structworker_22222222-2222-4222-8222-222222222222) (worker_done) ──── Subject: done'
    const p2 = parseInterAgentPrompt(workerEnv)
    assert.equal(p2?.mailType, 'worker_done')
    assert.equal(p2?.fromSessionId, undefined)

    const botEnv = '──── From: 总控助手 (bot:总控助手) (question) ──── Subject: hi'
    const p3 = parseInterAgentPrompt(botEnv)
    assert.equal(p3?.mailType, 'question')
    assert.equal(p3?.fromBotName, '总控助手')

    assert.equal(parseInterAgentPrompt('好的，你执行吧'), null)
  })

  test('bot-delegated chain routes review to the Bot only and keeps Bot working while delegated peers run', () => {
    const botId = '10000001-1111-4111-8111-000000000001'
    const leadId = '10000001-1111-4111-8111-000000000002'
    const siteId = '10000001-1111-4111-8111-000000000003'

    // Step 1: Bot sent question to 架构主控; Bot paused while 架构主控 is actively working on it.
    const step1Sessions = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 1_000_000 }),
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'working', updatedAt: 1_005_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', prompt: '帮我统筹架构与官网改版' }]
        },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'working',
              stateStartedAt: 1_001_000,
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 统筹架构`
            }
          ]
        }
      ],
      [
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_000_500).toISOString()
        }
      ]
    )
    const bot1 = step1Sessions.find((s) => s.id === botId)!
    const lead1 = step1Sessions.find((s) => s.id === leadId)!
    assert.equal(bot1.activeChildCount, 1)
    assert.equal(lead1.delegatedReviewerName, '总控助手')

    const r1 = reconcileSessions(followedStore(step1Sessions, 1_000_000), step1Sessions, {
      now: 1_005_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(r1.store.records[botId].bucket, 'working')
    assert.equal(r1.store.records[leadId].bucket, 'working')

    // Step 2: 架构主控 replied status to 总控助手, handed off to 官网主控, then received status back from 官网主控.
    // 总控助手 woke up, synthesized, and finished for human review.
    const step2Sessions = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: 'p-bot',
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 1_100_000,
          lastAssistantMessage: '两路跨工作区主控都已核验完成，汇总如下。'
        }),
        session({
          id: leadId,
          paneKey: 'p-lead',
          workspace: '架构设计',
          title: '架构主控',
          rawState: 'done',
          updatedAt: 1_650_000,
          lastAssistantMessage: '官网主控已经按清单完成合流。'
        }),
        session({
          id: siteId,
          paneKey: 'p-site',
          workspace: '文档站',
          title: '文档站改版盘点',
          rawState: 'done',
          updatedAt: 1_645_000,
          lastAssistantMessage: '已按发布清单完成合流并回传架构主控。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: 'p-bot',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (status) ──── Re: 统筹`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${siteId.toUpperCase()} (orca_session_id:${siteId}) (status) ──── Re: 文档站`
            },
            {
              orcaSessionId: siteId,
              paneKey: 'p-site',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (handoff) ──── 文档站`
            }
          ]
        }
      ],
      [
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_000_500).toISOString()
        },
        {
          id: 'm2',
          type: 'status',
          from_handle: `orca_session_id:${leadId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(1_080_000).toISOString()
        },
        {
          id: 'm3',
          type: 'status',
          from_handle: `orca_session_id:${siteId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_644_000).toISOString()
        }
      ]
    )

    const r2 = reconcileSessions(r1.store, step2Sessions, { now: 1_660_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[botId].bucket, 'review')
    assert.equal(r2.store.records[leadId].bucket, 'done')
    assert.equal(r2.store.records[siteId].bucket, 'done')
  })

  test('resident session switches cleanly from Bot-delegated reply to direct human turn', () => {
    const botId = '20000001-1111-4111-8111-000000000001'
    const feId = '20000001-1111-4111-8111-000000000002'

    // 1. 前端主控 completes a task delegated by 总控助手 and sends status back -> stays in done, NOT review.
    const delegatedDone = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 2_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'done', updatedAt: 2_005_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 竞品深拆`
            }
          ]
        }
      ],
      [
        {
          id: 'm-fe',
          type: 'status',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(2_004_000).toISOString()
        }
      ]
    )
    const r1 = reconcileSessions(followedStore(delegatedDone, 2_000_000), delegatedDone, {
      now: 2_006_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(r1.store.records[feId].bucket, 'done')

    // 2. Later, user directly types into 前端主控 -> working -> done MUST enter review!
    const humanWorking = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 2_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'working', updatedAt: 2_500_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'working',
              stateStartedAt: 2_490_000,
              prompt: '我觉得专门的竞品调研应该单独开一个会话来完成'
            }
          ]
        }
      ],
      [
        {
          id: 'm-fe',
          type: 'status',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(2_004_000).toISOString()
        }
      ]
    )
    const r2 = reconcileSessions(r1.store, humanWorking, { now: 2_500_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[feId].bucket, 'working')

    const humanDone = humanWorking.map((s) =>
      s.id === feId ? { ...s, rawState: 'done' as const, updatedAt: 2_560_000, lastAssistantMessage: '调研会话拆法已定。' } : s
    )
    const r3 = reconcileSessions(r2.store, humanDone, { now: 2_560_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[feId].bucket, 'review')
    assert.equal(r3.newlyInReview.length, 1)
  })

  test('spawned coordinator replying status stays out of review while top-level human coordinator receiving worker_done enters review', () => {
    const leadId = '30000001-1111-4111-8111-000000000001'
    const workerCoordId = '30000001-1111-4111-8111-000000000002'
    const topCoordId = '30000001-1111-4111-8111-000000000003'

    const sessions = applyWorktreeHierarchy(
      [
        session({ id: leadId, paneKey: 'p-lead', title: '架构主控', rawState: 'done', updatedAt: 3_000_000 }),
        session({ id: workerCoordId, paneKey: 'p-wc', title: '路由模块主控', rawState: 'done', updatedAt: 3_084_000 }),
        session({ id: topCoordId, paneKey: 'p-top', title: '自动化部署规划', rawState: 'done', updatedAt: 3_100_000 })
      ],
      [
        {
          agents: [
            { orcaSessionId: leadId, paneKey: 'p-lead', state: 'done', prompt: '盘点架构' },
            {
              orcaSessionId: workerCoordId,
              paneKey: 'p-wc',
              state: 'done',
              prompt: '你是路由模块常驻主控，请先读取任务简报...'
            },
            {
              orcaSessionId: topCoordId,
              paneKey: 'p-top',
              state: 'done',
              prompt:
                '──── From: STRUCTWORKER_33333333-3333-4333-8333-333333333333 (structworker_33333333-3333-4333-8333-333333333333) (worker_done) ──── 收口完成'
            }
          ]
        }
      ],
      [
        {
          id: 'm-wc',
          type: 'status',
          from_handle: `orca_session_id:${workerCoordId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(3_000_000).toISOString()
        },
        {
          id: 'm-dispatch',
          type: 'answer',
          from_handle: `orca_session_id:${topCoordId}`,
          to_handle: 'dispatch:ctx_sample_answer',
          created_at: new Date(3_050_000).toISOString()
        }
      ]
    )

    const r = reconcileSessions(followedStore(sessions, 3_000_000), sessions, {
      now: 3_110_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(r.store.records[workerCoordId].bucket, 'done')
    assert.equal(r.store.records[topCoordId].bucket, 'review')

    // Manual reopen on a delegated session must stay in review across refreshes.
    const wcSess = sessions.find((s) => s.id === workerCoordId)!
    const reopened = reopenCardToReview(r.store, wcSess, 3_120_000)
    const afterRefresh = reconcileSessions(reopened, sessions, { now: 3_130_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterRefresh.store.records[workerCoordId].bucket, 'review')
  })

  test('compactReply strips markdown syntax, truncated file URLs, angle-bracket paths, and unclosed code fences cleanly', () => {
    const text = '### 结论\n已写入 [报告](file:///tmp/a.md) `ok`\n```ts\nconst x = 1\n```'
    const compact = compactReply(text, 80)
    assert.ok(compact.includes('结论'))
    assert.ok(compact.includes('报告'))
    assert.ok(!compact.includes('file:///'))

    // Truncated mid-URL markdown link from Orca agent list preview cap
    const truncated =
      '文档站主控已经严格按发布清单 [release-checklist.md](file:///workspace/docs/%E5%8F%91%E5%B8%83%E6%B8%85%E5%8D%95...'
    const cleaned = compactReply(truncated, 140)
    assert.ok(cleaned.includes('release-checklist.md'))
    assert.ok(!cleaned.includes('file:///'))
    assert.ok(!cleaned.includes('%E5%8F%91'))

    // Angle-bracket link + unclosed code fence
    const angle = '详见 [模板快照](</workspace/ops/snapshot.json>) ```json\n{"a":1'
    const cleanedAngle = compactReply(angle, 140)
    assert.ok(cleanedAngle.includes('模板快照'))
    assert.ok(!cleanedAngle.includes('/workspace/ops'))
  })

  test('coordinator/Bot answering subordinate question never inverts hierarchy or swallows final report', () => {
    const botId = '40000001-1111-4111-8111-000000000001'
    const workerId = '40000001-1111-4111-8111-000000000002'

    const sessions = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: 'p-bot',
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 5_060_000,
          lastAssistantMessage: '全部交付已汇总完毕。'
        }),
        session({
          id: workerId,
          paneKey: 'p-worker',
          workspace: '规则引擎',
          title: '模块A',
          rawState: 'done',
          updatedAt: 5_050_000,
          lastAssistantMessage: '已交卷给总控助手。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: 'p-bot',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${workerId.toUpperCase()} (orca_session_id:${workerId}) (status) ──── Re: 派活`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: workerId,
              paneKey: 'p-worker',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 派活`
            }
          ]
        }
      ],
      [
        // 1. Bot delegates to worker
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${workerId}`,
          created_at: new Date(5_000_000).toISOString()
        },
        // 2. Subordinate asks Bot a mid-task clarification question
        {
          id: 'm2',
          type: 'question',
          from_handle: `orca_session_id:${workerId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(5_010_000).toISOString()
        },
        // 3. Bot answers subordinate's clarification
        {
          id: 'm3',
          type: 'answer',
          thread_id: 'm2',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${workerId}`,
          created_at: new Date(5_015_000).toISOString()
        },
        // 4. Worker finishes and reports status back to Bot
        {
          id: 'm4',
          type: 'status',
          thread_id: 'm1',
          from_handle: `orca_session_id:${workerId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(5_049_000).toISOString()
        }
      ],
      5_065_000
    )

    const bot = sessions.find((s) => s.id === botId)!
    assert.equal(bot.lastOutgoingAgentReplyAt, undefined)
    assert.equal(bot.lastIncomingDelegationAt, undefined)

    const res = reconcileSessions(followedStore(sessions, 5_000_000), sessions, {
      now: 5_065_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(res.store.records[botId].bucket, 'review')
    assert.equal(res.store.records[workerId].bucket, 'done')
  })

  test('interleaved mid-turn Bot injection never swallows an unanswered direct human question', () => {
    const botId = '50000001-1111-4111-8111-000000000001'
    const feId = '50000001-1111-4111-8111-000000000002'

    // 1. User directly starts a human turn on 前端主控
    const s1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'working', updatedAt: 6_010_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'working',
              stateStartedAt: 6_005_000,
              prompt: '专门的性能评测应该单独开一个会话并跑对照复核'
            }
          ]
        }
      ]
    )
    const r1 = reconcileSessions(followedStore(s1, 6_000_000), s1, {
      now: 6_010_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r1.store.records[feId].pendingHumanTurn, true)

    // 2. Mid-turn, 总控助手 injects a question via `run:run_fe` overwriting `prompt`, and 前端主控 replies status to 总控助手 while also answering user.
    const s2 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_060_000 }),
        session({
          id: feId,
          paneKey: 'p-fe',
          title: '前端主控',
          workspace: '前端改版',
          rawState: 'done',
          updatedAt: 6_055_000,
          lastAssistantMessage: '性能对照结果和总控助手的方案都已就绪。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 落地三项方案`
            }
          ]
        }
      ],
      [
        {
          id: 'm-run',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: 'run:run_fe',
          created_at: new Date(6_020_000).toISOString()
        },
        {
          id: 'm-rep',
          type: 'status',
          thread_id: 'm-run',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(6_054_000).toISOString()
        }
      ],
      6_065_000
    )
    const fe2 = s2.find((x) => x.id === feId)!
    // `run:run_fe` was inferred from thread_id!
    assert.equal(fe2.lastIncomingDelegationAt, 6_020_000)

    const r2 = reconcileSessions(r1.store, s2, { now: 6_065_000, seedExistingDoneOnFirstRun: true })
    // MUST enter review so user's direct question is NOT swallowed!
    assert.equal(r2.store.records[feId].bucket, 'review')

    // 3. After user clicks 确认完成, a subsequent pure Bot-only turn stays cleanly out of review.
    const afterDone = markCardDone(r2.store, fe2, 6_100_000)
    assert.equal(afterDone.records[feId].pendingHumanTurn, false)

    const s3 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_200_000 }),
        session({
          id: feId,
          paneKey: 'p-fe',
          title: '前端主控',
          workspace: '前端改版',
          rawState: 'done',
          updatedAt: 6_210_000,
          lastAssistantMessage: '纯Bot任务已完成并回传。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 纯Bot巡检`
            }
          ]
        }
      ],
      [
        {
          id: 'm-pure-q',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${feId}`,
          created_at: new Date(6_200_000).toISOString()
        },
        {
          id: 'm-pure-s',
          type: 'status',
          thread_id: 'm-pure-q',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(6_209_000).toISOString()
        }
      ],
      6_215_000
    )
    const r3 = reconcileSessions(afterDone, s3, { now: 6_215_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[feId].bucket, 'done')
  })

  test('multi-hop delegated chain propagates activeChildCount up to Bot and counts unread outgoing questions', () => {
    const botId = '60000001-1111-4111-8111-000000000001'
    const leadId = '60000001-1111-4111-8111-000000000002'
    const siteId = '60000001-1111-4111-8111-000000000003'

    // 2-hop chain: 总控助手 (done) -> 架构主控 (done) -> 文档站改版 (working)
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 7_000_000 }),
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'done', updatedAt: 7_010_000 }),
        session({ id: siteId, paneKey: 'p-site', workspace: '文档站', title: '文档站改版', rawState: 'working', updatedAt: 7_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 架构统筹`
            },
            {
              orcaSessionId: siteId,
              paneKey: 'p-site',
              state: 'working',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (handoff) ──── 改版`
            }
          ]
        }
      ],
      [
        // Plus an unread outgoing question from Bot sent 5s ago (target not yet awake)
        {
          id: 'm-unread',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          read: 0,
          created_at: new Date(7_020_000).toISOString()
        }
      ],
      7_025_000
    )

    const bot = enriched.find((s) => s.id === botId)!
    const lead = enriched.find((s) => s.id === leadId)!
    assert.ok((bot.activeChildCount ?? 0) >= 2)
    assert.equal(lead.activeChildCount, 1)
  })

  test('hasLiveParent respects manual reopen, brand-new empty chats stay out of review, and long ellipsized tab titles still match', () => {
    const sub = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, updatedAt: 1000 })
    const emptyNew = session({ id: 'empty-1', rawState: 'done', lastAssistantMessage: '', updatedAt: 1000 })
    const r0 = reconcileSessions({ version: 1, bootstrapped: true, records: {} }, [sub, emptyNew], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    // New subtask conversations are not auto-recorded; explicit manual reopen still works on an existing record.
    assert.equal(r0.store.records['sub-1'], undefined)
    assert.equal(r0.store.records['empty-1'], undefined)
    assert.equal(r0.newlyInReview.length, 0)

    // Worker subtasks never enter the board even if manually reopened on a legacy record.
    const reopened = reopenCardToReview(r0.store, sub, 3000)
    const r1 = reconcileSessions(reopened, [sub, emptyNew], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records['sub-1'], undefined)

    // Reopened ordinary main cards still sort to top of review by reviewSinceAt!
    const olderReview = session({ id: 'older-1', rawState: 'done', updatedAt: 2500, lastAssistantMessage: '旧回复' })
    const opener = session({ id: 'reopen-main', rawState: 'done', updatedAt: 2400, lastAssistantMessage: '新回复' })
    const r2 = reconcileSessions(followedStore([olderReview, opener], 2300, emptyStore(), 'done'), [opener, olderReview], {
      now: 2600,
      seedExistingDoneOnFirstRun: false
    })
    const r2Reopened = reopenStoredCardToReview(r2.store, 'reopen-main', 2700)
    const { cards } = buildCards(
      reconcileSessions(r2Reopened, [opener, olderReview], { now: 2800, seedExistingDoneOnFirstRun: false }).store,
      [opener, olderReview],
      []
    )
    assert.equal(cards[0].id, 'reopen-main')

    // Ellipsized long title in crowded tab bar still matches!
    const longTitle = '04-构建三维场景渲染管线并多轮自动化视觉自查'
    const ellipsizedTree = `
      312 sortable 完成 04-构建三维场景渲染管线… 关闭选项卡 04-构建三维场景渲染管线…
    `
    assert.deepEqual(findChatElementInTree(ellipsizedTree, longTitle), { index: 312, via: 'tab' })
  })

  test('workers answering run:run_* coordinator mail or launched with task preamble stay out of review even after restart/inbox eviction, and stale sleeping chats or 1ms jitter never resurrect', () => {
    const runWorkerId = '70000001-1111-4111-8111-000000000001'
    const preambleWorkerId = '70000001-1111-4111-8111-000000000002'
    const staleSleepingId = 'old-sleep-1'
    const jitterDoneId = 'jitter-done-1'
    const now = 1_800_000_000_000

    const enriched = applyWorktreeHierarchy(
      [
        session({
          id: runWorkerId,
          paneKey: 'p-rw',
          workspace: '前端测试',
          title: '端到端浏览器自动化复验',
          rawState: 'done',
          updatedAt: now - 2000,
          lastAssistantMessage: '测试环境已保留，结果已交给主控。'
        }),
        session({
          id: preambleWorkerId,
          paneKey: 'p-pw',
          workspace: '运维脚本',
          title: '隔离验收工具升级任务',
          rawState: 'done',
          updatedAt: now - 1000,
          lastAssistantMessage: '任务完成。'
        }),
        session({
          id: staleSleepingId,
          paneKey: 'p-stale',
          workspace: '前端测试',
          title: '昨天睡着的旧对话',
          rawState: 'done',
          updatedAt: now - 24 * 60 * 60 * 1000,
          lastAssistantMessage: '昨天写完的旧回复。'
        }),
        session({
          id: jitterDoneId,
          paneKey: 'p-jit',
          workspace: '前端测试',
          title: '已完成但时间戳抖动1毫秒的对话',
          rawState: 'done',
          updatedAt: now - 3600_000,
          lastAssistantMessage: '早已确认完成。'
        })
      ],
      [
        {
          agents: [
            {
              orcaSessionId: runWorkerId,
              paneKey: 'p-rw',
              parentPaneKey: null,
              state: 'done',
              prompt:
                '──── From: RUN:RUN_SAMPLE01 (run:run_sample01) (status) ──── Subject: Re: Question Root cause of login timeout'
            },
            {
              orcaSessionId: preambleWorkerId,
              paneKey: 'p-pw',
              parentPaneKey: null,
              state: 'done',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_sample01 === TASK ==='
            },
            {
              orcaSessionId: staleSleepingId,
              paneKey: 'p-stale',
              parentPaneKey: null,
              state: 'done',
              prompt: '昨天的普通提问'
            },
            {
              orcaSessionId: jitterDoneId,
              paneKey: 'p-jit',
              parentPaneKey: null,
              state: 'done',
              prompt: '之前问的问题'
            }
          ]
        }
      ],
      [] // Empty inbox simulating old messages evicted past window!
    )

    const rw = enriched.find((s) => s.id === runWorkerId)!
    const pw = enriched.find((s) => s.id === preambleWorkerId)!
    assert.equal(rw.promptMailFromRunId, 'run_sample01')
    assert.equal(pw.isDispatchedWorkerPrompt, true)

    // Seed jitterDoneId as an already-followed completed card, then bump updatedAt by +1ms with identical reply.
    const jitterSession = enriched.find((s) => s.id === jitterDoneId)!
    const baseStore = markCardDone({ version: 1, bootstrapped: true, delegationMigrationV3: true, records: {} }, jitterSession, now)
    assert.equal(baseStore.records[jitterDoneId].bucket, 'done')

    const jittered = enriched.map((s) => (s.id === jitterDoneId ? { ...s, updatedAt: s.updatedAt + 1 } : s))
    const res = reconcileSessions(baseStore, jittered, { now: now + 5000, seedExistingDoneOnFirstRun: true })
    // Worker subtasks are filtered out of auto-collection entirely (no new review/done records).
    assert.equal(res.store.records[runWorkerId], undefined)
    assert.equal(res.store.records[preambleWorkerId], undefined)
    // Unfollowed stale historical chats stay off the board entirely instead of resurrecting.
    assert.equal(res.store.records[staleSleepingId], undefined)
    assert.equal(res.store.records[jitterDoneId].bucket, 'done')
    assert.equal(res.newlyInReview.length, 0)
  })

  test('resolves structworker_ and dispatch: handles across multi-layer sub-coordinators even when worker_done overwrites prompt and paneKey suffix rotates', () => {
    const botId = '80000001-1111-4111-8111-000000000001'
    const subCoordId = '80000001-1111-4111-8111-000000000002'
    const leafWorkerId = '80000001-1111-4111-8111-000000000003'
    const subHandle = 'structworker_80000001-aaaa-4aaa-8aaa-000000000002'
    const leafHandle = 'structworker_80000001-aaaa-4aaa-8aaa-000000000003'

    const workers = [
      {
        dispatchId: 'ctx_sub_latest',
        runId: 'run_parent_01',
        workerState: 'succeeded',
        agentTerminalHandle: subHandle,
        resource: {
          terminalHandle: subHandle,
          endpointIncarnation: `structured:${subCoordId}`,
          originDispatchId: 'ctx_sub_origin',
          ownerDispatchId: 'ctx_sub_latest',
          priorOwnerDispatchIds: ['ctx_sub_origin']
        }
      },
      {
        dispatchId: 'ctx_leaf_01',
        runId: 'run_sub_02',
        workerState: 'running',
        agentTerminalHandle: leafHandle,
        resource: {
          terminalHandle: leafHandle,
          endpointIncarnation: `structured:${leafWorkerId}`,
          ownerDispatchId: 'ctx_leaf_01'
        }
      }
    ]
    const runs = [
      {
        id: 'run_sub_02',
        objective: '子模块回归测试与代码审查',
        coordinator_handle: subHandle
      }
    ]

    // Phase 1: Leaf worker is actively running under sub-coordinator's Run while sub-coordinator & Bot wait (parentPaneKey null!).
    const phase1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: `structured-agent-session-${botId}:new-bot`, workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 10_000_000 }),
        session({ id: subCoordId, paneKey: `structured-agent-session-${subCoordId}:new-sub`, workspace: '后端接口服务', title: '多路集成测试协调者', rawState: 'done', updatedAt: 10_010_000 }),
        session({ id: leafWorkerId, paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`, workspace: '后端接口服务', title: '独立代码审查工', rawState: 'working', updatedAt: 10_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: `structured-agent-session-${botId}:new-bot`, state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: subCoordId,
              paneKey: `structured-agent-session-${subCoordId}:new-sub`,
              parentPaneKey: null,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_LEAF (${leafHandle}) (worker_done) ──── 阶段回执`
            },
            {
              orcaSessionId: leafWorkerId,
              paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
              parentPaneKey: null,
              state: 'working',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_leaf_01'
            }
          ]
        }
      ],
      [
        {
          id: 'msg_handoff',
          type: 'handoff',
          from_handle: `orca_session_id:${botId}`,
          to_handle: subHandle,
          sender_pane_key: null,
          read: 1,
          created_at: new Date(10_005_000).toISOString()
        }
      ],
      10_025_000,
      workers,
      runs
    )

    const bot1 = phase1.find((s) => s.id === botId)!
    const sub1 = phase1.find((s) => s.id === subCoordId)!
    const leaf1 = phase1.find((s) => s.id === leafWorkerId)!
    assert.equal(leaf1.hasLiveParent, true)
    assert.equal(leaf1.isSupervisedWorker, true)
    assert.equal(sub1.activeChildCount, 1)
    assert.equal(bot1.activeChildCount, 1)

    const r1 = reconcileSessions(followedStore(phase1, 10_000_000), phase1, {
      now: 10_025_000,
      seedExistingDoneOnFirstRun: false
    })
    // The Bot main conversation stays working while workers run; worker subtask records are never auto-created.
    assert.equal(r1.store.records[botId].bucket, 'working')
    assert.equal(r1.store.records[subCoordId], undefined)
    assert.equal(r1.store.records[leafWorkerId], undefined)
    const r1Cards = buildCards(r1.store, phase1, []).cards
    assert.equal(r1Cards.length, 1)
    assert.equal(r1Cards[0].id, botId)
    assert.equal(r1Cards[0].bucket, 'working')

    // Phase 2: Leaf sends worker_done to run_sub_02 (overwriting sub-coord prompt);
    // sub-coord replies status to 总控助手 with `sender_pane_key: null` (even with empty `workers` using rotated `sender_pane_key`!).
    const phase2Inbox = [
      {
        id: 'msg_old_worker_done',
        type: 'worker_done',
        from_handle: subHandle,
        to_handle: 'run:run_parent_01',
        sender_pane_key: `structured-agent-session-${subCoordId}:old-conv-suffix-before-restart`,
        read: 1,
        created_at: new Date(9_900_000).toISOString()
      },
      {
        id: 'msg_handoff',
        type: 'handoff',
        from_handle: `orca_session_id:${botId}`,
        to_handle: subHandle,
        sender_pane_key: null,
        read: 1,
        created_at: new Date(10_005_000).toISOString()
      },
      {
        id: 'msg_leaf_done',
        type: 'worker_done',
        from_handle: leafHandle,
        to_handle: 'run:run_sub_02',
        sender_pane_key: `structured-agent-session-${leafWorkerId}:rotated-leaf-suffix`,
        read: 1,
        created_at: new Date(10_060_000).toISOString()
      },
      {
        id: 'msg_sub_status',
        type: 'status',
        thread_id: 'msg_handoff',
        from_handle: subHandle,
        to_handle: `orca_session_id:${botId}`,
        sender_pane_key: null,
        read: 1,
        created_at: new Date(10_090_000).toISOString()
      }
    ]

    // Verify it resolves cleanly even when `workers` and `runs` are empty (pure inbox fallback with rotated paneKey suffix)!
    const phase2 = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: `structured-agent-session-${botId}:new-bot`,
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 10_120_000,
          lastAssistantMessage: '多路集成测试已全部收口，验收结论如下。'
        }),
        session({
          id: subCoordId,
          paneKey: `structured-agent-session-${subCoordId}:new-sub`,
          workspace: '后端接口服务',
          title: '多路集成测试协调者',
          rawState: 'done',
          updatedAt: 10_100_000,
          lastAssistantMessage: '已向总控助手回传完整结果。'
        }),
        session({
          id: leafWorkerId,
          paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
          workspace: '后端接口服务',
          title: '独立代码审查工',
          rawState: 'done',
          updatedAt: 10_065_000,
          lastAssistantMessage: '终验报告已落盘。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: `structured-agent-session-${botId}:new-bot`,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_SUB (${subHandle}) (status) ──── Re: 集成测试`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: subCoordId,
              paneKey: `structured-agent-session-${subCoordId}:new-sub`,
              parentPaneKey: null,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_LEAF (${leafHandle}) (worker_done) ──── 终验完工`
            },
            {
              orcaSessionId: leafWorkerId,
              paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
              parentPaneKey: null,
              state: 'done',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_leaf_01'
            }
          ]
        }
      ],
      phase2Inbox,
      10_125_000
    )

    const sub2 = phase2.find((s) => s.id === subCoordId)!
    assert.equal(sub2.lastIncomingDelegationAt, 10_005_000)
    assert.equal(sub2.lastOutgoingAgentReplyAt, 10_090_000)
    assert.equal(sub2.lastOutgoingAgentReplyToIsBot, true)

    // Even if `subCoordId` had previously leaked into `review` in persisted storage, reload routes its
    // agent-reviewed done turn back to `done` (this inbox-fallback phase carries no live worker-list flags).
    const pollutedStore = {
      ...r1.store,
      records: {
        ...r1.store.records,
        [subCoordId]: {
          id: subCoordId,
          bucket: 'review' as const,
          lastRawState: 'done' as const,
          lastUpdatedAt: 10_100_000,
          lastReplyHash: hashText('旧子任务回复'),
          reviewSinceAt: 10_100_500,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          followed: true,
          lastSeenAt: 10_100_000,
          snapshot: snapshotFromSession(phase2.find((s) => s.id === subCoordId)!)
        }
      }
    }
    const r2 = reconcileSessions(pollutedStore, phase2, { now: 10_125_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[subCoordId].bucket, 'done')
    assert.equal(r2.store.records[leafWorkerId], undefined)
    assert.equal(r2.store.records[botId].bucket, 'review')

    // Phase 3: Once a session is flagged as a supervised worker subtask, its legacy record is dropped and
    // it never leaks into the human review queue even with a brand-new direct human prompt.
    const phase3 = phase2.map((s) =>
      s.id === subCoordId
        ? {
            ...s,
            isSupervisedWorker: true,
            rawState: 'working' as const,
            stateStartedAt: 10_500_000,
            updatedAt: 10_500_000,
            prompt: '把第三个接口的超时提示再改清晰一点',
            promptMailType: undefined
          }
        : s
    )
    const r3a = reconcileSessions(r2.store, phase3, { now: 10_500_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3a.store.records[subCoordId], undefined)
    const phase3Done = phase3.map((s) =>
      s.id === subCoordId
        ? { ...s, rawState: 'done' as const, updatedAt: 10_540_000, lastAssistantMessage: '超时提示已更新完成。' }
        : s
    )
    const r3b = reconcileSessions(r3a.store, phase3Done, { now: 10_540_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3b.store.records[subCoordId], undefined)
    assert.equal(r3b.newlyInReview.some((x) => x.id === subCoordId), false)
  })

  test('dispatch: handle resolution preserves coordinator steering direction without inverting top-level human coordinators', () => {
    const humanCoordId = '90000001-1111-4111-8111-000000000001'
    const workerId = '90000001-1111-4111-8111-000000000002'
    const subLeafId = '90000001-1111-4111-8111-000000000003'

    const workers = [
      {
        dispatchId: 'ctx_worker_01',
        runId: 'run_deck_01',
        agentTerminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000002',
        resource: {
          terminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000002',
          endpointIncarnation: `structured:${workerId}`
        }
      },
      {
        dispatchId: 'ctx_sub_leaf',
        runId: 'run_nested',
        agentTerminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
        resource: {
          terminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
          endpointIncarnation: `structured:${subLeafId}`
        }
      }
    ]
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: humanCoordId, paneKey: 'p-hc', title: '演示文稿主控', rawState: 'done', updatedAt: 11_100_000 }),
        session({ id: workerId, paneKey: 'p-w', title: '演示文稿子工', rawState: 'done', updatedAt: 11_090_000 }),
        session({ id: subLeafId, paneKey: 'p-leaf', title: '孙子工', rawState: 'done', updatedAt: 11_080_000 })
      ],
      [
        {
          agents: [
            { orcaSessionId: humanCoordId, paneKey: 'p-hc', state: 'done', prompt: '做完演示文稿汇总给我' },
            { orcaSessionId: workerId, paneKey: 'p-w', state: 'done', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_1' },
            { orcaSessionId: subLeafId, paneKey: 'p-leaf', state: 'done', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_2' }
          ]
        }
      ],
      [
        // Coordinator steers its supervised worker via `status` -> `dispatch:ctx_worker_01` (MUST NOT mark coordinator as reporting upward!)
        {
          id: 'm-steer',
          type: 'status',
          from_handle: `orca_session_id:${humanCoordId}`,
          to_handle: 'dispatch:ctx_worker_01',
          created_at: new Date(11_050_000).toISOString()
        },
        // Nested sub-leaf reports `worker_done` to worker's `dispatch:ctx_worker_01` (ALWAYS child -> parent!)
        {
          id: 'm-leaf',
          type: 'worker_done',
          from_handle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
          to_handle: 'dispatch:ctx_worker_01',
          created_at: new Date(11_079_000).toISOString()
        }
      ],
      11_110_000,
      workers,
      []
    )

    const hc = enriched.find((s) => s.id === humanCoordId)!
    const leaf = enriched.find((s) => s.id === subLeafId)!
    assert.equal(hc.lastOutgoingAgentReplyAt, undefined)
    assert.equal(leaf.lastOutgoingAgentReplyAt, 11_079_000)

    const res = reconcileSessions(followedStore(enriched, 11_080_000), enriched, {
      now: 11_110_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(res.store.records[humanCoordId].bucket, 'review')
    // Worker subtask legacy records are dropped; they never become independent review/done cards.
    assert.equal(res.store.records[workerId], undefined)
    assert.equal(res.store.records[subLeafId], undefined)
  })

  test('agent launch delegated session clears stale pendingHumanTurn, routes completion to Bot, and still catches subsequent direct human follow-ups', () => {
    const botId = 'a0000001-1111-4111-8111-000000000001'
    const swarmId = 'a0000001-1111-4111-8111-000000000002'
    const plainLaunchId = 'a0000001-1111-4111-8111-000000000003'

    const fullSwarmPrompt = [
      '/swarm 在隔离目录从零构建基准测试系统并跑对照评测。',
      '三、最终交付与回报总控助手',
      '"$ORCA_CLI_COMMAND" orchestration send --to orca_session_id:a0000001-1111-4111-8111-000000000001 --type status --subject "Swarm完工" --body "ok" --json'
    ].join('\n')
    const parsedLaunch = parseDelegatedLaunchPrompt(fullSwarmPrompt)
    assert.deepEqual(parsedLaunch, { targetHandle: `orca_session_id:${botId}` })
    assert.equal(parseDelegatedLaunchPrompt('用户亲自随便问一个问题，没有命令'), null)

    const shortPromptPrefix = '/swarm 在隔离目录从零构建基准测试系统并跑对照评测。'

    // Step 0: Simulate legacy storage where Swarm was already misclassified as `pendingHumanTurn: true`.
    const legacyStore = reconcileSessions(
      emptyStore(),
      [
        session({
          id: swarmId,
          paneKey: 'p-swarm',
          workspace: '后端接口服务',
          title: '多路并行构建与对照测试',
          rawState: 'working',
          stateStartedAt: 12_000_000,
          updatedAt: 12_010_000,
          prompt: shortPromptPrefix
        })
      ],
      { now: 12_010_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(legacyStore.records[swarmId].pendingHumanTurn, true)
    assert.equal(legacyStore.records[swarmId].lastHumanPromptAt, 12_000_000)

    // Step 1: With launch delegation map populated, reload cleans up stale `pendingHumanTurn` while Swarm is still running
    // AND links active child onto 总控助手 while 总控助手 is on the same turn!
    const launchMap = new Map([[swarmId, parsedLaunch!]])
    const step1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_000_500 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', updatedAt: 12_050_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', stateStartedAt: 11_990_000, prompt: '启动第二阶段' }]
        },
        {
          agents: [{ orcaSessionId: swarmId, paneKey: 'p-swarm', state: 'working', stateStartedAt: 12_000_000, prompt: shortPromptPrefix }]
        }
      ],
      [],
      12_050_000,
      [],
      [],
      launchMap
    )
    const bot1 = step1.find((s) => s.id === botId)!
    const swarm1 = step1.find((s) => s.id === swarmId)!
    assert.equal(swarm1.isAgentLaunchedDelegation, true)
    assert.equal(swarm1.delegatedReviewerName, '总控助手')
    assert.equal(bot1.activeChildCount, 1)

    const r1 = reconcileSessions(legacyStore, step1, { now: 12_050_000, seedExistingDoneOnFirstRun: true })
    // Delegated swarm worker is a derived subtask; its old record is dropped and it never enters the board,
    // while the Bot main card annotates it as a running subtask.
    assert.equal(r1.store.records[swarmId], undefined)
    const r1Cards = buildCards(r1.store, step1, []).cards
    const botCard1 = r1Cards.find((c) => c.id === botId)!
    assert.equal(botCard1.bucket, 'working')
    assert.equal(botCard1.runningSubtaskCount, 1)
    assert.deepEqual(botCard1.runningSubtaskTitles, ['多路并行构建与对照测试'])

    // Step 1b: Once the user starts a brand-new direct human turn on 总控助手 later, earlier background Swarm does NOT deadlock 总控助手!
    const step1b = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_300_000 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', updatedAt: 12_300_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', stateStartedAt: 12_250_000, prompt: '排查审查看板问题' }]
        },
        {
          agents: [{ orcaSessionId: swarmId, paneKey: 'p-swarm', state: 'working', stateStartedAt: 12_000_000, prompt: shortPromptPrefix }]
        }
      ],
      [],
      12_300_000,
      [],
      [],
      launchMap
    )
    assert.equal(step1b.find((s) => s.id === botId)!.activeChildCount, 0)

    // Step 2: Even an `agent launch` session whose prompt had NO detectable callback text (so `pendingHumanTurn = true`)
    // is cleanly routed to `done` once it sends `status` to 总控助手 with NO mid-turn interleaved delegation!
    const plainRun = session({
      id: plainLaunchId,
      paneKey: 'p-plain',
      workspace: '后端接口服务',
      title: '普通拉起委托任务',
      rawState: 'working',
      stateStartedAt: 12_100_000,
      updatedAt: 12_100_000,
      prompt: '帮我跑完这个实验并写报告'
    })
    const plainWorkingBase = reconcileSessions(r1.store, [plainRun], {
      now: 12_100_000,
      seedExistingDoneOnFirstRun: true
    }).store
    assert.equal(plainWorkingBase.records[plainLaunchId].pendingHumanTurn, true)
    const plainWorking = setCardFollowed(plainWorkingBase, plainLaunchId, true, plainRun, 12_100_000)

    const plainReported = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_420_000 }),
        session({
          id: plainLaunchId,
          paneKey: 'p-plain',
          workspace: '后端接口服务',
          title: '普通拉起委托任务',
          rawState: 'done',
          updatedAt: 12_410_000,
          lastAssistantMessage: '实验报告已回传总控助手。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        { agents: [{ orcaSessionId: plainLaunchId, paneKey: 'p-plain', state: 'done', prompt: '帮我跑完这个实验并写报告' }] }
      ],
      [
        {
          id: 'm-plain-status',
          type: 'status',
          from_handle: `orca_session_id:${plainLaunchId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(12_405_000).toISOString()
        }
      ],
      12_420_000
    )
    const r2 = reconcileSessions(plainWorking, plainReported, { now: 12_420_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[plainLaunchId].bucket, 'done')

    // Step 3: Later, the user directly types a follow-up question into `plainLaunchId` (no new status sent) -> MUST enter review!
    const humanFollowUp = plainReported.map((s) =>
      s.id === plainLaunchId
        ? {
            ...s,
            rawState: 'done' as const,
            updatedAt: 12_600_000,
            prompt: '把实验里的第三组数据单独列给我看',
            lastAssistantMessage: '第三组数据如下。'
          }
        : s
    )
    const r3 = reconcileSessions(r2.store, humanFollowUp, { now: 12_600_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[plainLaunchId].bucket, 'review')
  })

  test('extractSessionIdFromPaneKey, ellipsis click retry detector, and narrow tab / bare sidebar matching work reliably', () => {
    assert.equal(
      extractSessionIdFromPaneKey('structured-agent-session-80000001-1111-4111-8111-000000000002:old-conv-suffix'),
      '80000001-1111-4111-8111-000000000002'
    )
    assert.equal(
      shouldRetryClickWithRestoreWindow(
        "this button's title ends in an ellipsis, so it most likely opens a dialog or sheet that brings the app to the front; nothing was sent. Ask the user before retrying with --restore-window."
      ),
      true
    )
    assert.equal(shouldRetryClickWithRestoreWindow('element not found'), false)
    assert.equal(shouldFallbackToNextClickCandidate('element 441 has no clickable frame; no click was sent'), true)
    assert.equal(shouldFallbackToNextClickCandidate('permission denied'), false)

    // Priority-ordered multi-candidate matching skips offscreen sidebar rows when a tab candidate exists (or vice versa)
    const multiTree = [
      '441 outline row 工作中 多路并行构建与对照测试 - 正在运行',
      '204 sortable 完成 多路并行构建与对照测试 关闭选项卡 多路并行构建与对照测试'
    ].join('\n')
    assert.deepEqual(findChatElementsInTree(multiTree, '多路并行构建与对照测试'), [
      { index: 204, via: 'tab' },
      { index: 441, via: 'sidebar' }
    ])

    // Narrow 8-char ellipsized tab match
    const narrowTabTree = '204 sortable 完成 多路并行构建与对… 关闭选项卡 多路并行构建与对…'
    assert.deepEqual(findChatElementInTree(narrowTabTree, '多路并行构建与对照测试'), { index: 204, via: 'tab' })

    // Bare sidebar outline row without ` - <preview>` suffix (e.g. brand-new chat with empty reply)
    const bareSidebarTree = '88 outline row 工作中 审查看板插件主控 model-pro 1m'
    assert.deepEqual(findChatElementInTree(bareSidebarTree, '审查看板插件主控'), { index: 88, via: 'sidebar' })

    // Parsed structworker_ and dispatch: handles from mail envelopes
    const swParsed = parseInterAgentPrompt(
      '──── From: STRUCTWORKER_SAMPLE (structworker_80000001-aaaa-4aaa-8aaa-000000000003) (worker_done) ──── ok'
    )
    assert.equal(swParsed?.fromStructWorkerHandle, 'structworker_80000001-aaaa-4aaa-8aaa-000000000003')
    const dispParsed = parseInterAgentPrompt('──── From: DISPATCH (dispatch:ctx_sub_latest) (handoff) ──── hi')
    assert.equal(dispParsed?.fromDispatchHandle, 'dispatch:ctx_sub_latest')
  })
})

describe('storage size trim', () => {
  function fatDoneRecord(id: string, lastSeenAt: number, archived = false): StoredSessionRecord {
    const pad = 'x'.repeat(8_000)
    return {
      id,
      bucket: 'done',
      snapshot: {
        kind: 'chat',
        agent: 'cursor',
        worktreeId: 'wt',
        workspace: `工作区-${id}`,
        repo: 'repo',
        paneKey: `pane-${id}`,
        title: `标题-${id}`,
        replyPreview: pad,
        updatedAt: lastSeenAt,
        stateStartedAt: null
      },
      lastRawState: 'done',
      lastUpdatedAt: lastSeenAt,
      lastReplyHash: '1:a',
      reviewSinceAt: null,
      completedAt: lastSeenAt,
      completedTurnAt: lastSeenAt,
      completedReplyHash: '1:a',
      lastSeenAt,
      ...(archived ? { archivedAt: lastSeenAt } : {})
    }
  }

  function slimRecord(id: string, bucket: 'review' | 'working', lastSeenAt: number): StoredSessionRecord {
    return {
      id,
      bucket,
      snapshot: {
        kind: 'chat',
        agent: 'cursor',
        worktreeId: 'wt',
        workspace: `工作区-${id}`,
        repo: 'repo',
        paneKey: `pane-${id}`,
        title: `标题-${id}`,
        replyPreview: '短摘要',
        updatedAt: lastSeenAt,
        stateStartedAt: null
      },
      lastRawState: bucket === 'working' ? 'working' : 'done',
      lastUpdatedAt: lastSeenAt,
      lastReplyHash: '1:b',
      reviewSinceAt: bucket === 'review' ? lastSeenAt : null,
      completedAt: null,
      completedTurnAt: null,
      completedReplyHash: null,
      lastSeenAt
    }
  }

  test('trimStoreForStorage drops oldest non-archived done first and keeps review/working under the soft limit', () => {
    const records: Record<string, StoredSessionRecord> = {
      'keep-review': slimRecord('keep-review', 'review', 1),
      'keep-working': slimRecord('keep-working', 'working', 2),
      'done-old': fatDoneRecord('done-old', 10),
      'done-mid': fatDoneRecord('done-mid', 20),
      'done-new': fatDoneRecord('done-new', 30),
      'arch-old': fatDoneRecord('arch-old', 5, true),
      'arch-new': fatDoneRecord('arch-new', 40, true)
    }
    // Pad with enough fat done records that the serialized store exceeds the soft limit.
    for (let i = 0; i < 40; i += 1) {
      const id = `pad-done-${String(i).padStart(3, '0')}`
      records[id] = fatDoneRecord(id, 100 + i)
    }
    const oversized: PersistedReviewStore = { version: 1, bootstrapped: true, records }
    const before = storeSerializedByteLength(oversized)
    assert.ok(before > STORAGE_SOFT_LIMIT_BYTES, `expected oversized store, got ${before} bytes`)

    const trimmed = trimStoreForStorage(oversized)
    const after = storeSerializedByteLength(trimmed)
    assert.ok(after <= STORAGE_SOFT_LIMIT_BYTES, `trimmed payload still ${after} bytes`)
    assert.ok(trimmed.records['keep-review'], 'review must survive trim')
    assert.ok(trimmed.records['keep-working'], 'working must survive trim')
    // Oldest non-archived done should go before any archived done.
    assert.equal(trimmed.records['done-old'], undefined)
    assert.ok(trimmed.records['arch-old'], 'archived done should outlive older non-archived done when space allows')
  })

  test('trimStoreForStorage falls through to archived done only after non-archived done are exhausted', () => {
    const records: Record<string, StoredSessionRecord> = {
      'keep-review': slimRecord('keep-review', 'review', 1),
      'arch-a': fatDoneRecord('arch-a', 10, true),
      'arch-b': fatDoneRecord('arch-b', 20, true)
    }
    for (let i = 0; i < 40; i += 1) {
      const id = `only-arch-pad-${String(i).padStart(3, '0')}`
      records[id] = fatDoneRecord(id, 100 + i, true)
    }
    const oversized: PersistedReviewStore = { version: 1, bootstrapped: true, records }
    assert.ok(storeSerializedByteLength(oversized) > STORAGE_SOFT_LIMIT_BYTES)

    const trimmed = trimStoreForStorage(oversized)
    assert.ok(storeSerializedByteLength(trimmed) <= STORAGE_SOFT_LIMIT_BYTES)
    assert.ok(trimmed.records['keep-review'])
    // Oldest archived gone first once only archived done remain.
    assert.equal(trimmed.records['arch-a'], undefined)
  })

  test('trimStoreForStorage never drops working or followed records even when only they exceed the soft limit', () => {
    const records: Record<string, StoredSessionRecord> = {}
    for (let i = 0; i < 80; i += 1) {
      const id = `run-${String(i).padStart(3, '0')}`
      records[id] = {
        ...slimRecord(id, 'working', i + 1),
        followed: i % 2 === 0,
        snapshot: {
          ...slimRecord(id, 'working', i + 1).snapshot!,
          replyPreview: 'y'.repeat(4_000)
        }
      }
    }
    const oversized: PersistedReviewStore = { version: 1, bootstrapped: true, records }
    assert.ok(storeSerializedByteLength(oversized) > STORAGE_SOFT_LIMIT_BYTES)

    const trimmed = trimStoreForStorage(oversized)
    assert.ok(storeSerializedByteLength(trimmed) <= STORAGE_SOFT_LIMIT_BYTES)
    // Every working/followed record survives; only their offline-unsupported snapshots may be stripped.
    for (const id of Object.keys(records)) {
      assert.ok(trimmed.records[id], `working record ${id} must survive trim`)
    }
    assert.equal(trimmed.records['run-000'].followed, true)
    assert.equal(trimmed.records['run-001'].followed, false)
  })
})

describe('offline persisted cards', () => {
  test('a confirmed card still renders after its session disappears from the live list', () => {
    const s = session({ id: 'gone-1', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '报告已写完，请验收。' })
    const init = reconcileSessions(emptyStore(), [s], { now: 2000, seedExistingDoneOnFirstRun: false })
    const done = markCardDone(init.store, s, 3000)
    const { cards, workspaces, counts } = buildCards(done, [], [])

    assert.equal(cards.length, 1)
    assert.equal(cards[0].id, 'gone-1')
    assert.equal(cards[0].bucket, 'done')
    assert.equal(cards[0].title, '登录鉴权中间件重构')
    assert.equal(cards[0].workspace, '后端接口服务')
    assert.equal(cards[0].repo, 'acme-platform')
    assert.equal(cards[0].replyPreview, '报告已写完，请验收。')
    assert.equal(cards[0].completedAt, 3000)
    assert.equal(cards[0].updatedAt, 2000)
    assert.equal(cards[0].botHome, false)
    assert.equal(cards[0].archived, false)
    assert.equal(counts.done, 1)
    assert.equal(counts.review, 0)
    assert.equal(workspaces.length, 1)
    assert.equal(workspaces[0].name, '后端接口服务')
    // The record itself keeps a bounded preview, never the full transcript.
    assert.equal((done.records['gone-1'].snapshot as { replyPreview: string }).replyPreview, '报告已写完，请验收。')
  })

  test('offline archive and unarchive keep working without a live session', () => {
    const s = session({ id: 'arch-gone', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '已完成。' })
    const done = markCardDone(
      reconcileSessions(emptyStore(), [s], { now: 2000, seedExistingDoneOnFirstRun: false }).store,
      s,
      3000
    )
    const archived = archiveCard(done, 'arch-gone', 4000)
    const archivedCards = buildCards(archived, [], [])
    assert.equal(archivedCards.counts.archived, 1)
    assert.equal(archivedCards.cards[0].archived, true)
    assert.equal(archivedCards.cards[0].archivedAt, 4000)

    const restored = unarchiveCard(archived, 'arch-gone', 5000)
    const restoredCards = buildCards(restored, [], [])
    assert.equal(restoredCards.counts.archived, 0)
    assert.equal(restoredCards.cards[0].archived, false)
    assert.equal(restoredCards.cards[0].archivedAt, null)
  })

  test('offline 移回待审 stays visible as a review card and can be completed again offline', () => {
    const s = session({ id: 'reopen-gone', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '第一版。' })
    const done = markCardDone(
      reconcileSessions(emptyStore(), [s], { now: 2000, seedExistingDoneOnFirstRun: false }).store,
      s,
      3000
    )
    const reopened = reopenStoredCardToReview(done, 'reopen-gone', 4000)
    const reviewCards = buildCards(reopened, [], [])
    assert.equal(reviewCards.counts.review, 1)
    assert.equal(reviewCards.counts.done, 0)
    assert.equal(reviewCards.cards.length, 1)
    assert.equal(reviewCards.cards[0].bucket, 'review')
    assert.equal(reviewCards.cards[0].reviewSinceAt, 4000)
    assert.equal(reviewCards.cards[0].completedAt, null)
    // The card fingerprint stays anchored to its existing reply, not to an invented turn.
    assert.equal(reopened.records['reopen-gone'].completedReplyHash, null)
    assert.equal(reopened.records['reopen-gone'].lastReplyHash, done.records['reopen-gone'].lastReplyHash)

    const completedAgain = markStoredCardDone(reopened, 'reopen-gone', 5000)
    const doneCards = buildCards(completedAgain, [], [])
    assert.equal(doneCards.counts.done, 1)
    assert.equal(doneCards.counts.review, 0)
    assert.equal(doneCards.cards[0].bucket, 'done')
    assert.equal(doneCards.cards[0].completedAt, 5000)
  })

  test('offline Bot home records still render as cards with counts and workspaces', () => {
    const s = session({
      id: 'bot-gone',
      rawState: 'done',
      updatedAt: 2000,
      lastAssistantMessage: '主聊天回复。',
      workspace: '日常协作助手',
      repo: 'Bots',
      title: '主聊天',
      isBotHomeChat: true
    })
    const done = markCardDone(
      reconcileSessions(emptyStore(), [s], { now: 2000, seedExistingDoneOnFirstRun: false }).store,
      s,
      3000
    )
    const { cards, counts, workspaces } = buildCards(done, [], [])
    assert.equal(cards.length, 1)
    assert.equal(cards[0].id, 'bot-gone')
    assert.equal(cards[0].botHome, true)
    assert.equal(cards[0].bucket, 'done')
    assert.equal(counts.done, 1)
    assert.equal(workspaces.length, 1)
  })

  test('hiddenWorkspaces still filter offline persisted cards', () => {
    const s = session({ id: 'hidden-gone', workspace: '归档项目', rawState: 'done', updatedAt: 2000 })
    const done = markCardDone(
      reconcileSessions(emptyStore(), [s], { now: 2000, seedExistingDoneOnFirstRun: false }).store,
      s,
      3000
    )
    assert.equal(buildCards(done, [], []).cards.length, 1)
    const hidden = buildCards(done, [], parseHiddenWorkspaces('归档项目，其他'))
    assert.equal(hidden.cards.length, 0)
    assert.equal(hidden.counts.done, 0)
    assert.equal(hidden.workspaces.length, 0)
  })

  test('a live session always wins over its persisted snapshot and never produces a duplicate card', () => {
    const s = session({ id: 'both-1', rawState: 'done', updatedAt: 2000, title: '旧标题', lastAssistantMessage: '旧回复' })
    const done = markCardDone(
      reconcileSessions(emptyStore(), [s], { now: 2000, seedExistingDoneOnFirstRun: false }).store,
      s,
      3000
    )
    const live = { ...s, title: '在线新标题', lastAssistantMessage: '新回复', updatedAt: 9000 }
    const { cards, counts } = buildCards(done, [live], [])
    assert.equal(cards.length, 1)
    assert.equal(cards[0].id, 'both-1')
    assert.equal(cards[0].title, '在线新标题')
    assert.equal(cards[0].replyPreview, '新回复')
    assert.equal(cards[0].updatedAt, 9000)
    assert.equal(counts.done, 1)
  })

  test('a working record whose session vanished is not rendered as still running', () => {
    const s = session({ id: 'vanished-working', rawState: 'working', updatedAt: 2000, lastAssistantMessage: '' })
    const rec = reconcileSessions(emptyStore(), [s], { now: 2000, seedExistingDoneOnFirstRun: true })
    const { cards, counts } = buildCards(rec.store, [], [])
    assert.equal(cards.length, 0)
    assert.equal(counts.working, 0)
  })

  test('offline done cards sort newest-completed first alongside live cards', () => {
    const older = session({ id: 'off-older', rawState: 'done', updatedAt: 1000, lastAssistantMessage: '旧' })
    const newer = session({ id: 'off-newer', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '新' })
    const liveDone = session({ id: 'live-done', rawState: 'done', updatedAt: 3000, lastAssistantMessage: '活' })

    let store = reconcileSessions(emptyStore(), [older, newer, liveDone], {
      now: 4000,
      seedExistingDoneOnFirstRun: false
    }).store
    store = markCardDone(store, older, 5000)
    store = markCardDone(store, newer, 7000)
    store = markCardDone(store, liveDone, 6000)

    // Only `live-done` is still listed; the other two were persisted offline.
    const { cards } = buildCards(store, [liveDone], [])
    assert.deepEqual(cards.map((c) => c.id), ['off-newer', 'live-done', 'off-older'])
  })

  test('legacy records without display snapshots neither crash nor reset, and live ones are backfilled', () => {
    const legacyRecord = {
      id: 'legacy-1',
      bucket: 'done' as const,
      lastRawState: 'done' as const,
      lastUpdatedAt: 1000,
      lastReplyHash: '4:abcd',
      reviewSinceAt: null,
      completedAt: 1000,
      completedTurnAt: 1000,
      completedReplyHash: '4:abcd',
      lastSeenAt: 1000
    }
    const legacyStore = { version: 1 as const, bootstrapped: true, records: { 'legacy-1': legacyRecord } }

    // normalizeStore keeps the record (no whole-store reset) and buildCards skips what it cannot draw.
    const normalized = normalizeStore(legacyStore)
    assert.equal(normalized.bootstrapped, true)
    assert.deepEqual(Object.keys(normalized.records), ['legacy-1'])
    assert.equal(normalized.records['legacy-1'].snapshot, undefined)
    assert.equal(buildCards(normalized, [], []).cards.length, 0)

    // Reconcile retains it inside the 7-day window without touching it.
    const reconciled = reconcileSessions(legacyStore, [], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(reconciled.store.records['legacy-1'].bucket, 'done')
    assert.equal(reconciled.store.records['legacy-1'].lastSeenAt, 1000)

    // Once the same session is listed again, reconcile backfills a snapshot and the card is drawable offline.
    const live = session({ id: 'legacy-1', rawState: 'done', updatedAt: 9000, lastAssistantMessage: '旧回复可见' })
    const backfilled = reconcileSessions(reconciled.store, [live], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(backfilled.store.records['legacy-1'].snapshot?.title, live.title)
    const offlineAfterBackfill = buildCards(backfilled.store, [], [])
    assert.equal(offlineAfterBackfill.cards.length, 1)
    assert.equal(offlineAfterBackfill.cards[0].id, 'legacy-1')
    // Past the 7-day retention window the offline record is pruned as before.
    const pruned = reconcileSessions(backfilled.store, [], { now: 9000 + 8 * 24 * 60 * 60 * 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(pruned.store.records['legacy-1'], undefined)
    assert.equal(buildCards(pruned.store, [], []).cards.length, 0)
  })
})

describe('bot chat title resolution', () => {
  test('parseBotChatTitles keys by bare session id and skips rows without a usable title', () => {
    const parsed = parseBotChatTitles({
      bot: '日常协作助手',
      chats: [
        { id: 'd00112ae-7763-4d3f-afd5-43e1da0f4c63', title: '示例报表联动调整', home: false },
        { id: 'c930ff29-6557-48ea-a25e-05f5dd5f7d06', title: 'Home', home: true },
        { id: '9c2b08e4-c831-41db-9b77-4dfb0127228c', title: null, home: false },
        { id: 'aa11bb22-cc33-4dd4-8ee5-ff6677889900', title: null, home: true },
        { id: '', title: '无编号', home: false }
      ]
    })
    assert.equal(parsed.size, 3)
    assert.deepEqual(parsed.get('d00112ae-7763-4d3f-afd5-43e1da0f4c63'), {
      title: '示例报表联动调整',
      home: false
    })
    assert.deepEqual(parsed.get('c930ff29-6557-48ea-a25e-05f5dd5f7d06'), { title: 'Home', home: true })
    // A Home chat can come back with a null title; keep it so it still renders as 主聊天.
    assert.deepEqual(parsed.get('aa11bb22-cc33-4dd4-8ee5-ff6677889900'), { title: '', home: true })
    assert.equal(parsed.get('9c2b08e4-c831-41db-9b77-4dfb0127228c'), undefined)
    assert.equal(parseBotChatTitles(null).size, 0)
  })

  test('applyBotChatTitles replaces Bot titles, maps home chats to 主聊天, falls back and leaves non-Bot sessions alone', () => {
    const botId = 'd00112ae-7763-4d3f-afd5-43e1da0f4c63'
    const botHomeId = 'c930ff29-6557-48ea-a25e-05f5dd5f7d06'
    const botUnknownId = '9c2b08e4-c831-41db-9b77-4dfb0127228c'
    const plainChat = session({ id: 'plain-chat', title: '登录鉴权中间件重构', botName: undefined })
    const terminal = session({ id: 'plain-term', kind: 'terminal', title: '构建日志', botName: undefined })
    const sessions = [
      session({ id: `chat:${botId}`, title: '日常协作助手', workspace: '日常协作助手', botName: '日常协作助手' }),
      session({ id: botHomeId, title: '日常协作助手', workspace: '日常协作助手', botName: '日常协作助手' }),
      session({ id: botUnknownId, title: '日常协作助手', workspace: '日常协作助手', botName: '日常协作助手' }),
      plainChat,
      terminal
    ]
    const titlesByBot = new Map([
      [
        '日常协作助手',
        new Map([
          [bareSessionId(botId), { title: '示例报表联动调整', home: false }],
          [bareSessionId(botHomeId), { title: 'Home', home: true }]
        ])
      ]
    ])

    const merged = applyBotChatTitles(sessions, titlesByBot)
    assert.equal(merged[0].title, '示例报表联动调整')
    assert.equal(merged[0].isBotHomeChat, undefined)
    assert.equal(merged[1].title, '主聊天')
    // Home chats carry the explicit marker so the panel never relies on comparing the title text.
    assert.equal(merged[1].isBotHomeChat, true)
    // No title for this chat -> keep the Bot name (never an empty string).
    assert.equal(merged[2].title, '日常协作助手')
    // Non-Bot sessions are untouched, and their identity is preserved.
    assert.equal(merged[3], plainChat)
    assert.equal(merged[4], terminal)

    // Unknown bot / blank title maps are a no-op.
    assert.equal(applyBotChatTitles(sessions, new Map())[0].title, '日常协作助手')
    const blankTitle = new Map([['日常协作助手', new Map([[bareSessionId(botId), { title: '   ', home: false }]])]])
    assert.equal(applyBotChatTitles(sessions, blankTitle)[0].title, '日常协作助手')
    // A Home chat with a null title still becomes 主聊天.
    const homeOnly = new Map([['日常协作助手', new Map([[bareSessionId(botId), { title: '', home: true }]])]])
    assert.equal(applyBotChatTitles(sessions, homeOnly)[0].title, '主聊天')
    assert.equal(applyBotChatTitles(sessions, homeOnly)[0].isBotHomeChat, true)
    // Bot names differ only by case between `worktree ps` and `bot chats`.
    const mixedCase = new Map([
      ['日常协作助手', new Map([[bareSessionId(botId), { title: '大小写不敏感', home: false }]])]
    ])
    const upper = applyBotChatTitles([session({ id: botId, title: '日常协作助手', botName: '日常协作助手' })], mixedCase)
    assert.equal(upper[0].title, '大小写不敏感')
    assert.equal(upper[0].isBotHomeChat, undefined)
  })

  test('a row titled Home with home:false (an older Home Chat) is treated as home and renders as 主聊天', () => {
    const legacyHomeId = '1188bb5f-67fd-4dc6-9d60-65f2007c5f3c'
    const parsed = parseBotChatTitles({
      bot: '知识学习助手',
      chats: [
        { id: legacyHomeId, title: 'Home', home: false },
        { id: '41a3cde3-b0ae-46d3-a512-cd48f18697e9', title: 'Home', home: true },
        { id: '2ff3a5f5-4ace-42c8-89ca-7c99f0d9a36a', title: 'HomeWork 复盘', home: false }
      ]
    })
    assert.deepEqual(parsed.get(legacyHomeId), { title: 'Home', home: true })
    assert.deepEqual(parsed.get('41a3cde3-b0ae-46d3-a512-cd48f18697e9'), { title: 'Home', home: true })
    // Only an exact `Home` title counts; other titles just containing the word stay real titles.
    assert.deepEqual(parsed.get('2ff3a5f5-4ace-42c8-89ca-7c99f0d9a36a'), { title: 'HomeWork 复盘', home: false })

    const titlesByBot = new Map([['知识学习助手', parsed]])
    const merged = applyBotChatTitles(
      [
        session({ id: legacyHomeId, title: '知识学习助手', workspace: '知识学习助手', botName: '知识学习助手' }),
        session({ id: '2ff3a5f5-4ace-42c8-89ca-7c99f0d9a36a', title: '知识学习助手', workspace: '知识学习助手', botName: '知识学习助手' })
      ],
      titlesByBot
    )
    assert.equal(merged[0].title, '主聊天')
    assert.equal(merged[0].isBotHomeChat, true)
    assert.equal(merged[1].title, 'HomeWork 复盘')
    assert.equal(merged[1].isBotHomeChat, undefined)

    // Case-insensitive when the stored title map was built elsewhere.
    const lowerHome = new Map([['知识学习助手', new Map([[legacyHomeId, { title: 'home', home: false }]])]])
    const lowerMerged = applyBotChatTitles(
      [session({ id: legacyHomeId, title: '知识学习助手', botName: '知识学习助手' })],
      lowerHome
    )
    assert.equal(lowerMerged[0].title, '主聊天')
    assert.equal(lowerMerged[0].isBotHomeChat, true)
  })

  test('bareSessionId and isOrcaWorkerPreamble normalize ids and detect the supervised worker preamble', () => {
    assert.equal(bareSessionId('chat:ORCA_SESSION_ID:ABC-123 '), 'abc-123')
    assert.equal(bareSessionId('orca_session_id:abc-123'), 'abc-123')
    assert.equal(bareSessionId(' ABC-123 '), 'abc-123')
    assert.equal(bareSessionId(null), '')
    assert.equal(bareSessionId(undefined), '')

    assert.equal(isOrcaWorkerPreamble('You are working inside Orca, a multi-agent IDE. Your task ID is: task_1'), true)
    assert.equal(isOrcaWorkerPreamble('  You are working inside Orca, a multi-agent IDE. Your task ID is: task_2'), true)
    assert.equal(isOrcaWorkerPreamble('帮我看看这个登录页'), false)
  })

  test('isBotChatTitleCacheFresh honours the TTL and rejects missing timestamps', () => {
    assert.equal(isBotChatTitleCacheFresh(1000, 1000 + 59_999, 60_000), true)
    assert.equal(isBotChatTitleCacheFresh(1000, 1000 + 60_000, 60_000), false)
    assert.equal(isBotChatTitleCacheFresh(0, 5000, 60_000), false)
  })
})

describe('stable card ordering', () => {
  function workingIds(cards: { id: string }[]): string[] {
    return cards.map((c) => c.id)
  }

  test('working cards keep their order when only the heartbeat updatedAt moves', () => {
    const base = [
      session({ id: 'w-b', rawState: 'working', stateStartedAt: 5000, updatedAt: 6000, lastAssistantMessage: '' }),
      session({ id: 'w-a', rawState: 'working', stateStartedAt: 5000, updatedAt: 6000, lastAssistantMessage: '' }),
      session({ id: 'w-c', rawState: 'working', stateStartedAt: 9000, updatedAt: 9000, lastAssistantMessage: '' })
    ]
    const first = reconcileSessions(emptyStore(), base, { now: 9000, seedExistingDoneOnFirstRun: false })
    // Newest turn start first; identical starts fall back to id ascending.
    assert.deepEqual(workingIds(buildCards(first.store, base, []).cards), ['w-c', 'w-a', 'w-b'])

    // Three polls in a row where only `updatedAt` (heartbeat) changes must never reshuffle the list.
    for (const bump of [7000, 15_000, 26_000]) {
      const polled = base.map((s) => ({ ...s, updatedAt: s.updatedAt + bump }))
      const rec = reconcileSessions(first.store, polled, { now: 9000 + bump, seedExistingDoneOnFirstRun: true })
      assert.deepEqual(workingIds(buildCards(rec.store, polled, []).cards), ['w-c', 'w-a', 'w-b'])
    }
  })

  test('working cards sort by stateStartedAt descending and fall back to updatedAt when it is missing', () => {
    const sessions = [
      session({ id: 'w-old', rawState: 'working', stateStartedAt: 1000, updatedAt: 12_000, lastAssistantMessage: '' }),
      session({ id: 'w-new', rawState: 'working', stateStartedAt: 8000, updatedAt: 8000, lastAssistantMessage: '' }),
      session({ id: 'w-mid', rawState: 'working', stateStartedAt: 4000, updatedAt: 11_000, lastAssistantMessage: '' }),
      // No stateStartedAt at all: falls back to updatedAt (9000) instead of jumping to the top.
      session({ id: 'w-null', rawState: 'working', stateStartedAt: undefined, updatedAt: 9000, lastAssistantMessage: '' })
    ]
    const rec = reconcileSessions(emptyStore(), sessions, { now: 12_000, seedExistingDoneOnFirstRun: false })
    const { cards } = buildCards(rec.store, sessions, [])
    assert.deepEqual(workingIds(cards), ['w-null', 'w-new', 'w-mid', 'w-old'])
    assert.equal(cards.find((c) => c.id === 'w-new')!.stateStartedAt, 8000)
    assert.equal(cards.find((c) => c.id === 'w-null')!.stateStartedAt, null)
  })

  test('identical working keys break ties by id ascending, never by engine order', () => {
    const sessions = [
      session({ id: 'w-3', rawState: 'working', stateStartedAt: 5000, updatedAt: 6000, lastAssistantMessage: '' }),
      session({ id: 'w-1', rawState: 'working', stateStartedAt: 5000, updatedAt: 6000, lastAssistantMessage: '' }),
      session({ id: 'w-2', rawState: 'working', stateStartedAt: 5000, updatedAt: 6000, lastAssistantMessage: '' })
    ]
    const rec = reconcileSessions(emptyStore(), sessions, { now: 6000, seedExistingDoneOnFirstRun: false })
    assert.deepEqual(workingIds(buildCards(rec.store, sessions, []).cards), ['w-1', 'w-2', 'w-3'])

    // Both stateStartedAt missing and the same updatedAt: still deterministic by id.
    const nullSessions = sessions.map((s) => ({ ...s, stateStartedAt: undefined }))
    const rec2 = reconcileSessions(emptyStore(), nullSessions, { now: 6000, seedExistingDoneOnFirstRun: false })
    assert.deepEqual(workingIds(buildCards(rec2.store, nullSessions, []).cards), ['w-1', 'w-2', 'w-3'])

    // Shuffled input order yields the same output order.
    const shuffled = [sessions[2], sessions[0], sessions[1]]
    assert.deepEqual(workingIds(buildCards(rec.store, shuffled, []).cards), ['w-1', 'w-2', 'w-3'])
  })

  test('buckets always render review -> working -> done regardless of timestamps', () => {
    const sessions = [
      session({ id: 'a-done', rawState: 'done', stateStartedAt: null, updatedAt: 9_000_000, lastAssistantMessage: '' }),
      session({ id: 'b-working', rawState: 'working', stateStartedAt: 5000, updatedAt: 5000, lastAssistantMessage: '' }),
      session({ id: 'c-review', rawState: 'done', stateStartedAt: null, updatedAt: 1000, lastAssistantMessage: '待审查回复' })
    ]
    const seeded = followedStore([sessions[0]], 8_999_999, emptyStore(), 'done')
    const rec = reconcileSessions(followedStore([sessions[1], sessions[2]], 8_999_999, seeded), sessions, {
      now: 9_000_000,
      seedExistingDoneOnFirstRun: false
    })
    // `c-review` lands in review, `a-done` is an already-followed done record and `b-working` keeps running.
    const { cards } = buildCards(rec.store, sessions, [])
    assert.deepEqual(
      cards.map((c) => c.bucket),
      ['review', 'working', 'done']
    )
  })
})

describe('review block stability', () => {
  test('reviewSinceAt and review order stay put when only updatedAt heartbeat moves', () => {
    const firstDone = session({
      id: 'r-a',
      rawState: 'done',
      stateStartedAt: null,
      updatedAt: 2000,
      lastAssistantMessage: '第一份回复已经写好。'
    })
    const secondDone = session({
      id: 'r-b',
      rawState: 'done',
      stateStartedAt: null,
      updatedAt: 3000,
      lastAssistantMessage: '第二份回复已经写好。'
    })
    const step1 = reconcileSessions(
      followedStore([firstDone, secondDone], 1900, emptyStore(), 'review'),
      [firstDone, secondDone],
      { now: 3000, seedExistingDoneOnFirstRun: false }
    )
    const firstCards = buildCards(step1.store, [firstDone, secondDone], []).cards
    assert.deepEqual(firstCards.map((c) => c.id), ['r-b', 'r-a'])
    const reviewSince = firstCards.map((c) => c.reviewSinceAt)
    assert.deepEqual(reviewSince, [3000, 2000])

    // Heartbeat bumps only: neither the reviewSinceAt-based label nor the order may change.
    for (const bump of [15_000, 45_000]) {
      const polled = [firstDone, secondDone].map((s) => ({ ...s, updatedAt: s.updatedAt + bump }))
      const rec = reconcileSessions(step1.store, polled, { now: 3000 + bump, seedExistingDoneOnFirstRun: true })
      const cards = buildCards(rec.store, polled, []).cards
      assert.deepEqual(cards.map((c) => c.id), ['r-b', 'r-a'])
      assert.deepEqual(cards.map((c) => c.reviewSinceAt), reviewSince)
      // Every review card carries a non-null reviewSinceAt, so the panel never falls back to the heartbeat.
      assert.ok(cards.every((c) => c.reviewSinceAt !== null))
    }
  })
})

describe('supervised worker dispatch links (v0.2.18)', () => {
  test('parseWorkerDispatchLink reads structured creator/assignee session ids and survives retries', () => {
    // Real `orca orchestration dispatch-show --task task_b14b21ef4702 --json` shape (worker in an
    // unregistered git worktree missing from `worktree ps`).
    const raw = {
      dispatch: {
        id: 'ctx_demo_dispatch',
        run_id: 'run_390938abf5da',
        task_id: 'task_b14b21ef4702',
        assignee_handle: 'structworker_1fd96b34-73f0-4ab2-9c3f-1336f7239891',
        assignee_pane_key: 'structured-agent-session-2a5555b3-7700-42c2-a558-16dba0ea4708:a4dc7fde-1d5d-43dd-a222-cb9333e9269a',
        assignee_orca_session_id: '2a5555b3-7700-42c2-a558-16dba0ea4708',
        process_incarnation: 'structured:2a5555b3-7700-42c2-a558-16dba0ea4708',
        creator_handle: null,
        creator_pane_key: null,
        creator_orca_session_id: 'f237fd4c-7d46-4fe4-ab12-01cc20893daa',
        status: 'completed'
      }
    }
    assert.deepEqual(parseWorkerDispatchLink(raw), {
      workerSessionId: '2a5555b3-7700-42c2-a558-16dba0ea4708',
      creatorSessionId: 'f237fd4c-7d46-4fe4-ab12-01cc20893daa',
      dispatchId: 'ctx_demo_dispatch'
    })
    // The running row's worker session id wins over a stale assignee on a retried task.
    assert.equal(
      parseWorkerDispatchLink(raw, 'c0000000-1111-4111-8111-000000000099')?.workerSessionId,
      'c0000000-1111-4111-8111-000000000099'
    )
    // Pane-key fallback when the session-id columns are empty.
    assert.deepEqual(
      parseWorkerDispatchLink({
        dispatch: {
          id: 'ctx_other',
          assignee_pane_key: 'structured-agent-session-11111111-2222-4333-8444-555555555555:conv',
          creator_pane_key: 'structured-agent-session-66666666-7777-4888-8999-000000000000:conv'
        }
      }),
      {
        workerSessionId: '11111111-2222-4333-8444-555555555555',
        creatorSessionId: '66666666-7777-4888-8999-000000000000',
        dispatchId: 'ctx_other'
      }
    )
    assert.equal(parseWorkerDispatchLink({ dispatch: null }), null)
    assert.equal(parseWorkerDispatchLink({}), null)
    assert.equal(
      parseWorkerDispatchLink({
        dispatch: {
          assignee_orca_session_id: 'same-id-11111111',
          creator_orca_session_id: 'same-id-11111111'
        }
      }),
      null
    )
  })

  test('isSupervisedWorkerRowRunning distinguishes real live workers from stale dispatched rows', () => {
    // Real live worker row while the task was running.
    assert.equal(
      isSupervisedWorkerRowRunning({
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        projection: { outcome: 'in_progress', stage: { activity: 'working' }, liveness: { verdict: 'live' } }
      }),
      true
    )
    // Real stale rows: status still dispatched, but projection says the process exited.
    assert.equal(
      isSupervisedWorkerRowRunning({
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        projection: { outcome: 'in_progress', stage: { activity: 'unknown' }, liveness: { verdict: 'exited' } }
      }),
      false
    )
    // Real settled worker whose chat state lingered on working: projection wins.
    assert.equal(
      isSupervisedWorkerRowRunning({
        workerState: 'succeeded',
        dispatchStatus: 'completed',
        projection: { outcome: 'succeeded', stage: { activity: 'done' }, liveness: { verdict: 'live' } }
      }),
      false
    )
    assert.equal(
      isSupervisedWorkerRowSettled({
        workerState: 'succeeded',
        dispatchStatus: 'completed',
        projection: { outcome: 'succeeded', stage: { activity: 'done' }, liveness: { verdict: 'live' } }
      }),
      true
    )
    // Just-started dispatch without activity yet, but live process evidence.
    assert.equal(
      isSupervisedWorkerRowRunning({
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        projection: { outcome: 'in_progress', stage: { activity: null }, liveness: { verdict: 'live' } }
      }),
      true
    )
    // Legacy row shape with no projection at all falls back to state fields.
    assert.equal(isSupervisedWorkerRowRunning({ workerState: 'starting', dispatchStatus: 'pending' }), true)
    assert.equal(isSupervisedWorkerRowRunning({ workerState: 'succeeded', dispatchStatus: 'completed' }), false)
    assert.equal(isSupervisedWorkerRowRunning({ workerState: 'failed', dispatchStatus: 'failed' }), false)
    assert.equal(extractIncarnationSessionId('structured:2a5555b3-7700-42c2-a558-16dba0ea4708'), '2a5555b3-7700-42c2-a558-16dba0ea4708')
    assert.equal(workerSessionIdFromRow({ resource: { endpointIncarnation: null } }), '')
  })

  test('collectDispatchLinkProbeTasks picks running workers, dedupes retries by task and caps the probe list', () => {
    const rows = [
      {
        dispatchId: 'ctx_old_failed',
        taskId: 'task_a',
        workerState: 'failed',
        dispatchStatus: 'failed',
        projection: { outcome: 'failed', liveness: { verdict: 'exited' } },
        resource: { endpointIncarnation: 'structured:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
      },
      {
        dispatchId: 'ctx_live_retry',
        taskId: 'task_a',
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        projection: { outcome: 'in_progress', stage: { activity: 'working' }, liveness: { verdict: 'live' } },
        resource: { endpointIncarnation: 'structured:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }
      },
      {
        dispatchId: 'ctx_stale',
        taskId: 'task_b',
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        projection: { outcome: 'in_progress', stage: { activity: 'unknown' }, liveness: { verdict: 'exited' } },
        resource: { endpointIncarnation: 'structured:cccccccc-cccc-4ccc-8ccc-cccccccccccc' }
      },
      {
        dispatchId: 'ctx_pending_row',
        taskId: 'task_c',
        workerState: 'starting',
        dispatchStatus: 'dispatched',
        resource: { endpointIncarnation: 'structured:dddddddd-dddd-4ddd-8ddd-dddddddddddd' }
      }
    ]
    // Stale exited rows are not running on their own, and an exited process is settled → never probed
    // even if its session id is still listed as active (covers a lingering `working` chat row).
    const probes = collectDispatchLinkProbeTasks(rows, new Set(), 12)
    assert.deepEqual(probes, [
      { taskId: 'task_a', workerSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      { taskId: 'task_c', workerSessionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }
    ])
    const sessionLive = collectDispatchLinkProbeTasks(
      rows,
      new Set(['cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd']),
      12
    )
    assert.deepEqual(
      sessionLive.map((p) => p.taskId),
      ['task_a', 'task_c']
    )
    // A non-settled row without projection whose worker session is live is probed by its session state.
    const sessionOnlyRows = [
      {
        dispatchId: 'ctx_noproj',
        taskId: 'task_noproj',
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        resource: { endpointIncarnation: 'structured:ffffffff-ffff-4fff-8fff-ffffffffffff' }
      }
    ]
    assert.deepEqual(collectDispatchLinkProbeTasks(sessionOnlyRows, new Set(['ffffffff-ffff-4fff-8fff-ffffffffffff'])), [
      { taskId: 'task_noproj', workerSessionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }
    ])
    // A settled row is never probed even when its session id is still listed as active.
    const settledRows = [
      {
        dispatchId: 'ctx_done',
        taskId: 'task_done',
        workerState: 'succeeded',
        dispatchStatus: 'completed',
        projection: { outcome: 'succeeded', stage: { activity: 'done' }, liveness: { verdict: 'live' } },
        resource: { endpointIncarnation: 'structured:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }
      }
    ]
    assert.deepEqual(collectDispatchLinkProbeTasks(settledRows, new Set(['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'])), [])
    // Capped: never more probes than the limit.
    const many = Array.from({ length: 30 }, (_, i) => ({
      dispatchId: `ctx_${i}`,
      taskId: `task_${i}`,
      projection: { outcome: 'in_progress', stage: { activity: 'working' }, liveness: { verdict: 'live' } },
      resource: { endpointIncarnation: `structured:${String(i).padStart(8, '0')}-0000-4000-8000-000000000000` }
    }))
    assert.equal(collectDispatchLinkProbeTasks(many, new Set(), 12).length, 12)
  })

  test('worker in an unregistered git worktree (absent from ps) keeps a Bot side chat working via dispatch link', () => {
    // Covers the reported case: a Bot side chat 「示例接口问题排查」 dispatched a kimi worker into
    // `wt/sample-service/order-demo`, a plain git worktree that Orca never registered — so `worktree ps`
    // has no worker entry, no parentPaneKey/childOf, and `run-list` carries no coordinator_handle.
    const botSideId = 'f237fd4c-7d46-4fe4-ab12-01cc20893daa'
    const workerId = '2a5555b3-7700-42c2-a558-16dba0ea4708'
    const sidePane = `structured-agent-session-${botSideId}:d4dc5afa-e04b-4805-a827-da05f17a7468`
    const workerPane = `structured-agent-session-${workerId}:9d0fe8e9-55cc-4d72-a600-41882ac802f5`
    const workerTitle = '排查 sampleOrders 查询逻辑与复用改动点'

    const sessions = [
      session({
        id: botSideId,
        paneKey: sidePane,
        agent: 'kimi',
        workspace: '北极星开发助手',
        repo: '',
        title: '示例接口问题排查',
        rawState: 'done',
        updatedAt: 1798449655431,
        lastAssistantMessage: '已派 kimi worker（dispatch `ctx_demo_dispatch`）...',
        prompt: '分支：order_demo 接口：curl ...'
      }),
      session({
        id: workerId,
        paneKey: workerPane,
        agent: 'kimi',
        workspace: 'sample-service',
        repo: 'sample-service',
        worktreeId: '97ca6aa4-ef3f-4cc6-a64c-deaf117e38a6::/workspace/demo-repo/wt/services/order-demo',
        title: workerTitle,
        rawState: 'working',
        updatedAt: 1798449920369,
        lastAssistantMessage: '做最后的只读核对。'
      })
    ]
    // Only the Bot folder workspace is in ps; the worker's worktree is absent (and so is the worker).
    const worktrees = [
      {
        repo: 'Bots',
        bot: '北极星开发助手',
        displayName: '北极星开发助手',
        agents: [
          { orcaSessionId: botSideId, paneKey: sidePane, parentPaneKey: null, state: 'done', activity: { title: '示例接口问题排查' } },
          { orcaSessionId: 'b5d4413c-3893-439e-812d-60e9b6665e29', paneKey: 'p-home', parentPaneKey: null, state: 'done', activity: { title: 'Home' } }
        ]
      }
    ]
    const workers = [
      {
        dispatchId: 'ctx_demo_dispatch',
        taskId: 'task_b14b21ef4702',
        runId: 'run_390938abf5da',
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        agentTerminalHandle: 'structworker_1fd96b34-73f0-4ab2-9c3f-1336f7239891',
        resource: {
          terminalHandle: 'structworker_1fd96b34-73f0-4ab2-9c3f-1336f7239891',
          endpointIncarnation: `structured:${workerId}`,
          originDispatchId: 'ctx_demo_dispatch',
          ownerDispatchId: 'ctx_demo_dispatch',
          priorOwnerDispatchIds: []
        },
        projection: { outcome: 'in_progress', stage: { activity: 'working' }, liveness: { verdict: 'live' } }
      }
    ]
    const runs = [
      { id: 'run_390938abf5da', objective: workerTitle, coordinator_handle: null }
    ]
    // Same pipeline as the adapter: pick probe tasks from worker-list rows, then parse dispatch-show.
    const probes = collectDispatchLinkProbeTasks(workers, new Set([workerId]))
    assert.deepEqual(probes, [{ taskId: 'task_b14b21ef4702', workerSessionId: workerId }])
    const links = [
      parseWorkerDispatchLink(
        {
          dispatch: {
            id: 'ctx_demo_dispatch',
            task_id: 'task_b14b21ef4702',
            assignee_orca_session_id: workerId,
            assignee_pane_key: workerPane,
            creator_orca_session_id: botSideId,
            creator_handle: null,
            creator_pane_key: null,
            status: 'dispatched'
          }
        },
        probes[0].workerSessionId
      )!
    ]
    const enriched = applyWorktreeHierarchy(sessions, worktrees, [], 1798449921000, workers, runs, new Map(), links)
    const side = enriched.find((s) => s.id === botSideId)!
    const worker = enriched.find((s) => s.id === workerId)!
    assert.equal(side.isBotWorkspace, true)
    assert.equal(isBotSideChatSession(side), true)
    assert.equal(worker.parentSessionId, botSideId)
    assert.equal(worker.hasLiveParent, true)
    assert.equal(worker.isSupervisedWorker, true)
    assert.equal(worker.isSupervisedWorkerRunning, true)
    assert.equal(isSubtaskSession(worker), true)
    assert.equal(side.activeChildCount, 1)

    // Followed Bot side chat stays in 「进行中」 with the worker annotated, never in 「待我审查」.
    const followedStoreInput = followedStore([side, worker], 1798449921000)
    const r1 = reconcileSessions(followedStoreInput, enriched, { now: 1798449921000, seedExistingDoneOnFirstRun: false })
    const cards1 = buildCards(r1.store, enriched, []).cards
    assert.equal(cards1.length, 1)
    assert.equal(cards1[0].id, botSideId)
    assert.equal(cards1[0].bucket, 'working')
    assert.equal(cards1[0].runningSubtaskCount, 1)
    assert.deepEqual(cards1[0].runningSubtaskTitles, [workerTitle])
    assert.equal(r1.newlyInReview.length, 0)

    // Worker finishes (worker_done), projected settled even though its chat state still says working.
    const settledWorkers = workers.map((w) => ({
      ...w,
      workerState: 'succeeded',
      dispatchStatus: 'completed',
      projection: { outcome: 'succeeded', stage: { activity: 'done' }, liveness: { verdict: 'live' } }
    }))
    const mainDone = sessions.map((s) =>
      s.id === botSideId
        ? { ...s, rawState: 'done' as const, lastAssistantMessage: '结论：问题出在 sample-service 的查询逻辑。', updatedAt: 1798450100000 }
        : s
    )
    const afterWorkerDone = applyWorktreeHierarchy(mainDone, worktrees, [], 1798450100000, settledWorkers, runs, new Map(), links)
    const workerAfter = afterWorkerDone.find((s) => s.id === workerId)!
    assert.equal(workerAfter.isSupervisedWorkerSettled, true)
    assert.equal(workerAfter.rawState, 'done')
    // Without the settled override the worker's own chat row would still claim 'working' — assert the input really says so.
    assert.equal(mainDone.find((s) => s.id === workerId)!.rawState, 'working')

    const r2 = reconcileSessions(r1.store, afterWorkerDone, { now: 1798450100000, seedExistingDoneOnFirstRun: true })
    const cards2 = buildCards(r2.store, afterWorkerDone, []).cards
    assert.equal(cards2.length, 1)
    assert.equal(cards2[0].id, botSideId)
    assert.equal(cards2[0].bucket, 'review')
    assert.equal(cards2[0].runningSubtaskCount, undefined)
    assert.equal(r2.newlyInReview.length, 1)
  })

  test('settled worker whose chat state lingers on working does not keep the main chat running, and a working parent alone is not a subtask', () => {
    const mainId = 'd1000001-1111-4111-8111-000000000001'
    const workerId = 'd1000001-1111-4111-8111-000000000002'
    const workers = [
      {
        dispatchId: 'ctx_settled',
        taskId: 'task_done',
        workerState: 'succeeded',
        dispatchStatus: 'completed',
        projection: { outcome: 'succeeded', stage: { activity: 'done' }, liveness: { verdict: 'live' } },
        resource: { endpointIncarnation: `structured:${workerId}` }
      }
    ]
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: mainId, paneKey: 'p-main', rawState: 'done', updatedAt: 1000, lastAssistantMessage: '总结已给出。' }),
        session({ id: workerId, paneKey: 'p-worker', rawState: 'working', updatedAt: 900, title: '残留 working 的 worker' })
      ],
      [],
      [],
      1000,
      workers,
      [],
      new Map(),
      [{ workerSessionId: workerId, creatorSessionId: mainId, dispatchId: 'ctx_settled' }]
    )
    const main = enriched.find((s) => s.id === mainId)!
    const worker = enriched.find((s) => s.id === workerId)!
    // Worker chat row still says working, but the settled orchestration row overrides it.
    assert.equal(worker.rawState, 'done')
    assert.equal(main.activeChildCount, 0)
    const cards = buildCards(followedStore(enriched, 1000), enriched, []).cards
    assert.equal(cards.length, 1)
    assert.equal(cards[0].id, mainId)
    assert.equal(cards[0].runningSubtaskCount, undefined)

    // The main chat's own working state must never be counted as its own subtask.
    const mainWorking = applyWorktreeHierarchy(
      [session({ id: mainId, paneKey: 'p-main', rawState: 'working', updatedAt: 2000 })],
      [],
      [],
      2000,
      [],
      [],
      new Map(),
      [{ workerSessionId: workerId, creatorSessionId: mainId }]
    )
    assert.equal(mainWorking[0].activeChildCount, 0)
    assert.equal(mainWorking[0].parentSessionId, undefined)
  })
})
