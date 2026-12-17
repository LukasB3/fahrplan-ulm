import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stopsBeyond, swuMapVehicles, swuVehicles, swuVehicleTrip, swuVehicleWay } from '../src/swu.js'
import { UnknownVehicle, type GetJson } from '../src/upstream.js'
import { vehicleBoard } from '../src/vehicles.js'

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
const lineOf = (route: number) => (route < 200 ? String(route) : undefined)

describe('vehicles, as recorded', () => {
  it('are the ones on a trip, with position, heading, delay and line', async () => {
    const sightings = await swuVehicles(() => Promise.resolve(fixture('swu-vehicles')), lineOf)
    // Of five in the list one is parked and one has no route.
    expect(sightings.map((one) => one.vehicle.id)).toEqual([47, 52, 53])
    expect(sightings[0]!.vehicle).toMatchObject({ line: '1', mode: 'tram', destination: 'Söflingen', bearing: 260 })
    expect(sightings[0]!.vehicle.lat).toBeCloseTo(48.40196, 4)
  })

  it('are late where SWU gives a negative deviation, and early where a positive one', async () => {
    const sightings = await swuVehicles(() => Promise.resolve(fixture('swu-vehicles')), lineOf)
    // Recorded: 47 with a deviation of 20, 52 with -10.
    expect(sightings.map((one) => one.vehicle.delaySeconds).slice(0, 2)).toEqual([-20, 10])
  })

  it('were seen as long ago as SWU says by its own clock', async () => {
    const before = Date.now()
    const sightings = await swuVehicles(() => Promise.resolve(fixture('swu-vehicles')), lineOf)
    // Recorded at 14:35:48 with a report of 14:35:39.
    expect(before - sightings[0]!.seen).toBeLessThanOrEqual(9_000)
    expect(Date.now() - sightings[0]!.seen).toBeGreaterThanOrEqual(9_000)
  })

  it('leave out routes that have no name', async () => {
    expect(await swuVehicles(() => Promise.resolve(fixture('swu-vehicles')), () => undefined)).toEqual([])
  })
})

describe("vehicles on SWU's own map, as recorded", () => {
  const recorded: GetJson = () => Promise.resolve(fixture('swu-map-vehicles'))

  it('are the ones on a trip, with position, line and destination', async () => {
    const spotted = await swuMapVehicles(recorded, lineOf)
    // Of six in the recording two are parked, one of them the rail grinder.
    expect(spotted.map((one) => one.id)).toEqual([41, 47, 54, 107])
    expect(spotted[1]).toMatchObject({ line: '1', mode: 'tram', destination: 'Böfingen' })
    expect(spotted[3]).toMatchObject({ line: '5', mode: 'bus', destination: 'Ludwigsfeld' })
    expect(spotted[0]!.lat).toBeCloseTo(48.38569, 4)
    expect(spotted[0]!.lon).toBeCloseTo(9.96571, 4)
  })

  it('are late by what the map writes with a plus, and early with a minus', async () => {
    // Recorded: "00:00", "- 01:50", "+ 02:40", "+ 04:50".
    expect((await swuMapVehicles(recorded, lineOf)).map((one) => one.delaySeconds)).toEqual([0, -110, 160, 290])
  })

  it('leave out routes that have no name', async () => {
    expect(await swuMapVehicles(recorded, () => undefined)).toEqual([])
  })

  it('fail when the address answers with something else than a list', async () => {
    await expect(swuMapVehicles(() => Promise.resolve({ error: 'gone' }), lineOf)).rejects.toThrow()
  })
})

describe("a vehicle's trip, as recorded", () => {
  it('lists the stops still ahead', async () => {
    const trip = await swuVehicleTrip(() => Promise.resolve(fixture('swu-passage')), 47)
    expect(trip).toMatchObject({ id: 47, line: '1', mode: 'tram', destination: 'Söflingen' })
    // The first two stops in the recording are behind the tram.
    expect(trip.stops.map((stop) => stop.name)).toEqual(['Königstraße', 'Sonnenstraße', 'Söflingen'])
    expect(trip.stops[0]!.planned).toMatch(/^2026-11-15T\d\d:\d\d:00\.000Z$/)
    // The last stop of SWU's list, by which the stops after it are found on the way.
    expect(trip.last).toEqual({ name: 'Söflingen', platform: 'de:08421:1300:1:11', number: 1300 })
  })

  it('reports a vehicle that is on no trip', async () => {
    await expect(swuVehicleTrip(() => Promise.resolve({ VehiclePassage: { State: 'no vehicle found' } }), 1)).rejects.toBeInstanceOf(UnknownVehicle)
    // As SWU answered for bus 452 between two trips on 2026-12-17.
    const between = { VehiclePassage: { ServiceCategory: 'Passage', Range: 'All', VehicleNumber: '', VehicleCategory: '', RouteNumber: '', RouteName: '', OrderedBy: '', State: 'no Passage found' } }
    await expect(swuVehicleTrip(() => Promise.resolve(between), 452)).rejects.toBeInstanceOf(UnknownVehicle)
  })
})

