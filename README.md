# Fahrplan Ulm

Bus and tram timetables for Ulm and Neu-Ulm, built for the phone. The site is in German.

**Live:** [fahrplan-ulm.de](https://fahrplan-ulm.de)

![Four phone screens: route planner, departures, live map and service alerts](docs/screenshot.webp)

## What it does

- A route planner that takes a form or one typed or spoken sentence, such as "Von der Virchowstraße zum Hauptbahnhof, um 18:50 da sein"
- Live departures for every stop
- A live map with every bus and tram and how late it is
- Current service alerts, also on the pages of the stops and lines they concern
- No accounts: favourites and recent places stay on the device

## How it works

```mermaid
flowchart LR
  P[Phone] --> W[Next.js site]
  G[SWU timetable<br/>GTFS] -->|build time| W
  W --> A[Fastify API]
  A --> S[SWU<br/>departures, vehicle positions]
  A --> D[DING<br/>journeys, alerts]
  A --> C[Claude Haiku<br/>sentence to request]
```

Every stop and every line has its own page, built from a snapshot of the timetable feed that SWU, the local operator, publishes. So the pages are static and fast. Everything live comes from a small API that puts two sources together: SWU for its own departures and vehicle positions, and the journey planner of the regional transport association DING for journeys, alerts and the other operators.

A GitHub workflow compares the snapshot with SWU's feed every day and opens a pull request when the timetable has changed.

## The sentence request

The model only records what was said. It fills in a fixed form (from, to, a time, leave or arrive) and gets no tools, no clock and no position. Places and times are looked up by plain code afterwards, and when a sentence leaves something open, the site asks for it without a second model call.

- The sentence is treated as data. Anything that is not a journey request comes back as "other".
- The list of stops is part of the instructions, always in the same order, so the prompt is cached between calls.
- 89 test sentences run against the real model whenever the instructions change. On the last run 86 came out right.
- Limits per visitor and per day cap what it can cost.

## Stack

Next.js 16 · React 19 · Tailwind 4 · MapLibre · Fastify 5 · Zod · Claude API · GTFS · Vercel · Hetzner

## Development

```sh
cd api && npm ci && npm run dev    # http://localhost:8787
cd web && npm ci && npm run dev    # http://localhost:3000
```

A private project, not an offer of SWU or DING. Data: SWU Verkehr and DING. Maps: Stadia Maps, OpenMapTiles and the contributors of OpenStreetMap.
