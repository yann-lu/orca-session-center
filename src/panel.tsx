// Orca right-sidebar「会话中心」panel (Chinese, inbox-style list).
// Views: 全部 / 进行中 / 待我审查 / 最近完成. Switching views is local UI state only.
import {
  atom,
  Box,
  Button,
  Callout,
  Heading,
  IconButton,
  Input,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  update,
  type OrcaNode,
  type PanelContext
} from 'orca'
import type { BoardSnapshot, FollowMode, ReviewCard, WorkspaceScopeSetting } from './protocol'
import { isWithinRecentWindow, recentCompletedAt } from './recent'

const ALL_WORKSPACES = '__all__'
const FOCUSED_WORKSPACE = '__focused__'
type InboxViewKey = 'all' | 'working' | 'review' | 'recent'

function isInboxViewKey(value: string): value is InboxViewKey {
  return value === 'all' || value === 'working' || value === 'review' || value === 'recent'
}

const board = atom<BoardSnapshot | null>(null)
const loading = atom<boolean>(true)
const workspaceFilter = atom<string>('workspaceFilter', ALL_WORKSPACES, { persist: 'plugin' })
const lastSettingsScope = atom<WorkspaceScopeSetting | null>('lastSettingsScope', null, { persist: 'plugin' })
const notice = atom<{ tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null>(null)
const activeView = atom<InboxViewKey>('all')
const openMenuId = atom<string | null>(null)
const helpExpanded = atom<boolean>(false)
const followConfigOpen = atom<boolean>(false)
const followModeBusy = atom<boolean>(false)
const replyingId = atom<string | null>(null)
const replyDraft = atom<string>('')
const busyIds = atom<Record<string, boolean>>({})
const expandedId = atom<string | null>(null)
const expandedUpdatedAt = atom<number>(0)
const expandedText = atom<string>('')
const loadingDetail = atom<boolean>(false)
const archivedExpanded = atom<boolean>(false)

let detailSeq = 0

function setBusy(id: string, flag: boolean): void {
  update(busyIds, (prev) => {
    const next = { ...prev }
    if (flag) next[id] = true
    else delete next[id]
    return next
  })
}

function agentLabel(agent: string): string {
  const map: Record<string, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude',
    opencode: 'OpenCode',
    cursor: 'Cursor'
  }
  return map[agent.toLowerCase()] || agent
}

/**
 * Card subtitle. Ordinary conversations keep the muted `工作区 / Agent` line (or just `Agent` when
 * the title already IS the workspace name). Bot conversations keep workspace and Agent muted while
 * highlighting `来自 <Bot名>` with the theme accent, and omit the workspace when it matches the Bot.
 */
function CardSubtitle({ card }: { card: ReviewCard }) {
  const agent = agentLabel(card.agent)
  const botName = (card.botName || '').trim()
  const workspace = (card.workspace || '').trim()

  if (!botName) {
    return (
      <Text size="xs" muted truncate>
        {card.title === card.workspace ? agent : `${card.workspace} / ${agent}`}
      </Text>
    )
  }

  const showWorkspace = Boolean(workspace) && workspace.toLowerCase() !== botName.toLowerCase()
  return (
    <Text size="xs" muted truncate>
      {showWorkspace ? <Text muted>{`${workspace} / `}</Text> : null}
      <Text tone="accent" weight="semibold">
        {`来自 ${botName}`}
      </Text>
      {agent ? <Text muted>{` / ${agent}`}</Text> : null}
    </Text>
  )
}

function syncScopeSetting(snap: BoardSnapshot): void {
  const nextScope = snap.settings.workspaceScope
  const prevScope = read(lastSettingsScope)
  if (prevScope === nextScope) return
  set(lastSettingsScope, nextScope)
  const current = read(workspaceFilter)
  if (current === ALL_WORKSPACES || current === FOCUSED_WORKSPACE) {
    set(workspaceFilter, nextScope === 'focused' ? FOCUSED_WORKSPACE : ALL_WORKSPACES)
  }
}

function reconcileTransientUi(snap: BoardSnapshot): void {
  if (snap.settings.recentCompletedLimit === 0 && read(activeView) === 'recent') {
    set(activeView, 'all')
  }
  const openId = read(openMenuId)
  if (openId && !snap.cards.some((card) => card.id === openId)) {
    set(openMenuId, null)
  }
  const repId = read(replyingId)
  if (repId) {
    const card = snap.cards.find((c) => c.id === repId)
    // Only discard an unsent reply draft if the card is gone or explicitly completed (preserve draft during transient flickers).
    if (!card || card.bucket === 'done') {
      set(replyingId, null)
      set(replyDraft, '')
    }
  }
  const expId = read(expandedId)
  if (expId) {
    const card = snap.cards.find((c) => c.id === expId)
    if (!card || card.bucket !== 'review' || (card.updatedAt > 0 && card.updatedAt !== read(expandedUpdatedAt))) {
      set(expandedId, null)
      set(expandedUpdatedAt, 0)
      set(expandedText, '')
      set(loadingDetail, false)
    }
  }
}

function applySnapshot(snap: BoardSnapshot): void {
  set(board, snap)
  syncScopeSetting(snap)
  reconcileTransientUi(snap)
  set(loading, false)
}

