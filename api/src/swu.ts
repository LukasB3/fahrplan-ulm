import { z } from 'zod'
import { metresBetween, metresFromWay, type Spot } from './geo.js'
import type { Departure, Vehicle, VehicleTrip } from './types.js'
import { UnknownStop, UnknownVehicle, type GetJson } from './upstream.js'

const BASE = 'https://api.swu.de/mobility/v1'
const TRAM = 1

// SWU leaves fields out or sends null while a trip has no vehicle yet, so
// only what a departure cannot do without is required.
const departure = z.object({
  RouteName: z.string().min(1),
  DepartureTimeScheduled: z.iso.datetime({ offset: true }),
  DepartureTimeActual: z.iso.datetime({ offset: true }).nullish(),
  DepartureDirectionText: z.string().nullish(),
  PlatformName: z.string().nullish(),
  StopPointCode: z.string().nullish(),
  VehicleNumber: z.number().int().nullish(),
  VehicleCategory: z.number().int().nullish(),
})

// SWU answers errors with status 200 and says what happened in `State`.
const passage = z.object({ StopPassage: z.object({ State: z.string(), DepartureData: z.array(z.unknown()).optional() }) })

const stopList = z.object({ StopAttributes: z.object({ StopData: z.array(z.unknown()) }) })

const listedStop = z.object({
  StopNumber: z.number().int(),
  StopName: z.string().min(1),
  StopCoordinates: z.object({ Latitude: z.number(), Longitude: z.number() }),
  StopPoints: z.array(z.object({ StopPointCode: z.string().nullish() })).nullish(),
})

const iso = (time: string) => new Date(time).toISOString()

// The items of a list that are as expected. One item SWU got wrong must not cost the whole list.
const valid = <T>(items: unknown[] | null | undefined, expected: z.ZodType<T>): T[] =>
  (items ?? []).flatMap((item) => {
    const parsed = expected.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })

export const swuDepartures = async (getJson: GetJson, stop: number, limit: number): Promise<Departure[]> => {
  const { StopPassage: answer } = passage.parse(await getJson(`${BASE}/stop/passage/Departures?StopNumber=${stop}&Limit=${limit}`))
  if (answer.State === 'no stop found') throw new UnknownStop(`SWU has no stop ${stop}`)
  // A stop where nothing leaves in the next hours, at night for one: an empty board, not a failure.
  if (answer.State === 'no departures found') return []
  if (answer.State !== 'ok') throw new Error(`SWU answered "${answer.State}"`)
  return valid(answer.DepartureData, departure).map((entry) => ({
    line: entry.RouteName,
    mode: entry.VehicleCategory === TRAM || (entry.VehicleCategory == null && ['1', '2'].includes(entry.RouteName)) ? 'tram' : 'bus',
    destination: entry.DepartureDirectionText ?? '',
    platform: entry.PlatformName ?? null,
    planned: iso(entry.DepartureTimeScheduled),
    expected: entry.DepartureTimeActual ? iso(entry.DepartureTimeActual) : null,
    vehicle: entry.VehicleNumber ?? null,
    platformId: entry.StopPointCode ?? null,
  }))
}

// "de:08421:1008:1:2" is a platform; its first three parts are the stop at DING.
const dhidOf = (platform: string) => /^(de:\d+:\d+)(?::|$)/.exec(platform)?.[1]

export type SwuStop = { number: number; name: string; dhid: string; lat: number; lon: number }

// The stops passengers use, each with its id at DING. SWU's and DING's stop
// numbers differ for some stops, so the id is read from the platforms and
// never built from the number. Stops without such an id are left out.
export const swuStops = async (getJson: GetJson): Promise<SwuStop[]> => {
  const { StopAttributes } = stopList.parse(await getJson(`${BASE}/stop/attributes/BaseData?ContentScope=extended`))
  return valid(StopAttributes.StopData, listedStop).flatMap((stop): SwuStop[] => {
    const dhid = (stop.StopPoints ?? []).map((point) => dhidOf(point.StopPointCode ?? '')).find((id) => id !== undefined)
    return dhid ? [{ number: stop.StopNumber, name: stop.StopName, dhid, lat: stop.StopCoordinates.Latitude, lon: stop.StopCoordinates.Longitude }] : []
  })
}

