import { cached } from './cache.js'
import { headingFrom, metresBetween, type Spot } from './geo.js'
import type { StopDirectory } from './stops.js'
import { type Sighting, stopsBeyond, swuMapVehicles, swuVehicles, swuVehicleTrip, swuVehicleWay, type TripWay } from './swu.js'
import type { Vehicles, VehicleTrip } from './types.js'
import type { GetJson } from './upstream.js'

// Where SWU's vehicles are is asked for every 15 seconds around the clock, whether a map is open
// or not: a map is answered from memory at once. There are two places to ask (measured 2026-12-12):
// - SWU's own live map gets a new position of every vehicle once a minute and never leaves out one
//   that is on a trip. It is asked first. It is not part of SWU's open data and may change or go
//   away without notice.
// - SWU's public list hands out new positions only every five minutes since November 2026 and
//   lists every vehicle as parked once its report is two minutes old: for three minutes of five
//   it is empty. It stands in while the map's feed fails or has gone quiet, and what was seen
//   last then bridges its empty minutes (see KEEP_MS).
const ASK_EVERY_MS = 15_000
// SWU's list takes 5 to 20 seconds at times. After an answer SWU is left alone for at least this long.
const REST_MS = 5_000
const SWU_TIMEOUT_MS = 30_000
// The map's feed answers within a second. When it does not, the public list is asked without a long wait.
const FEED_TIMEOUT_MS = 10_000
// The map's feed has gone quiet when nothing in it has changed for this long: two of its minutes
// and a half. The public list is then asked as well.
const QUIET_MS = 150_000
// A public list whose newest report is older than this has stalled: SWU has had no news from its vehicles ...
const STALLED_MS = 60_000
// ... and for this long a vehicle then stays where it was last reported.
const KEEP_MS = 7 * 60_000
// The way of a trip stays as it is while the trip lasts: SWU is asked for it once in this time,
// not with every look at the stops. A vehicle that has turned round shows its old way that long at most.
const WAY_FRESH_MS = 60_000
// A vehicle this near to the last stop of its way, with no stop ahead of it, has arrived there.
const ARRIVED_METRES = 50
const HOUR_MS = 3_600_000
// A vehicle has to have come this far for the way it came to say where it is heading ...
const MOVED_METRES = 20
// ... and further than this in a minute it was not driving: it is on another trip, somewhere else.
const LEAP_METRES = 2_500

type Deps = {
  getJson: GetJson
  stops: Pick<StopDirectory, 'lineOf'>
  log?: (problem: unknown) => void
  // Gets a line an hour on what SWU's positions did.
  note?: (line: string) => void
}

// SWU's map feed, asked again and again. It names neither the time of a position nor a heading:
// the time is when the feed last showed something new, and a vehicle is heading the way it came.
const mapFeed = (getJson: GetJson, lineOf: (route: number) => string | undefined) => {
  let picture: string | undefined
  let changed = 0
  // Where each vehicle was when its heading was last taken.
  const came = new Map<number, Spot & { bearing: number | null }>()

  return async (): Promise<{ sightings: Sighting[]; changed: number }> => {
    const spotted = await swuMapVehicles(getJson, lineOf, FEED_TIMEOUT_MS)
    const drawn = JSON.stringify(spotted)
    if (drawn !== picture) {
      picture = drawn
      changed = Date.now()
    }
    const onTrip = new Set(spotted.map((one) => one.id))
    for (const id of came.keys()) if (!onTrip.has(id)) came.delete(id)
    const sightings = spotted.map((one) => {
      const from = came.get(one.id)
      const moved = from ? metresBetween(from, one) : 0
      // Standing or creeping, it keeps the heading it had.
      const bearing = !from ? null : moved < MOVED_METRES ? from.bearing : moved > LEAP_METRES ? null : headingFrom(from, one)
      if (!from || moved >= MOVED_METRES) came.set(one.id, { lat: one.lat, lon: one.lon, bearing })
      return { seen: changed, vehicle: { ...one, bearing } }
    })
    return { sightings, changed }
  }
}

// One line an hour on SWU's positions: how slow SWU was, how often it did not answer at all, how
// often the map's feed failed and how long the vehicles went without a single new position.
// Read it in the journal when the map is in doubt: it tells SWU's silences from faults of our own.
const feedJournal = (note: (line: string) => void) => {
  const begin = (now: number) => ({ began: now, asked: 0, failed: 0, feedFailed: 0, slowestMs: 0, most: 0, quietMs: 0 })
  let hour = begin(Date.now())
  // The newest report seen so far.
  let newest = Date.now()
  const seconds = (ms: number) => Math.round(ms / 1_000)

  // `shown` is what the round left on the map, missing when SWU did not answer at all.
  return (tookMs: number, shown: Sighting[] | undefined, feedFailed: boolean) => {
    const now = Date.now()
    hour.asked++
    hour.slowestMs = Math.max(hour.slowestMs, tookMs)
    if (!shown) hour.failed++
    else hour.most = Math.max(hour.most, shown.length)
    if (feedFailed) hour.feedFailed++
    const report = Math.max(0, ...(shown ?? []).map((one) => one.seen))
    // The same report is a second older or younger from list to list, by the rounding of SWU's clock.
    if (report > newest + 2_000) {
      hour.quietMs = Math.max(hour.quietMs, report - newest)
      newest = report
    }
    if (now - hour.began < HOUR_MS) return
    const quiet = seconds(Math.max(hour.quietMs, now - newest))
    note(
      `SWU's vehicles in the last hour: asked ${hour.asked} times, ${hour.failed} without an answer, ${hour.feedFailed} without the map's feed, slowest answer ${seconds(hour.slowestMs)} s, up to ${hour.most} vehicles, longest without a new position ${quiet} s`,
    )
    hour = begin(now)
  }
}

