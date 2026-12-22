import { useEffect, useState } from "react"

const FLARE = "meatfirewall:flare"

/** The logo's fire flares once: for something the person finished, such as a sent review. Never for routine. */
export const flareLogo = (): void => void window.dispatchEvent(new Event(FLARE))

/** Goes up by one with every flare. */
export function useFlares(): number {
  const [times, setTimes] = useState(0)
  useEffect(() => {
    const more = () => setTimes((n) => n + 1)
    window.addEventListener(FLARE, more)
    return () => window.removeEventListener(FLARE, more)
  }, [])
  return times
}