describe('the way a vehicle takes, as recorded', () => {
  const onMap = (url: string) => url.includes('echtzeit.swu.de')
  // What the two places answer for a vehicle they know no way for.
  const noWayOnMap = { Pattern: { State: 'No CarriageWay found!', Type: 'Vehicle', Pattern: 'CarriageWay', VehicleNumber: 45 } }
  const noTrack = { VehiclePattern: { ContentScope: 'Track', VehicleNumber: '45', State: 'no Passage found' } }
  // The public API's answer is asked for only when it is needed.
  const swu = (map: () => Promise<unknown>, track: () => Promise<unknown> = () => Promise.resolve(noTrack)) => {
    const asked = { map: 0, track: 0 }
    const getJson: GetJson = (url) => {
      asked[onMap(url) ? 'map' : 'track']++
      return onMap(url) ? map() : track()
    }
    return { getJson, asked }
  }

  it("is the one SWU's map draws, to the metre", async () => {
    const { getJson, asked } = swu(() => Promise.resolve(fixture('swu-map-way')))
    const { track } = await swuVehicleWay(getJson, 45)
    // Recorded on tram 45 of line 1 to Böfingen: the way from Sonnenstraße ...
    expect(track).toContainEqual([48.3946, 9.95777])
    // ... to Mecklenburgweg.
    expect(track).toContainEqual([48.43444, 10.02387])
    expect(asked).toEqual({ map: 1, track: 0 })
  })

  it('goes on to the first and the last stop, which SWU leaves out of it', async () => {
    const { track } = await swuVehicleWay(swu(() => Promise.resolve(fixture('swu-map-way'))).getJson, 45)
    // Eleven points in the recording, one of them twice in a row, and Söflingen before and Ostpreußenweg after them.
    expect(track).toHaveLength(12)
    expect(track[0]).toEqual([48.39485, 9.95501])
    expect(track.at(-1)).toEqual([48.43435, 10.03042])
  })

  it('says which of its pieces are guesses', async () => {
    const { guessed } = await swuVehicleWay(swu(() => Promise.resolve(fixture('swu-map-way'))).getJson, 45)
    // From Söflingen to the way, over the six kilometres in the middle that the recording leaves
    // out as SWU leaves out a piece it has no way for, and from the way to Ostpreußenweg.
    expect(guessed).toEqual([0, 5, 10])
  })

  it('comes with the stops of the trip, the first and the last included', async () => {
    const { stops } = await swuVehicleWay(swu(() => Promise.resolve(fixture('swu-map-way'))).getJson, 45)
    // The recording keeps three stops of each end.
    expect(stops.map((stop) => stop.name)).toEqual(['Söflingen', 'Sonnenstraße', 'Königstraße', 'Thüringenweg', 'Mecklenburgweg', 'Ostpreußenweg'])
    expect(stops[4]).toEqual({ name: 'Mecklenburgweg', number: 1072, platform: 'de:08421:1072:0:11', lat: 48.43444, lon: 10.02387 })
  })

  it('stays as it is where no stop is on it', async () => {
    const recorded = fixture('swu-map-way') as { Pattern: { Lane: unknown; StopPoints: { Data: { PlatformLatitude: number }[] } } }
    // The stops of another trip, a long way to the north.
    for (const stop of recorded.Pattern.StopPoints.Data) stop.PlatformLatitude += 0.1
    expect(await swuVehicleWay(swu(() => Promise.resolve(recorded)).getJson, 45)).toMatchObject({ track: { length: 10 }, guessed: [4] })
  })

  it('is put in the order the vehicle drives it, where SWU lists its pieces in another', async () => {
    // Recorded on bus 171 of line 11 on 2026-12-17, which left out Einsingen and Eggingen: the two
    // pieces of the short cut come first in SWU's list, before the way from Ehinger Tor. Thinned
    // to a point every 280 metres.
    const { track, guessed } = await swuVehicleWay(swu(() => Promise.resolve(fixture('swu-map-way-pieces'))).getJson, 171)
    // From ZOB and back to it.
    expect(track[0]).toEqual([48.39759, 9.98366])
    expect(track.at(-1)).toEqual([48.39759, 9.98366])
    // The short cut follows the stop before it, Bahnübergang Einsingen, and leads to Panoramastraße.
    expect(track.slice(29, 31)).toEqual([[48.35264, 9.91549], [48.35256, 9.91063]])
    expect(track.slice(49, 51)).toEqual([[48.37645, 9.89147], [48.37754, 9.89655]])
    // What is left to guess are SWU's holes, none longer than 600 metres. In SWU's order three of them were three to eight kilometres.
    expect(guessed).toEqual([0, 10, 23, 29, 32, 49, 79])
    const metres = ([lat, lon]: [number, number], [toLat, toLon]: [number, number]) => Math.hypot((toLat - lat) * 111_195, (toLon - lon) * 111_195 * Math.cos((lat * Math.PI) / 180))
    expect(Math.max(...guessed.map((index) => metres(track[index]!, track[index + 1]!)))).toBeLessThan(600)
  })

  it("stays in SWU's order where another would leave more to guess", async () => {
    // Bus 920 of line 14 on 2026-12-17, as its trip began: for a minute the way had no piece from
    // Maybachstraße to Steinbeisstraße, a hole of 925 metres, and the piece after the next hole
    // begins nearer, 629 metres from Maybachstraße. Put in a row by nearness alone, the way left
    // out Steinbeisstraße and Liststraße and went back for them from the last stop but one,
    // 1.5 kilometres there and 1.6 back. Not recorded in that minute: this is SWU's answer two
    // minutes later with that piece taken out, thinned to a point every 280 metres.
    const { track, guessed } = await swuVehicleWay(swu(() => Promise.resolve(fixture('swu-map-way-hole'))).getJson, 920)
    const at = (point: [number, number]) => track.findIndex(([lat, lon]) => lat === point[0] && lon === point[1])
    // Maybachstraße, then Steinbeisstraße and Liststraße, then the S-Bahn stop.
    expect(at([48.3686, 9.95336])).toBe(at([48.36154, 9.94674]) + 1)
    expect(at([48.36646, 9.94253])).toBe(at([48.36967, 9.94904]) + 1)
    // From Kloster Wiblingen to Kuhberg Schulzentrum.
    expect(track[0]).toEqual([48.3602, 9.9886])
    expect(track.at(-1)).toEqual([48.38382, 9.95493])
    const metres = ([lat, lon]: [number, number], [toLat, toLon]: [number, number]) => Math.hypot((toLat - lat) * 111_195, (toLon - lon) * 111_195 * Math.cos((lat * Math.PI) / 180))
    expect(guessed.map((index) => Math.round(metres(track[index]!, track[index + 1]!)))).toEqual([540, 925, 599, 265])
  })

  it('leaves out what SWU lists before the first stop of the trip', async () => {
    // Recorded on bus 462 of line 12 on 2026-12-17, on a trip that began half way along the line,
    // at Am Hohen Rain: SWU's way began with two pieces near Dellmensingen, seven kilometres to
    // the south, that pass no stop of the trip. Thinned to a point every 280 metres.
    const { track, guessed } = await swuVehicleWay(swu(() => Promise.resolve(fixture('swu-map-way-more-than-the-trip'))).getJson, 462)
    // From Am Hohen Rain to ZOB.
    expect(track[0]).toEqual([48.3309, 9.93857])
    expect(track.at(-1)).toEqual([48.39737, 9.98367])
    expect(Math.min(...track.map(([lat]) => lat))).toBeGreaterThan(48.33)
    // Left to guess: SWU's hole before Haßlerstraße, and from Ehinger Tor to ZOB. In SWU's list two more, of 3.7 and 4.1 kilometres.
    const metres = ([lat, lon]: [number, number], [toLat, toLon]: [number, number]) => Math.hypot((toLat - lat) * 111_195, (toLon - lon) * 111_195 * Math.cos((lat * Math.PI) / 180))
    expect(guessed.map((index) => Math.round(metres(track[index]!, track[index + 1]!)))).toEqual([368, 347])
  })

  it("is the public API's track where the map has none", async () => {
    const { getJson, asked } = swu(
      () => Promise.resolve(noWayOnMap),
      () => Promise.resolve(fixture('swu-pattern')),
    )
    const { track } = await swuVehicleWay(getJson, 47)
    expect(track).toHaveLength(5)
    expect(track[0]).toEqual([48.43434, 10.03041])
    expect(asked).toEqual({ map: 1, track: 1 })
  })

  it("is the public API's track when the map cannot be asked", async () => {
    const { getJson } = swu(
      () => Promise.reject(new Error('echtzeit.swu.de answered 404')),
      () => Promise.resolve(fixture('swu-pattern')),
    )
    expect((await swuVehicleWay(getJson, 47)).track).toHaveLength(5)
  })

  it('is empty where SWU knows none', async () => {
    expect(await swuVehicleWay(swu(() => Promise.resolve(noWayOnMap)).getJson, 45)).toEqual({ track: [], guessed: [], stops: [] })
    // The public API in the days before its track went missing altogether.
    const empty = { VehiclePattern: { State: 'ok', PatternData: { StopPoints: [], TrackPoints: [] } } }
    expect(
      await swuVehicleWay(
        swu(
          () => Promise.resolve(noWayOnMap),
          () => Promise.resolve(empty),
        ).getJson,
        45,
      ),
    ).toEqual({ track: [], guessed: [], stops: [] })
  })

  it('cannot be had when the map cannot be asked and the public API has no track', async () => {
    const gone = () => Promise.reject(new Error('echtzeit.swu.de answered 404'))
    await expect(swuVehicleWay(swu(gone).getJson, 45)).rejects.toThrow("SWU's map gave no way for vehicle 45")
    await expect(swuVehicleWay(swu(gone, () => Promise.reject(new Error('down'))).getJson, 45)).rejects.toThrow("SWU's map gave no way")
    // An answer of another shape than the one known is as good as none.
    await expect(swuVehicleWay(swu(() => Promise.resolve({ Pattern: [] })).getJson, 45)).rejects.toThrow("SWU's map gave no way")
  })
})

