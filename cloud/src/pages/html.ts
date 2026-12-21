/** Server-rendered pages with no scripts at all. Every interpolated value is escaped. */

export class Html {
  constructor(readonly text: string) {}
}
const escape = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)

export function html(strings: TemplateStringsArray, ...values: (string | Html | Html[])[]): Html {
  let out = strings[0]!
  values.forEach((v, i) => {
    out += (Array.isArray(v) ? v.map((h) => h.text).join("") : v instanceof Html ? v.text : escape(v)) + strings[i + 1]!
  })
  return new Html(out)
}

export const page = (title: string, body: Html): string =>
  html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${title} · MeatFirewall</title>
<link rel="stylesheet" href="/auth/style.css">
</head>
<body>
<main class="card">
<div class="brand">MeatFirewall</div>
<h1>${title}</h1>
${body}
</main>
</body>
</html>`.text

/** Tokens and primitives taken from docs/design/styles.css. Dark only. */
export const STYLE = `:root{--bg:#0c0c0b;--panel:#151514;--surface:#1f1e1c;--border:#2a2926;--border-strong:#3a3834;--text:#eeece8;--text-2:#c9c5bd;--muted:#918d85;--accent:#e2995b;--yellow:#d9b25f;--red:#e2766a;
--sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",sans-serif;--mono:"SF Mono",ui-monospace,"JetBrains Mono",Menlo,monospace}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:var(--bg);color:var(--text);font:13px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
.card{width:100%;max-width:420px;background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:22px}
.brand{font-size:11px;color:var(--muted);font-weight:600;letter-spacing:.04em;text-transform:uppercase}
h1{margin:6px 0 10px;font-size:19px;letter-spacing:-.02em;font-weight:650}
p{margin:0 0 12px;color:var(--text-2)}
.muted{color:var(--muted);font-size:12px}
.warn{color:var(--yellow)}
dl{margin:0 0 14px;background:var(--surface);border:1px solid var(--border);border-radius:9px;padding:10px 12px}
dt{font-size:11px;color:var(--muted)}
dd{margin:0 0 8px;font-family:var(--mono);font-size:12px;overflow-wrap:anywhere}
dd:last-child{margin-bottom:0}
form{margin:0}
.row{display:flex;gap:8px;margin-top:8px}
.row form,.row button{flex:1}
button{font:inherit;height:32px;width:100%;padding:0 14px;border-radius:8px;border:1px solid var(--border-strong);background:transparent;color:var(--text-2);font-weight:500;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#1a1008;font-weight:600}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
`
