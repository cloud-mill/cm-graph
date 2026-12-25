import { useMemo } from 'react'
import { type Proj, f, poly, pt } from '../core/iso'
import { type AreaT, type Doc, type NodeT, footOf } from '../core/types'
import { useLive } from './live'
import type { Peer } from './presence'

/**
 * The others, drawn on the canvas: each person's pointer with their name beside it, and a line in their colour round
 * whatever they have selected.
 *
 * A layer of its own in the canvas's stack (see the top of canvas/Canvas.tsx), for the reason every layer there is
 * its own: a browser repaints an <svg> as a whole, and this one changes several times a second while somebody is
 * moving, with nothing else on the canvas changing at all. It lies inside the element that carries the pan and the
 * zoom, so it follows the view without being drawn again. Positions are ground cells, as everything in a blueprint is,
 * so a pointer is over the same component for everyone, whichever way each has turned their camera.
 *
 * A pointer keeps its size on screen whatever the zoom: it is scaled back by `--k`, the zoom at rest, which the
 * canvas hands every layer that sizes anything by it.
 */

/** Black or white, whichever reads on the colour: the name is written on it. */
export function inkOn(color: string): string {
  const n = parseInt(color.slice(1), 16)
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255
  return lum > 0.62 ? '#0a0a0a' : '#ffffff'
}

/** The corners of a rectangle on the ground, as an SVG `points` attribute. */
const rect = (proj: Proj, x: number, y: number, w: number, d: number, o: number) =>
  poly([pt(proj, x - o, y - o), pt(proj, x + w + o, y - o), pt(proj, x + w + o, y + d + o), pt(proj, x - o, y + d + o)])

function Selected({ peer, proj, nodes, areas }: { peer: Peer; proj: Proj; nodes: Map<string, NodeT>; areas: Map<string, AreaT> }) {
  return (
    <>
      {peer.selection.map((id) => {
        const n = nodes.get(id), a = n ? undefined : areas.get(id)
        // connections and labels are not marked: what somebody is doing to one shows as it changes
        if (!n && !a) return null
        const points = n ? rect(proj, n.x, n.y, footOf(n), footOf(n), 0.16) : rect(proj, a!.x, a!.y, a!.w, a!.d, 0.08)
        return <polygon key={id} className="peer-sel" points={points} fill={peer.color} fillOpacity={0.07} stroke={peer.color} />
      })}
    </>
  )
}

function Pointer({ peer, proj }: { peer: Peer; proj: Proj }) {
  if (!peer.cursor) return null
  const [x, y] = pt(proj, peer.cursor[0], peer.cursor[1])
  // the plate is sized by the name's length: measuring the text would mean laying the page out on every move
  const w = Math.round(peer.name.length * 6.3 + 14)
  return (
    <g className="peer-cursor" style={{ '--x': f(x) + 'px', '--y': f(y) + 'px' } as React.CSSProperties}>
      <path d="M0 0L0 15.5L4.3 11.6L7.2 18.2L9.9 17L7 10.6L12.6 10.6Z" fill={peer.color} />
      <rect x={11} y={17} width={w} height={18} rx={5} fill={peer.color} />
      <text x={18} y={29.5} fill={inkOn(peer.color)}>{peer.name}</text>
    </g>
  )
}

export function Peers({ doc, proj, style }: { doc: Doc; proj: Proj; style?: React.CSSProperties }) {
  const peers = useLive((s) => s.peers)
  const nodes = useMemo(() => new Map(doc.nodes.map((n) => [n.id, n])), [doc.nodes])
  const areas = useMemo(() => new Map(doc.areas.map((a) => [a.id, a])), [doc.areas])
  if (!peers.length) return null
  return (
    <svg className="canvas-layer peers" aria-hidden style={style}>
      <g pointerEvents="none">
        {peers.map((p) => <Selected key={p.id} peer={p} proj={proj} nodes={nodes} areas={areas} />)}
        {peers.map((p) => <Pointer key={p.id} peer={p} proj={proj} />)}
      </g>
    </svg>
  )
}