const START = Date.parse('2026-11-19T21:40:00Z')
const ids = (answer: { vehicles: { id: number }[] }) => answer.vehicles.map((vehicle) => vehicle.id)
const isFeed = (url: string) => url.includes('echtzeit.swu.de')

describe("the vehicle board, from SWU's own map", () => {
  type OnMap = { lat: number; lon: number; late?: string }
  // The map's feed as it is at the moment it is asked, and the public list beside it.
  const swu = (onMap: () => Record<number, OnMap>, listed: () => unknown = () => ({ VehicleTrip: { TripData: [] } })) => {
    const asked = { feed: 0, list: 0 }
    const getJson: GetJson = (url) => {
      if (!isFeed(url)) {
        asked.list++
        return Promise.resolve(listed())
      }
      asked.feed++
      return Promise.resolve([
        { Fzg: '1', Typ: 'Strab', Linie: '', Zielschild: '', lat: '48.396810', lng: '9.969768', Abweichung: '', aktiv: 'false' },
        ...Object.entries(onMap()).map(([id, at]) => ({ Fzg: id, Typ: 'Strab', Linie: '1', Zielschild: 'Söflingen', lat: at.lat, lng: at.lon, Abweichung: at.late ?? '00:00', aktiv: 'true' })),
      ])
    }
    return { getJson, asked }
  }
  // One vehicle of the public list, reported so many seconds ago.
  const inList = (id: number, age: number) => ({
    VehicleNumber: id,
    VehicleCategory: 1,
    IsActive: true,
    PositionData: { Longitude: 9.95, Latitude: 48.41, Bearing: 45 },
    TimeData: { Deviation: 0, ReferenceTime: new Date(Date.now() - age * 1_000).toISOString().replace('.000Z', '+00:00') },
    JourneyData: { RouteNumber: 1, DepartureDirectionText: 'Söflingen' },
  })
  const list = (...vehicles: unknown[]) => ({ VehicleTrip: { CurrentTimestamp: new Date().toISOString().replace('.000Z', '+00:00'), TripData: vehicles }})

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
  })
  afterEach(() => vi.useRealTimers())

  it("shows what the map's feed lists and leaves the public list alone", async () => {
    let fleet: Record<number, OnMap> = { 47: { lat: 48.4, lon: 9.99, late: '+ 02:40' }, 52: { lat: 48.39, lon: 9.98 } }
    const { getJson, asked } = swu(() => fleet)
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    const answer = await board.all()
    expect(ids(answer)).toEqual([47, 52])
    expect(answer.vehicles[0]).toMatchObject({ line: '1', mode: 'tram', lat: 48.4, lon: 9.99, delaySeconds: 160, destination: 'Söflingen' })
    // A vehicle that ends its trip is gone with the next answer.
    fleet = { 47: { lat: 48.4, lon: 9.991 } }
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ids(await board.all())).toEqual([47])
    expect(asked).toEqual({ feed: 2, list: 0 })
  })

  it('says when the feed last showed something new', async () => {
    let lon = 9.99
    const { getJson } = swu(() => ({ 47: { lat: 48.4, lon } }))
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    expect((await board.all()).asOf).toBe('2026-11-19T21:40:00.000Z')
    // The same positions for three more questions, then the feed's next minute.
    await vi.advanceTimersByTimeAsync(45_000)
    expect((await board.all()).asOf).toBe('2026-11-19T21:40:00.000Z')
    lon = 9.993
    await vi.advanceTimersByTimeAsync(15_000)
    expect((await board.all()).asOf).toBe('2026-11-19T21:41:00.000Z')
  })

  it('takes the way a vehicle came for where it is heading', async () => {
    let at: OnMap = { lat: 48.4, lon: 9.99 }
    const { getJson } = swu(() => ({ 47: at }))
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    const heading = async () => {
      await vi.advanceTimersByTimeAsync(15_000)
      return (await board.all()).vehicles[0]!.bearing
    }
    // Seen for the first time: nobody knows.
    expect((await board.all()).vehicles[0]!.bearing).toBeNull()
    at = { lat: 48.4, lon: 9.993 }
    expect(await heading()).toBe(90)
    // Standing, and creeping a few metres, it keeps its heading.
    expect(await heading()).toBe(90)
    at = { lat: 48.39995, lon: 9.993 }
    expect(await heading()).toBe(90)
    at = { lat: 48.397, lon: 9.993 }
    expect(await heading()).toBe(180)
    // Three kilometres in a quarter of a minute: another trip somewhere else.
    at = { lat: 48.37, lon: 9.993 }
    expect(await heading()).toBeNull()
  })

  it('has no vehicles at night, without failing', async () => {
    const { getJson } = swu(() => ({}))
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    expect(await board.all()).toMatchObject({ vehicles: [], asOf: null })
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(await board.all()).toMatchObject({ vehicles: [], asOf: null })
  })

  it('lets the public list stand in while the feed fails, says so once, and goes back to the feed', async () => {
    let down = false
    const source = swu(
      () => ({ 47: { lat: 48.4, lon: 9.99 + (Date.now() - START) / 6e7 } }),
      () => list(inList(47, 9), inList(52, 9)),
    )
    const logged: unknown[] = []
    const board = vehicleBoard({ getJson: (url) => (down && isFeed(url) ? Promise.reject(new Error('echtzeit.swu.de answered 404')) : source.getJson(url)), stops: { lineOf }, log: (problem) => logged.push(problem) })
    expect(ids(await board.all())).toEqual([47])

    down = true
    await vi.advanceTimersByTimeAsync(60_000)
    const standIn = await board.all()
    expect(ids(standIn)).toEqual([47, 52])
    expect(standIn.vehicles[0]).toMatchObject({ lat: 48.41, bearing: 45 })
    expect(logged).toHaveLength(1)
    expect(String(logged[0])).toContain("SWU's map feed failed")

    down = false
    await vi.advanceTimersByTimeAsync(15_000)
    const back = await board.all()
    expect(ids(back)).toEqual([47])
    expect(back.vehicles[0]!.lat).toBe(48.4)
  })

  it('asks the public list too once nothing in the feed has changed for two and a half minutes', async () => {
    let listed = () => list()
    const { getJson, asked } = swu(() => ({ 47: { lat: 48.4, lon: 9.99 }, 52: { lat: 48.39, lon: 9.98 } }), () => listed())
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    await vi.advanceTimersByTimeAsync(150_000)
    expect(asked.list).toBe(0)
    // The feed is frozen and the list has nothing new either: the vehicles stay, with the time of their last news.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(asked.list).toBe(2)
    expect(await board.all()).toMatchObject({ asOf: '2026-11-19T21:40:00.000Z', vehicles: [{ id: 47 }, { id: 52 }] })
    // The list has news: it is believed over the frozen feed, also about the vehicle it leaves out.
    listed = () => list(inList(47, 5))
    await vi.advanceTimersByTimeAsync(15_000)
    const answer = await board.all()
    expect(ids(answer)).toEqual([47])
    expect(answer.vehicles[0]!.lat).toBe(48.41)
  })

  it('notes once an hour what SWU did', async () => {
    const { getJson } = swu(() => ({ 47: { lat: 48.4, lon: 9.99 + Math.floor((Date.now() - START) / 60_000) / 1_000 }, 52: { lat: 48.39, lon: 9.98 } }))
    const notes: string[] = []
    let down = false
    vehicleBoard({ getJson: (url) => (down && isFeed(url) ? Promise.reject(new Error('down')) : getJson(url)), stops: { lineOf }, note: (line) => notes.push(line) })
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    down = true
    await vi.advanceTimersByTimeAsync(60_000)
    down = false
    await vi.advanceTimersByTimeAsync(29 * 60_000)
    // The feed's minute that began while it was down was seen a quarter of a minute late.
    expect(notes).toEqual(["SWU's vehicles in the last hour: asked 241 times, 0 without an answer, 4 without the map's feed, slowest answer 0 s, up to 2 vehicles, longest without a new position 75 s"])
  })
})

