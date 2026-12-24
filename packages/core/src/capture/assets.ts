/** The installed scripts, embedded so a compiled sidecar can write them out without this checkout. */
import hookSourceText from "./mf-hook.sh" with { type: "text" }
import shimSourceText from "./opencode-shim.js.txt" with { type: "text" }

export const HOOK_SOURCE = hookSourceText
export const SHIM_SOURCE = shimSourceText

export const renderShim = (home: string): string => SHIM_SOURCE.replace("__MF_HOME__", () => JSON.stringify(home))
