// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { beginOrbit, cam } from '../canvas/camera'
import { docCost, money } from '../core/catalog'
import { getTraffic, listSnapshots, loadDoc, saveDoc } from '../core/storage'
import { useStore } from '../core/store'
import { docOf, edge, node, resetStore } from '../test/helpers'
import { PHONE, stubMedia } from '../test/media'
import { Editor } from './Editor'
import { Logo } from './atoms'
import { type Link, useLinks } from '../collab/links'
import { type LiveState, settled, useLive } from '../collab/live'

// The session of a shared blueprint is stood in for: what the editor is checked for is when it opens one and closes it
const sessions = vi.hoisted(() => ({ log: [] as string[], opened: [] as unknown[][] }))
vi.mock('../collab/session', () => ({
  openSession: async (...args: unknown[]) => {
    sessions.opened.push(args)
    sessions.log.push('open ' + args[0])
    return { close: async () => { sessions.log.push('close ' + args[0]) } }
  },
  forget: async () => {},
}))

const S = () => useStore.getState()
vi.setConfig({ testTimeout: 20_000 })
const key = (k: string, o: object = {}, target: Element = document.body) => fireEvent.keyDown(target, { key: k, ...o })
const ctrl = (k: string, o: object = {}) => key(k, { ctrlKey: true, ...o })
const btn = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (el: Element) => { fireEvent.click(el) }
const seed = () => docOf(
  [node('a', 'ec2', 0, 0, { name: 'web' }), node('b', 'rds', 8, 0, { name: 'db' })], [edge('e', 'a', 'b')],
  { name: 'Shop', areas: [{ id: 'r', x: -1, y: -1, w: 12, d: 4, name: 'VPC', color: '#8F6FF2', kind: 'vpc' }], labels: [{ id: 'l', x: 0, y: -4, text: 'Title', size: 20, dir: 'x' }] },
)
/** Open a saved blueprint. `state` is applied once it has loaded (loading resets the session). */
function open(state: object = {}, doc = seed()) {
  saveDoc(doc)
  resetStore({ showLib: false, showInsp: true, focusName: S().focusName })
  location.hash = '#/d/' + doc.id // the editor is only ever on screen at a blueprint's address
  const r = render(<Editor id={doc.id} />)
  if (Object.keys(state).length) act(() => { useStore.setState(state) })
  return r
}

beforeEach(() => {
  // the rename counter only ever goes up in the app; winding it back would look like a new rename request
  resetStore({ focusName: S().focusName })
  Object.assign(cam, { w: 1200, h: 800, left: 0, top: 0 })
  ;(window as any).innerWidth = 1024
})
afterEach(async () => {
  vi.useRealTimers()
  ;(window as any).innerWidth = 1024
  // camera animations are module-level: let a queued frame land, then stop whatever is still running
  await new Promise((r) => setTimeout(r, 25))
  beginOrbit()
})

describe('opening a blueprint', () => {
  it('loads it from storage with a fresh history and the home camera', () => {
    const doc = seed()
    saveDoc(doc)
    resetStore({ focusName: S().focusName, showLib: true, showInsp: true, yaw: 200, pitch: 80, flat: true, selection: ['zzz'], past: [docOf()], panel: 'advisor', modal: 'export', tool: 'area', placing: 'ec2', lens: 'cost' })
    render(<Editor id={doc.id} />)
    expect(S().doc.name).toBe('Shop')
    expect(S()).toMatchObject({ selection: [], past: [], future: [], saved: true, panel: 'inspect', modal: null, yaw: 45, flat: false, tool: 'select', placing: null, lens: 'none' })
    expect(screen.getByLabelText('Blueprint name')).toHaveValue('Shop')
    expect(document.title).toBe('Shop · CloudMill Graph')
    expect(document.querySelectorAll('.canvas-surface [data-kind="node"]')).toHaveLength(2)
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(document.querySelector('.editor')).toHaveAttribute('data-lib', 'true')
    expect(document.querySelector('.panel.palette')).not.toBeNull()
  })
  it('goes back to the list when the blueprint does not exist', () => {
    resetStore({ focusName: S().focusName })
    location.hash = '#/d/missing'
    render(<Editor id="missing" />)
    expect(location.hash).toBe('#/')
    expect(document.querySelector('.boot')).not.toBeNull()
    expect(document.querySelector('.editor')).toBeNull()
  })
  it('keeps the blueprint already in memory rather than reloading it', () => {
    const doc = seed()
    resetStore({ focusName: S().focusName, doc, past: [docOf()] })
    render(<Editor id={doc.id} />)
    expect(S().past).toHaveLength(1)
  })
  it('titles an unnamed blueprint "Untitled"', () => {
    open({}, { ...seed(), name: '' })
    expect(document.title).toBe('Untitled · CloudMill Graph')
  })
  it('draws the logo at the requested size', () => {
    const { container } = render(<Logo size={30} />)
    expect(container.querySelector('svg')).toHaveAttribute('width', '30')
  })
})

