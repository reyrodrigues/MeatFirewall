// Spike S2 page. Reports what reaches the webview back through the real relay.
const tauri = window.__TAURI_INTERNALS__
const field = document.getElementById("field")
const report = (data) => {
  document.getElementById("log").textContent += JSON.stringify(data) + "\n"
  return tauri.invoke("core_call", { method: "spike.report", params: data })
}
const outcome = (promise) => promise.then((ok) => ({ ok }), (error) => ({ error }))
document.addEventListener("securitypolicyviolation", (e) => report({ csp: e.violatedDirective }))
field.addEventListener("input", (e) => report({ value: field.value, inputType: e.inputType, trusted: e.isTrusted }))

async function main() {
  let events = 0
  const handler = tauri.transformCallback((e) => report({ event: e.payload, count: ++events }))
  await tauri.invoke("plugin:event|listen", { event: "core://event", target: { kind: "Any" }, handler })
  await tauri.invoke("core_call", { method: "test.notify", params: { title: "bridge" } })
  field.focus()
  await report({
    status: await tauri.invoke("core_status"),
    hostCall: await outcome(tauri.invoke("core_call", { method: "host.shutdown", params: {} })),
    setKeyNull: await outcome(tauri.invoke("set_connection_key", { connectionId: "s2-none", key: null })),
    fsPlugin: await outcome(tauri.invoke("plugin:fs|read_text_file", { path: "/etc/hosts" })),
    opener: await outcome(tauri.invoke("plugin:opener|open_url", { url: "https://example.com" })),
    ready: true,
  })
}
main().catch((e) => report({ fatal: String(e) }))
