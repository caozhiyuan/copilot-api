import { useEffect, useRef, useState } from "react"
import {
  SubagentDetailFeed,
  type DetailMonitor,
  type DetailScope,
  type DetailView,
} from "./subagent-detail-feed"
import { detailMessages } from "./subagent-detail-state"

export function useSubagentDetailsFeed({
  parentThreadId,
  childId,
  csrf,
  status,
  parentBusy,
  onClose,
  onUnauthorized,
}: DetailScope & DetailMonitor) {
  const [view, setView] = useState<DetailView>({
    detail: null,
    overlay: [],
    nativeLive: false,
    childActivity: null,
    error: "",
    loading: true,
    fetching: true,
  })
  const monitor = useRef({ status, parentBusy })
  const runtime = useRef<SubagentDetailFeed | null>(null)

  useEffect(() => {
    const previous = monitor.current
    monitor.current = { status, parentBusy }
    runtime.current?.statusChanged(previous)
  }, [status, parentBusy])

  useEffect(() => {
    const feed = new SubagentDetailFeed(
      { parentThreadId, childId, csrf, onClose, onUnauthorized },
      () => monitor.current,
      (patch) => setView((previous) => ({ ...previous, ...patch })),
    )
    runtime.current = feed
    feed.start()
    return () => {
      runtime.current = null
      feed.dispose()
    }
  }, [parentThreadId, childId, csrf, onClose, onUnauthorized])

  return {
    ...view,
    messages: detailMessages(view.detail, view.overlay),
    retry: () => runtime.current?.retry(),
  }
}