describe('saving', () => {
  it('autosaves shortly after a change and shows the state', () => {
    vi.useFakeTimers()
    open()
    act(() => { S().addNode('s3', 20, 20) })
    expect(screen.getByText('Saving')).toBeInTheDocument()
    expect(loadDoc('doc1')!.nodes).toHaveLength(2)
    act(() => { vi.advanceTimersByTime(500) })
    expect(loadDoc('doc1')!.nodes).toHaveLength(3)
    expect(screen.getByText('Saved')).toBeInTheDocument()
  })
  it('saves pending work when leaving the editor or closing the tab', () => {
    vi.useFakeTimers()
    const { unmount } = open()
    act(() => { S().addNode('s3', 20, 20) })
    fireEvent(window, new Event('beforeunload'))
    expect(loadDoc('doc1')!.nodes).toHaveLength(3)
    act(() => { S().addNode('sqs', 30, 20) })
    unmount()
    expect(loadDoc('doc1')!.nodes).toHaveLength(4)
    // once closed, later store changes are not written to this blueprint
    act(() => { S().addNode('sns', 40, 20); vi.advanceTimersByTime(1000) })
    expect(loadDoc('doc1')!.nodes).toHaveLength(4)
  })
  it('renames from the top bar as one undo step and retitles the tab', async () => {
    open()
    const name = screen.getByLabelText('Blueprint name')
    await userEvent.type(name, ' v2{Enter}')
    expect(S().doc.name).toBe('Shop v2')
    expect(S().past).toHaveLength(1)
    expect(name).not.toHaveFocus()
    expect(document.title).toBe('Shop v2 · CloudMill Graph')
  })
})

