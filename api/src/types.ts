// The response contract of the API. The website imports these types and
// nothing else from here, so this file must not import anything.

// A point in time as an ISO string in UTC. The website shows it in Europe/Berlin.
export type Iso = string

export type Health = { status: 'ok'; now: Iso }

export type Mode = 'tram' | 'bus' | 'train'

export type Departure = {
  // What is written on the vehicle: "1", "N3", "RE5", "ICE 515".
  line: string
  mode: Mode
  destination: string
  // "B" at a city stop, "7 Nord" at the station.
  platform: string | null
  planned: Iso
  // When it really leaves, by live data. Missing where the operator sends none.
  expected: Iso | null
  // SWU's number of the vehicle on this trip, once one is assigned.
  vehicle: number | null
  // The platform's id at DING ("de:08421:1008:1:2"), which helps to find this departure's run.
  platformId: string | null
}

export type Departures = {
  // The server's clock, so a phone with a wrong clock still counts down right.
  now: Iso
  // True when the transport operator did not answer and this is its last answer.
  stale: boolean
  departures: Departure[]
}

// Somewhere a journey can start or end.
export type Place = {
  kind: 'stop' | 'address' | 'poi' | 'position'
  // The stop's id at DING. Every other place is found by its position.
  stop: string | null
  name: string
  // The municipality, as in "Neu-Ulm".
  town: string | null
  lat: number
  lon: number
}

export type Places = { places: Place[] }

// One end of a leg: where, and when by the timetable and by live data.
export type Stopover = { name: string; platform: string | null; planned: Iso; expected: Iso | null }

// Where a departure goes from the stop it was asked at: that stop first, then
// every stop that follows, each with the time the vehicle gets there.
export type Run = { stops: Stopover[] }

export type Walk = {
  kind: 'walk'
  from: Stopover
  to: Stopover
  metres: number
  // The way to walk, as positions in order.
  path: [lat: number, lon: number][]
}

export type Ride = {
  kind: 'ride'
  from: Stopover
  to: Stopover
  line: string
  mode: Mode
  destination: string
  // Stops passed between getting on and getting off.
  stopsBetween: number
  // Those stops in order, each with the time the vehicle is there. A stop DING names without a time is missing here.
  calls: Stopover[]
}

export type Leg = Walk | Ride

export type Journey = {
  legs: Leg[]
  changes: number
  // The cheapest single ticket for an adult, in euros, where DING names one.
  fare: number | null
}

export type TripRequest = {
  from: Place
  to: Place
  // `at: null` means now.
  time: { mode: 'depart' | 'arrive'; at: Iso | null }
  // True to get journeys that have left already as well: what "earlier journeys" asks for.
  past?: boolean
}

export type Trips = {
  now: Iso
  journeys: Journey[]
  // 'too_late': nothing arrives by the time asked for; these are the next ones to leave.
  note: 'ok' | 'too_late'
}

// A tram or bus on the road right now.
export type Vehicle = {
  // SWU's number of the vehicle.
  id: number
  line: string
  mode: Mode
  lat: number
  lon: number
  // Where it is heading, in degrees from north. Missing until it has been seen moving.
  bearing: number | null
  // How far behind the timetable it is; negative when early.
  delaySeconds: number
  destination: string
}

export type Vehicles = {
  now: Iso
  // When the newest of these positions came in; null without vehicles. SWU has a new one for every
  // vehicle once a minute. When its reports stall for longer the vehicles stay where they were
  // last, and the map says since when.
  asOf: Iso | null
  vehicles: Vehicle[]
}

// One vehicle's trip: the stops still ahead and the way it takes.
export type VehicleTrip = {
  id: number
  line: string
  mode: Mode
  destination: string
  stops: { name: string; code: string; planned: Iso; expected: Iso | null }[]
  // The stops it reaches after those, for which SWU has no time: as a rule the last stop of the trip.
  later: { name: string }[]
  // The way of the whole trip, from its first stop to its last. Empty when it is not known.
  track: [lat: number, lon: number][]
  // Where the way is a guess: SWU names none there, and `track` goes straight from one point to
  // the next. Each number is the place in `track` of the point such a piece begins at.
  guessed: number[]
}

// A notice about a disruption, a diversion or stops that are not served.
export type Alert = {
  id: string
  title: string
  // The notice as plain paragraphs; list items start with a bullet.
  text: string[]
  // SWU lines it concerns, as written on the vehicle.
  lines: string[]
  // Stops it names, by their id at DING. Empty for a notice about a whole line.
  stops: string[]
  from: Iso | null
  // Missing while no end is known.
  to: Iso | null
  published: Iso | null
}

export type Alerts = { now: Iso; alerts: Alert[] }

// A request in plain words: "in 30 Minuten zum Hauptbahnhof".
export type AskRequest = {
  text: string
  // Where the phone is, if the person has allowed that before. Never sent to the language model.
  position: { lat: number; lon: number } | null
}

// Something the sentence left open, for the person to settle.
export type AskNeed = {
  slot: 'from' | 'to'
  // 'position': "here" was meant but the phone's position is not known.
  // 'home' / 'work': the person's home or workplace was meant, which the site does not know.
  // 'unknown': nothing by that name.
  // 'ambiguous': several places by that name. 'missing': no destination was said.
  why: 'position' | 'home' | 'work' | 'unknown' | 'ambiguous' | 'missing'
  // The place as the person said it.
  said: string | null
  candidates: Place[]
}

export type AskResult =
  | {
      status: 'ok'
      from: Place | null
      to: Place | null
      time: TripRequest['time']
      // True when the sentence gave a time without saying whether to leave or to arrive then.
      timeAssumed: boolean
      needs: AskNeed[]
    }
  // 'other': not a request for a journey. 'limit': this visitor has used up the day.
  // 'unavailable': the language model is switched off, over budget or down; the form still works.
  | { status: 'other' | 'limit' | 'unavailable' }

export type ApiError = { error: string }