// --- Lines ------------------------------------------------------------------------

const routeList = z.object({ RouteAttributes: z.object({ RouteData: z.array(z.unknown()) }) })
const listedRoute = z.object({ RouteNumber: z.number().int(), RouteName: z.string() })

// What SWU's route numbers are called on the vehicle: 5 is "5", 901 is "N1".
// Routes without a real name, which are depot and special trips, are left out.
export const swuRouteNames = async (getJson: GetJson): Promise<Map<number, string>> => {
  const { RouteAttributes } = routeList.parse(await getJson(`${BASE}/route/attributes/BaseData`))
  return new Map(
    valid(RouteAttributes.RouteData, listedRoute)
      .filter((route) => /[A-Za-z0-9]/.test(route.RouteName))
      .map((route) => [route.RouteNumber, route.RouteName]),
  )
}

// --- Vehicles, from the public list --------------------------------------------------

const moment = z.iso.datetime({ offset: true })
const vehicleList = z.object({ VehicleTrip: z.object({ CurrentTimestamp: moment.nullish().catch(undefined), TripData: z.array(z.unknown()).optional() }) })

// A vehicle between trips is listed without position or route; only what is on a trip is shown.
// SWU also lists a vehicle that way once its last report is two minutes old.
const movingVehicle = z.object({
  VehicleNumber: z.number().int(),
  VehicleCategory: z.number().int().nullish(),
  IsActive: z.literal(true),
  PositionData: z.object({ Latitude: z.number(), Longitude: z.number(), Bearing: z.number().nullish() }),
  TimeData: z.object({ Deviation: z.number().nullish(), ReferenceTime: moment.nullish().catch(undefined) }).nullish(),
  JourneyData: z.object({ RouteNumber: z.number().int(), DepartureDirectionText: z.string().nullish() }),
})

// A vehicle and when it last reported where it is, by this server's clock.
export type Sighting = { vehicle: Vehicle; seen: number }

export const swuVehicles = async (getJson: GetJson, lineOf: (route: number) => string | undefined, timeoutMs?: number): Promise<Sighting[]> => {
  const { VehicleTrip: answer } = vehicleList.parse(await getJson(`${BASE}/vehicle/trip/Trip`, timeoutMs))
  const now = Date.now()
  // SWU says how old a report is by its own clock; that age is what counts here.
  const asked = answer.CurrentTimestamp ? Date.parse(answer.CurrentTimestamp) : now
  return valid(answer.TripData, movingVehicle).flatMap((vehicle): Sighting[] => {
    const line = lineOf(vehicle.JourneyData.RouteNumber)
    if (!line) return []
    const reported = vehicle.TimeData?.ReferenceTime ? Date.parse(vehicle.TimeData.ReferenceTime) : asked
    return [
      {
        seen: now - Math.max(0, asked - reported),
        vehicle: {
          id: vehicle.VehicleNumber,
          line,
          mode: vehicle.VehicleCategory === TRAM ? 'tram' : 'bus',
          lat: vehicle.PositionData.Latitude,
          lon: vehicle.PositionData.Longitude,
          bearing: vehicle.PositionData.Bearing ?? 0,
          // SWU counts the other way round: its deviation is negative for a vehicle behind the
          // timetable (checked against the times of the stops ahead, 2026-11-19).
          delaySeconds: -(vehicle.TimeData?.Deviation ?? 0) || 0,
          destination: vehicle.JourneyData.DepartureDirectionText ?? '',
        },
      },
    ]
  })
}

// --- Vehicles, as SWU's own live map gets them ---------------------------------------
//
// echtzeit.swu.de, SWU's live map, asks this address. It is not part of SWU's open data and is
// described nowhere: it can change or go away without notice, and whoever uses it has the public
// list above to fall back on. Measured on 2026-12-12: a new position for every vehicle once a
// minute, and a vehicle on a trip is never left out, while the public list hands out only every
// fifth of these positions and lists no vehicle for three minutes of five.
const MAP_FEED = 'https://echtzeit.swu.de/json/echtzjs.php?src=gps'

