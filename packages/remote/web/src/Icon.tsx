import type { ReactNode } from "react"

type IconName =
  | "file"
  | "image"
  | "plan"
  | "fast"
  | "compact"
  | "menu"
  | "close"
  | "folder"
  | "plus"
  | "chat"
  | "archive"
  | "more"
  | "pin"
  | "unpin"
  | "remove-recent"
  | "logout"
  | "lock"
  | "terminal"
  | "command"
  | "status"
  | "send"
  | "stop"
  | "chevron"
  | "check"
  | "agents"
  | "chevron-right"
  | "back"
  | "history"

export function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, ReactNode> = {
    file: <path d="M14 3H5v18h14V8l-5-5zm0 0v5h5M9 12h6m-6 4h6" />,
    image: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="3" />
        <circle cx="9" cy="9" r="1.5" />
        <path d="m4 17 5-4 3 3 4-5 5 5" />
      </>
    ),
    plan: <path d="m3 6 2 2 4-4m3 2h9M3 13h4m5 0h9M3 19h4m5 0h9" />,
    fast: <path d="M14 2 4 14h7l-1 8 10-12h-7Z" />,
    compact: <path d="M4 4l6 6m-6 0h6V4m10 16-6-6m6 0h-6v6" />,
    menu: <path d="M4 6h16M4 12h11M4 18h16" />,
    chevron: <path d="m6 9 6 6 6-6" />,
    "chevron-right": <path d="m9 6 6 6-6 6" />,
    back: <path d="M19 12H5m6-6-6 6 6 6" />,
    history: (
      <>
        <path d="M3 12a9 9 0 1 1 3 6.7M3 5v7h7M12 7v5l3 2" />
      </>
    ),
    check: <path d="m5 12 4 4L19 6" />,
    agents: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="2" />
        <rect x="14" y="14" width="7" height="7" rx="2" />
        <path d="M6.5 10v6a1.5 1.5 0 0 0 1.5 1.5h6M10 6.5h6A1.5 1.5 0 0 1 17.5 8v6" />
      </>
    ),
    close: <path d="m6 6 12 12M18 6 6 18" />,
    folder: (
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    ),
    plus: <path d="M12 5v14M5 12h14" />,
    chat: (
      <path d="M20 13a3 3 0 0 1-3 3H9l-5 4v-5a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3Z" />
    ),
    more: (
      <>
        <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
        <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
        <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" />
      </>
    ),
    pin: <path d="M12 17v5M5 17h14v-2l-3-3V5h2V3H6v2h2v7l-3 3z" />,
    unpin: (
      <path d="m3 3 18 18M12 17v5M8 8v4l-3 3v2h12M16 8V5h2V3H8m8 9 3 3v2" />
    ),
    "remove-recent": <path d="M4 6h15M4 12h9M4 18h9M17 16h5" />,
    archive: (
      <>
        <rect x="4" y="4" width="16" height="5" rx="1.5" />
        <path d="M6 9v10h12V9M10 13h4" />
      </>
    ),
    logout: (
      <path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4m4-5 3-3-3-3m3 3H8" />
    ),
    lock: (
      <>
        <rect x="5" y="10" width="14" height="11" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
      </>
    ),
    terminal: (
      <>
        <path d="m5 7 5 5-5 5m7 0h7" />
      </>
    ),
    command: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="m7 9 3 3-3 3m6 0h4" />
      </>
    ),
    status: (
      <>
        <circle cx="12" cy="12" r="8" />
        <path d="M12 8v4l3 2" />
      </>
    ),
    send: <path d="M12 19V5M6 11l6-6 6 6" />,
    stop: (
      <rect
        x="7"
        y="7"
        width="10"
        height="10"
        rx="1.5"
        fill="currentColor"
        stroke="none"
      />
    ),
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  )
}

export function Brand() {
  return (
    <div className="brand">
      <span className="brand-icon">
        <Icon name="terminal" />
      </span>
      <span>
        Copilot <strong>Remote</strong>
      </span>
    </div>
  )
}