describe('top bar', () => {
  it('goes back to all blueprints', async () => {
    open()
    click(btn('All blueprints'))
    expect(location.hash).toBe('#/')
  })
  it('enables undo and redo only when there is something to step through', async () => {
    open()
    expect(btn('Undo')).toBeDisabled()
    expect(btn('Redo')).toBeDisabled()
    act(() => { S().addNode('s3', 20, 20) })
    click(btn('Undo'))
    expect(S().doc.nodes).toHaveLength(2)
    expect(btn('Undo')).toBeDisabled()
    click(btn('Redo'))
    expect(S().doc.nodes).toHaveLength(3)
  })
  it.each([['Version history', 'Version history'], ['Import', 'Import'], ['Export', 'Export'], ['Shortcuts', 'Keyboard shortcuts'], ['Share', 'Share blueprint']])('%s opens its dialog and Escape closes it', async (button, dialog) => {
    open()
    click(btn(button))
    expect(screen.getByRole('dialog', { name: dialog })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(S().modal).toBeNull()
  })
  it('opens the command palette from the search field', async () => {
    open()
    click(btn(/Search or run a command/))
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument()
  })
  it('switches between the 3D and plan views', async () => {
    open()
    expect(screen.getByRole('radio', { name: '3D' })).toHaveAttribute('aria-checked', 'true')
    click(screen.getByRole('radio', { name: '2D' }))
    await waitFor(() => expect(S().flat).toBe(true), { timeout: 3000 })
    expect(screen.getByRole('radio', { name: '2D' })).toHaveAttribute('aria-checked', 'true')
    click(screen.getByRole('radio', { name: '3D' }))
    await waitFor(() => expect(S().pitch).toBeCloseTo(35.264, 2), { timeout: 3000 })
    expect(S().flat).toBe(false)
  })
  it('switches theme', async () => {
    open()
    click(btn('Light theme'))
    expect(S().theme).toBe('light')
    click(btn('Dark theme'))
    expect(S().theme).toBe('dark')
  })
  it('shows and hides the side panels', async () => {
    open({ showLib: true })
    expect(document.querySelector('.panel.palette')).not.toBeNull()
    expect(btn('Library')).toHaveAttribute('aria-pressed', 'true')
    click(btn('Library'))
    expect(document.querySelector('.panel.palette')).toBeNull()
    expect(document.querySelector('.editor')).toHaveAttribute('data-lib', 'false')
    click(btn('Inspector'))
    expect(document.querySelector('.panel.right')).toBeNull()
    click(btn('Inspector'))
    click(btn('Library'))
    expect(S()).toMatchObject({ showLib: true, showInsp: true })
  })
  it('keeps only one panel open on a narrow screen', async () => {
    ;(window as any).innerWidth = 700
    open({ showLib: true, showInsp: false })
    click(btn('Inspector'))
    expect(S()).toMatchObject({ showLib: false, showInsp: true })
    click(btn('Library'))
    expect(S()).toMatchObject({ showLib: true, showInsp: false })
    key(']')
    expect(S()).toMatchObject({ showLib: false, showInsp: true })
    key('[')
    expect(S()).toMatchObject({ showLib: true, showInsp: false })
    key('[')
    expect(S()).toMatchObject({ showLib: false, showInsp: false })
  })
})

describe('canvas chrome', () => {
  it('switches tools and shows a hint for each', async () => {
    open()
    expect(btn('Select')).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelector('.hint-pill')).toBeNull()
    for (const [name, tool, hint] of [['Connect', 'connect', 'Drag from one component to another'], ['Area', 'area', 'Drag on the ground to draw an area'], ['Text', 'text', 'Click to drop a label'], ['Orbit view', 'orbit', /^Drag to orbit/]] as const) {
      click(btn(name))
      expect(S().tool).toBe(tool)
      expect(btn(name)).toHaveAttribute('aria-pressed', 'true')
      expect(document.querySelector('.hint-pill')).toHaveTextContent(hint)
    }
    act(() => S().set({ placing: 'ec2' }))
    expect(document.querySelector('.hint-pill')).toHaveTextContent(/^Release on the canvas to place/)
    click(btn('Select'))
    expect(S()).toMatchObject({ tool: 'select', placing: null })
  })
  it('toggles traffic, grid and names, and tidies the layout', async () => {
    open()
    click(btn('Traffic animation'))
    expect(S().flow).toBe(false)
    // the choice is kept with this blueprint, for the next time it is opened
    expect(getTraffic(S().doc.id)).toBe(false)
    expect(document.querySelector('.edge-flow')).toBeNull()
    click(btn('Grid'))
    expect(S().showGrid).toBe(false)
    click(btn('Component names'))
    expect(document.querySelector('.nd-label')).toBeNull()
    click(btn('Tidy layout'))
    expect(S().past).toHaveLength(1)
    expect(S().toasts.at(-1)!.text).toBe('Layout tidied')
  })
  it('does not tidy an empty blueprint', async () => {
    open({}, docOf())
    click(btn('Tidy layout'))
    expect(S().toasts).toHaveLength(0)
    expect(document.querySelector('.minimap')).toBeNull()
  })
  it('zooms in steps, resets to 100% and fits', async () => {
    open()
    act(() => { useStore.setState({ view: { x: 0, y: 0, k: 1 } }) })
    expect(document.querySelector('.zoom-pct .on')).toHaveTextContent(/^100%$/)
    click(btn('Zoom in'))
    await waitFor(() => expect(S().view.k).toBeCloseTo(1.3), { timeout: 3000 })
    expect(document.querySelector('.zoom-pct .on')).toHaveTextContent(/^130%$/)
    click(document.querySelector('.zoom-pct')!)
    await waitFor(() => expect(S().view.k).toBe(1), { timeout: 3000 })
    click(btn('Zoom out'))
    await waitFor(() => expect(S().view.k).toBeCloseTo(1 / 1.3), { timeout: 3000 })
    click(btn('Fit'))
    await waitFor(() => expect(S().view.k).not.toBeCloseTo(1 / 1.3), { timeout: 3000 })
  })
  it('shows the running total and opens the budget from it', async () => {
    open({ showInsp: false })
    const total = money(docCost(seed()).total, true)
    await waitFor(() => expect(document.querySelector('.hud .cost')).toHaveTextContent(total + '/mo'), { timeout: 3000 })
    expect(document.querySelector('.hud')).toHaveTextContent('N02')
    expect(document.querySelector('.hud')).toHaveTextContent('L01')
    expect(document.querySelector('.hud')).toHaveTextContent('AZ045°')
    expect(document.querySelector('.hud')).toHaveTextContent('EL35°')
    click(document.querySelector('.hud .cost')!)
    expect(S()).toMatchObject({ panel: 'budget', showInsp: true })
    expect(screen.getByRole('tab', { name: 'Budget' })).toHaveAttribute('aria-selected', 'true')
    expect(document.querySelector('.heat-legend')).toBeNull()
    act(() => S().set({ lens: 'cost' }))
    expect(document.querySelector('.heat-legend')).not.toBeNull()
  })
  it('switches the right panel between tabs and badges serious findings', async () => {
    open()
    expect(screen.getByRole('tab', { name: 'Inspect' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /Advisor/ })).toHaveTextContent('Advisor1') // the single-zone database
    click(screen.getByRole('tab', { name: /Advisor/ }))
    expect(screen.getByRole('button', { name: 'Enable Multi-AZ' })).toBeInTheDocument()
    click(screen.getByRole('button', { name: 'Enable Multi-AZ' }))
    expect(screen.getByRole('tab', { name: /Advisor/ })).toHaveTextContent(/^Advisor$/)
    click(screen.getByRole('tab', { name: 'Budget' }))
    expect(screen.getByText('Pricing model')).toBeInTheDocument()
  })
  it('jumps the view from the minimap', () => {
    open()
    const map = document.querySelector('.minimap')!
    // one area; and the components, all of one colour drawn as a single shape with a closed outline each
    expect(map.querySelectorAll('polygon')).toHaveLength(1)
    expect([...map.querySelectorAll('path')].reduce((n, p) => n + (p.getAttribute('d')!.match(/Z/g) ?? []).length, 0)).toBe(2)
    vi.spyOn(map, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 180, height: 120, right: 180, bottom: 120, x: 0, y: 0, toJSON() {} })
    fireEvent.pointerDown(map, { pointerId: 1, clientX: 20, clientY: 20 })
    const a = S().view
    fireEvent.pointerMove(map, { pointerId: 1, buttons: 1, clientX: 160, clientY: 100 })
    const b = S().view
    expect(b.x).toBeLessThan(a.x) // looking further right means the scene shifts left
    expect(b.y).toBeLessThan(a.y)
    expect(b.k).toBe(a.k)
    fireEvent.pointerMove(map, { pointerId: 1, buttons: 0, clientX: 20, clientY: 20 })
    expect(S().view).toEqual(b)
  })
  it('the minimap frame is the part of the map the canvas shows, follows the view, and is sized again when the map is', () => {
    // the browser says when the map changes size: here the test does
    let resized: (() => void) | null = null
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { resized = cb } observe() {} unobserve() {} disconnect() {} })
    // jsdom lays nothing out: give the canvas a real box, as the canvas's own tests do
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const box = this.classList?.contains('canvas-surface') ? { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 } : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
      return { ...box, x: box.left, y: box.top, toJSON() {} } as DOMRect
    })
    try {
      open()
      const frame = document.querySelector<HTMLElement>('.mm-view')!, map = document.querySelector<HTMLElement>('.minimap')!
      const [wash, top, right, bottom, left] = [...frame.children] as HTMLElement[]
      const placed = (el: HTMLElement) => el.style.transform.match(/translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale[XY]?\(([\d.]+)(?:, ([\d.]+))?\)/)!.slice(1).map(Number)
      const width = () => placed(wash)[2], shift = () => placed(wash).slice(0, 2)
      const was = width(), at = shift()
      expect(was).toBeGreaterThan(0)
      // the frame's four sides run round the wash, each a pixel thick: stretched along its own length and no other way
      const sides = () => {
        const [x, y, w, h] = placed(wash)
        expect(top.style.transform).toBe(`translate(${x}px, ${y}px) scaleX(${w})`)
        expect(bottom.style.transform).toBe(`translate(${x}px, ${y + h - 1}px) scaleX(${w})`)
        expect(left.style.transform).toBe(`translate(${x}px, ${y + 1}px) scaleY(${h - 2})`)
        expect(right.style.transform).toBe(`translate(${x + w - 1}px, ${y + 1}px) scaleY(${h - 2})`)
      }
      sides()
      // the view slides: the frame slides the other way's worth on the map, by transforms alone
      act(() => { useStore.setState({ view: { ...S().view, x: S().view.x - 300 } }) })
      expect(shift()[0]).toBeGreaterThan(at[0])
      expect(shift()[1]).toBe(at[1])
      expect(width()).toBe(was)
      sides()
      // the view zooms in to twice the size: the frame is half as large at once, its sides still a pixel thick, and
      // nothing about it waits for the zoom to end
      const k = S().view.k
      act(() => { useStore.setState({ view: { ...S().view, k: k * 2 } }) })
      expect(Math.abs(width() - was / 2)).toBeLessThanOrEqual(1) // (it sits on whole pixels)
      sides()
      expect(frame.style.width).toBe('')
      act(() => { useStore.setState({ view: { ...S().view, k } }) })
      expect(width()).toBe(was)
      // the map is drawn twice as large (its box was measured as nothing before, and taken to be its usual size): so is the frame
      Object.defineProperty(map, 'clientWidth', { value: 336, configurable: true })
      Object.defineProperty(map, 'clientHeight', { value: 208, configurable: true })
      act(() => resized!())
      expect(Math.abs(width() - was * 2)).toBeLessThanOrEqual(1)
      sides()
      // told again with nothing changed, or with a box that has no size (the map is hidden), it is left as it is
      const kept = wash.style.transform
      act(() => resized!())
      Object.defineProperty(map, 'clientWidth', { value: 0, configurable: true })
      act(() => resized!())
      expect(wash.style.transform).toBe(kept)
      expect(Math.abs(width() - was * 2)).toBeLessThanOrEqual(1)
    } finally { vi.unstubAllGlobals() }
  })
  it('turns and resets the camera from the view cube', async () => {
    open()
    click(btn('Turn left'))
    await waitFor(() => expect(S().yaw).toBe(90), { timeout: 3000 })
    click(btn('Turn right'))
    await waitFor(() => expect(S().yaw).toBe(45), { timeout: 3000 })
    const cube = document.querySelector('.viewcube svg')!
    const face = (id: string) => cube.querySelector(`[data-face="${id}"]`)!
    expect([...cube.querySelectorAll('text')].map((t) => t.textContent).sort()).toEqual(['FRONT', 'RIGHT', 'TOP'])
    fireEvent.pointerDown(face('top'), { pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerUp(cube, { pointerId: 1, clientX: 10, clientY: 10 })
    await waitFor(() => expect(S().flat).toBe(true), { timeout: 3000 })
    click(btn('Home view'))
    await waitFor(() => expect(S().pitch).toBeCloseTo(35.264, 2), { timeout: 3000 })
    fireEvent.pointerDown(face('y'), { pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerUp(cube, { pointerId: 1, clientX: 10, clientY: 10 })
    await waitFor(() => { expect(S().pitch).toBeCloseTo(22, 6); expect(S().yaw).toBeCloseTo(0, 6) }, { timeout: 3000 })
    fireEvent.pointerDown(face('x'), { pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerUp(cube, { pointerId: 1, clientX: 10, clientY: 10 })
    await waitFor(() => expect(S().yaw).toBeCloseTo(90, 6), { timeout: 3000 })
  })
  it('orbits by dragging the view cube, and a drag is not a click', () => {
    open()
    const cube = document.querySelector('.viewcube svg')!
    fireEvent.pointerMove(cube, { pointerId: 1, clientX: 50, clientY: 50 }) // no drag in progress
    fireEvent.pointerUp(cube, { pointerId: 1 })
    fireEvent.pointerDown(cube.querySelector('[data-face="top"]')!, { pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerMove(cube, { pointerId: 1, clientX: 11, clientY: 10 })
    expect(S().yaw).toBe(45)
    fireEvent.pointerMove(cube, { pointerId: 1, clientX: 60, clientY: 30 })
    fireEvent.pointerUp(cube, { pointerId: 1, clientX: 60, clientY: 30 })
    expect(S().yaw).toBeCloseTo(45 - 50 * 1.6 * 0.35)
    expect(S().pitch).toBeGreaterThan(35.3)
    expect(S().flat).toBe(false)
  })
  it('labels the cube faces for the side the camera is on', () => {
    open()
    act(() => { useStore.setState({ yaw: 225, pitch: 35 }) })
    expect([...document.querySelectorAll('.viewcube text')].map((t) => t.textContent).sort()).toEqual(['BACK', 'LEFT', 'TOP'])
  })
})

describe('keyboard shortcuts', () => {
  it('picks tools', () => {
    open()
    for (const [k, tool] of [['c', 'connect'], ['a', 'area'], ['t', 'text'], ['o', 'orbit'], ['o', 'select'], ['C', 'connect'], ['v', 'select']] as const) { key(k); expect(S().tool).toBe(tool) }
  })
  it('Escape cancels placing, then the tool, then the selection', () => {
    open({ placing: 'ec2', tool: 'area' })
    act(() => S().select(['a']))
    key('Escape')
    expect(S()).toMatchObject({ placing: null, tool: 'area', selection: ['a'] })
    key('Escape')
    expect(S()).toMatchObject({ tool: 'select', selection: ['a'] })
    key('Escape')
    expect(S().selection).toEqual([])
  })
  it('deletes the selection with Delete or Backspace', () => {
    open()
    act(() => S().select(['a']))
    key('Delete')
    expect(S().doc.nodes.map((n) => n.id)).toEqual(['b'])
    expect(S().doc.edges).toHaveLength(0)
    act(() => S().select(['b']))
    key('Backspace')
    expect(S().doc.nodes).toHaveLength(0)
    key('Delete')
    expect(S().past).toHaveLength(2) // nothing selected: nothing happens
  })
  it('undoes and redoes', () => {
    open()
    act(() => { S().addNode('s3', 20, 20) })
    ctrl('z')
    expect(S().doc.nodes).toHaveLength(2)
    ctrl('z', { shiftKey: true })
    expect(S().doc.nodes).toHaveLength(3)
    key('z', { metaKey: true })
    expect(S().doc.nodes).toHaveLength(2)
    ctrl('y')
    expect(S().doc.nodes).toHaveLength(3)
  })
  it('duplicates, copies, cuts, pastes and selects all', () => {
    open()
    act(() => S().select(['a']))
    ctrl('d')
    expect(S().doc.nodes).toHaveLength(3)
    act(() => S().select(['a', 'b']))
    ctrl('c')
    expect(S().toasts.at(-1)!.text).toBe('Copied 2 item(s)')
    ctrl('v')
    expect(S().doc.nodes).toHaveLength(5)
    expect(S().doc.edges).toHaveLength(2) // the connection between the copied pair comes along
    ctrl('x')
    expect(S().doc.nodes).toHaveLength(3)
    ctrl('v')
    expect(S().doc.nodes).toHaveLength(5)
    ctrl('a')
    expect(S().selection).toHaveLength(5 + 1 + 1) // components, the area and the label
  })
  it('nudges along the screen axes, further with Shift, whatever way the camera faces', () => {
    open()
    act(() => S().select(['a']))
    key('ArrowRight')
    expect(S().doc.nodes[0]).toMatchObject({ x: 1, y: 0 })
    key('ArrowDown', { shiftKey: true })
    expect(S().doc.nodes[0]).toMatchObject({ x: 1, y: 4 })
    key('ArrowLeft'); key('ArrowUp')
    expect(S().doc.nodes[0]).toMatchObject({ x: 0, y: 3 })
    act(() => { useStore.setState({ yaw: 225 }) })
    key('ArrowRight')
    expect(S().doc.nodes[0]).toMatchObject({ x: -1, y: 3 })
    act(() => S().select([]))
    key('ArrowRight')
    expect(S().doc.nodes[0]).toMatchObject({ x: -1, y: 3 })
  })
  it('Enter asks to rename the selection and focuses its name', async () => {
    open({ panel: 'budget' })
    const before = S().focusName
    key('Enter')
    expect(S().focusName).toBe(before)
    act(() => S().select(['a']))
    key('Enter')
    expect(S()).toMatchObject({ focusName: before + 1, panel: 'inspect' })
    await waitFor(() => expect(screen.getByDisplayValue('web')).toHaveFocus())
  })
  it('toggles panels, grid, names and the heatmap', () => {
    open()
    act(() => S().set({ showLib: true }))
    key('['); expect(S().showLib).toBe(false)
    key(']'); expect(S().showInsp).toBe(false)
    key('\\'); expect(S()).toMatchObject({ showLib: true, showInsp: true })
    key('\\'); expect(S()).toMatchObject({ showLib: false, showInsp: false })
    key('g'); expect(S().showGrid).toBe(false)
    key('l'); expect(S().showLabels).toBe(false)
    key('h'); expect(S().lens).toBe('cost')
    key('h'); expect(S().lens).toBe('none')
  })
  it('zooms, fits and turns the camera', async () => {
    open()
    act(() => { useStore.setState({ view: { x: 0, y: 0, k: 1 } }) })
    key('+')
    await waitFor(() => expect(S().view.k).toBeCloseTo(1.3), { timeout: 3000 })
    key('-')
    await waitFor(() => expect(S().view.k).toBeCloseTo(1), { timeout: 3000 })
    key('=')
    await waitFor(() => expect(S().view.k).toBeCloseTo(1.3), { timeout: 3000 })
    key('q')
    await waitFor(() => expect(S().yaw).toBe(90), { timeout: 3000 })
    key('e')
    await waitFor(() => expect(S().yaw).toBe(45), { timeout: 3000 })
    key('2')
    await waitFor(() => expect(S().flat).toBe(true), { timeout: 3000 })
    key('3')
    await waitFor(() => expect(S().flat).toBe(false), { timeout: 3000 })
    await waitFor(() => expect(S().pitch).toBeCloseTo(35.264, 2), { timeout: 3000 })
    const whole = S().view.k
    act(() => S().select(['a', 'r']))
    key('f')
    await waitFor(() => expect(S().view.k).not.toBe(whole), { timeout: 3000 })
    const close = S().view.k
    act(() => S().select([]))
    key('f')
    await waitFor(() => expect(S().view.k).toBeLessThan(close), { timeout: 3000 })
  })
  it('opens dialogs', () => {
    open()
    key('?')
    expect(S().modal).toBe('shortcuts')
    act(() => S().set({ modal: null }))
    ctrl('e')
    expect(S().modal).toBe('export')
  })
  it('toggles the command palette with Ctrl+K from anywhere, even another dialog', () => {
    open({ modal: 'export' })
    ctrl('k')
    expect(S().modal).toBe('command')
    ctrl('K')
    expect(S().modal).toBeNull()
    key('k', { metaKey: true })
    expect(S().modal).toBe('command')
  })
  it('saves a version with Ctrl+S, even while typing', () => {
    open()
    expect(ctrl('s')).toBe(false) // the browser's own save dialog is suppressed
    key('s', { ctrlKey: true }, screen.getByLabelText('Blueprint name'))
    expect(listSnapshots('doc1')).toHaveLength(2)
    expect(S().toasts.at(-1)!.text).toBe('Version saved')
  })
  it('ignores shortcuts while a dialog is open', () => {
    open({ modal: 'shortcuts' })
    act(() => S().select(['a']))
    key('Delete'); key('g'); ctrl('z'); ctrl('s'); ctrl('e')
    expect(S().doc.nodes).toHaveLength(2)
    expect(S().showGrid).toBe(true)
    expect(S().modal).toBe('shortcuts')
    expect(listSnapshots('doc1')).toHaveLength(0)
  })
  it('leaves keys alone while typing in a field', () => {
    open()
    act(() => S().select(['a']))
    const field = screen.getByLabelText('Blueprint name')
    key('Delete', {}, field); key('g', {}, field); key('a', { ctrlKey: true }, field); key('ArrowRight', {}, field)
    expect(S().doc.nodes).toHaveLength(2)
    expect(S().showGrid).toBe(true)
    expect(S().selection).toEqual(['a'])
    expect(S().doc.nodes[0].x).toBe(0)
  })
  it('holds keys typed just after a rename was requested for the name field', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] })
    const exec = vi.spyOn(document, 'execCommand').mockReturnValue(true)
    open()
    act(() => S().select(['a']))
    key('Enter')
    expect(key('g')).toBe(false)
    key('l')
    expect(S()).toMatchObject({ showGrid: true, showLabels: true }) // not read as shortcuts
    act(() => { vi.advanceTimersByTime(60) })
    expect(screen.getByDisplayValue('web')).toHaveFocus()
    expect(exec).toHaveBeenCalledWith('insertText', false, 'gl')
    act(() => { vi.advanceTimersByTime(400) })
    key('g')
    expect(S().showGrid).toBe(false)
  })
  it('stops listening when the editor closes', () => {
    const { unmount } = open()
    unmount()
    key('g')
    expect(S().showGrid).toBe(true)
  })
})

describe('phone layout', () => {
  const sheetOf = (name: string) => screen.queryByRole('dialog', { name })
  const touchTap = (el: Element) => { fireEvent.pointerDown(el, { button: 0, pointerType: 'touch' }); fireEvent.click(el) }
  beforeEach(() => {
    stubMedia(PHONE)
    ;(window as any).innerWidth = 390
    Object.assign(cam, { w: 390, h: 844, left: 0, top: 0 })
  })
  afterEach(() => { vi.unstubAllGlobals() })
  const openPhone = (state: object = {}) => open({ showLib: false, showInsp: false, ...state })

  it('keeps the top bar to what is always needed', () => {
    openPhone()
    const bar = document.querySelector('.topbar')!
    expect([...bar.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['All blueprints', 'Undo', 'Redo', 'Share'])
    expect(screen.getByLabelText('Blueprint name')).toHaveValue('Shop')
    expect(document.querySelector('.cmdk-trigger')).toBeNull()
    expect(btn('Undo')).toBeDisabled()
    expect(btn('Redo')).toBeDisabled()
  })
  it('replaces the desktop toolbar, zoom controls and side panels with the dock', () => {
    openPhone({ showLib: true })
    expect(screen.getByRole('navigation', { name: 'Tools' })).toBeInTheDocument()
    expect(document.querySelector('.editor')).toHaveClass('phone')
    for (const gone of ['.toolbar', '.zoom', '.hint-pill', '.minimap', '.editor > .panel']) expect(document.querySelector(gone), gone).toBeNull()
    expect(btn('Fit to screen')).toBeInTheDocument()
    expect(btn('Switch to plan view')).toBeInTheDocument()
    // the running total stays, and still opens the budget
    click(document.querySelector('.hud-cell.cost')!)
    expect(S()).toMatchObject({ panel: 'budget', showInsp: true })
  })
  it('renames from the top bar as one undo step, and leaves the field on Enter', () => {
    openPhone()
    const name = screen.getByLabelText('Blueprint name')
    fireEvent.change(name, { target: { value: 'Sho' } })
    fireEvent.change(name, { target: { value: 'Shopfront' } })
    expect(S().doc.name).toBe('Shopfront')
    name.focus()
    key('Enter', {}, name)
    expect(name).not.toHaveFocus()
    key('a', {}, name) // any other key is just typing
    expect(S().tool).toBe('select')
    click(btn('Undo'))
    expect(S().doc.name).toBe('Shop')
    click(btn('Redo'))
    expect(S().doc.name).toBe('Shopfront')
  })
  it('shows whether the blueprint is saved as a single dot', () => {
    openPhone()
    const dot = () => screen.getByRole('status', { name: /saved|Saving/i })
    expect(dot()).toHaveAccessibleName('Saved')
    act(() => { useStore.setState({ saved: false }) })
    expect(dot()).toHaveAccessibleName('Saving')
    expect(dot()).toHaveClass('busy')
    act(() => { useStore.setState({ saveFailed: true }) })
    expect(dot()).toHaveAccessibleName('Not saved')
    expect(dot()).toHaveClass('failed')
  })
  it('goes back to the list and opens sharing from the bar', () => {
    openPhone()
    click(btn('Share'))
    expect(screen.getByRole('dialog', { name: 'Share blueprint' })).toBeInTheDocument()
    act(() => { S().set({ modal: null }) })
    click(btn('All blueprints'))
    expect(location.hash).toBe('#/')
  })
  it('adds a component from the library sheet with one tap, then gets out of the way', () => {
    openPhone()
    click(btn('Add'))
    const lib = sheetOf('Library')!
    // the sheet's header is the cloud switch; the search field and the list follow
    expect(within(lib).getByRole('radiogroup', { name: 'Cloud provider' })).toBeInTheDocument()
    expect(within(lib).getByLabelText('Search components')).toBeInTheDocument()
    expect(lib).toHaveClass('roomy')
    expect(sheetOf('Inspector')).toBeNull()
    touchTap(screen.getByTitle('Function: Lambda'))
    expect(S().doc.nodes.map((n) => n.type)).toEqual(['ec2', 'rds', 'lambda'])
    expect(sheetOf('Library')).toBeNull()
    // the new component is selected, so the dock now offers what can be done with it
    const sel = screen.getByRole('navigation', { name: 'Selection' })
    expect(sel).toHaveTextContent('lambda-1')
  })
  it('closes the library sheet from its own button', () => {
    openPhone()
    click(btn('Add'))
    click(btn('Close library'))
    expect(sheetOf('Library')).toBeNull()
    expect(S().showLib).toBe(false)
  })
  it('edits the selection in the inspector sheet, whose title is the three tabs', () => {
    openPhone({ selection: ['a'] })
    click(btn('Edit'))
    const insp = sheetOf('Inspector')!
    expect([...insp.querySelectorAll('[role=tab]')].map((t) => t.textContent)).toEqual(['Inspect', 'Budget', expect.stringMatching(/^Advisor/)])
    expect(screen.getByLabelText('Component name')).toHaveValue('web')
    fireEvent.change(screen.getByLabelText('Component name'), { target: { value: 'api' } })
    expect(S().doc.nodes[0].name).toBe('api')
    click(screen.getByRole('tab', { name: 'Budget' }))
    expect(insp).toHaveTextContent('per month')
    click(screen.getByRole('tab', { name: /Advisor/ }))
    expect(insp).toHaveTextContent('finding')
    click(btn('Close inspector'))
    expect(sheetOf('Inspector')).toBeNull()
    expect(S().showInsp).toBe(false)
  })
  it('only ever shows one sheet', () => {
    openPhone({ selection: ['a'] })
    click(btn('Edit'))
    expect(sheetOf('Inspector')).not.toBeNull()
    act(() => { S().select([]) })
    act(() => { S().set({ showLib: true, showInsp: false }) })
    expect(sheetOf('Library')).not.toBeNull()
    expect(sheetOf('Inspector')).toBeNull()
  })
  it('swaps the dock for a prompt while a tool is in use', () => {
    openPhone()
    click(btn('Connect'))
    expect(screen.getByRole('navigation', { name: 'Tool' })).toHaveTextContent('Tap a component, then the one it talks to')
    click(btn(/Cancel/))
    expect(screen.getByRole('navigation', { name: 'Tools' })).toBeInTheDocument()
  })
  it('draws the camera gestures once, on the first visit only', () => {
    vi.useFakeTimers()
    openPhone()
    expect(sheetOf('Getting around')).toBeNull()
    act(() => { vi.advanceTimersByTime(1500) })
    expect(sheetOf('Getting around')).not.toBeNull()
    click(btn('Got it'))
    expect(sheetOf('Getting around')).toBeNull()
    cleanup()
    openPhone()
    act(() => { vi.advanceTimersByTime(3000) })
    expect(sheetOf('Getting around')).toBeNull()
    vi.useRealTimers()
  })
  it('holds the gesture guide back while a sheet is up, for the next visit', () => {
    vi.useFakeTimers()
    openPhone({ showLib: true })
    act(() => { vi.advanceTimersByTime(3000) })
    expect(sheetOf('Getting around')).toBeNull()
    cleanup()
    openPhone()
    act(() => { vi.advanceTimersByTime(1500) })
    expect(sheetOf('Getting around')).not.toBeNull()
    vi.useRealTimers()
  })
  it('returns to the desktop layout when the window grows', () => {
    const media = stubMedia(PHONE)
    openPhone({ showInsp: true })
    expect(sheetOf('Inspector')).not.toBeNull()
    act(() => media.set(() => false))
    expect(sheetOf('Inspector')).toBeNull()
    expect(document.querySelector('.editor > .panel.right')).not.toBeNull()
    expect(document.querySelector('.toolbar')).not.toBeNull()
    expect(screen.queryByRole('navigation', { name: 'Tools' })).toBeNull()
  })
})


describe('a shared blueprint', () => {
  const ROOM = 'ab'.repeat(16)
  const LINK: Link = { room: ROOM, token: `${ROOM}.e${'cd'.repeat(24)}`, role: 'edit', seeded: false }
  const state = (more: Partial<LiveState> = {}): LiveState => ({ docId: 'doc1', room: ROOM, role: 'edit', phase: 'synced', ready: true, pending: 0, kept: true, crowded: false, ...more })
  beforeEach(() => {
    vi.stubEnv('VITE_SYNC_URL', 'https://sync.test')
    useLinks.setState({ links: {} })
    useLive.setState({ live: null, peers: [] })
    sessions.log = []
  })
  afterEach(async () => { cleanup(); await settled(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('syncs for as long as it is open', async () => {
    useLinks.setState({ links: { doc1: LINK } })
    const { unmount } = open()
    await waitFor(() => expect(sessions.log).toEqual(['open doc1']))
    // for this blueprint, on this link, and with the means to bring it into view when it arrives
    expect(sessions.opened[sessions.opened.length - 1]).toEqual(['doc1', LINK, useStore, expect.any(Function)])
    unmount()
    await waitFor(() => expect(sessions.log).toEqual(['open doc1', 'close doc1']))
  })

  it('does not sync a blueprint that is not shared, nor any in a build with no sync server', async () => {
    open()
    await settled()
    expect(sessions.log).toEqual([])
    cleanup()
    vi.stubEnv('VITE_SYNC_URL', '')
    useLinks.setState({ links: { doc1: LINK } })
    open()
    await settled()
    expect(sessions.log).toEqual([])
  })

  it('starts when sharing starts and stops when it stops, without the blueprint being reopened', async () => {
    open()
    await settled()
    act(() => useLinks.getState().setLink('doc1', LINK))
    await waitFor(() => expect(sessions.log).toEqual(['open doc1']))
    // the link is rewritten once the room has its first copy: that is no reason to start over
    act(() => useLinks.getState().setLink('doc1', { ...LINK, seeded: true }))
    await settled()
    expect(sessions.log).toEqual(['open doc1'])
    act(() => useLinks.getState().setLink('doc1', null))
    await waitFor(() => expect(sessions.log).toEqual(['open doc1', 'close doc1']))
  })

  it('says how the sync is going and who else is here, beside the word on saving', () => {
    open()
    expect(document.querySelector('.live-state')).toBeNull()
    act(() => useLive.setState({ live: state({ phase: 'offline', pending: 2 }), peers: [{ id: 'p1', role: 'edit', name: 'Bob Stone', color: '#3DB87F', cursor: null, selection: [] }] }))
    const bar = document.querySelector('.topbar')!
    expect(within(bar as HTMLElement).getByText('Offline, 2 to send')).toHaveClass('live-state', 'warn')
    expect(within(bar as HTMLElement).getByTitle('Bob Stone')).toHaveTextContent('BS')
    expect(within(bar as HTMLElement).getByText('Saved')).toBeInTheDocument()
  })

  it('says it on a phone too, as a mark', () => {
    stubMedia(PHONE)
    ;(window as any).innerWidth = 390
    open({ showLib: false, showInsp: false })
    act(() => useLive.setState({ live: state() }))
    const mark = document.querySelector('.topbar .live-dot')!
    expect(mark).toHaveAccessibleName('Live')
    expect(mark).toHaveClass('ok')
  })

  it('offers to work on it together from the share dialog', async () => {
    open({ modal: 'share' })
    const dialog = screen.getByRole('dialog', { name: 'Share blueprint' })
    expect(within(dialog).getByRole('button', { name: 'Start a live session' })).toBeInTheDocument()
    // and the link that carries a copy is still what the dialog opens with
    expect(within(dialog).getByLabelText('Share link')).toBeInTheDocument()
  })
})