// A parked vehicle is listed with `aktiv: "false"`, an empty line and the depot's position as text.
const vehicleOnMap = z.object({
  Fzg: z.coerce.number().int().positive(),
  Typ: z.string().nullish(),
  // SWU's route number, as in the public list: 901 for N1.
  Linie: z.coerce.number().int().positive(),
  Zielschild: z.string().nullish(),
  lat: z.number(),
  lng: z.number(),
  Abweichung: z.string().nullish(),
  aktiv: z.literal('true'),
})

// "+ 02:40" is two minutes forty behind the timetable, "- 00:30" half a minute ahead of it
// (checked against the public list's deviations, 2026-12-12).
const behind = (text: string | null | undefined) => {
  const [, sign, minutes, seconds] = /^\s*([+-])?\s*(\d+):(\d\d)\s*$/.exec(text ?? '') ?? []
  return minutes && seconds ? (sign === '-' ? -1 : 1) * (Number(minutes) * 60 + Number(seconds)) || 0 : 0
}

// The feed says neither which way a vehicle is heading nor when it reported: both are for the one who keeps asking to tell.
export type Spotted = Omit<Vehicle, 'bearing'>

export const swuMapVehicles = async (getJson: GetJson, lineOf: (route: number) => string | undefined, timeoutMs?: number): Promise<Spotted[]> =>
  valid(z.array(z.unknown()).parse(await getJson(MAP_FEED, timeoutMs)), vehicleOnMap).flatMap((vehicle): Spotted[] => {
    const line = lineOf(vehicle.Linie)
    if (!line) return []
    return [{ id: vehicle.Fzg, line, mode: vehicle.Typ === 'Strab' ? 'tram' : 'bus', lat: vehicle.lat, lon: vehicle.lng, delaySeconds: behind(vehicle.Abweichung), destination: vehicle.Zielschild ?? '' }]
  })

// --- A vehicle's trip ----------------------------------------------------------------

// For a vehicle between two trips SWU answers "no Passage found" and fills every field with an empty text.
const passageAnswer = z.object({
  VehiclePassage: z.object({ State: z.string(), VehicleCategory: z.number().int().nullish().catch(undefined), RouteName: z.string().nullish(), PassageData: z.array(z.unknown()).optional() }),
})

const call = z.object({
  StopName: z.string(),
  StopCode: z.string(),
  StopNumber: z.number().int().nullish(),
  StopPointCode: z.string().nullish(),
  ArrivalTimeScheduled: z.iso.datetime({ offset: true }),
  ArrivalTimeActual: z.iso.datetime({ offset: true }).nullish(),
  ArrivalCountdown: z.number().nullish(),
})

// A stop as both of SWU's places name it: by its name, its platform ("de:08421:1072:0:11") and SWU's number of the stop.
type StopRef = { name: string; platform: string | null; number: number | null }

// The stops a vehicle still has ahead on this trip, as far as SWU lists them, and the last stop
// of that list. The way the vehicle takes, and the stops SWU leaves out, are asked for apart from them.
export type TripStops = Omit<VehicleTrip, 'track' | 'guessed' | 'later'> & { last: StopRef | undefined }

export const swuVehicleTrip = async (getJson: GetJson, vehicle: number): Promise<TripStops> => {
  const passage = passageAnswer.parse(await getJson(`${BASE}/vehicle/trip/Passage?VehicleNumber=${vehicle}`)).VehiclePassage
  if (passage.State !== 'ok' || !passage.RouteName) throw new UnknownVehicle(`SWU has no trip for vehicle ${vehicle}`)
  const calls = valid(passage.PassageData, call)
  const last = calls.at(-1)
  return {
    last: last && { name: last.StopName, platform: last.StopPointCode ?? null, number: last.StopNumber ?? null },
    id: vehicle,
    line: passage.RouteName,
    mode: passage.VehicleCategory === TRAM ? 'tram' : 'bus',
    destination: last?.StopName ?? '',
    stops: calls
      .filter((stop) => (stop.ArrivalCountdown ?? 0) >= 0)
      .map((stop) => ({ name: stop.StopName, code: stop.StopCode, planned: iso(stop.ArrivalTimeScheduled), expected: stop.ArrivalTimeActual ? iso(stop.ArrivalTimeActual) : null })),
  }
}

