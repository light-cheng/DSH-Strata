// Strata composer dock (Web / Desktop). Sits beside dsh-mem0's globe in
// `conversation.composer.dock`: an 18px glyph of strata discs that plays once
// when a layer changes the context, plus a short label.
//
// Data comes from the read-only route GET dsh-strata/gui/status?session=…
// The dock reports its UI language with POST dsh-strata/gui/ui-language.
// (lib/gui-routes.js). Colours follow the family: currentColor (black / white
// with the theme), light blue on success, red on failure.
window.__ModuleLoader__.load({
  id: '@lightcheng/dsh-strata',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useLayoutEffect, useRef, useState } = React

    const NS = 'dsh-strata.dock'
    const PKG = '@lightcheng/dsh-strata'
    const STATUS_PATH = 'dsh-strata/gui/status'
    const INTRO_ACK_PATH = 'dsh-strata/gui/intro-ack'
    const RESET_ACK_PATH = 'dsh-strata/gui/reset-ack'
    const LANGUAGE_PATH = 'dsh-strata/gui/ui-language'
    const FAMILY_PATH = 'dsh-strata/gui/family'
    const POLL_MS = 2000
    /** An event older than this when first seen is shown as text only, without animation. */
    const FRESH_MS = 15000
    /** How long a new notice stays on the chip (and the success colour after a landing). */
    const SHOW_MS = 8000
    /** Notices kept for the hover card, per session, in memory only (cleared on reload or restart). */
    const RECENT_MAX = 5
    const ERROR_MS = 10 * 60 * 1000
    /** A poll that has not answered by then counts as failed (it is retried on the next tick). */
    const POLL_TIMEOUT_MS = 8000
    /** Consecutive failed polls before the dock says the status is unavailable (one miss is noise). */
    const UNAVAILABLE_AFTER = 2

    const en = {
      idle: 'Strata',
      context: 'Context',
      waiting: 'Ready',
      waitingFull: 'Strata ready',
      notActive: 'Not active',
      notActiveFull: 'Strata is not managing this session',
      cardTitle: 'Strata · Session savings',
      recent: 'Recent',
      freed: ', freed ~',
      openSettings: 'Open settings',
      more: 'More: /strata detail',
      card: 'Card',
      fold: 'Fold',
      autoFold: 'Auto fold',
      official: 'Summary',
      stale: 'Stale context',
      error: 'Compaction failed',
      errorCard: 'Card failed',
      errorFold: 'Fold failed',
      unavailable: 'Status unavailable',
      unavailableTitle: 'Strata could not read its status from DSH just now (not a compaction failure). See /strata detail.',
      errorTitle: 'A card or fold did not land. /strata detail shows what failed.',
      open: 'Open Strata Context',
    }
    const zh = {
      idle: 'Strata',
      context: '上下文',
      waiting: '待命',
      waitingFull: 'Strata 待命',
      notActive: '未接管',
      notActiveFull: 'Strata 未接管这个会话',
      cardTitle: 'Strata · 本会话节省',
      recent: '最近',
      freed: '，腾出约 ',
      openSettings: '打开设置',
      more: '更多：/strata detail',
      card: '切卡片',
      fold: '折叠',
      autoFold: '自动折叠',
      official: '官方摘要',
      stale: '清理旧上下文',
      error: '压缩失败',
      errorCard: '切卡片失败',
      errorFold: '折叠失败',
      unavailable: '状态暂不可用',
      unavailableTitle: 'Strata 暂时读不到 DSH 的状态（这不是压缩失败）。详情见 /strata detail。',
      errorTitle: '有一次卡片或折叠没有落地。/strata detail 里有失败原因。',
      open: '打开 Strata Context',
    }

    // ---- glyph geometry (viewBox 0 0 32 32), same shape as icon.svg ----
    const DISCS = [
      { cy: 8.6, rx: 10.6, ry: 2.9, o: 0.3 },
      { cy: 13.7, rx: 7.8, ry: 2.2, o: 0.55 },
      { cy: 17.9, rx: 5.1, ry: 1.5, o: 0.8 },
      { cy: 21.1, rx: 2.7, ry: 0.9, o: 1 },
    ]
    const CORE = { cy: 24.8, r: 1.45 }
    const DURATION = { card: 900, fold: 1500 }
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
    const bump = (x, w) => Math.exp(-(x * x) / (w * w))

    /** Geometry of one frame. mode: idle | card (L1) | fold (L2 and L∞); t in [0, 1]. */
    function frame(mode, t) {
      const discs = DISCS.map((disc) => ({ ...disc }))
      const core = { ...CORE }
      let grain = null
      if (mode === 'card') {
        // L1: one grain drops into the top layer, which thickens briefly.
        const y = -1 + ease(Math.min(1, t / 0.6)) * (discs[0].cy + 1)
        grain = { y, o: t < 0.6 ? 1 : 0 }
        const k = t > 0.55 ? bump((t - 0.55) / 0.25, 1) : 0
        discs[0].ry *= 1 + 0.25 * k
        discs[0].o += 0.35 * k
      } else if (mode === 'fold') {
        // L2 / L∞: the grain sinks through every layer, each presses as it passes, the core pulses.
        const y = -1 + ease(t) * (CORE.cy + 1)
        grain = { y, o: t < 0.92 ? 1 : 0 }
        for (const disc of discs) {
          const k = bump(y - disc.cy, 2.2)
          disc.ry *= 1 - 0.38 * k
          disc.rx *= 1 + 0.07 * k
          disc.o = Math.min(1, disc.o + 0.3 * k)
        }
        core.r *= 1 + 0.45 * bump((t - 0.95) / 0.08, 1)
      }
      return { discs, core, grain }
    }

    function paint(refs, geometry) {
      geometry.discs.forEach((disc, index) => {
        const element = refs.discs[index]
        if (!element) return
        element.setAttribute('cy', disc.cy.toFixed(2))
        element.setAttribute('rx', disc.rx.toFixed(2))
        element.setAttribute('ry', disc.ry.toFixed(2))
        element.setAttribute('opacity', Math.min(1, disc.o).toFixed(2))
      })
      if (refs.core) refs.core.setAttribute('r', geometry.core.r.toFixed(2))
      if (refs.grain) {
        refs.grain.setAttribute('cy', (geometry.grain?.y ?? 0).toFixed(2))
        refs.grain.setAttribute('opacity', geometry.grain ? String(geometry.grain.o) : '0')
      }
    }

    function StrataGlyph({ state, mode, playKey }) {
      const refs = useRef({ discs: [], core: null, grain: null })
      useLayoutEffect(() => {
        paint(refs.current, frame('idle', 0))
        if (!playKey || mode === 'idle') return
        const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        if (reduced) return
        let start = 0
        let handle = 0
        const tick = (now) => {
          if (!start) start = now
          const t = (now - start) / DURATION[mode]
          if (t >= 1) {
            paint(refs.current, frame('idle', 0))
            return
          }
          paint(refs.current, frame(mode, t))
          handle = requestAnimationFrame(tick)
        }
        handle = requestAnimationFrame(tick)
        return () => cancelAnimationFrame(handle)
      }, [playKey, mode])

      const classes = ['strata-glyph']
      if (state === 'success') classes.push('is-success')
      if (state === 'error') classes.push('is-error')
      if (state === 'off' || state === 'unavailable') classes.push('is-off')
      return h(
        'svg',
        { className: classes.join(' '), viewBox: '0 0 32 32', width: 18, height: 18, 'aria-hidden': 'true' },
        h(
          'g',
          { fill: 'currentColor' },
          DISCS.map((disc, index) =>
            h('ellipse', {
              key: index,
              cx: 16,
              cy: disc.cy,
              rx: disc.rx,
              ry: disc.ry,
              opacity: disc.o,
              ref: (element) => {
                refs.current.discs[index] = element
              },
            }),
          ),
          h('circle', { cx: 16, cy: CORE.cy, r: CORE.r, ref: (element) => (refs.current.core = element) }),
          h('circle', { cx: 16, cy: 0, r: 1.15, opacity: 0, ref: (element) => (refs.current.grain = element) }),
        ),
      )
    }

    /** Same format as lib/plain.js plainTokens: at most one decimal, M from a million. */
    function kTokens(value) {
      if (!Number.isFinite(value)) return ''
      const oneDecimal = (n) => n.toFixed(1)
      if (value < 1000) return String(Math.round(value))
      const k = Math.round(value / 100) / 10
      if (k < 1000) return `${oneDecimal(k)}K`
      return `${oneDecimal(Math.round(value / 100000) / 10)}M`
    }

    async function fetchStatus(sessionId, lang) {
      const url = new URL(`${STATUS_PATH}?session=${encodeURIComponent(sessionId)}${lang ? `&lang=${encodeURIComponent(lang)}` : ''}`, document.baseURI)
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller ? setTimeout(() => controller.abort(), POLL_TIMEOUT_MS) : null
      try {
        const response = await fetch(url.toString(), { credentials: 'same-origin', headers: { accept: 'application/json' }, signal: controller?.signal })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return await response.json()
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    /** The UI language this page last reported, so /strata answers in it; sent again only when it changes. */
    let reportedLanguage = ''

    async function reportLanguage(lang) {
      if (!lang || lang === reportedLanguage) return
      try {
        const response = await fetch(new URL(`${LANGUAGE_PATH}?lang=${encodeURIComponent(lang)}`, document.baseURI).toString(), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: '{}',
        })
        if (response.ok) reportedLanguage = lang
      } catch {}
    }

    /** Tell the server the first-run note was shown, so it is recorded; true when it was. */
    async function ackIntro() {
      try {
        const response = await fetch(new URL(INTRO_ACK_PATH, document.baseURI).toString(), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: '{}',
        })
        return response.ok
      } catch {
        return false
      }
    }

    /** The hover card showed the settings-reset hint; the server stops sending it. True when recorded. */
    async function ackReset() {
      try {
        const response = await fetch(new URL(RESET_ACK_PATH, document.baseURI).toString(), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: '{}',
        })
        return response.ok
      } catch {
        return false
      }
    }

    /** The active UI language id, sent with each poll so /strata answers in it. */
    function activeLanguage(ctx) {
      try {
        const active = ctx.locale?.getLocale?.()?.active
        return typeof active === 'string' ? active : active?.id || ''
      } catch {
        return ''
      }
    }

    const RANK = { ctx: 0, L1: 1, L2: 2, 'L∞': 3 }

    /**
     * Pick what to play from the events newer than `seenAt`. One turn-end
     * maintenance can land a fold, a card and a stale sweep between two polls;
     * playing only the last one hid the fold (joint test J6). The biggest layer
     * wins, then the larger reclaim; `at` is the newest event's, so the play
     * mark moves past all of them.
     */
    function pickEvent(events, seenAt) {
      const fresh = (events || []).filter((event) => event.at > seenAt)
      if (fresh.length === 0) return null
      const best = fresh.reduce((a, b) => {
        const ra = RANK[a.layer] ?? 0
        const rb = RANK[b.layer] ?? 0
        if (rb !== ra) return rb > ra ? b : a
        return (b.reclaimed || 0) > (a.reclaimed || 0) ? b : a
      })
      return { ...best, at: Math.max(...fresh.map((event) => event.at)) }
    }

    function eventLabel(t, event) {
      const saved = event.reclaimed ? ` −${kTokens(event.reclaimed)}` : ''
      return `${eventWhat(t, event)}${saved}`
    }

    function eventWhat(t, event) {
      if (event.layer === 'L1') return t('card')
      if (event.layer === 'L2') return `${t(event.auto ? 'autoFold' : 'fold')} T${event.tier || 1}`
      if (event.layer === 'ctx') return t('stale')
      return t('official')
    }

    /** One line of the hover card's recent list: "自动折叠 T1，腾出约 31.5K". */
    function eventSentence(t, event) {
      return event.reclaimed ? `${eventWhat(t, event)}${t('freed')}${kTokens(event.reclaimed)}` : eventWhat(t, event)
    }

    const pad2 = (n) => String(n).padStart(2, '0')
    function clock(at) {
      const date = new Date(at)
      return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    }

    /** Line kinds a change into counts as a notice (the savings story moved on), not a number that merely ticked. */
    const NOTICE_KINDS = ['saved', 'early', 'count']
    /** Which notice the chip shows when one poll brings several. */
    const NOTICE_RANK = { error: 3, landing: 2, rejection: 1, line: 0 }

    /**
     * Compare a poll with what was seen before. New notices are a landing, a
     * new line kind (e.g. "early" → "saved"), a new rejection and a new
     * failure; work in progress is none. The first poll only records where
     * we are. Returns the next memo, the landing to play (pickEvent) and the
     * notices, most important first; each has `text` (the full sentence for
     * the chip) and `entry` (the timed line for the recent list).
     */
    function observe(memo, data, t, now) {
      const plain = data?.plain || {}
      const events = Array.isArray(data?.events) ? data.events : []
      const newestEvent = events.length ? Math.max(...events.map((event) => event.at || 0)) : 0
      const next = {
        eventAt: Math.max(memo?.eventAt ?? 0, newestEvent),
        kind: typeof plain.kind === 'string' ? plain.kind : memo?.kind ?? null,
        rejectionAt: Math.max(memo?.rejectionAt ?? 0, plain.rejection?.at ?? 0),
        errorAt: Math.max(memo?.errorAt ?? 0, data?.error?.at ?? 0),
      }
      if (!memo) return { memo: next, landing: null, notices: [] }
      const line = typeof plain.line === 'string' ? plain.line : ''
      const notices = []
      const landing = pickEvent(events, memo.eventAt)
      if (landing) notices.push({ kind: 'landing', at: landing.at, text: line || eventSentence(t, landing), entry: `${clock(landing.at)} ${eventSentence(t, landing)}` })
      if (data?.error?.at > memo.errorAt) {
        const text = plain.error?.text || t('errorTitle')
        notices.push({ kind: 'error', at: data.error.at, text, entry: plain.error?.text || `${clock(data.error.at)} ${errorLabel(t, data.error)}` })
      }
      if (plain.rejection?.at > memo.rejectionAt && plain.rejection.text) {
        notices.push({ kind: 'rejection', at: plain.rejection.at, text: plain.rejection.text, entry: plain.rejection.text })
      }
      if (!landing && line && memo.kind && next.kind !== memo.kind && NOTICE_KINDS.includes(next.kind)) {
        notices.push({ kind: 'line', at: now, text: line, entry: `${clock(now)} ${line}` })
      }
      notices.sort((a, b) => NOTICE_RANK[b.kind] - NOTICE_RANK[a.kind])
      return { memo: next, landing, notices }
    }

    /** Newest first, at most RECENT_MAX; a replaced notice stays in the list. */
    function pushRecent(list, notices) {
      const added = [...notices].sort((a, b) => b.at - a.at).map((notice) => ({ at: notice.at, text: notice.entry }))
      return [...added, ...(list || [])].slice(0, RECENT_MAX)
    }

    // ---- the 8 s notice on the chip (details off). Paused while hovered or focused.
    function startDwell(notice, now, paused = false) {
      return paused ? { notice, until: 0, left: SHOW_MS } : { notice, until: now + SHOW_MS, left: null }
    }
    function pauseDwell(dwell, now) {
      if (!dwell || dwell.left != null) return dwell
      if (now >= dwell.until) return null
      return { ...dwell, left: dwell.until - now }
    }
    function resumeDwell(dwell, now) {
      if (!dwell || dwell.left == null) return dwell
      return { ...dwell, until: now + dwell.left, left: null }
    }
    function dwellActive(dwell, now) {
      return !!dwell && (dwell.left != null || now < dwell.until)
    }

    function errorLabel(t, error) {
      return t(error.layer === 'L2' ? 'errorFold' : error.layer === 'L1' ? 'errorCard' : 'error')
    }

    /** The settings-reset line of a status that carries it: lib/plain.js appends it last to the details. */
    function resetLine(plain) {
      if (plain?.resetHint !== true) return ''
      const lines = Array.isArray(plain.details) ? plain.details : Array.isArray(plain.hover) ? plain.hover : []
      return lines.length ? String(lines[lines.length - 1]) : ''
    }

    /**
     * A hover (or focus) starting on the dock: acknowledge the settings-reset
     * hint when the card shows it for the first time, and hold its line for
     * this hover. The hold is dropped when the hover ends (`resume`).
     */
    function resetOnEnter({ data, intro, acked }) {
      if (data?.plain?.resetHint !== true || intro || acked) return { ack: false, held: '' }
      return { ack: true, held: resetLine(data.plain) }
    }

    /**
     * What the dock shows. Red only for a stored compaction failure (a card or
     * fold that did not land); a status poll that keeps failing is a neutral
     * "status unavailable", since nothing is known about compaction then.
     * `full` is the whole sentence (lib/plain.js `line`): the aria-label
     * always, the chip with details on or while a notice is on show (`dwell`),
     * the hover card's first sentence. Otherwise the chip shows `short`. A
     * failure stays red until it ages out or the next success; after its
     * notice the chip keeps the short failure text, it does not settle back.
     * `hover` holds the card's detail lines. `heldReset` is the settings-reset
     * line captured when this hover acknowledged it: the next poll no longer
     * sends it, but the card keeps it until the hover ends.
     */
    function dockState(t, { data, misses, play, now, details = data?.dockDetails === true, dwell = null, heldReset = '' }) {
      let state = 'idle'
      let title = t('open')
      // Error age by the server's clock (the status carries `now`).
      const serverNow = data?.now ?? now
      const usage = data?.usage
      const plain = data?.plain
      const fallback = usage && usage.window > 0 ? `${t('context')} ${((usage.totalTokens / usage.window) * 100).toFixed(1)}%` : ''
      let full = typeof plain?.line === 'string' && plain.line ? plain.line : fallback || t('waitingFull')
      let short = typeof plain?.short === 'string' && plain.short ? plain.short : typeof plain?.line === 'string' && plain.line ? plain.line : fallback || t('waiting')
      let hover = Array.isArray(plain?.details) ? plain.details.map(String) : Array.isArray(plain?.hover) ? plain.hover.map(String) : []
      const last = typeof plain?.last === 'string' ? plain.last : ''
      if (data && data.takeover && data.takeover !== 'active' && data.takeover !== 'unknown') {
        state = 'off'
        short = t('notActive')
        full = t('notActiveFull')
        hover = []
      } else if (data?.error && serverNow - data.error.at < ERROR_MS) {
        state = 'error'
        short = errorLabel(t, data.error)
        full = plain?.error?.text || short
        title = t('errorTitle')
        hover = [title, ...hover]
      } else if (misses >= UNAVAILABLE_AFTER) {
        state = 'unavailable'
        short = t('unavailable')
        full = t('unavailable')
        title = t('unavailableTitle')
        hover = [title]
      } else if (play?.event && now < play.until) {
        state = 'success'
      }
      if (heldReset && state !== 'off' && state !== 'unavailable' && !hover.includes(heldReset)) hover = [...hover, heldReset]
      const dwelling = !details && state !== 'off' && state !== 'unavailable' && dwellActive(dwell, now)
      const label = details ? full : dwelling ? dwell.notice.text : short
      return { state, label, full, short, title, hover, last: state === 'off' || state === 'unavailable' ? '' : last, dwelling, details }
    }

    /** Recent notices per session; in memory only, so a reload or a DSH restart clears them (/strata detail has the record). */
    const recentBySession = new Map()

    function StrataDock({ ctx, t, sessionId }) {
      const [data, setData] = useState(null)
      // Consecutive failed polls. A failed poll is not a failed compaction.
      const [misses, setMisses] = useState(0)
      const [play, setPlay] = useState({ key: 0, mode: 'idle', event: null, until: 0 })
      // The notice on the chip (details off), its screen-reader announcement and the recent list.
      const [dwell, setDwell] = useState(null)
      const [announce, setAnnounce] = useState('')
      const [recent, setRecent] = useState(() => recentBySession.get(sessionId) || [])
      const hovered = useRef(false)
      // The first-run note (sent once per profile by the server); stays until closed.
      const [intro, setIntro] = useState(null)
      // Shown once per mounted dock; acknowledged once it is on screen (retried on later polls if that failed).
      const introShown = useRef(false)
      const introAcked = useRef(false)
      // The settings-reset hint is in the hover card once: acknowledged when the card is opened,
      // and kept on the card (heldReset) until that hover ends, though later polls no longer send it.
      const resetAcked = useRef(false)
      const [heldReset, setHeldReset] = useState('')
      const seen = useRef(null)
      const [, setTick] = useState(0)

      useEffect(() => {
        seen.current = null
        setDwell(null)
        setRecent(recentBySession.get(sessionId) || [])
        if (!sessionId) return
        let live = true
        let inFlight = false
        const load = async () => {
          // One poll at a time: a slow DSH (long turn, busy host) must not pile requests up.
          if (inFlight) return
          inFlight = true
          try {
            const lang = activeLanguage(ctx)
            await reportLanguage(lang)
            const next = await fetchStatus(sessionId, lang)
            if (!live) return
            setData(next)
            setMisses(0)
            if (next?.plain?.resetHint !== true) resetAcked.current = false
            if (next?.intro?.text && !introShown.current) {
              introShown.current = true
              setIntro(next.intro)
            } else if (next?.intro?.text && introShown.current && !introAcked.current) {
              introAcked.current = await ackIntro()
            }
            // The first poll only records where we are; old events do not replay.
            const observed = observe(seen.current, next, t, Date.now())
            seen.current = observed.memo
            const latest = observed.landing
            if (latest) {
              const fresh = (next.now ?? Date.now()) - latest.at < FRESH_MS
              setPlay((prev) => ({
                key: fresh ? prev.key + 1 : prev.key,
                mode: latest.layer === 'L1' || latest.layer === 'ctx' ? 'card' : 'fold',
                event: latest,
                until: Date.now() + SHOW_MS,
              }))
            }
            if (observed.notices.length) {
              const list = pushRecent(recentBySession.get(sessionId), observed.notices)
              recentBySession.set(sessionId, list)
              setRecent(list)
              const top = observed.notices[0]
              setAnnounce(top.text)
              // A newer notice replaces the one on show and starts its 8 s again; details on: nothing to settle.
              setDwell(next.dockDetails === true ? null : startDwell(top, Date.now(), hovered.current))
            }
          } catch {
            if (live) setMisses((count) => count + 1)
          } finally {
            inFlight = false
          }
        }
        void load()
        const timer = setInterval(() => {
          void load()
          setTick((value) => value + 1)
        }, POLL_MS)
        return () => {
          live = false
          clearInterval(timer)
        }
      }, [sessionId])

      // Settle on time rather than on the next poll tick.
      useEffect(() => {
        if (!dwell || dwell.left != null) return
        const wait = dwell.until - Date.now()
        if (wait <= 0) return
        const timer = setTimeout(() => setTick((value) => value + 1), wait + 20)
        return () => clearTimeout(timer)
      }, [dwell])

      // Acknowledge only after the note rendered (two-phase: the server records it on this POST).
      useEffect(() => {
        if (!intro || introAcked.current) return
        let live = true
        void ackIntro().then((ok) => {
          if (live) introAcked.current = ok
        })
        return () => {
          live = false
        }
      }, [intro])

      const now = Date.now()
      const view = dockState(t, { data, misses, play, now, dwell, heldReset })
      const { state, label, full, hover, last } = view

      const open = () => {
        try {
          ctx.get('pluginNavigation')?.openBundle?.(PKG)
        } catch {
          // Navigation is optional.
        }
      }
      const pause = () => {
        hovered.current = true
        setDwell((current) => pauseDwell(current, Date.now()))
        const enter = resetOnEnter({ data, intro, acked: resetAcked.current })
        if (enter.ack) {
          resetAcked.current = true
          setHeldReset(enter.held)
          void ackReset().then((ok) => {
            if (!ok) resetAcked.current = false
          })
        }
      }
      const resume = () => {
        hovered.current = false
        setDwell((current) => resumeDwell(current, Date.now()))
        setHeldReset('')
      }
      const onBlur = (event) => {
        if (event.currentTarget.contains?.(event.relatedTarget)) return
        resume()
      }

      const cardId = `strata-dock-card-${sessionId || 'none'}`
      const line = (text, index, className = 'strata-dock-card-line') => h('span', { key: index, className }, text)
      return h(
        'span',
        { className: 'strata-dock-wrap', 'data-state': state, onMouseEnter: pause, onMouseLeave: resume, onFocus: pause, onBlur },
        h(
          'button',
          { type: 'button', className: 'strata-dock', 'aria-label': full, 'aria-describedby': intro ? undefined : cardId, onClick: open, 'data-state': state, 'data-dwell': view.dwelling ? 'true' : undefined },
          h(StrataGlyph, { state, mode: play.mode, playKey: play.key }),
          // Keyed by the text, so the swap back to the short status fades in (not under reduce-motion).
          h('span', { key: label, className: 'strata-dock-text', 'aria-hidden': 'true' }, label),
        ),
        h('span', { className: 'strata-sr', role: 'status', 'aria-live': 'polite' }, announce),
        !intro
          ? h(
              'span',
              { id: cardId, className: 'strata-dock-card' },
              h('span', { className: 'strata-dock-card-title' }, t('cardTitle')),
              h('span', { className: 'strata-dock-card-lead' }, full),
              recent.length
                ? h('span', { className: 'strata-dock-card-recent' }, recent.map((entry, index) => line(entry.text, index)))
                : last
                  ? line(last, 'last')
                  : null,
              hover.map((text, index) => line(text, index)),
              h(
                'span',
                { className: 'strata-dock-card-foot' },
                h('button', { type: 'button', className: 'strata-dock-link', onClick: open }, t('openSettings')),
                h('span', null, t('more')),
              ),
            )
          : null,
        intro
          ? h(
              'span',
              { role: 'status', className: 'strata-intro' },
              h('span', { className: 'strata-intro-text', onClick: open }, intro.text),
              h('button', { type: 'button', className: 'strata-intro-close', onClick: () => setIntro(null) }, intro.close || 'OK'),
            )
          : null,
      )
    }

    const CSS = `
      .strata-dock{display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;line-height:1.5;padding:0 2px;cursor:pointer;white-space:nowrap;max-width:100%}
      .strata-dock:hover{color:var(--dsw-alias-label-secondary)}
      .strata-glyph{width:18px;height:18px;flex:none;color:var(--dsw-alias-label-primary);overflow:visible;transition:color .25s ease,filter .25s ease}
      .strata-glyph.is-success{color:#7dd3fc;filter:drop-shadow(0 0 2px color-mix(in srgb, #7dd3fc 65%, transparent))}
      .strata-glyph.is-error{color:var(--dsw-alias-state-error-primary)}
      .strata-glyph.is-off{color:var(--dsw-alias-label-tertiary)}
      .strata-dock-text{overflow:hidden;text-overflow:ellipsis;animation:strata-fade .25s ease}
      @keyframes strata-fade{from{opacity:.25}to{opacity:1}}
      @media (prefers-reduced-motion: reduce){.strata-dock-text{animation:none}.strata-glyph{transition:none}}
      .strata-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
      .strata-dock-wrap{position:relative;display:inline-flex;max-width:100%}
      .strata-dock-card,.strata-intro{position:absolute;left:0;bottom:calc(100% + 6px);z-index:60;box-sizing:border-box;width:max-content;min-width:240px;max-width:min(380px,90vw);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 6px 20px rgba(0,0,0,.14);padding:8px 10px;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);white-space:normal;text-align:left}
      .strata-dock-card{display:none;flex-direction:column;gap:2px}
      .strata-dock-card::after{content:'';position:absolute;left:0;right:0;top:100%;height:8px}
      .strata-dock-card-title{font-weight:600;color:var(--dsw-alias-label-primary)}
      .strata-dock-card-lead{color:var(--dsw-alias-label-primary);margin-bottom:2px}
      .strata-dock-card-recent{display:flex;flex-direction:column;gap:1px;padding:3px 0;margin:2px 0;border-top:1px solid var(--dsw-alias-border-l1);border-bottom:1px solid var(--dsw-alias-border-l1)}
      .strata-dock-card-foot{display:flex;align-items:center;gap:10px;margin-top:4px;color:var(--dsw-alias-label-tertiary);font-size:11px}
      .strata-dock-link{border:0;background:transparent;padding:0;font:inherit;color:var(--dsw-alias-brand-primary);cursor:pointer;text-decoration:underline}
      .strata-dock-wrap:hover .strata-dock-card,.strata-dock-wrap:focus-within .strata-dock-card{display:flex}
      .strata-intro{display:flex;align-items:flex-start;gap:10px;color:var(--dsw-alias-label-primary)}
      .strata-intro-text{cursor:pointer}
      .strata-intro-close{flex:none;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;padding:1px 8px;cursor:pointer}
    `

    // ---------------------------------------------------------------- settings page
    // Plugin page section (`plugins.bundle.config`): edits the strata-gate
    // row's Config (lib/config.js) through the host's config form. gate.js
    // publishes saved values to every Strata engine; STRATA_* environment
    // variables still win. Strings: en + zh, same keys.

    const SETTINGS_NS = 'dsh-strata.settings'
    const ENTRY_ID = 'strata-gate'
    const DEFAULTS = {
      mode: 'cost',
      autoFold: true,
      nudge: true,
      autoFoldPct: 50,
      autoFoldForcePct: 60,
      autoFoldTargetPct: 30,
      protectedTailPct: 10,
      midTurnFold: false,
      midTurnCurrent: false,
      autoFoldMaxTokens: 0,
      archiveDir: '',
      archiveMaxMB: 1024,
      archiveCapMB: 0,
      archiveKeepDays: 0,
      dockDetails: false,
      takeOverChatPreset: false,
    }
    const FIELDS = Object.keys(DEFAULTS)
    const NUMBERS = ['autoFoldPct', 'autoFoldForcePct', 'autoFoldTargetPct', 'protectedTailPct', 'autoFoldMaxTokens', 'archiveMaxMB', 'archiveCapMB', 'archiveKeepDays']
    // Token cap (issue #36): one number C, the fold line; the other lines follow (lib/settings.js CAP, same values).
    const CAP = { forceRatio: 1.2, hardRatio: 1.3, targetRatio: 0.6, minTokens: 64000, suggested: 180000 }
    const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (all, key) => (vars[key] ?? all))
    const capK = (n) => `${Math.round(n / 1000)}K`
    /** The lines a cap gives on a window large enough for it to apply (the target leaves fixed overhead out, hence "about"). */
    /** The cap is off only as the number 0 (the switch, or a saved config); anything typed in the box ('' or '0' included) keeps it on. */
    const capOn = (value) => value !== 0 && value !== undefined && value !== null
    /** The cap box's own problem: '' while off or valid. */
    const capProblem = (value) => {
      if (!capOn(value)) return ''
      const n = Number(value)
      if (String(value).trim() === '' || !Number.isInteger(n) || n < 0) return 'invalidNumber'
      return n < CAP.minTokens ? 'capTooSmall' : ''
    }
    const capLines = (cap) => ({ cap: capK(cap), fold: capK(cap), force: capK(cap * CAP.forceRatio), hard: capK(cap * CAP.hardRatio), target: capK(cap * CAP.targetRatio), min: capK(CAP.minTokens) })

    const settingsEn = {
      title: 'Strata settings',
      subtitle: 'Saved changes apply at the next turn end or step, without a restart (taking over the chat preset needs one). STRATA_* environment variables win over this page. Read-only figures (window, archive size, official summary line) are in /strata detail.',
      mode: 'Mode',
      modeCost: 'Cost first',
      modeQuality: 'Quality first',
      modeCustom: 'Custom',
      modeCostHint: 'Default. Folds late and only at turn end: auto-fold line 50% after 2 unanswered reminders, force line 60%, target 30%, protected tail at most 10% of the window, no mid-turn digests. Fewer cache misses, more context carried.',
      modeQualityHint: 'Keeps the context small: auto-fold line 25%, force line 35%, target 15%, protected tail at most 10%, mid-turn digests on. More cache misses, sharper context.',
      modeCustomHint: 'Set the lines yourself below. Applies immediately.',
      modeApplies: 'Applies immediately (next turn end or step). On small windows the lines are lowered below DSH’s official summary line; /strata detail shows it.',
      cap: 'Token cap',
      capHint: 'Off by default: the lines follow the window percentages above. On: folding starts once the context reaches this token count: Strata reminds the model first, folds by itself after 2 unanswered reminders, and stops waiting at the force line; the target follows. Every mode. Cost first folds only at the end of a turn, so one turn that reads a lot can still pass it. Applies immediately.',
      capTokens: 'Start folding at (tokens)',
      capDerived: 'With {cap}: fold line {fold}, force line {force}, target about {target}; above {hard} folds still land, whatever the cache cost.',
      capWhyTitle: 'Why set it',
      capWhy: 'Some large-window models bill the whole request at a higher rate once its input passes a set length: input usually costs double, and cached input goes up too. Every request carries the whole context, so past that length each request costs more until a fold brings it back under.',
      capWhy180Title: 'Why 180K is filled in',
      capWhy180: 'It leaves room for models that charge more past 272K (such as GPT-5.4): with 180K the last line is 234K, 38K below 272K, for what one turn reads in.',
      capHowTitle: 'What to enter',
      capHow: "For models that charge more past 200K (such as Gemini Pro), enter 150000. Models whose price does not depend on length do not need it. Thresholds change; the provider's pricing page has the current one.",
      capNote: 'A 200K-window model keeps its percentage lines, which are lower. /strata detail shows the lines of each session.',
      capTooSmall: 'The cap must be at least {min} tokens. To turn it off, use the switch.',
      advanced: 'Custom values',
      autoFoldPct: 'Auto-fold line (% of window)',
      autoFoldPctHint: 'At turn end above this, after 2 unanswered reminders (right away when reminders are off), Strata digests the oldest work. Applies immediately.',
      autoFoldForcePct: 'Force line (% of window)',
      autoFoldForcePctHint: 'Above this it folds without waiting for reminders. Applies immediately.',
      autoFoldTargetPct: 'Target (% of the room after fixed overhead)',
      autoFoldTargetPctHint: 'Folds stop near this. Applies immediately.',
      protectedTailPct: 'Protected tail cap (% of window)',
      protectedTailPctHint: 'The newest tool rounds are never folded; this caps how much they may hold. 0 = no cap. Applies immediately.',
      midTurnFold: 'Mid-turn digests',
      midTurnFoldHint: 'Above the force line, digest earlier turns before a step instead of waiting for the turn end. Applies immediately.',
      midTurnCurrent: 'Fold the current turn too',
      midTurnCurrentHint: 'With mid-turn digests: also digest this turn’s finished tool rounds outside the protected tail. Applies immediately.',
      switches: 'Switches',
      autoFold: 'Automatic folds',
      autoFoldHint: 'When reminders go unanswered, Strata digests the oldest work itself (restorable). Off: only the model’s own folds and DSH’s official summary. Applies immediately.',
      nudge: 'Remind the model to fold',
      nudgeHint: 'Adds a short note when there is a lot to fold. Off: folding is left to automatic digests, which then start at the auto-fold line without waiting; the compress tool stays available. STRATA_NUDGE=off also turns it off. Applies immediately.',
      dockDetails: 'Show details in the status bar',
      dockDetailsHint: 'On: the status bar always shows the full details. Off: it shows a short status, and a new notice stays for 8 seconds before moving into the hover card. Display only. Applies immediately.',
      takeOverChatPreset: 'Take over the chat preset',
      takeOverChatPresetHint: "Off (default): DSH's built-in chat preset keeps DSH stock compaction. On: Strata manages chat sessions too, like the other presets. Restart DSH to apply.",
      archive: 'Archive',
      archiveDir: 'Location',
      archiveDirHint: 'Empty = <DSH home>/strata. Applies to new sessions; open sessions keep their folder.',
      archiveDirPlaceholder: '<DSH home>/strata',
      archiveMaxMB: 'Size warning (MB)',
      archiveMaxMBHint: 'Warn in the log and /strata detail when all archives together exceed this (default 1024 MB). The warning deletes nothing. 0 = never warn. Applies immediately.',
      archiveCapMB: 'Size cap (MB)',
      archiveCapMBHint: '0 = no cap (default): archives are kept. Above 0, when all archives together exceed it, the oldest full-text files of ended sessions are deleted; the current session, sessions archived in DSH and fold records are never removed. STRATA_SHADOW_MAX_MB wins over this. Applies immediately.',
      archiveKeepDays: 'Delete archives of ended sessions after (days)',
      archiveKeepDaysHint: '0 = never (default). Above 0, archives of sessions unused for that long are deleted automatically; folds in those sessions then cannot be restored. Sessions archived in DSH are cleaned up too once they expire. /strata purge ended cleans up by hand (it keeps archived sessions unless asked). Applies immediately.',
      save: 'Save settings',
      saving: 'Saving…',
      saved: 'Saved',
      discard: 'Discard',
      reset: 'Restore defaults',
      resetConfirm: 'Restore all defaults?',
      resetDone: 'Defaults restored',
      unsaved: 'Unsaved changes',
      saveFailed: 'Could not save; reload the page and try again.',
      invalidNumber: 'Enter whole numbers.',
      linesOrder: 'The force line must be at or above the auto-fold line, and the target below the auto-fold line.',
      readOnly: 'This profile’s configuration is read-only here.',
      loading: 'Loading…',
      family: 'Works with',
      familyLinked: 'Linked',
      familyInstalled: 'Installed',
      familyAbsent: 'Not installed',
      familySlateLinkedV1: 'Slate’s board shows each session’s context usage, and its reminders give way to Strata’s fold reminders',
      familySlateLinkedV2: 'Slate’s board shows each session’s context usage, its reminders give way to Strata’s fold reminders, and sessions are reminded to write a hand-off before they fold',
      familySlateInstalled: 'this Slate can’t work with Strata yet; it links once updated',
      familySlateAbsent: 'install it to see each session’s context usage on its board',
      familyMem0Linked: 'Mem0’s recall shrinks as the context fills up',
      familyMem0Installed: 'this Mem0 can’t work with Strata yet; it links once updated',
      familyMem0Absent: 'with it installed, memory recall shrinks as the context fills up',
    }
    const settingsZh = {
      title: 'Strata 设置',
      subtitle: '保存后在下一次轮末或下一步生效，不用重启（接管 chat 预设除外）。环境变量（STRATA_*）优先于这里的设置。只读信息（窗口、存档大小、官方摘要触发线）见 /strata detail。',
      mode: '模式',
      modeCost: '成本优先',
      modeQuality: '质量优先',
      modeCustom: '自定义',
      modeCostHint: '默认。晚折叠、只在轮末折叠：自动折叠线 50%（连续 2 次提醒没有回应时），强制折叠线 60%，目标 30%，受保护末尾最多占窗口 10%，不做轮中摘要。缓存未命中少，带的上下文多。',
      modeQualityHint: '让上下文保持精简：自动折叠线 25%，强制折叠线 35%，目标 15%，受保护末尾最多 10%，开启轮中摘要。缓存未命中多一些，上下文更干净。',
      modeCustomHint: '在下面自己设置各条线。立即生效。',
      modeApplies: '立即生效（下一次轮末或下一步）。窗口较小时，各条线会自动降到 DSH 官方摘要触发线之下；/strata detail 里能看到。',
      cap: '折叠上限（按 token 数）',
      capHint: '默认关闭：各条线按上面的窗口百分比算。打开后，上下文到这个 token 数就开始折叠：先提醒模型，连续 2 次没回应就自动折叠；涨到强制折叠线则不再等提醒。折叠目标随之推算。所有模式都生效。默认的成本优先模式只在一轮结束时折叠，一轮里读入很多内容时仍可能越过这个数。立即生效。',
      capTokens: '从多少 token 开始折叠',
      capDerived: '按 {cap} 推算：折叠线 {fold}，强制折叠线 {force}，折叠目标约 {target}；超过 {hard} 时不再计较缓存成本，照样折叠。',
      capWhyTitle: '为什么要设',
      capWhy: '有些大窗口模型，一次请求的输入超过某个长度，整次请求就按更高单价算：输入单价常常翻倍，命中缓存的部分也会涨。每次请求都带着整段上下文，所以越线后每次都贵，直到折叠回线下。',
      capWhy180Title: '为什么预填 180K',
      capWhy180: '给超过 272K 涨价的模型（如 GPT-5.4）留余量：填 180K 时最后一条线是 234K，离 272K 还有 38K，留给一轮里新读入的内容。',
      capHowTitle: '怎么填',
      capHow: '超过 200K 涨价的模型（如 Gemini Pro）填 150000；不按长度涨价的模型不用打开。涨价点会变，以服务商定价页为准。',
      capNote: '200K 窗口的模型按百分比算出的线更低，仍按百分比；每个会话实际用的线见 /strata detail。',
      capTooSmall: '上限至少 {min} token。要关闭请用开关。',
      advanced: '自定义数值（仅在自定义模式下生效）',
      autoFoldPct: '自动折叠线（占窗口 %）',
      autoFoldPctHint: '轮末超过这条线、且连续 2 次提醒没有回应时（提醒关掉时不等提醒），Strata 从最早的内容开始折叠。立即生效。',
      autoFoldForcePct: '强制折叠线（占窗口 %）',
      autoFoldForcePctHint: '超过这条线时不等提醒，直接折叠。立即生效。',
      autoFoldTargetPct: '折叠目标（固定开销之外剩余空间的 %）',
      autoFoldTargetPctHint: '折叠到接近这个值就停。立即生效。',
      protectedTailPct: '受保护末尾上限（占窗口 %）',
      protectedTailPctHint: '最近几轮工具调用不会被折叠；这里限制它们最多占多少。0 = 不设上限。立即生效。',
      midTurnFold: '轮中摘要',
      midTurnFoldHint: '超过强制折叠线时，在下一步之前就摘要之前几轮，不等轮末。立即生效。',
      midTurnCurrent: '也折叠当前轮',
      midTurnCurrentHint: '开启轮中摘要时，也摘要本轮已完成、且不在受保护末尾里的工具轮次。立即生效。',
      switches: '开关',
      autoFold: '自动折叠',
      autoFoldHint: '提醒没有回应时，Strata 自己把最早的内容折成摘要（可还原）。关掉后只剩模型自己的折叠和 DSH 官方摘要。立即生效。',
      nudge: '提醒模型折叠',
      nudgeHint: '可折叠的内容多时给模型加一句提醒。关掉后只靠自动折叠，到自动折叠线就直接折叠、不等提醒；compress 工具仍可用。环境变量 STRATA_NUDGE=off 也能关掉。立即生效。',
      dockDetails: '底部栏显示详情',
      dockDetailsHint: '打开后底部栏一直显示完整详情；关闭时只显示简短状态，新提示会先停留 8 秒，再收进悬停时的浮窗。只影响显示。立即生效。',
      takeOverChatPreset: '接管 chat 预设',
      takeOverChatPresetHint: '关闭（默认）时，DSH 内置的 chat 预设继续用官方压缩；打开后 chat 会话也和其他预设一样由 Strata 管理。重启 DSH 后生效。',
      archive: '存档',
      archiveDir: '存档位置',
      archiveDirHint: '留空 = <DSH 主目录>/strata。对新会话生效；已打开的会话继续用原来的文件夹。',
      archiveDirPlaceholder: '<DSH 主目录>/strata',
      archiveMaxMB: '大小提醒上限（MB）',
      archiveMaxMBHint: '所有存档加起来超过这个值时，在日志和 /strata detail 里提醒（默认 1024 MB）。这个提醒不删文件。0 = 不提醒。立即生效。',
      archiveCapMB: '总量上限（MB）',
      archiveCapMBHint: '0 = 不设上限（默认），存档一直保留。大于 0 时，所有存档加起来超过这个值，会删已结束会话里最旧的原文文件；当前会话、DSH 里已归档的会话和折叠记录不删。环境变量 STRATA_SHADOW_MAX_MB 优先。立即生效。',
      archiveKeepDays: '已结束会话的存档保留天数',
      archiveKeepDaysHint: '0 = 永不删除（默认）。大于 0 时，超过这么多天没用过的会话存档会被自动删除，之后这些会话里的折叠无法再还原。DSH 里已归档的会话到期也会清理。手动清理用 /strata purge ended（默认保留已归档会话）。立即生效。',
      save: '保存设置',
      saving: '正在保存…',
      saved: '已保存',
      discard: '放弃',
      reset: '恢复默认',
      resetConfirm: '确定恢复全部默认设置？',
      resetDone: '已恢复默认',
      unsaved: '有未保存的修改',
      saveFailed: '保存失败，请刷新页面后重试。',
      invalidNumber: '请输入整数。',
      linesOrder: '强制折叠线不能低于自动折叠线，折叠目标要低于自动折叠线。',
      readOnly: '这个 profile 的配置在这里是只读的。',
      loading: '正在加载…',
      family: '联动',
      familyLinked: '已联动',
      familyInstalled: '已安装',
      familyAbsent: '未安装',
      familySlateLinkedV1: 'Slate 看板显示每个会话的上下文用量，它的提醒会给 Strata 的折叠提醒让路',
      familySlateLinkedV2: 'Slate 看板显示每个会话的上下文用量，它的提醒会给 Strata 的折叠提醒让路，快到折叠线时还会提醒写交接',
      familySlateInstalled: 'Slate 这一版还不能和 Strata 联动，更新后自动联动',
      familySlateAbsent: '安装后在看板上看每个会话的上下文用量',
      familyMem0Linked: 'Mem0 的召回会随上下文用量自动缩减',
      familyMem0Installed: 'Mem0 这一版还不能和 Strata 联动，更新后自动联动',
      familyMem0Absent: '安装后，记忆召回会随上下文用量自动缩减',
    }

    function normalise(value) {
      const next = { ...DEFAULTS }
      for (const key of FIELDS) {
        if (value && value[key] !== undefined && value[key] !== null) next[key] = value[key]
      }
      if (!['cost', 'quality', 'custom'].includes(next.mode)) next.mode = 'cost'
      return next
    }

    /** Problems with a draft, or '' (numbers whole; force ≥ auto-fold > target). */
    function draftProblem(draft) {
      for (const key of NUMBERS) {
        const n = Number(draft[key])
        if (String(draft[key]).trim() === '' || !Number.isInteger(n) || n < 0) return 'invalidNumber'
      }
      if (draft.mode === 'custom') {
        const auto = Number(draft.autoFoldPct)
        const force = Number(draft.autoFoldForcePct)
        const target = Number(draft.autoFoldTargetPct)
        if (auto < 1 || force < 1 || target < 1 || auto > 95 || force > 95 || target > 95) return 'invalidNumber'
        if (force < auto || target >= auto) return 'linesOrder'
      }
      const cap = capProblem(draft.autoFoldMaxTokens)
      if (cap) return cap
      return ''
    }

    /** Ops that turn `initial` into `draft`: values equal to the default are unset, so later defaults follow. */
    function saveOps(draft, initial) {
      const ops = []
      for (const key of FIELDS) {
        const value = NUMBERS.includes(key) ? Number(draft[key]) : key === 'archiveDir' ? String(draft[key] || '').trim() : draft[key]
        const before = NUMBERS.includes(key) ? Number(initial[key]) : initial[key]
        if (value === before) continue
        ops.push(value === DEFAULTS[key] ? { op: 'unset', path: [key] } : { op: 'set', path: [key], value })
      }
      return ops
    }

    const resetOps = () => FIELDS.map((key) => ({ op: 'unset', path: [key] }))

    function SField({ label, hint, children }) {
      return h('label', { className: 'strata-field' }, h('span', { className: 'strata-label' }, label), children, hint ? h('span', { className: 'strata-hint' }, hint) : null)
    }

    function SToggle({ label, hint, checked, onChange, disabled }) {
      return h(
        'div',
        { className: 'strata-toggle-row' },
        h('div', { className: 'strata-toggle-copy' }, h('span', { className: 'strata-toggle-label' }, label), hint ? h('span', { className: 'strata-hint' }, hint) : null),
        h('button', { type: 'button', className: 'strata-toggle', role: 'switch', 'aria-checked': checked, 'aria-label': label, 'data-on': checked ? 'true' : 'false', disabled, onClick: () => onChange(!checked) }, h('span')),
      )
    }

    // "Works with" card (family spec §2–§3): read-only, three states, no switches.
    const FAMILY = [
      { key: 'slate', name: 'DSH-Slate', prefix: 'familySlate' },
      { key: 'mem0', name: 'DSH-Mem0', prefix: 'familyMem0' },
    ]
    const FAMILY_STATES = { linked: 'familyLinked', installed: 'familyInstalled', absent: 'familyAbsent' }

    /** The rows the server sent, or null when they are not usable (the card is then hidden). */
    function familyRows(payload) {
      if (!payload || typeof payload !== 'object') return null
      const rows = {}
      for (const { key } of FAMILY) {
        const row = payload[key]
        if (!row || !FAMILY_STATES[row.state]) return null
        rows[key] = { state: row.state, detail: typeof row.detail === 'string' ? row.detail : '' }
      }
      return rows
    }

    /** Sentence key for one row: Slate's linked sentence depends on Strata's contract version (v1 / v2+). */
    function familyTextKey(prefix, row) {
      if (row.state === 'absent') return `${prefix}Absent`
      if (row.state === 'installed') return `${prefix}Installed`
      if (prefix === 'familySlate') return row.detail === 'v1' ? 'familySlateLinkedV1' : 'familySlateLinkedV2'
      return `${prefix}Linked`
    }

    async function fetchFamily() {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller ? setTimeout(() => controller.abort(), POLL_TIMEOUT_MS) : null
      try {
        const response = await fetch(new URL(FAMILY_PATH, document.baseURI).toString(), { credentials: 'same-origin', headers: { accept: 'application/json' }, signal: controller?.signal })
        if (!response.ok) return null
        return familyRows(await response.json())
      } catch {
        return null
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    function FamilyCard({ t, rows }) {
      if (!rows) return null
      return h(
        'section',
        { className: 'strata-card strata-section', 'data-strata-family-card': true },
        h('h4', { className: 'strata-section-title' }, t('family')),
        h(
          'ul',
          { className: 'strata-family' },
          FAMILY.map(({ key, name, prefix }) => {
            const row = rows[key]
            return h(
              'li',
              { key, className: 'strata-family-row', 'data-strata-family': key, 'data-state': row.state, 'data-detail': row.detail || undefined },
              h('span', { className: 'strata-family-name' }, name),
              h(
                'span',
                { className: 'strata-family-status' },
                h('span', { className: 'strata-family-state', 'data-state': row.state }, t(FAMILY_STATES[row.state])),
                ` · ${t(familyTextKey(prefix, row))}`,
              ),
            )
          }),
        ),
      )
    }

    /** Floating save bar (same shape as DSH-Mem0's .mem0-savebar): shown while there are unsaved edits or a failed save; read-only never shows it. */
    function SaveBar({ t, writable, dirty, phase, message, onSave, onDiscard }) {
      const failed = phase === 'error'
      if (!writable || (!dirty && !failed)) return null
      return h(
        'div',
        { className: 'strata-savebar', role: 'status' },
        h('span', { className: `strata-dot${dirty ? ' warn' : ' error'}` }),
        h('span', { className: failed ? 'strata-error strata-savebar-text' : 'strata-savebar-text' }, failed ? message || t('saveFailed') : t('unsaved')),
        dirty ? h('button', { type: 'button', className: 'strata-secondary strata-sm', disabled: phase === 'saving', onClick: onDiscard }, t('discard')) : null,
        dirty ? h('button', { type: 'button', className: 'strata-primary strata-sm', disabled: phase === 'saving', onClick: onSave }, phase === 'saving' ? t('saving') : t('save')) : null,
      )
    }

    /** Token cap block (#36): switch, number, derived lines, and a fixed explainer that talks about the suggested value only. */
    function CapSection({ draft, t, problem, writable, set }) {
      const on = capOn(draft.autoFoldMaxTokens)
      const own = capProblem(draft.autoFoldMaxTokens)
      const item = (title, body) => h('p', { className: 'strata-hint' }, h('strong', { className: 'strata-cap-why-title' }, t(title)), ' ', t(body))
      return h(
        'div',
        { className: 'strata-cap', 'data-strata-cap': on ? 'on' : 'off' },
        h(SToggle, { label: t('cap'), hint: t('capHint'), checked: on, disabled: !writable, onChange: (next) => set('autoFoldMaxTokens')(next ? CAP.suggested : 0) }),
        on
          ? h(
              'div',
              { className: 'strata-cap-body' },
              h(SField, { label: t('capTokens'), hint: null }, h('input', { className: 'strata-input strata-cap-input', type: 'number', min: CAP.minTokens, step: 1000, value: draft.autoFoldMaxTokens, disabled: !writable, onChange: (event) => set('autoFoldMaxTokens')(event.target.value) })),
              own
                ? h('p', { className: 'strata-error' }, fill(t(own), capLines(CAP.minTokens)))
                : h('p', { className: 'strata-cap-lines' }, fill(t('capDerived'), capLines(Number(draft.autoFoldMaxTokens)))),
              h('div', { className: 'strata-cap-why' }, item('capWhyTitle', 'capWhy'), item('capWhy180Title', 'capWhy180'), item('capHowTitle', 'capHow'), h('p', { className: 'strata-hint' }, t('capNote'))),
            )
          : null,
      )
    }

    function SettingsPage({ ctx, t }) {
      const form = ctx.configForms.get(ENTRY_ID)
      const [snapshot, setSnapshot] = useState(() => form.getSnapshot())
      const [draft, setDraft] = useState(null)
      const [initial, setInitial] = useState(null)
      const [state, setState] = useState({ phase: 'idle', message: '' })
      const [confirmReset, setConfirmReset] = useState(false)
      const [family, setFamily] = useState(null)

      // Read once when the page opens; the host reloads plugins after an install or removal.
      useEffect(() => {
        let live = true
        void fetchFamily().then((rows) => {
          if (live) setFamily(rows)
        })
        return () => {
          live = false
        }
      }, [])

      useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])
      useEffect(() => {
        if (snapshot.status !== 'ready') return
        const next = normalise(snapshot.value)
        // Follow outside changes while nothing is being edited.
        setInitial((current) => {
          if (!current || !draft || JSON.stringify(draft) === JSON.stringify(current)) setDraft(next)
          return next
        })
      }, [snapshot])

      if (!draft || !initial) return h('div', { className: 'strata-page' }, h('p', { className: 'strata-sub' }, t('loading')))

      const writable = snapshot.writable !== false
      const dirty = JSON.stringify(draft) !== JSON.stringify(initial)
      const set = (key) => (value) => {
        setDraft({ ...draft, [key]: value })
        setState({ phase: 'idle', message: '' })
      }
      const problem = draftProblem(draft)

      const save = async () => {
        if (problem) {
          setState({ phase: 'error', message: fill(t(problem), capLines(CAP.minTokens)) })
          return
        }
        const ops = saveOps(draft, initial)
        if (!ops.length) return
        setState({ phase: 'saving', message: '' })
        try {
          const accepted = await form.mutate(ops, snapshot.revision)
          setState(accepted ? { phase: 'saved', message: t('saved') } : { phase: 'error', message: t('saveFailed') })
          if (accepted) setInitial({ ...draft })
        } catch (error) {
          setState({ phase: 'error', message: error?.message || t('saveFailed') })
        }
      }

      const reset = async () => {
        if (!confirmReset) {
          setConfirmReset(true)
          return
        }
        setConfirmReset(false)
        setState({ phase: 'saving', message: '' })
        try {
          const accepted = await form.mutate(resetOps(), snapshot.revision)
          if (accepted) {
            setDraft({ ...DEFAULTS })
            setInitial({ ...DEFAULTS })
          }
          setState(accepted ? { phase: 'saved', message: t('resetDone') } : { phase: 'error', message: t('saveFailed') })
        } catch (error) {
          setState({ phase: 'error', message: error?.message || t('saveFailed') })
        }
      }

      const modes = [['cost', 'modeCost'], ['quality', 'modeQuality'], ['custom', 'modeCustom']]
      const modeHint = { cost: 'modeCostHint', quality: 'modeQualityHint', custom: 'modeCustomHint' }[draft.mode]
      const number = (key, extra = {}) =>
        h(SField, { label: t(key), hint: t(`${key}Hint`) }, h('input', { className: 'strata-input', type: 'number', min: 0, step: 1, value: draft[key], disabled: !writable, onChange: (event) => set(key)(event.target.value), ...extra }))

      return h(
        'div',
        { className: 'strata-page', 'data-strata-settings': true },
        h('div', null, h('h3', { className: 'strata-title' }, t('title')), h('p', { className: 'strata-sub' }, t('subtitle'))),
        h(
          'section',
          { className: 'strata-card strata-section' },
          h('h4', { className: 'strata-section-title' }, t('mode')),
          h(
            'div',
            { className: 'strata-segments', role: 'radiogroup', 'aria-label': t('mode') },
            modes.map(([value, key]) =>
              h('button', { key: value, type: 'button', role: 'radio', 'aria-checked': draft.mode === value, className: 'strata-segment', 'data-active': draft.mode === value ? 'true' : 'false', disabled: !writable, onClick: () => set('mode')(value) }, t(key)),
            ),
          ),
          h('p', { className: 'strata-hint' }, t(modeHint)),
          h('p', { className: 'strata-hint' }, t('modeApplies')),
          CapSection({ draft, t, problem, writable, set }),
          draft.mode === 'custom'
            ? h(
                'div',
                { className: 'strata-advanced' },
                h('h5', { className: 'strata-subtitle' }, t('advanced')),
                h('div', { className: 'strata-grid' }, number('autoFoldPct', { min: 1, max: 95 }), number('autoFoldForcePct', { min: 1, max: 95 }), number('autoFoldTargetPct', { min: 1, max: 95 }), number('protectedTailPct', { max: 50 })),
                h(SToggle, { label: t('midTurnFold'), hint: t('midTurnFoldHint'), checked: draft.midTurnFold === true, disabled: !writable, onChange: set('midTurnFold') }),
                h(SToggle, { label: t('midTurnCurrent'), hint: t('midTurnCurrentHint'), checked: draft.midTurnCurrent === true, disabled: !writable || draft.midTurnFold !== true, onChange: set('midTurnCurrent') }),
              )
            : null,
        ),
        h(
          'section',
          { className: 'strata-card strata-section' },
          h('h4', { className: 'strata-section-title' }, t('switches')),
          h(SToggle, { label: t('autoFold'), hint: t('autoFoldHint'), checked: draft.autoFold !== false, disabled: !writable, onChange: set('autoFold') }),
          h(SToggle, { label: t('nudge'), hint: t('nudgeHint'), checked: draft.nudge !== false, disabled: !writable, onChange: set('nudge') }),
          h(SToggle, { label: t('dockDetails'), hint: t('dockDetailsHint'), checked: draft.dockDetails === true, disabled: !writable, onChange: set('dockDetails') }),
          h(SToggle, { label: t('takeOverChatPreset'), hint: t('takeOverChatPresetHint'), checked: draft.takeOverChatPreset === true, disabled: !writable, onChange: set('takeOverChatPreset') }),
        ),
        h(
          'section',
          { className: 'strata-card strata-section' },
          h('h4', { className: 'strata-section-title' }, t('archive')),
          h(SField, { label: t('archiveDir'), hint: t('archiveDirHint') }, h('input', { className: 'strata-input', type: 'text', value: draft.archiveDir, placeholder: t('archiveDirPlaceholder'), disabled: !writable, onChange: (event) => set('archiveDir')(event.target.value) })),
          h('div', { className: 'strata-grid' }, number('archiveMaxMB'), number('archiveCapMB'), number('archiveKeepDays')),
        ),
        h(FamilyCard, { t, rows: family }),
        h(
          'div',
          { className: 'strata-actions' },
          h('button', { type: 'button', className: 'strata-secondary', disabled: !writable || state.phase === 'saving', onClick: () => void reset(), onBlur: () => setConfirmReset(false) }, confirmReset ? t('resetConfirm') : t('reset')),
          state.phase === 'saved' && !dirty ? h('span', { className: 'strata-ok' }, state.message) : null,
        ),
        h(SaveBar, { t, writable, dirty, phase: state.phase, message: state.message, onSave: () => void save(), onDiscard: () => { setDraft({ ...initial }); setState({ phase: 'idle', message: '' }) } }),
        !writable ? h('p', { className: 'strata-error' }, t('readOnly')) : null,
      )
    }

    const SETTINGS_CSS = `
      .strata-page{display:flex;flex-direction:column;gap:14px;max-width:820px;padding:2px 0 18px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
      .strata-title{font-size:16px;font-weight:600;margin:0 0 4px}
      .strata-sub{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px}
      .strata-card{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px}
      .strata-section{display:flex;flex-direction:column;gap:10px}
      .strata-section-title{font-size:13px;font-weight:600;margin:0}
      .strata-subtitle{font-size:12px;font-weight:600;margin:4px 0 0;color:var(--dsw-alias-label-secondary)}
      .strata-advanced{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px}
      .strata-segments{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
      .strata-segment{border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:transparent;color:var(--dsw-alias-label-secondary);padding:7px 8px;font:inherit;font-size:12px;cursor:pointer;text-align:center}
      .strata-segment:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .strata-segment[data-active="true"]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary);font-weight:600}
      .strata-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px}
      .strata-cap{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px}
      .strata-cap-body{display:flex;flex-direction:column;gap:6px}
      .strata-cap-input{max-width:220px}
      .strata-cap-why{display:flex;flex-direction:column;gap:4px}
      .strata-cap-why-title{font-weight:600;color:var(--dsw-alias-label-primary)}
      .strata-cap-lines{margin:0;font-size:12px;color:var(--dsw-alias-label-primary)}
      .strata-field{display:flex;flex-direction:column;gap:4px;min-width:0}
      .strata-label{font-size:12px;color:var(--dsw-alias-label-secondary);font-weight:500}
      .strata-input{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:7px 9px;font:inherit;font-size:12px;outline:none}
      .strata-input:focus{border-color:var(--dsw-focus-ring-color);box-shadow:0 0 0 2px var(--dsw-focus-ring-color)}
      .strata-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);margin:0}
      .strata-toggle-row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
      .strata-toggle-copy{display:flex;flex-direction:column;gap:1px;min-width:0}
      .strata-toggle-label{font-size:12px;font-weight:500}
      .strata-toggle{position:relative;flex:0 0 auto;width:34px;height:20px;border-radius:999px;border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-3);padding:0;cursor:pointer}
      .strata-toggle span{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:left .12s}
      .strata-toggle[data-on="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
      .strata-toggle[data-on="true"] span{left:16px;background:var(--dsw-alias-label-primary-foreground)}
      .strata-toggle:disabled{opacity:.5;cursor:default}
      .strata-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .strata-primary,.strata-secondary{border-radius:8px;padding:7px 14px;font:inherit;font-size:12px;font-weight:500;cursor:pointer;border:1px solid transparent}
      .strata-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
      .strata-secondary{background:transparent;color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l2)}
      .strata-primary:disabled,.strata-secondary:disabled{opacity:.5;cursor:default}
      .strata-sm{padding:4px 10px;font-size:11px}
      .strata-savebar{position:sticky;bottom:12px;z-index:6;align-self:center;display:flex;align-items:center;gap:10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);box-shadow:0 8px 30px rgba(0,0,0,.16);border-radius:12px;padding:8px 10px 8px 14px;font-size:12px;max-width:100%;box-sizing:border-box}
      .strata-savebar-text{min-width:0;overflow-wrap:anywhere}
      .strata-savebar .strata-error{margin:0}
      .strata-savebar button{flex:none;white-space:nowrap}
      .strata-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
      .strata-dot.warn{background:var(--dsw-alias-state-warn-primary,#d97706);box-shadow:0 0 0 3px var(--dsw-alias-state-warn-tertiary)}
      .strata-dot.error{background:var(--dsw-alias-state-error-primary);box-shadow:0 0 0 3px var(--dsw-alias-state-warn-tertiary)}
      .strata-ok{color:var(--dsw-alias-state-success-primary);font-size:12px}
      .strata-error{color:var(--dsw-alias-state-error-primary);font-size:12px;margin:0}
      .strata-family{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
      .strata-family-row{display:grid;grid-template-columns:84px minmax(0,1fr);column-gap:12px;align-items:baseline;font-size:12px}
      .strata-family-name{font-weight:500;color:var(--dsw-alias-label-primary);white-space:nowrap}
      .strata-family-status{color:var(--dsw-alias-label-tertiary);min-width:0}
      .strata-family-state{color:var(--dsw-alias-label-secondary);font-weight:500}
      .strata-family-state[data-state="linked"]{color:var(--dsw-alias-label-primary);font-weight:600}
    `

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-strata: dock dictionaries')
      ctx.effect(() => {
        const tagId = 'dsh-strata/dock.css'
        if (typeof document === 'undefined' || document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-strata'
        tag.dataset.pluginCss = tagId
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      }, 'dsh-strata: dock styles')
      // Settings page: only where the host offers config forms, so the dock
      // keeps working on hosts without them.
      ctx.effect(() => ctx.locale.register(SETTINGS_NS, { en: settingsEn, zh: settingsZh }), 'dsh-strata: settings dictionaries')
      ctx.effect(() => {
        const tagId = 'dsh-strata/settings.css'
        if (typeof document === 'undefined' || document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-strata'
        tag.dataset.pluginCss = tagId
        tag.textContent = SETTINGS_CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      }, 'dsh-strata: settings styles')
      const ts = ctx.locale.bind(SETTINGS_NS)
      ctx.inject(['configForms'], (child) => {
        child.slots.inject('plugins.bundle.config', () =>
          child.slots.register(
            { name: 'plugins.bundle.config', key: PKG, locale: SETTINGS_NS },
            () => h(SettingsPage, { ctx: child, t: ts }),
          ),
        )
      })
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'dsh-strata-status', order: -0.5, locale: NS },
          (props) => h(StrataDock, { ctx, t, sessionId: props?.sessionId }),
        ),
      )
    }

    return { inject: ['slots', 'locale'], apply, __test: { pickEvent, eventLabel, eventSentence, kTokens, observe, pushRecent, startDwell, pauseDwell, resumeDwell, dwellActive, dockState, resetLine, resetOnEnter, SHOW_MS, RECENT_MAX, en, zh, settingsEn, settingsZh, normalise, draftProblem, saveOps, capLines, CAP, CapSection, resetOps, DEFAULTS, familyRows, familyTextKey, FamilyCard, FAMILY, SaveBar } }
  },
})