describe("the stops after the last one of SWU's list", () => {
  const stop = (name: string, number: number, platform: string | null = `de:08421:${number}:0:1`) => ({ name, number, platform })
  const way = [stop('Söflingen', 1300), stop('Sonnenstraße', 1310), stop('Königstraße', 1311), stop('Thüringenweg', 1073), stop('Mecklenburgweg', 1072), stop('Ostpreußenweg', 1070)]

  it('are those the way names after it', () => {
    expect(stopsBeyond(stop('Mecklenburgweg', 1072), way)).toEqual([{ name: 'Ostpreußenweg' }])
    expect(stopsBeyond(stop('Thüringenweg', 1073), way)).toEqual([{ name: 'Mecklenburgweg' }, { name: 'Ostpreußenweg' }])
  })

  it('are found by the number of the stop where the platforms are named differently', () => {
    expect(stopsBeyond(stop('Mecklenburgweg', 1072, 'de:08421:1072:0:B_Bau'), way)).toEqual([{ name: 'Ostpreußenweg' }])
    expect(stopsBeyond(stop('Mecklenburgweg', 1072, null), way)).toEqual([{ name: 'Ostpreußenweg' }])
  })

  it('are none when the list goes to the end of the way', () => {
    expect(stopsBeyond(stop('Ostpreußenweg', 1070), way)).toEqual([])
  })

  it('name a stop once, though the way goes on to another platform of it', () => {
    // Bus 305 of line 8 on 2026-12-17: listed up to platform F of Universität Süd, where it ends; it waits at platform B.
    const toTheUniversity = [stop('Kelternweg', 1251), stop('Eselsberg Hasenkopf', 1200, 'de:08421:1200:0:4'), stop('Universität Süd', 1240, 'de:08421:1240:1:F'), stop('Universität Süd', 1240, 'de:08421:1240:1:B')]
    expect(stopsBeyond(stop('Universität Süd', 1240, 'de:08421:1240:1:F'), toTheUniversity)).toEqual([])
    expect(stopsBeyond(stop('Eselsberg Hasenkopf', 1200, 'de:08421:1200:0:4'), toTheUniversity)).toEqual([{ name: 'Universität Süd' }])
  })

  it('are counted from the last time the way passes that stop', () => {
    // A ring: out of ZOB and back to it.
    const ring = [stop('ZOB', 1001), stop('Ehinger Tor', 1350, 'de:08421:1350:1:B'), stop('Einsingen', 1400), stop('Ehinger Tor', 1350, 'de:08421:1350:1:E'), stop('ZOB', 1001)]
    expect(stopsBeyond(stop('Ehinger Tor', 1350, 'de:08421:1350:1:E'), ring)).toEqual([{ name: 'ZOB' }])
    expect(stopsBeyond(stop('Ehinger Tor', 1350, null), ring)).toEqual([{ name: 'ZOB' }])
  })

  it('are none when the way is that of another trip', () => {
    // The stop is not on it at all ...
    expect(stopsBeyond(stop('Hauptbahnhof', 1008), way)).toEqual([])
    // ... or the vehicle has turned round: where the list of its last trip ends, the way of its next one begins.
    expect(stopsBeyond(stop('Söflingen', 1300), way)).toEqual([])
    expect(stopsBeyond(stop('Sonnenstraße', 1310, 'de:08421:1310:0:9'), way)).toEqual([])
    expect(stopsBeyond(undefined, way)).toEqual([])
  })
})