// --- The way a vehicle takes ---------------------------------------------------------
//
// Asked at two places, as the positions are:
// - SWU's own live map draws a vehicle's way from an address of its own. Like the map's feed it is
//   not part of SWU's open data and may change or go away without notice. It is the way the
//   vehicle really takes, diversions included.
// - The public API's track. Since December 2026 there is none in its answers ("no Passage found",
//   or an empty list). It is asked when the map has no way, in case SWU repairs it.
// The timetable feed has a shape for every trip as well, but only the regular one: on 2026-12-17,
// 24 of 62 vehicles were on a way with stops that their line does not have in the timetable.
const MAP_WAY = 'https://echtzeit.swu.de/api/TDI/Pattern'

type Way = Pick<VehicleTrip, 'track' | 'guessed'>
// The way, and the trip's stops from the first to the last as SWU's map lists them with it, each
// with the place of its platform. Without stops when the public API stood in.
export type TripWay = Way & { stops: (StopRef & Spot)[] }

// A point of a way, and whether the piece that ends at it is a guess: a straight line where SWU names no way.
type Step = Spot & { guessed: boolean }
const guess = (spot: Spot): Step => ({ ...spot, guessed: true })

// SWU's ways have holes: where it has no way from one stop to the next, the next point is simply
// the next stop, up to seven kilometres on (measured 2026-12-17). Where SWU knows the way its
// points are 16 metres apart in the middle, and only one piece in a thousand is longer than this.
const LEAP_METRES = 300
const leap = (from: Spot, to: Spot) => metresBetween(from, to) > LEAP_METRES
const steps = (way: Spot[]): Step[] => way.map((spot, index) => ({ ...spot, guessed: index > 0 && leap(way[index - 1]!, spot) }))

// A coordinate, as a number or written out. An empty one is none.
const degrees = z.coerce.number().refine((value) => value !== 0)
const wayPoint = z.object({ Lat: degrees, Lng: degrees }).transform((point): Spot => ({ lat: point.Lat, lon: point.Lng }))
const stopOnWay = z
  .object({ StopName: z.string().nullish(), StopNumber: z.number().int().nullish(), StopPointNumber: z.string().nullish(), PlatformLatitude: degrees, PlatformLongitude: degrees })
  .transform((stop): Spot & StopRef => ({ lat: stop.PlatformLatitude, lon: stop.PlatformLongitude, name: stop.StopName ?? '', number: stop.StopNumber ?? null, platform: stop.StopPointNumber ?? null }))
const listed = z.object({ Data: z.array(z.unknown()) }).nullish()
// For a vehicle without a trip the answer has neither way nor stops, only a `State` that says so.
const wayOnMap = z.object({ Pattern: z.object({ Lane: listed, StopPoints: listed }) })

const patternAnswer = z.object({ VehiclePattern: z.object({ PatternData: z.object({ TrackPoints: z.array(z.object({ Latitude: z.number(), Longitude: z.number() })).nullish() }).nullish() }) })

// A stop further from the way than this is not on it. A stop the way passes is 25 metres from it at most.
const OFF_WAY_METRES = 60

