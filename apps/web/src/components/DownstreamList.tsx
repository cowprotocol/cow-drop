import type { Hop } from '../lib/receivers.js'
import { DropCard } from './DropCard.js'

/** Who activates a drop this one's proceeds reach. */
export function activatedBy(hop: Hop): string {
  return hop.hooked ? 'Activated by the order that pays it' : 'Activated by the keeper or you'
}

/** Where a drop's proceeds go next, drop by drop, as far as this page knows. */
export function DownstreamList({ hops }: { hops: Hop[] }) {
  if (hops.length === 0) return null
  return (
    <div className="downstream">
      <p className="hint">Then:</p>
      <ol className="drop-card-list">
        {hops.map((hop) => (
          <li key={`${hop.recipe.chainId}:${hop.address}`}>
            <DropCard drop={hop} meta={activatedBy(hop)} />
          </li>
        ))}
      </ol>
      <p className="hint">
        Saving or handing over this drop does the same for {hops.length === 1 ? 'that one' : 'each of these'}.
      </p>
    </div>
  )
}