async function fetchBoard(refresh: boolean): Promise<void> {
  if (!read(board)) set(loading, true)
  try {
    const snap = await plugin.request('board.get', { refresh })
    applySnapshot(snap)
    if (refresh) set(notice, null)
  } catch (err) {
    set(notice, { tone: 'danger', text: `刷新失败：${(err as Error).message}` })
    set(loading, false)
  }
}

async function handleComplete(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.complete', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '确认完成失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `确认完成失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleReopen(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.reopen', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '移回待审失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `移回待审失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleArchive(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.archive', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    // Silent on success (same as「确认完成」) to avoid banner noise.
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '彻底关闭失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `彻底关闭失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleUnarchive(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.unarchive', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '恢复失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `恢复失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleRemove(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.remove', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, { tone: 'success', text: res.message || '已移出会话中心' })
    } else {
      set(notice, { tone: 'danger', text: res.message || '移出会话中心失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `移出会话中心失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleFollow(id: string, followed: boolean): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.follow', { id, followed })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, {
        tone: 'success',
        text:
          res.message ||
          (followed ? '已设为「后续关注」，跑完后将进入「待我审查」' : '已取消「后续关注」')
      })
    } else {
      set(notice, { tone: 'danger', text: res.message || '设置后续关注失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `设置后续关注失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleFollowMode(mode: FollowMode): Promise<void> {
  if (read(followModeBusy)) return
  set(followModeBusy, true)
  try {
    const res = await plugin.request('settings.setFollowMode', { mode })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '设置关注方式失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `设置关注方式失败：${(err as Error).message}` })
  } finally {
    set(followModeBusy, false)
  }
}

async function handleOpen(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.open', { id })
    if (res.message) {
      set(notice, { tone: res.ok ? 'neutral' : 'warning', text: res.message })
    } else if (res.ok) {
      set(notice, null)
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `打开工作区失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleToggleDetail(card: ReviewCard): Promise<void> {
  if (read(expandedId) === card.id) {
    detailSeq += 1
    set(expandedId, null)
    set(expandedUpdatedAt, 0)
    set(expandedText, '')
    set(loadingDetail, false)
    return
  }
  const reqId = ++detailSeq
  set(expandedId, card.id)
  set(expandedUpdatedAt, card.updatedAt)
  set(expandedText, card.replyPreview)
  set(loadingDetail, true)
  try {
    const res = await plugin.request('card.detail', { id: card.id })
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, res.ok ? res.text : res.error || card.replyPreview || '读取失败')
    }
  } catch (err) {
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, `读取失败：${(err as Error).message}`)
    }
  } finally {
    if (detailSeq === reqId) {
      set(loadingDetail, false)
    }
  }
}

async function handleSendReply(id: string): Promise<void> {
  const text = read(replyDraft).trim()
  if (!text) return
  setBusy(id, true)
  try {
    const res = await plugin.request('card.reply', { id, text })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(replyingId, null)
      set(replyDraft, '')
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '发送回复失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `发送回复失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('board.changed', (snap) => {
      applySnapshot(snap)
    })
  )
  void fetchBoard(true)
}

function runningSubtaskLabel(card: ReviewCard): string {
  const count = card.runningSubtaskCount ?? 0
  if (count <= 0) return ''
  return `${count} 个子任务运行中`
}

function RunningSubtasksNotice({ card }: { card: ReviewCard }) {
  const count = card.runningSubtaskCount ?? 0
  if (count <= 0) return null
  const titles = (card.runningSubtaskTitles || []).filter(Boolean)
  return (
    <Box direction="column" gap="xs" paddingX="sm" minWidth={0}>
      <Box direction="row" gap="xs" align="center" minWidth={0}>
        <Box shrink={false}>
          <Text size="xs" tone="accent" weight="semibold">
            ↳
          </Text>
        </Box>
        <Text size="xs" tone="accent" weight="semibold" truncate>
          {runningSubtaskLabel(card)}
        </Text>
      </Box>
      {titles.map((title, index) => (
        <Box key={`${index}-${title}`} direction="row" gap="xs" align="start" paddingX="xs" minWidth={0}>
          <Box shrink={false}>
            <Text size="xs" tone="accent" weight="semibold">
              {index === titles.length - 1 ? '└─' : '├─'}
            </Text>
          </Box>
          <Box grow shrink minWidth={0}>
            <Text size="xs" muted truncate>
              {title}
            </Text>
          </Box>
        </Box>
      ))}
    </Box>
  )
}

function MoreActionsButton({
  cardId,
  subject,
  tooltip,
  disabled
}: {
  cardId: string
  subject: string
  tooltip?: string
  disabled?: boolean
}) {
  const open = read(openMenuId) === cardId
  return (
    <IconButton
      icon={open ? 'close' : 'more'}
      label={open ? `收起更多操作：${subject}` : `更多操作：${subject}`}
      tooltip={open ? '收起更多操作' : tooltip || '展开更多操作'}
      size="xs"
      variant="ghost"
      disabled={disabled}
      onPress={() => set(openMenuId, open ? null : cardId)}
    />
  )
}

function ActionTray({ children }: { children: OrcaNode }) {
  return (
    <Box
      direction="row"
      gap="xs"
      wrap
      align="center"
      paddingX="md"
      paddingY="xs"
      background="muted"
      radius="sm"
    >
      {children}
    </Box>
  )
}

function WorkingHeading() {
  return (
    <Box direction="row" gap="sm" align="center" paddingX="sm" paddingY="sm" minWidth={0}>
      <Text size="md" tone="accent" weight="semibold">
        ▍
      </Text>
      <Heading level={2}>
        <Text size="sm" weight="semibold">
          进行中
        </Text>
      </Heading>
    </Box>
  )
}

function ReviewHeading() {
  return (
    <Box
      direction="row"
      gap="sm"
      align="center"
      paddingX="sm"
      paddingY="sm"
      background="warning"
      radius="md"
      minWidth={0}
    >
      <Box
        width={26}
        height={26}
        shrink={false}
        background="card"
        border="warning"
        radius="sm"
        align="center"
        justify="center"
      >
        <Text size="sm" tone="warning" weight="semibold">
          !
        </Text>
      </Box>
      <Heading level={2}>
        <Text size="md" weight="semibold">
          待我审查
        </Text>
      </Heading>
    </Box>
  )
}

function RecentHeading() {
  return (
    <Box direction="row" gap="sm" align="center" paddingX="xs" paddingY="xs" minWidth={0}>
      <Box
        width={18}
        height={18}
        shrink={false}
        background="muted"
        radius="full"
        align="center"
        justify="center"
      >
        <Text size="xs" muted weight="semibold">
          ✓
        </Text>
      </Box>
      <Heading level={2}>
        <Text size="xs" muted weight="semibold">
          最近完成
        </Text>
      </Heading>
      <Text size="xs" muted>
        近3天
      </Text>
      <Box grow shrink minWidth={0}>
        <Separator />
      </Box>
    </Box>
  )
}

function ZoneDivider() {
  return (
    <Box paddingY="sm" minWidth={0}>
      <Separator />
    </Box>
  )
}

function WorkingRow({ card }: { card: ReviewCard }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const menuOpen = read(openMenuId) === card.id
  // `stateStartedAt` is stable for the whole turn; `updatedAt` is just a heartbeat that every few
  // seconds jumps to "now", which made the duration flash like a resetting countdown.
  const startedAt = card.stateStartedAt ?? card.updatedAt
  const reviewerTag = card.delegatedReviewerName
    ? card.delegatedReviewerName.length <= 8
      ? `交 ${card.delegatedReviewerName} 审`
      : '交上游主控审'
    : null
  const subtaskCount = Math.max(card.runningSubtaskCount ?? 0, card.activeChildCount)
  const statusNote =
    subtaskCount > 0 && card.rawState !== 'working'
      ? `等 ${subtaskCount} 个子任务`
      : card.waitingForChildren && card.rawState !== 'working'
        ? '子任务收尾中'
        : subtaskCount === 0
          ? reviewerTag
          : null

  return (
    <Box direction="column" gap="none" minWidth={0}>
      <Box direction="row" gap="sm" align="start" minWidth={0} paddingX="sm" paddingY="sm">
        <Box width={24} height={24} shrink={false} align="center" justify="center">
          <Text size="sm" tone="accent" weight="semibold">
            ▶
          </Text>
        </Box>
        <Box direction="column" gap="xs" grow shrink minWidth={0}>
          <Text size="sm" weight="semibold" truncate>
            {card.title}
          </Text>
          <CardSubtitle card={card} />
          {statusNote ? (
            <Text size="xs" tone="accent" weight="medium" truncate>
              {statusNote}
            </Text>
          ) : null}
          <RunningSubtasksNotice card={card} />
        </Box>
        <Box direction="column" align="end" gap="none" width={60} shrink={false}>
          {startedAt > 0 ? (
            <>
              <Text size="xs" muted>
                已运行
              </Text>
              <RelativeTime at={startedAt} format="duration" muted />
            </>
          ) : null}
        </Box>
      </Box>
      <Box
        direction="row"
        gap="xs"
        wrap
        align="center"
        justify="end"
        paddingX="sm"
        paddingY="xs"
        minWidth={0}
      >
        <Button
          size="xs"
          tone={card.followed ? 'success' : undefined}
          variant={card.followed ? 'ghost' : 'outline'}
          icon={card.followed ? 'check' : 'bell'}
          disabled={isBusy}
          tooltip={
            card.followed
              ? '已关注：跑完后会进入「待我审查」，点击取消关注'
              : '点击「后续关注」：跑完后会进入「待我审查」'
          }
          onPress={() => handleFollow(card.id, card.followed !== true)}
        >
          {card.followed ? '已关注 · 取消' : '后续关注'}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          icon="open-external"
          disabled={isBusy}
          onPress={() => handleOpen(card.id)}
        >
          去查看
        </Button>
        <MoreActionsButton
          cardId={card.id}
          subject={card.title}
          disabled={isBusy}
          tooltip="更多操作：移出会话中心"
        />
      </Box>
      {menuOpen ? (
        <Box paddingX="sm" paddingY="xs" minWidth={0}>
          <ActionTray>
            <Button
              size="xs"
              variant="ghost"
              icon="remove"
              disabled={isBusy}
              tooltip="仅从会话中心移除这条记录，不影响对话本身"
              onPress={() => {
                set(openMenuId, null)
                handleRemove(card.id)
              }}
            >
              移出会话中心
            </Button>
          </ActionTray>
        </Box>
      ) : null}
    </Box>
  )
}

function ReviewRow({ card, showLastReply }: { card: ReviewCard; showLastReply: boolean }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const menuOpen = read(openMenuId) === card.id
  const isReplying = read(replyingId) === card.id
  const isExpanded = read(expandedId) === card.id
  const detail = read(expandedText)
  const detailLoading = read(loadingDetail)
  const draft = read(replyDraft)
  const displayTime = card.reviewSinceAt ?? card.updatedAt

  return (
    <Box direction="column" gap="sm" minWidth={0} paddingY="md">
      <Box direction="row" gap="sm" align="start" minWidth={0}>
        <Box direction="column" gap="xs" grow shrink minWidth={0}>
          <Text size="md" weight="semibold" truncate>
            {card.title}
          </Text>
          <CardSubtitle card={card} />
          <RunningSubtasksNotice card={card} />
        </Box>
        <Box direction="column" align="end" gap="xs" shrink={false}>
          {displayTime > 0 ? (
            <Text size="xs" muted>
              <RelativeTime at={displayTime} muted />
            </Text>
          ) : null}
        </Box>
      </Box>
      <Box direction="row" gap="xs" wrap align="center" justify="end" minWidth={0}>
        {!card.needsDecision ? (
          <Button
            size="xs"
            tone="success"
            variant="solid"
            icon="check"
            disabled={isBusy}
            onPress={() => handleComplete(card.id)}
          >
            确认完成
          </Button>
        ) : (
          <Button
            size="xs"
            tone="danger"
            variant="solid"
            icon="open-external"
            disabled={isBusy}
            onPress={() => handleOpen(card.id)}
          >
            去处理
          </Button>
        )}
        {!card.needsDecision ? (
          <Button
            size="xs"
            variant="ghost"
            icon="open-external"
            disabled={isBusy}
            onPress={() => handleOpen(card.id)}
          >
            去查看
          </Button>
        ) : null}
        <MoreActionsButton
          cardId={card.id}
          subject={card.title}
          disabled={isBusy}
          tooltip="更多操作：回复、看全文、移出会话中心"
        />
      </Box>
      {card.needsDecision ? (
        <Callout tone="danger" title="需你拍板" icon="warning">
          <Text size="xs">助手已停下等待你的决定，请先到对话中处理。</Text>
        </Callout>
      ) : null}
      {showLastReply && (isExpanded || card.replyPreview) ? (
        isExpanded ? (
          <Box direction="column" gap="xs" padding="sm" background="muted" radius="sm" maxHeight={260} scroll="y">
            {detailLoading ? <Spinner label="读取完整回复" /> : <Markdown content={detail} />}
          </Box>
        ) : (
          <Box direction="column" gap="xs" padding="sm" background="muted" radius="sm" minWidth={0}>
            <Text size="sm">{card.replyPreview}</Text>
          </Box>
        )
      ) : null}
      {menuOpen ? (
        <ActionTray>
          {card.kind === 'chat' ? (
            <Button
              size="xs"
              variant="ghost"
              icon={isReplying ? 'collapse' : 'edit'}
              disabled={isBusy}
              onPress={() => {
                if (isReplying) {
                  set(replyingId, null)
                  set(replyDraft, '')
                } else {
                  set(replyingId, card.id)
                  set(replyDraft, '')
                }
              }}
            >
              {isReplying ? '收起' : '回复'}
            </Button>
          ) : null}
          {showLastReply ? (
            <Button
              size="xs"
              variant="ghost"
              icon={isExpanded ? 'collapse' : 'expand'}
              disabled={isBusy}
              onPress={() => handleToggleDetail(card)}
            >
              {isExpanded ? '收起摘要' : '看全文'}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            icon="remove"
            disabled={isBusy}
            tooltip="仅从会话中心移除这条记录，不影响对话本身"
            onPress={() => {
              set(openMenuId, null)
              handleRemove(card.id)
            }}
          >
            移出会话中心
          </Button>
        </ActionTray>
      ) : null}
      {isReplying ? (
        <Box direction="row" gap="xs" align="center" minWidth={0}>
          <Box grow shrink minWidth={0}>
            <Input
              label="快捷回复"
              labelHidden
              placeholder="输入回复，回车发送"
              value={draft}
              disabled={isBusy}
              onChange={(val) => set(replyDraft, val)}
              onSubmit={() => handleSendReply(card.id)}
            />
          </Box>
          <Box direction="row" shrink={false}>
            <Button
              size="xs"
              tone="accent"
              variant="solid"
              disabled={isBusy || !draft.trim()}
              onPress={() => handleSendReply(card.id)}
            >
              发送
            </Button>
          </Box>
        </Box>
      ) : null}
    </Box>
  )
}

function RecentRow({ card }: { card: ReviewCard }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const menuOpen = read(openMenuId) === card.id
  const completedAt = recentCompletedAt(card)

  return (
    <Box direction="column" gap="none" minWidth={0}>
      <Box direction="row" gap="sm" align="stretch" minWidth={0} paddingX="xs">
        <Box direction="row" gap="xs" align="stretch" width={88} shrink={false}>
          <Box direction="column" align="center" width={10} shrink={false} paddingY="sm">
            <Box width={7} height={7} radius="full" background="muted" border="neutral" shrink={false} />
            <Box width={0} grow border={true} shrink={false} />
          </Box>
          <Box direction="column" justify="start" paddingY="sm" shrink={false}>
            {completedAt > 0 ? (
              <Text size="xs" muted>
                <RelativeTime at={completedAt} muted />
              </Text>
            ) : null}
          </Box>
        </Box>
        <Box direction="row" gap="sm" wrap align="start" justify="end" grow shrink minWidth={0}>
          <Box direction="column" gap="xs" grow shrink minWidth={140} paddingY="sm">
            <Text size="sm" weight="medium" truncate>
              {card.title}
            </Text>
            <CardSubtitle card={card} />
          </Box>
          <Box direction="row" gap="xs" align="center" shrink={false} paddingY="sm">
            <Button
              size="xs"
              variant="ghost"
              icon="open-external"
              disabled={isBusy}
              onPress={() => handleOpen(card.id)}
            >
              去查看
            </Button>
            <MoreActionsButton
              cardId={card.id}
              subject={card.title}
              disabled={isBusy}
              tooltip="更多操作：移回待审、移出会话中心、彻底关闭"
            />
          </Box>
        </Box>
      </Box>
      {menuOpen ? (
        <Box paddingX="xs" paddingY="xs" minWidth={0}>
          <ActionTray>
            <Button
              size="xs"
              variant="ghost"
              icon="refresh"
              disabled={isBusy}
              onPress={() => {
                set(openMenuId, null)
                handleReopen(card.id)
              }}
            >
              移回待审
            </Button>
            <Button
              size="xs"
              variant="ghost"
              icon="remove"
              disabled={isBusy}
              tooltip="仅从会话中心移除这条记录，不影响对话本身"
              onPress={() => {
                set(openMenuId, null)
                handleRemove(card.id)
              }}
            >
              移出会话中心
            </Button>
            <Button
              size="xs"
              variant="ghost"
              tone="danger"
              icon="close"
              disabled={isBusy}
              tooltip="彻底关闭后可从「已关闭」列表恢复"
              onPress={() => {
                set(openMenuId, null)
                handleArchive(card.id)
              }}
            >
              彻底关闭
            </Button>
          </ActionTray>
        </Box>
      ) : null}
    </Box>
  )
}

function ArchivedRow({ card }: { card: ReviewCard }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const menuOpen = read(openMenuId) === card.id
  return (
    <Box direction="column" gap="xs" minWidth={0} paddingX="xs" paddingY="xs">
      <Box direction="row" gap="sm" wrap align="center" justify="end" minWidth={0}>
        <Box shrink={false}>
          <Text size="sm" muted weight="semibold">
            ●
          </Text>
        </Box>
        <Box direction="column" gap="xs" grow shrink minWidth={140}>
          <Text size="sm" muted truncate>
            {card.title}
          </Text>
          {card.botName ? <CardSubtitle card={card} /> : null}
        </Box>
        <Box direction="row" gap="xs" align="center" shrink={false}>
          <Button
            size="xs"
            variant="ghost"
            icon="refresh"
            disabled={isBusy}
            onPress={() => handleUnarchive(card.id)}
          >
            恢复
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="open-external"
            disabled={isBusy}
            onPress={() => handleOpen(card.id)}
          >
            去查看
          </Button>
          <MoreActionsButton
            cardId={card.id}
            subject={card.title}
            disabled={isBusy}
            tooltip="更多操作：移出会话中心"
          />
        </Box>
      </Box>
      {menuOpen ? (
        <ActionTray>
          <Button
            size="xs"
            variant="ghost"
            icon="remove"
            disabled={isBusy}
            tooltip="仅从会话中心移除这条记录，不影响对话本身"
            onPress={() => {
              set(openMenuId, null)
              handleRemove(card.id)
            }}
          >
            移出会话中心
          </Button>
        </ActionTray>
      ) : null}
    </Box>
  )
}

function WorkingSection({ cards }: { cards: ReviewCard[] }) {
  return (
    <Box direction="column" gap="none" minWidth={0} background="accent" radius="md">
      <WorkingHeading />
      {cards.length > 0 ? (
        <>
          <Separator />
          {cards.map((card, index) => (
            <Box key={card.id} direction="column" gap="none" minWidth={0}>
              {index > 0 ? <Separator /> : null}
              <WorkingRow card={card} />
            </Box>
          ))}
        </>
      ) : (
        <Box direction="column" gap="xs" paddingX="sm" paddingY="xs" minWidth={0}>
          <Text size="sm" weight="medium">
            当前没有正在运行的对话
          </Text>
          <Text size="xs" muted>
            新开始的运行会自动出现在这里。
          </Text>
        </Box>
      )}
    </Box>
  )
}

function ReviewSection({
  cards,
  showLastReply,
  quickJump
}: {
  cards: ReviewCard[]
  showLastReply: boolean
  quickJump: OrcaNode | null
}) {
  const emptyBody = quickJump ?? (
    <Box direction="column" gap="xs" minWidth={0}>
      <Text size="sm" weight="medium">
        暂无待审查对话
      </Text>
      <Text size="xs" muted>
        在「进行中」点「后续关注」，结束后会出现在这里。
      </Text>
    </Box>
  )
  return (
    <Box direction="column" gap="sm" minWidth={0}>
      <ReviewHeading />
      <Box
        direction="column"
        gap="none"
        minWidth={0}
        background="card"
        border="warning"
        radius="md"
        paddingX="md"
        paddingY={cards.length > 0 ? 'xs' : 'md'}
      >
        {cards.length > 0
          ? cards.map((card, index) => (
              <Box key={card.id} direction="column" gap="none" minWidth={0}>
                {index > 0 ? <Separator /> : null}
                <ReviewRow card={card} showLastReply={showLastReply} />
              </Box>
            ))
          : emptyBody}
      </Box>
    </Box>
  )
}

function RecentSection({
  cards,
  archivedCards,
  showArchived,
  archivedOpen,
  standalone
}: {
  cards: ReviewCard[]
  archivedCards: ReviewCard[]
  showArchived: boolean
  archivedOpen: boolean
  standalone: boolean
}) {
  const hasRecent = cards.length > 0
  return (
    <Box direction="column" gap="none" minWidth={0}>
      <RecentHeading />
      {hasRecent ? (
        <Box
          direction="column"
          minWidth={0}
          maxHeight={standalone ? undefined : 320}
          scroll={standalone ? undefined : 'y'}
        >
          {cards.map((card, index) => (
            <Box key={card.id} direction="column" gap="none" minWidth={0}>
              {index > 0 ? <Separator /> : null}
              <RecentRow card={card} />
            </Box>
          ))}
        </Box>
      ) : showArchived ? null : (
        <Box direction="column" gap="xs" paddingX="xs" paddingY="xs" minWidth={0}>
          <Text size="sm" weight="medium">
            暂无已完成的对话
          </Text>
          <Text size="xs" muted>
            确认完成后的对话会出现在这里。
          </Text>
        </Box>
      )}
      {showArchived ? (
        <Box direction="column" gap="none" minWidth={0}>
          {hasRecent ? <Separator /> : null}
          <Box direction="row" paddingX="xs" paddingY="xs">
            <Button
              size="xs"
              variant="ghost"
              icon={archivedOpen ? 'collapse' : 'expand'}
              onPress={() => set(archivedExpanded, !read(archivedExpanded))}
            >
              {`已关闭 ${archivedCards.length} 条`}
            </Button>
          </Box>
          {archivedOpen ? (
            <Box direction="column" minWidth={0} maxHeight={200} scroll="y">
              {archivedCards.map((card, index) => (
                <Box key={card.id} direction="column" gap="none" minWidth={0}>
                  {index > 0 ? <Separator /> : null}
                  <ArchivedRow card={card} />
                </Box>
              ))}
            </Box>
          ) : null}
        </Box>
      ) : null}
    </Box>
  )
}

interface InboxBodyProps {
  view: InboxViewKey
  header: OrcaNode
  workingCards: ReviewCard[]
  reviewCards: ReviewCard[]
  recentCompletedCards: ReviewCard[]
  archivedCards: ReviewCard[]
  showLastReply: boolean
  effectiveWorkspace: string | null
  reviewTotal: number
  recentLimit: number
}

function InboxBody({
  view,
  header,
  workingCards,
  reviewCards,
  recentCompletedCards,
  archivedCards,
  showLastReply,
  effectiveWorkspace,
  reviewTotal,
  recentLimit
}: InboxBodyProps) {
  const archivedOpen = read(archivedExpanded)
  const showArchivedToggle = recentLimit !== 0 && archivedCards.length > 0
  const hasRecent = recentCompletedCards.length > 0
  const showReviewQuickJump = reviewCards.length === 0 && Boolean(effectiveWorkspace) && reviewTotal > 0

  const reviewQuickJump = (
    <Box direction="column" gap="xs" minWidth={0}>
      {effectiveWorkspace ? (
        <Text size="sm" weight="medium">
          {`「${effectiveWorkspace}」暂无待审查`}
        </Text>
      ) : null}
      <Text size="xs" muted>
        {`其他工作区还有 ${reviewTotal} 条待审查对话。`}
      </Text>
      <Box direction="row">
        <Button size="xs" variant="outline" onPress={() => set(workspaceFilter, ALL_WORKSPACES)}>
          {`查看全部工作区（${reviewTotal}）`}
        </Button>
      </Box>
    </Box>
  )

  const workingSection = <WorkingSection cards={workingCards} />
  const reviewSection = (
    <ReviewSection
      cards={reviewCards}
      showLastReply={showLastReply}
      quickJump={showReviewQuickJump ? reviewQuickJump : null}
    />
  )
  const recentSection = (
    <RecentSection
      cards={recentCompletedCards}
      archivedCards={archivedCards}
      showArchived={showArchivedToggle}
      archivedOpen={archivedOpen}
      standalone={view === 'recent'}
    />
  )

  const allEmpty =
    workingCards.length === 0 &&
    reviewCards.length === 0 &&
    !hasRecent &&
    !showArchivedToggle &&
    !showReviewQuickJump

  const allViewBody = allEmpty ? (
    <Box direction="column" gap="xs" padding="md" background="muted" radius="md" minWidth={0}>
      <Text size="sm" weight="medium">
        暂无会话
      </Text>
      <Text size="xs" muted>
        运行中的对话会自动显示在这里。
      </Text>
    </Box>
  ) : (
    <Box direction="column" gap="none" minWidth={0}>
      {workingCards.length > 0 ? workingSection : null}
      {workingCards.length > 0 && (reviewCards.length > 0 || showReviewQuickJump) ? <ZoneDivider /> : null}
      {reviewCards.length > 0 || showReviewQuickJump ? reviewSection : null}
      {recentLimit !== 0 && (hasRecent || showArchivedToggle) ? (
        <>
          {workingCards.length > 0 || reviewCards.length > 0 || showReviewQuickJump ? <ZoneDivider /> : null}
          {recentSection}
        </>
      ) : null}
    </Box>
  )

  let body: OrcaNode
  if (view === 'all') {
    body = allViewBody
  } else if (view === 'working') {
    body = workingSection
  } else if (view === 'review') {
    body = reviewSection
  } else {
    body = recentSection
  }

  return (
    <Box direction="column" gap="md" minWidth={0}>
      {header}
      {body}
    </Box>
  )
}

export default function Panel() {
  const snap = read(board)
  const isLoading = read(loading)
  const selectedWs = read(workspaceFilter)
  const msg = read(notice)

  if (isLoading && !snap) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="加载会话中心" />
          <Text muted>正在同步各工作区对话...</Text>
        </Row>
      </Stack>
    )
  }

  const data: BoardSnapshot = snap ?? {
    cards: [],
    workspaces: [],
    focusedWorkspace: null,
    settings: {
      workspaceScope: 'all',
      followMode: 'manual',
      recentCompletedLimit: -1,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, working: 0, done: 0, archived: 0 },
    refreshedAt: 0,
    error: null
  }

  const wsOptions = [
    { value: ALL_WORKSPACES, label: '全部工作区' },
    {
      value: FOCUSED_WORKSPACE,
      label: data.focusedWorkspace ? `跟随当前工作区：${data.focusedWorkspace}` : '跟随当前工作区'
    },
    ...data.workspaces.map((w) => ({ value: w.name, label: w.name }))
  ]

  // Derive effectiveWorkspace strictly from validFilter so dropdown and list never disagree.
  const validFilter = wsOptions.some((o) => o.value === selectedWs) ? selectedWs : ALL_WORKSPACES
  const effectiveWorkspace =
    validFilter === FOCUSED_WORKSPACE
      ? data.focusedWorkspace
      : validFilter === ALL_WORKSPACES
        ? null
        : validFilter

  // Bot home chats are ordinary main conversations and show in every section like any other chat.
  const visibleCards = effectiveWorkspace
    ? data.cards.filter((c) => c.workspace === effectiveWorkspace)
    : data.cards

  const reviewCards = visibleCards.filter((c) => c.bucket === 'review')
  const workingCards = visibleCards.filter((c) => c.bucket === 'working')
  const doneCards = visibleCards.filter((c) => c.bucket === 'done')
  const archivedCards = doneCards.filter((c) => c.archived)
  const recentLimit = data.settings.recentCompletedLimit
  const recentEnabled = recentLimit !== 0
  const now = Date.now()
  const recentCandidates = recentEnabled
    ? doneCards
        .filter((c) => !c.archived && isWithinRecentWindow(c, now))
        .sort((a, b) => recentCompletedAt(b) - recentCompletedAt(a))
    : []
  const recentCompletedCards = recentLimit > 0 ? recentCandidates.slice(0, recentLimit) : recentCandidates
  const allCount = workingCards.length + reviewCards.length + recentCompletedCards.length
  const active = read(activeView)
  const view: InboxViewKey = active === 'recent' && !recentEnabled ? 'all' : active
  const followMode: FollowMode = data.settings.followMode === 'auto' ? 'auto' : 'manual'
  const followModeLabel = followMode === 'auto' ? '自动关注' : '手动关注'
  const followModeNote =
    followMode === 'auto'
      ? '当前为自动关注：当前及此后进入「进行中」的主任务会自动关注，结束后进入「待我审查」；仍可单独取消。'
      : '当前为手动关注：需要你在「进行中」逐个点「后续关注」，结束后才会进入「待我审查」。'

  const header = (
    <Box
      direction="column"
      gap="xs"
      background="muted"
      radius="md"
      padding="sm"
      minWidth={0}
    >
      <Row gap="xs" align="center" wrap>
        <Box
          shrink={false}
          background="accent"
          radius="sm"
          paddingX="xs"
          paddingY="xs"
        >
          <Text size="xs" tone="accent" weight="semibold">
            工作区
          </Text>
        </Box>
        <Box grow shrink minWidth={120}>
          <Select
            label="筛选工作区"
            labelHidden
            value={validFilter}
            options={wsOptions}
            onChange={(val) => {
              set(workspaceFilter, val)
              set(notice, null)
            }}
          />
        </Box>
        <Button
          size="xs"
          variant={read(followConfigOpen) ? 'solid' : 'outline'}
          tone={followMode === 'auto' ? 'accent' : undefined}
          icon="settings"
          disabled={read(followModeBusy)}
          tooltip={`关注设置：当前为${followModeLabel}，点击更改`}
          onPress={() => set(followConfigOpen, !read(followConfigOpen))}
        >
          {followModeLabel}
        </Button>
        <Box
          direction="row"
          shrink={false}
          gap="xs"
          align="center"
          background="card"
          border={true}
          radius="md"
          paddingX="xs"
        >
          <IconButton
            icon="info"
            label="使用说明"
            tooltip={read(helpExpanded) ? '收起使用说明' : '查看使用说明'}
            size="xs"
            variant="ghost"
            onPress={() => set(helpExpanded, !read(helpExpanded))}
          />
          <IconButton
            icon="refresh"
            label="刷新会话中心"
            tooltip="立即重新同步对话状态"
            size="xs"
            variant="ghost"
            onPress={() => fetchBoard(true)}
          />
        </Box>
      </Row>

      {read(followConfigOpen) ? (
        <Box
          direction="column"
          gap="xs"
          background="card"
          border={true}
          radius="sm"
          padding="sm"
          minWidth={0}
        >
          <Text size="xs" weight="semibold">
            进行中任务关注方式
          </Text>
          <Row gap="xs" wrap align="center">
            {(
              [
                { mode: 'manual' as const, label: '手动关注', icon: 'bell' as const },
                { mode: 'auto' as const, label: '自动关注', icon: 'zap' as const }
              ]
            ).map((option) => {
              const selected = followMode === option.mode
              return (
                <Button
                  key={option.mode}
                  size="xs"
                  variant={selected ? 'solid' : 'outline'}
                  tone={selected ? 'accent' : undefined}
                  icon={selected ? 'check' : option.icon}
                  disabled={read(followModeBusy)}
                  onPress={() => {
                    if (!selected) void handleFollowMode(option.mode)
                  }}
                >
                  {option.label}
                </Button>
              )
            })}
          </Row>
          <Text size="xs" muted>
            {followModeNote}
          </Text>
        </Box>
      ) : null}

      {read(helpExpanded) ? (
        <Box
          direction="column"
          gap="xs"
          background="card"
          radius="sm"
          padding="sm"
          minWidth={0}
        >
          <Text size="xs" muted>
            运行中的对话自动显示。结束后，已关注的进入待审，未关注的移出会话中心。
          </Text>
          <Text size="xs" muted>
            子任务显示在主对话中。
          </Text>
        </Box>
      ) : null}

      {data.error ? (
        <Callout tone="danger" title="同步受阻" icon="error">
          <Text size="xs">{data.error}</Text>
        </Callout>
      ) : null}

      {msg ? (
        <Row justify="between" align="center" gap="xs">
          <Box grow shrink minWidth={0}>
            <Text
              size="xs"
              tone={msg.tone === 'neutral' ? undefined : msg.tone}
              muted={msg.tone === 'neutral'}
            >
              {msg.text}
            </Text>
          </Box>
          <Box direction="row" shrink={false}>
            <IconButton icon="close" label="关闭提示" size="xs" variant="ghost" onPress={() => set(notice, null)} />
          </Box>
        </Row>
      ) : null}
    </Box>
  )

  const inboxProps = {
    header,
    workingCards,
    reviewCards,
    recentCompletedCards,
    archivedCards,
    showLastReply: data.settings.showLastReply,
    effectiveWorkspace,
    reviewTotal: data.counts.review,
    recentLimit
  }

  return (
    <Box direction="column" minWidth={0} background="muted" radius="lg" padding="xs">
      <Tabs
        label="会话视图"
        value={view}
        onChange={(value) => {
          if (isInboxViewKey(value)) {
            set(activeView, value)
            set(openMenuId, null)
          }
        }}
      >
        <Tab value="all" label={`全部 ${allCount}`}>
          <Box direction="column" minWidth={0} background="card" radius="md" padding="sm">
            <InboxBody view="all" {...inboxProps} />
          </Box>
        </Tab>
        <Tab value="working" label={`进行中 ${workingCards.length}`}>
          <Box direction="column" minWidth={0} background="card" radius="md" padding="sm">
            <InboxBody view="working" {...inboxProps} />
          </Box>
        </Tab>
        <Tab value="review" label={`待我审查 ${reviewCards.length}`}>
          <Box direction="column" minWidth={0} background="card" radius="md" padding="sm">
            <InboxBody view="review" {...inboxProps} />
          </Box>
        </Tab>
        {recentLimit !== 0 ? (
          <Tab value="recent" label={`最近完成 ${recentCompletedCards.length}`}>
            <Box direction="column" minWidth={0} background="card" radius="md" padding="sm">
              <InboxBody view="recent" {...inboxProps} />
            </Box>
          </Tab>
        ) : null}
      </Tabs>
    </Box>
  )
}