// SWU's way begins at the second stop of a trip and ends at the last but one, as a rule: the
// pieces to the stops at both ends are missing. Where those stops are is known, so the way goes
// straight on to them, as a guess: a way that ends short of the vehicle standing at its last
// stop is further from the truth.
const withEnds = (way: Step[], stops: Spot[]): Step[] => {
  const onWay = (stop: Spot) => metresFromWay(stop, way) <= OFF_WAY_METRES
  const first = stops.findIndex(onWay)
  // Stops of which none is on the way belong to another trip.
  if (first < 0) return way
  const before = stops.slice(0, first).map(guess)
  const after = stops.slice(stops.findLastIndex(onWay) + 1).map(guess)
  return [...before, ...(before.length ? [guess(way[0]!), ...way.slice(1)] : way), ...after]
}

// A hole cuts SWU's way into pieces.
const pieces = (way: Spot[]): Spot[][] => {
  const cut: Spot[][] = []
  for (const [index, spot] of way.entries()) {
    if (index > 0 && !leap(way[index - 1]!, spot)) cut.at(-1)!.push(spot)
    else cut.push([spot])
  }
  return cut
}
const passes = (piece: Spot[], stop: Spot) => metresFromWay(stop, piece) <= OFF_WAY_METRES

// SWU does not always list the pieces in the order the vehicle drives them: for a bus that left
// out two villages of its line, the pieces of the short cut came first and the regular way after
// them, which joined them with straight lines of seven kilometres across the town (line 11,
// 2026-12-17). Each piece runs the right way round. So they are put in a row: first the piece
// with the earliest stop of the trip on it, then after each the one that begins nearest to where
// it ended. On a ring the way comes back to that stop, and the piece that begins there is the
// first. Without a stop of this trip on the way, SWU's first piece stays the first.
const inTripOrder = (listed: Spot[][], stops: Spot[]): Spot[][] => {
  const left = [...listed]
  const first = stops.find((stop) => left.some((piece) => passes(piece, stop)))
  let from = first ?? left[0]![0]!
  let among = first ? left.filter((piece) => passes(piece, first)) : left.slice(0, 1)
  const ordered: Spot[][] = []
  while (left.length) {
    const next = among.reduce((nearest, piece) => (metresBetween(from, piece[0]!) < metresBetween(from, nearest[0]!) ? piece : nearest))
    left.splice(left.indexOf(next), 1)
    ordered.push(next)
    from = next.at(-1)!
    among = left
  }
  return ordered
}

// SWU's way can hold more than the trip: for a bus of line 12 that began its trip half way along
// the line, at Am Hohen Rain, the way began with two pieces of the line before that stop, seven
// kilometres to the south, and a tram of line 4 from Örlinger Straße likewise (2026-12-17). A
// piece before the first one that passes a stop of the trip, or after the last one that does, is
// not part of the trip.
const ofTheTrip = (ordered: Spot[][], stops: Spot[]): Spot[][] => {
  const onTrip = (piece: Spot[]) => stops.some((stop) => passes(piece, stop))
  const first = ordered.findIndex(onTrip)
  return first < 0 ? ordered : ordered.slice(first, ordered.findLastIndex(onTrip) + 1)
}

// The metres of a way that are a guess.
const guessedMetres = (way: Step[]) => way.reduce((metres, step, index) => (index > 0 && step.guessed ? metres + metresBetween(way[index - 1]!, step) : metres), 0)

// The row is not always the better order. Where a hole is wider than the distance to the piece
// after the next hole, the row goes on with that piece and hangs the one it left out on the end:
// a bus of line 14 was drawn 1.5 kilometres back from its last stop but one and 1.6 kilometres
// forth again, while SWU's order was right and had a hole of 925 metres (2026-12-17, for a minute
// as the trip began). So both orders are finished, and the one with less to guess is the way,
// SWU's where they are level. Only then is left out what is not part of the trip: done first,
// SWU's order could win by losing a piece that belongs between two stops and merely stands at the
// wrong end of the list.
const mapWay = async (getJson: GetJson, vehicle: number): Promise<{ way: Step[]; stops: TripWay['stops'] }> => {
  const { Lane, StopPoints } = wayOnMap.parse(await getJson(`${MAP_WAY}?VehicleNumber=${vehicle}&Pattern=CarriageWay`)).Pattern
  const way = valid(Lane?.Data, wayPoint)
  const stops = valid(StopPoints?.Data, stopOnWay)
  if (way.length < 2) return { way: [], stops }
  const finished = (ordered: Spot[][]) => withEnds(steps(ordered.flat()), stops)
  const asListed = pieces(way)
  const inARow = inTripOrder(asListed, stops)
  const ordered = guessedMetres(finished(inARow)) < guessedMetres(finished(asListed)) ? inARow : asListed
  return { way: finished(ofTheTrip(ordered, stops)), stops }
}