describe("the vehicle board, asked for a vehicle's trip", () => {
  // SWU as it answers for one tram: its stops from the public API, its way from the map.
  const swu = (way: () => Promise<unknown> = () => Promise.resolve(fixture('swu-map-way'))) => {
    const asked = { stops: 0, way: 0, track: 0 }
    const getJson: GetJson = (url) => {
      if (url.includes('echtzjs.php')) return Promise.resolve([])
      if (url.includes('/Passage')) {
        asked.stops++
        return Promise.resolve(url.endsWith('=47') ? fixture('swu-passage') : { VehiclePassage: { State: 'no vehicle found' } })
      }
      if (isFeed(url)) {
        asked.way++
        return way()
      }
      asked.track++
      return Promise.resolve({ VehiclePattern: { State: 'no Passage found' } })
    }
    return { getJson, asked }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
  })
  afterEach(() => vi.useRealTimers())

  it('gives the stops ahead together with the way', async () => {
    const { getJson } = swu()
    const trip = await vehicleBoard({ getJson, stops: { lineOf } }).trip(47)
    expect(trip).toMatchObject({ id: 47, line: '1', destination: 'Söflingen' })
    expect(trip.stops).toHaveLength(3)
    expect(trip.track).toHaveLength(12)
    expect(trip.guessed).toEqual([0, 5, 10])
  })

  it('adds the last stop, which SWU lists without a time', async () => {
    // Tram 45 to Böfingen as SWU lists it since December 2026: up to Mecklenburgweg, one stop short of the end.
    const listed = fixture('swu-passage') as { VehiclePassage: { PassageData: Record<string, unknown>[] } }
    Object.assign(listed.VehiclePassage.PassageData.at(-1)!, { StopName: 'Mecklenburgweg', StopCode: 'MECK', StopNumber: 1072, StopPointCode: 'de:08421:1072:0:11' })
    const getJson: GetJson = (url) => Promise.resolve(url.includes('echtzjs.php') ? [] : url.includes('/Passage') ? listed : fixture('swu-map-way'))
    const trip = await vehicleBoard({ getJson, stops: { lineOf } }).trip(45)
    expect(trip.stops.at(-1)!.name).toBe('Mecklenburgweg')
    expect(trip.later).toEqual([{ name: 'Ostpreußenweg' }])
    expect(trip.destination).toBe('Ostpreußenweg')
    expect(trip).not.toHaveProperty('last')
  })

  // Tram 45 past Mecklenburgweg, its last stop with a time, at the place the map's feed reports.
  const pastTheList = (lat: number, lng: number): GetJson => {
    const listed = fixture('swu-passage') as { VehiclePassage: { PassageData: Record<string, unknown>[] } }
    for (const call of listed.VehiclePassage.PassageData) call.ArrivalCountdown = -30
    Object.assign(listed.VehiclePassage.PassageData.at(-1)!, { StopName: 'Mecklenburgweg', StopCode: 'MECK', StopNumber: 1072, StopPointCode: 'de:08421:1072:0:11' })
    const feed = [{ Fzg: '45', Typ: 'Strab', Linie: '1', Zielschild: 'Böfingen', lat, lng, Abweichung: '00:00', aktiv: 'true' }]
    return (url) => Promise.resolve(url.includes('echtzjs.php') ? feed : url.includes('/Passage') ? listed : fixture('swu-map-way'))
  }

  it('names the last stop as the only one left on the way to it', async () => {
    // Halfway between Mecklenburgweg and Ostpreußenweg.
    const board = vehicleBoard({ getJson: pastTheList(48.4344, 10.0271), stops: { lineOf } })
    await board.all()
    expect(await board.trip(45)).toMatchObject({ stops: [], later: [{ name: 'Ostpreußenweg' }] })
  })

  it('has no stop left for a vehicle that waits at the last one', async () => {
    // Twenty metres from the platform of Ostpreußenweg.
    const board = vehicleBoard({ getJson: pastTheList(48.434353, 10.03015), stops: { lineOf } })
    await board.all()
    expect(await board.trip(45)).toMatchObject({ stops: [], later: [], destination: 'Ostpreußenweg' })
  })

  it('adds no stop from the way of another trip', async () => {
    // The recorded stops are those of a tram to Söflingen, the recorded way that of one to Böfingen.
    const trip = await vehicleBoard({ getJson: swu().getJson, stops: { lineOf } }).trip(47)
    expect(trip.later).toEqual([])
    expect(trip.destination).toBe('Söflingen')
  })

  it('asks for the way once a minute, however often the stops are looked at', async () => {
    const { getJson, asked } = swu()
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    // A sheet that stays open asks every quarter of a minute.
    for (let look = 0; look < 4; look++) {
      await board.trip(47)
      await vi.advanceTimersByTimeAsync(15_000)
    }
    expect(asked).toEqual({ stops: 4, way: 1, track: 0 })
    await board.trip(47)
    expect(asked).toEqual({ stops: 5, way: 2, track: 0 })
  })

  it('shows the stops without the way when there is none to be had', async () => {
    const { getJson, asked } = swu(() => Promise.reject(new Error('echtzeit.swu.de answered 404')))
    const trip = await vehicleBoard({ getJson, stops: { lineOf } }).trip(47)
    expect(trip.stops).toHaveLength(3)
    expect(trip).toMatchObject({ later: [], track: [], guessed: [] })
    // The public API was asked in the map's place.
    expect(asked).toEqual({ stops: 1, way: 1, track: 1 })
  })

  it('keeps the way it had when SWU stops answering', async () => {
    let down = false
    const { getJson } = swu(() => (down ? Promise.reject(new Error('echtzeit.swu.de answered 404')) : Promise.resolve(fixture('swu-map-way'))))
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    expect((await board.trip(47)).track).toHaveLength(12)
    down = true
    await vi.advanceTimersByTimeAsync(90_000)
    expect((await board.trip(47)).track).toHaveLength(12)
    // After seven minutes it could be the way of another trip.
    await vi.advanceTimersByTimeAsync(7 * 60_000)
    expect((await board.trip(47)).track).toEqual([])
  })

  it('reports a vehicle that is on no trip', async () => {
    const { getJson } = swu()
    await expect(vehicleBoard({ getJson, stops: { lineOf } }).trip(1)).rejects.toBeInstanceOf(UnknownVehicle)
  })
})