// Where SWU's vehicles are. Asks SWU from the moment it exists, so the stop directory has to know the lines by then.
export const vehicleBoard = ({ getJson, stops, log = () => {}, note = () => {} }: Deps) => {
  const known = new Map<number, Sighting>()
  // When SWU last answered, and what went wrong since.
  let answered = 0
  let problem: unknown
  // Whether the map's feed failed when it was last asked: its first failure is worth a line in the log.
  let feedDown = false
  const journal = feedJournal(note)
  const onMap = mapFeed(getJson, stops.lineOf)

  // The map's feed lists every vehicle that is on a trip: what it says is all there is.
  const show = (sightings: Sighting[]) => {
    known.clear()
    for (const one of sightings) known.set(one.vehicle.id, one)
  }

  // The public list, standing in.
  const take = (sightings: Sighting[]) => {
    const now = Date.now()
    // A list with news in it is the truth: a vehicle it leaves out has ended its trip.
    // A list without news says nothing about the vehicles it has dropped, and nothing new about the others.
    if (sightings.some((one) => now - one.seen < STALLED_MS)) known.clear()
    for (const one of sightings) if (one.seen >= (known.get(one.vehicle.id)?.seen ?? 0)) known.set(one.vehicle.id, one)
  }

  const ask = async () => {
    const began = Date.now()
    const feed = await onMap().catch((failure: unknown) => {
      if (!feedDown) log(new Error("SWU's map feed failed, the public list stands in", { cause: failure }))
      feedDown = true
      return undefined
    })
    if (feed) feedDown = false
    // A feed in which nothing changes is no proof that nothing moves: the public list, which names
    // the time of every report, then has the say. At night, with no vehicle out, it is asked in vain.
    const lively = feed !== undefined && Date.now() - feed.changed <= QUIET_MS
    if (lively) show(feed.sightings)
    const listed = lively
      ? undefined
      : await swuVehicles(getJson, stops.lineOf, SWU_TIMEOUT_MS).catch((failure: unknown) => {
          // The first failure after an answer is worth a line in the log; the following ones are the same story.
          if (!feed && problem === undefined) log(failure)
          if (!feed) problem = failure
          return undefined
        })
    if (listed) take(listed)
    if (feed || listed) {
      answered = Date.now()
      problem = undefined
    }
    journal(Date.now() - began, lively ? feed.sightings : (listed ?? feed?.sightings), !feed)
  }

  // One question at a time, around the clock. Until SWU's first answer there is one on its way to wait for.
  let first: Promise<void> | undefined
  const keepAsking = () => {
    const began = Date.now()
    const asking = ask().then(() => {
      first = undefined
      setTimeout(keepAsking, Math.max(REST_MS, ASK_EVERY_MS - (Date.now() - began))).unref()
    })
    if (!answered) first = asking
  }
  keepAsking()

  // What is known of a vehicle is worth nothing once it is this old.
  const forget = () => {
    const now = Date.now()
    for (const [id, one] of known) if (now - one.seen > KEEP_MS) known.delete(id)
  }

  // SWU knows no trip for a vehicle at times: its last one is shown as long as the vehicle is.
  const trips = cached((vehicle) => swuVehicleTrip(getJson, Number(vehicle)), { freshMs: 10_000, staleMs: KEEP_MS, max: 300 })
  const ways = cached((vehicle) => swuVehicleWay(getJson, Number(vehicle)), { freshMs: WAY_FRESH_MS, staleMs: KEEP_MS, max: 300 })

  return {
    // Always from memory. Only a map opened right after a start of the server waits, for SWU's first answer.
    all: async (): Promise<Vehicles> => {
      await first
      const now = Date.now()
      if (now - answered > KEEP_MS) throw problem ?? new Error('SWU has not answered')
      forget()
      const sightings = [...known.values()]
      return {
        now: new Date(now).toISOString(),
        asOf: sightings.length ? new Date(Math.max(...sightings.map((one) => one.seen))).toISOString() : null,
        vehicles: sightings.map((one) => one.vehicle),
      }
    },
    trip: async (vehicle: number): Promise<VehicleTrip> => {
      const [listed, onWay] = await Promise.all([
        trips(String(vehicle)),
        // The way is a nicety: the stops are shown without it too.
        ways(String(vehicle)).then(
          (answer) => answer.value,
          (): TripWay => ({ track: [], guessed: [], stops: [] }),
        ),
      ])
      const { last, ...trip } = listed.value
      const { stops, ...way } = onWay
      // SWU goes on naming a trip while the vehicle waits at its end: no stop is left then.
      const at = known.get(vehicle)?.vehicle
      const end = stops.at(-1)
      const arrived = trip.stops.length === 0 && at !== undefined && end !== undefined && metresBetween(at, end) <= ARRIVED_METRES
      const beyond = stopsBeyond(last, stops)
      // Where the trip ends is the last stop there is, timed or not.
      return { ...trip, destination: beyond.at(-1)?.name ?? trip.destination, later: arrived ? [] : beyond, ...way }
    },
  }
}

export type VehicleBoard = ReturnType<typeof vehicleBoard>