const publicTrack = async (getJson: GetJson, vehicle: number): Promise<Step[]> =>
  steps((patternAnswer.parse(await getJson(`${BASE}/vehicle/trip/Pattern?VehicleNumber=${vehicle}&ContentScope=Track`)).VehiclePattern.PatternData?.TrackPoints ?? []).map((point) => ({ lat: point.Latitude, lon: point.Longitude })))

const NO_WAY: Way = { track: [], guessed: [] }
// A metre is all a map can show.
const toTheMetre = (degrees: number) => Math.round(degrees * 1e5) / 1e5

// The way as it is sent: to the metre, and without the points SWU lists twice in a row.
const drawn = (way: Step[]): Way => {
  const track: Way['track'] = []
  const guessed: number[] = []
  for (const step of way) {
    const point: Way['track'][number] = [toTheMetre(step.lat), toTheMetre(step.lon)]
    const before = track.at(-1)
    if (before?.[0] === point[0] && before[1] === point[1]) continue
    if (before && step.guessed) guessed.push(track.length - 1)
    track.push(point)
  }
  return track.length > 1 ? { track, guessed } : NO_WAY
}

// The way a vehicle takes on its trip, from its first stop to its last, which pieces of it are
// guesses, and the stops along it. Empty when SWU knows none. It fails only when SWU's map could
// not be asked and the public API has no track either: whoever remembers the way of a moment ago
// is better off with that.
export const swuVehicleWay = async (getJson: GetJson, vehicle: number): Promise<TripWay> => {
  const onMap = await mapWay(getJson, vehicle).catch((problem: unknown) => new Error(`SWU's map gave no way for vehicle ${vehicle}`, { cause: problem }))
  const stops = onMap instanceof Error ? [] : onMap.stops
  if (!(onMap instanceof Error) && onMap.way.length > 1) return { ...drawn(onMap.way), stops }
  const track = await publicTrack(getJson, vehicle).catch((): Step[] => [])
  if (track.length > 1) return { ...drawn(track), stops }
  if (onMap instanceof Error) throw onMap
  return { ...NO_WAY, stops }
}

// On many lines SWU's list of a trip's stops ends one stop early since December 2026: the last
// stop, which has no time anywhere at SWU, is missing. The map's way names every stop of the
// trip. These are the ones after the last stop of the list, in the order the vehicle reaches them.
// A stop is named once, also where the way goes on to another platform of it (where the bus waits).
// A vehicle that has just turned round can come with the list of one trip and the way of the
// other. The stop is then not on the way, or, in a turning loop that both trips use, it is the
// way's first stop: more stops after it than SWU ever leaves out say so, and none is added.
const LEFT_OUT_AT_MOST = 2
const sameStop = (one: StopRef, other: StopRef) => (one.number !== null && one.number === other.number) || one.name === other.name

export const stopsBeyond = (last: StopRef | undefined, stops: StopRef[]): VehicleTrip['later'] => {
  if (!last) return []
  const byPlatform = last.platform === null ? -1 : stops.findLastIndex((stop) => stop.platform === last.platform)
  const at = byPlatform >= 0 || last.number === null ? byPlatform : stops.findLastIndex((stop) => stop.number === last.number)
  if (at < 0) return []
  const beyond: StopRef[] = []
  for (const stop of stops.slice(at + 1)) if (stop.name && !sameStop(stop, beyond.at(-1) ?? last)) beyond.push(stop)
  return beyond.length > LEFT_OUT_AT_MOST ? [] : beyond.map(({ name }) => ({ name }))
}
