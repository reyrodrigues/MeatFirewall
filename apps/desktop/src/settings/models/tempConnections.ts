/**
 * A connection has to exist before it can be tested, so the form saves one first. Its id is kept
 * in localStorage until the person saves it or it is deleted, so that a reload or a crash does not
 * make it permanent. Only ids are kept here, never keys.
 */
import type { CoreClient } from "@meatfirewall/shared"

const STORAGE_KEY = "meatfirewall.tempConnections"
/** Temporary connections that a form on this page still owns. */
const owned = new Set<string>()
/** In-flight cleanup promises by id, so concurrent mounts never delete the same id twice. */
const removing = new Map<string, Promise<void>>()

function read(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]")
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
  } catch {
    return []
  }
}

function write(ids: string[]) {
  try {
    if (ids.length === 0) localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(ids))
  } catch {
    // Without storage the form still cleans up when it closes.
  }
}

export function rememberTempConnection(id: string) {
  owned.add(id)
  write([...new Set([...read(), id])])
}

/** The person saved it: it is no longer temporary. */
export function adoptConnection(id: string) {
  owned.delete(id)
  write(read().filter((other) => other !== id))
}

/** True while an open form holds a connection the person has not saved. Lists leave it out. */
export function isUnsavedConnection(id: string): boolean {
  return owned.has(id)
}

/** Deletes the key, then the connection. What cannot be deleted stays remembered for next time. */
export async function removeTempConnection(client: CoreClient, id: string): Promise<void> {
  try {
    await client.setConnectionKey(id, null)
  } catch {
    // Fine when the connection is gone or never got a key. Otherwise deleting it could strand the key.
    const mayHaveKey = await client.call("connections.list", {}).then(
      (r) => r.connections.find((c) => c.id === id)?.hasKey === true,
      () => true,
    )
    if (mayHaveKey) {
      owned.delete(id)
      return
    }
  }
  try {
    await client.call("connections.delete", { id })
    adoptConnection(id)
  } catch {
    owned.delete(id)
  }
}

/** Deletes what an earlier page left behind. Call it when the app or a settings page opens. */
export async function cleanUpTempConnections(client: CoreClient): Promise<void> {
  for (const id of read()) {
    if (owned.has(id)) continue
    let pending = removing.get(id)
    if (!pending) {
      pending = removeTempConnection(client, id).finally(() => {
        if (removing.get(id) === pending) removing.delete(id)
      })
      removing.set(id, pending)
    }
    await pending
  }
}

/** For tests: what a reload does to this module. */
export function forgetOpenForms() {
  owned.clear()
}
