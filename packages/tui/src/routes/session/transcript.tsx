import type { SessionTranscriptInput } from "@opencode/plugin/tui/context"
import { MouseButton, type ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { useConfig } from "../../config"
import { useClient } from "../../context/client"
import { useData } from "../../context/data"
import { Keymap } from "../../context/keymap"
import { useSessionTabs } from "../../context/session-tabs"
import { useTheme } from "../../context/theme"
import { useToast } from "../../ui/toast"
import { getScrollAcceleration } from "../../util/scroll"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { createTimelineAnchors } from "./anchors"
import { findBoundaryCollapseGroup, type BoundaryCollapseMode } from "./boundary-collapse"
import { SessionRowView } from "./index"
import { context } from "./render-context"
import { createSessionRows, messageBoundaryIDs } from "./rows"
import { createPendingInbox, createRenderContext, loadOlderMessages, pinScrollAbove } from "./shared"

export function SessionTranscript(props: SessionTranscriptInput) {
  return (
    <Show keyed when={props.sessionID}>
      {(sessionID) => <Transcript {...props} sessionID={sessionID} />}
    </Show>
  )
}

function Transcript(props: SessionTranscriptInput) {
  const sessionID = props.sessionID
  const tabs = useSessionTabs()
  onCleanup(tabs.retain(sessionID))

  const config = useConfig().data
  const client = useClient()
  const data = useData()
  const renderer = useRenderer()
  const terminal = useTerminalDimensions()
  const theme = useTheme()
  const toast = useToast()
  const [away, setAway] = createSignal(false)
  const [boundaryCollapseID, setBoundaryCollapseID] = createSignal<string>()
  const [collapseHovered, setCollapseHovered] = createSignal(false)
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const showScrollbar = () => config.session?.scrollbar ?? false
  const boundaryCollapseMode = (): BoundaryCollapseMode => config.session?.boundary_collapse ?? "overflow"
  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  createEffect(() => {
    if (!boundaryCollapseID()) setCollapseHovered(false)
  })

  const pinAbove = () => pinScrollAbove(scroll, "transcript-older")
  const anchors = createTimelineAnchors()
  const rows = createSessionRows(() => sessionID, undefined, pinAbove)
  const messages = () => data.session.message.list(sessionID)
  const message = (messageID: string) => data.session.message.get(sessionID, messageID)
  const boundaries = createMemo(() => messageBoundaryIDs(rows, messages()))
  const location = () => data.session.get(sessionID)?.location
  createEffect(() => {
    if (client.connection.status() !== "connected") return
    void data.session.sync(sessionID).catch(() => undefined)
    void data.session.permission.sync(sessionID).catch(() => undefined)
  })
  createEffect(() => {
    if (client.connection.status() !== "connected") return
    const ref = location()
    if (ref) void data.location.model.sync(ref).catch(() => undefined)
  })

  const pendingInbox = createPendingInbox(sessionID)

  const more = () => data.session.message.more(sessionID)
  const history = new AbortController()
  onCleanup(() => history.abort())
  function loadOlder() {
    if (!more() || data.session.message.loading(sessionID)) return
    void loadOlderMessages({
      sessionID,
      messages: data.session.message,
      rows,
      signal: history.signal,
      beforePublish: pinAbove,
      active: () => !history.signal.aborted,
    }).catch(toast.error)
  }

  const jumpToLatest = () => scroll()?.scrollTo(Infinity)
  Keymap.createLayer(() => ({
    mode: "global",
    target: scroll,
    enabled: () => scroll() !== undefined,
    commands: [
      { bind: "ctrl+end", run: jumpToLatest },
      {
        bind: "up,pageup,home",
        run: () => {
          if (scroll()?.scrollTop === 0) loadOlder()
          return false
        },
      },
    ],
  }))

  const renderContext = createRenderContext({
    sessionID,
    rows,
    anchors,
    scroll,
    away,
    width: () => Math.max(1, (props.width ?? terminal().width) - (showScrollbar() ? 2 : 0)),
    location,
    mutatePending: pendingInbox.mutate,
    onGroupToggle: () => {
      const view = scroll()
      if (view && !view.isDestroyed) view.afterLayout(updateAway)
    },
    openSession: () => props.onOpenSession,
  })

  function updateBoundaryCollapse() {
    const view = scroll()
    if (!view || view.isDestroyed) {
      setBoundaryCollapseID(undefined)
      return
    }
    const target = findBoundaryCollapseGroup({
      mode: boundaryCollapseMode(),
      viewportTop: view.viewport.y,
      viewportHeight: view.viewport.height,
      anchors: anchors.list(),
      isExpanded: renderContext.groupExpanded,
    })
    setBoundaryCollapseID(target?.groupID)
  }

  function collapseBoundaryGroup() {
    if (renderer.getSelection()?.getSelectedText()) return
    const id = boundaryCollapseID()
    const view = scroll()
    if (!id || !view || view.isDestroyed) return
    const current = anchors.get({ type: "group", groupID: id })
    const headerVisible = current !== undefined && current.node.y >= view.viewport.y
    const previousScreenY = current ? current.node.y - view.viewport.y : undefined
    tabs.setGroupExpanded(sessionID, id, false)
    view.afterLayout(() => {
      if (view.isDestroyed) return
      const next = anchors.get({ type: "group", groupID: id })
      if (next) {
        const contentY = view.scrollTop + next.node.y - view.viewport.y
        const desiredScreenY = headerVisible && previousScreenY !== undefined ? previousScreenY : 1
        view.scrollTo(Math.max(0, contentY - desiredScreenY))
      }
      updateAway()
    })
  }

  createEffect(() => {
    boundaryCollapseMode()
    const view = scroll()
    if (view && !view.isDestroyed) view.afterLayout(updateBoundaryCollapse)
  })

  function updateAway() {
    const view = scroll()
    if (!view || view.isDestroyed) return
    setAway(view.scrollTop < view.scrollHeight - view.viewport.height)
    updateBoundaryCollapse()
  }

  return (
    <context.Provider value={renderContext}>
      <box flexGrow={1} flexBasis={0} minHeight={0} minWidth={0}>
        <scrollbox
          ref={setScroll}
          flexGrow={1}
          flexBasis={0}
          minHeight={0}
          stickyScroll
          stickyStart="bottom"
          scrollAcceleration={scrollAcceleration()}
          viewportOptions={{ paddingRight: showScrollbar() ? 1 : 0, onSizeChange: updateAway }}
          // The scroll offset can stay unchanged as new content moves the bottom away from it.
          contentOptions={{ onSizeChange: updateAway }}
          verticalScrollbarOptions={{
            paddingLeft: 1,
            visible: showScrollbar(),
            onChange: updateAway,
            trackOptions: {
              backgroundColor: theme.decrease(theme.background.raised.base),
              foregroundColor: theme.border.base,
            },
          }}
          onMouseDown={(event) => {
            if (event.button !== MouseButton.LEFT || !props.onActivate) return
            // Presses on a scrollbar are handled on the scrollbox itself and don't bubble to the panel.
            props.onActivate()
            event.stopPropagation()
            if (!renderer.hasSelection) scroll()?.focus()
          }}
          onMouseScroll={(event) => {
            if (event.scroll?.direction === "up" && scroll()?.scrollTop === 0) loadOlder()
          }}
        >
          <Show when={more()}>
            <box id="transcript-older" paddingLeft={1} flexShrink={0} onMouseUp={loadOlder}>
              <text fg={theme.text.action.secondary.base} selectable={false}>
                Load older messages ↑
              </text>
            </box>
          </Show>
          <For each={rows}>
            {(row, index) => <SessionRowView row={row} message={message} boundaryID={boundaries()[index()]} />}
          </For>
        </scrollbox>
        <box height={1} flexShrink={0} flexDirection="row" justifyContent="space-between">
          <box flexDirection="row" flexShrink={0}>
            <Show when={boundaryCollapseID()}>
              <box
                id="transcript-boundary-collapse"
                paddingLeft={3}
                paddingRight={1}
                onMouseOver={() => setCollapseHovered(true)}
                onMouseOut={() => setCollapseHovered(false)}
                onMouseUp={collapseBoundaryGroup}
              >
                <text
                  fg={collapseHovered() ? theme.text.action.secondary.hovered : theme.text.action.secondary.base}
                  selectable={false}
                >
                  − Collapse
                </text>
              </box>
            </Show>
          </box>
          <box flexDirection="row" flexShrink={0}>
            <Show when={away()}>
              <box onMouseUp={jumpToLatest}>
                <text fg={theme.text.action.secondary.base} selectable={false}>
                  Jump to latest ↓
                </text>
              </box>
            </Show>
          </box>
        </box>
      </box>
    </context.Provider>
  )
}
