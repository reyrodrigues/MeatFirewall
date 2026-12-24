/** The mark at interface sizes: a burning wall of ground beef. The detailed one is src-tauri/icons/icon.svg. */
export function Logo({ flare = 0 }: { flare?: number }) {
  return (
    <svg className="logo" viewBox="0 0 24 24" aria-hidden="true">
      {/* A new `flare` number makes the fire flare once. */}
      <g key={flare} className="logo__fire" data-flare={flare || undefined}>
        <path
          d="M3.2 14C2.6 10.6 5 9.6 5.4 6.4C7.2 7.8 7.6 9 7.5 10.4C9 8.6 8.8 5 11 1.6C13.3 4.2 13.8 6.6 13.3 9.2C14.6 8.4 15.2 7.2 15.1 5.4C18 7.4 21.6 10 20.8 14Z"
          fill="#ff9a3c"
        />
        <path d="M7.6 14C7.6 11.6 10.4 10.4 11 7.4C13.2 9.6 16.4 11 16.2 14Z" fill="#ffe08a" />
      </g>
      <path
        d="M1.5 12.899999999999999a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0v3.30a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0z"
        fill="#e0604f"
      />
      <path
        d="M12.5 12.899999999999999a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0v3.30a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0z"
        fill="#cf4a42"
      />
      <path
        d="M1.5 18.3a1.12 0.70 0 0 1 2.25 0a1.12 0.70 0 0 1 2.25 0v3.30a1.12 0.70 0 0 1 -2.25 0a1.12 0.70 0 0 1 -2.25 0z"
        fill="#cf4a42"
      />
      <path
        d="M7 18.3a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0a1.25 0.78 0 0 1 2.50 0v3.30a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0a1.25 0.78 0 0 1 -2.50 0z"
        fill="#e0604f"
      />
      <path
        d="M18 18.3a1.12 0.70 0 0 1 2.25 0a1.12 0.70 0 0 1 2.25 0v3.30a1.12 0.70 0 0 1 -2.25 0a1.12 0.70 0 0 1 -2.25 0z"
        fill="#d8564a"
      />
      <path d="M3.6 14.7q1.4 -1.1 2.8 0t2.8 0" stroke="#ffd0c2" strokeWidth=".75" fill="none" strokeLinecap="round" />
      <path d="M14.7 14.7q1.4 -1.1 2.8 0t2.8 0" stroke="#ffd0c2" strokeWidth=".75" fill="none" strokeLinecap="round" />
      <path d="M9.2 20.1q1.4 -1.1 2.8 0t2.8 0" stroke="#ffd0c2" strokeWidth=".75" fill="none" strokeLinecap="round" />
    </svg>
  )
}
