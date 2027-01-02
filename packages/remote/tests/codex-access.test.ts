import { expect, spyOn, test } from "bun:test"
import { promises as fs } from "node:fs"
import { CodexAccess } from "../src/server/codex/access"
import { ConversationState } from "../src/server/codex/state"
import type { Project, SavedThread } from "../src/server/codex/types"

function fixture() {
  const entry: SavedThread = {
    id: "thread",
    projectId: "project",
    title: "Thread",
    path: "/approved",
  }
  const state = new ConversationState(entry.id)
  let projects: Project[] = [
    { id: entry.projectId, name: "Project", path: entry.path },
  ]
  let threads = [entry]
  const order: string[] = []
  let refresh: () => void = () => {}
  const access = new CodexAccess({
    refreshProjects: async () => {
      order.push("refresh")
      refresh()
    },
    projects: () => projects,
    threads: () => threads,
    state: (id) => (id === state.id ? state : undefined),
    sharedDaemon: () => false,
    prepareResume: async () => {},
  })
  const saved = access.saved.bind(access)
  const realpath = spyOn(fs, "realpath").mockImplementation((async (
    path: string,
  ) => {
    order.push("path:" + path)
    return path
  }) as typeof fs.realpath)
  const checkSaved = spyOn(access, "saved").mockImplementation((id) => {
    order.push("saved")
    return saved(id)
  })
  const check = access.checkSendAccess.bind(access)
  const send = spyOn(access, "checkSendAccess").mockImplementation(
    (...args) => {
      order.push("send")
      return check(...args)
    },
  )
  return {
    access,
    entry,
    state,
    order,
    realpath,
    revoke: () => {
      projects = []
    },
    replaceBinding: () => {
      projects = [{ ...projects[0], path: "/redirected" }]
      threads = [{ ...entry, path: "/redirected" }]
    },
    onRefresh: (fn: () => void) => {
      refresh = fn
    },
    cleanup: () => {
      realpath.mockRestore()
      checkSaved.mockRestore()
      send.mockRestore()
    },
  }
}

test("saved path rechecks refresh and authorization on both sides of realpath, using the original binding", async () => {
  const f = fixture()
  try {
    let refreshes = 0
    f.onRefresh(() => {
      if (++refreshes === 2) f.replaceBinding()
    })
    await f.access.recheckSavedPath(f.entry.id)
    expect(f.order).toEqual([
      "refresh",
      "saved",
      "path:/approved",
      "refresh",
      "saved",
      "path:/approved",
    ])
  } finally {
    f.cleanup()
  }
})

test("saved path recheck rejects a moved path or scope revocation between both checks", async () => {
  const f = fixture()
  try {
    f.realpath.mockImplementationOnce((async (path: string) => {
      f.order.push("path:" + path)
      f.revoke()
      return path
    }) as typeof fs.realpath)
    await expect(f.access.recheckSavedPath(f.entry.id)).rejects.toThrow(
      "Unknown thread",
    )
    expect(f.order).toEqual([
      "refresh",
      "saved",
      "path:/approved",
      "refresh",
      "saved",
    ])
  } finally {
    f.cleanup()
  }

  const moved = fixture()
  try {
    moved.realpath
      .mockResolvedValueOnce(moved.entry.path)
      .mockResolvedValueOnce("/target")
    await expect(moved.access.recheckSavedPath(moved.entry.id)).rejects.toThrow(
      "Project path changed",
    )
    expect(moved.realpath).toHaveBeenCalledTimes(2)
    expect(moved.realpath.mock.calls).toEqual([["/approved"], ["/approved"]])
  } finally {
    moved.cleanup()
  }
})

test("send recheck verifies state and captured physical path after refresh for both saved threads and drafts", async () => {
  for (const draft of [false, true]) {
    const f = fixture()
    try {
      if (draft) f.state.draft = f.entry
      await f.access.recheckSendPath(f.state, f.state.draft, f.entry.path)
      f.access.checkSendAccess(f.state, f.state.draft)
      expect(f.order).toEqual(
        draft ?
          ["refresh", "send", "path:/approved", "send"]
        : ["refresh", "send", "saved", "path:/approved", "send", "saved"],
      )
    } finally {
      f.cleanup()
    }
  }
})

test("caller must reject authorization loss during the awaited send path check", async () => {
  const f = fixture()
  try {
    f.state.draft = f.entry
    f.realpath.mockImplementationOnce((async (path: string) => {
      // The filesystem result is valid, but the conversation changed while
      // the check was pending. A single pre-await authorization is not enough.
      f.order.push("path:" + path)
      f.state.invalidated = true
      return path
    }) as typeof fs.realpath)
    await f.access.recheckSendPath(f.state, f.entry, f.entry.path)
    expect(() => f.access.checkSendAccess(f.state, f.entry)).toThrow(
      "Unknown thread",
    )
    expect(f.order).toEqual(["refresh", "send", "path:/approved", "send"])
  } finally {
    f.cleanup()
  }
})