describe("the vehicle board, while the map's feed is down", () => {
  // SWU's public list as it is at the moment it is asked: every vehicle with the age of its report in seconds, or parked.
  const swu = (fleet: () => Record<number, number | 'parked'>) => {
    let asked = 0
    const getJson: GetJson = (url) => {
      if (isFeed(url)) return Promise.reject(new Error('echtzeit.swu.de answered 404'))
      asked++
      const now = Date.now()
      return Promise.resolve({
        VehicleTrip: {
          CurrentTimestamp: new Date(now).toISOString().replace('.000Z', '+00:00'),
          TripData: Object.entries(fleet()).map(([id, age]) =>
            age === 'parked'
              ? { VehicleNumber: Number(id), VehicleCategory: 1, IsActive: false }
              : {
                  VehicleNumber: Number(id),
                  VehicleCategory: 1,
                  IsActive: true,
                  PositionData: { Longitude: 9.99, Latitude: 48.4, Bearing: 90 },
                  TimeData: { Deviation: 0, ReferenceTime: new Date(now - age * 1_000).toISOString().replace('.000Z', '+00:00') },
                  JourneyData: { RouteNumber: 1, DepartureDirectionText: 'Söflingen' },
                },
          ),
        },
      })
    }
    return { getJson, asked: () => asked }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
  })
  afterEach(() => vi.useRealTimers())

  it('asks SWU once for all maps opened right after a start', async () => {
    const { getJson, asked } = swu(() => ({ 47: 9, 52: 9, 53: 9 }))
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    const [first, second] = await Promise.all([board.all(), board.all()])
    expect(ids(first)).toEqual([47, 52, 53])
    expect(ids(second)).toEqual([47, 52, 53])
    expect(first.asOf).toBe('2026-11-19T21:39:51.000Z')
    expect(asked()).toBe(1)
  })

  it('asks SWU around the clock, map or no map, and answers a map from memory', async () => {
    const { getJson, asked } = swu(() => ({ 47: 9 }))
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asked()).toBe(5)
    await board.all()
    await board.all()
    expect(asked()).toBe(5)
    // Nobody looks at a map for ten minutes.
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(asked()).toBe(45)
  })

  it('leaves a slow SWU alone for a while after each answer', async () => {
    const source = swu(() => ({ 47: 9 }))
    const getJson: GetJson = (url) => (isFeed(url) ? source.getJson(url) : new Promise((answer) => setTimeout(() => answer(source.getJson(url)), 14_000)))
    vehicleBoard({ getJson, stops: { lineOf } })
    // Asked at 0, answered at 14; asked again at 19, 38 and 57.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(source.asked()).toBe(3)
    await vi.advanceTimersByTimeAsync(11_000)
    expect(source.asked()).toBe(4)
  })

  it('drops a vehicle that a list with news leaves out', async () => {
    let fleet: Record<number, number | 'parked'> = { 47: 9, 52: 9 }
    const { getJson } = swu(() => fleet)
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    expect(ids(await board.all())).toEqual([47, 52])
    fleet = { 47: 9, 52: 'parked' }
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ids(await board.all())).toEqual([47])
  })

  it("keeps the vehicles where they were while SWU's reports stall, and says since when", async () => {
    // As seen on 2026-11-19: no news for minutes, and after two of them SWU lists every vehicle as parked.
    let reportedAt = START - 9_000
    let stalled = false
    const age = () => Math.round((Date.now() - reportedAt) / 1_000)
    const { getJson } = swu(() => (stalled && age() > 120 ? { 47: 'parked', 52: 'parked' } : { 47: age(), 52: age() }))
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    expect(ids(await board.all())).toEqual([47, 52])

    stalled = true
    for (let minute = 0; minute < 6; minute++) {
      await vi.advanceTimersByTimeAsync(60_000)
      const answer = await board.all()
      expect(ids(answer)).toEqual([47, 52])
      expect(answer.asOf).toBe('2026-11-19T21:39:51.000Z')
    }

    // Seven minutes after their last report they are gone.
    await vi.advanceTimersByTimeAsync(90_000)
    expect(await board.all()).toMatchObject({ vehicles: [], asOf: null })

    // The reports are back.
    reportedAt = Date.now()
    stalled = false
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ids(await board.all())).toEqual([47, 52])
  })

  // As seen on 2026-11-19 and 2026-11-20: SWU hands out new positions every five minutes and
  // lists every vehicle as parked once its report is two minutes old.
  const everyFiveMinutes = () => {
    const age = () => Math.round(((Date.now() - (START - 9_000)) % 300_000) / 1_000)
    return swu(() => (age() > 120 ? { 47: 'parked', 52: 'parked' } : { 47: age(), 52: age() }))
  }

  it('has the vehicles for a map opened after a long pause, in a minute in which SWU lists none', async () => {
    const { getJson, asked } = everyFiveMinutes()
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    // Nobody looks at a map for 23 minutes. The last positions are three minutes old by then.
    await vi.advanceTimersByTimeAsync(23 * 60_000)
    const before = asked()
    const answer = await board.all()
    expect(ids(answer)).toEqual([47, 52])
    expect(answer.asOf).toBe('2026-11-19T21:59:51.000Z')
    expect(asked()).toBe(before)
  })

  it("notes once an hour what SWU's list did", async () => {
    const { getJson } = everyFiveMinutes()
    const notes: string[] = []
    vehicleBoard({ getJson, stops: { lineOf }, note: (line) => notes.push(line) })
    await vi.advanceTimersByTimeAsync(59 * 60_000)
    expect(notes).toEqual([])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(notes).toEqual(["SWU's vehicles in the last hour: asked 241 times, 0 without an answer, 241 without the map's feed, slowest answer 0 s, up to 2 vehicles, longest without a new position 300 s"])
  })

  it('shows what it knows while SWU does not answer, and fails once that is seven minutes old', async () => {
    let down = false
    const source = swu(() => ({ 47: 9 }))
    const logged: unknown[] = []
    const board = vehicleBoard({ getJson: (url) => (down ? Promise.reject(new Error('SWU is down')) : source.getJson(url)), stops: { lineOf }, log: (problem) => logged.push(problem) })
    expect(ids(await board.all())).toEqual([47])
    down = true
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(ids(await board.all())).toEqual([47])
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expect(ids(await board.all())).toEqual([47])
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await expect(board.all()).rejects.toThrow('SWU is down')
    // Two lines in the log for the whole outage: the map's feed from the start, then the list.
    expect(logged).toHaveLength(2)
  })

  it("lets a map opened right after a start wait for SWU's first answer", async () => {
    const source = swu(() => ({ 47: 9 }))
    const getJson: GetJson = (url) => (isFeed(url) ? source.getJson(url) : new Promise((answer) => setTimeout(() => answer(source.getJson(url)), 8_000)))
    const board = vehicleBoard({ getJson, stops: { lineOf } })
    const answer = board.all()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(ids(await answer)).toEqual([47])
  })

  it('fails while SWU cannot be reached and nothing is known, and has the vehicles once it can', async () => {
    let down = true
    const source = swu(() => ({ 47: 9 }))
    const board = vehicleBoard({ getJson: (url) => (down ? Promise.reject(new Error('SWU is down')) : source.getJson(url)), stops: { lineOf } })
    await expect(board.all()).rejects.toThrow('SWU is down')
    down = false
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ids(await board.all())).toEqual([47])
  })
})
