// Distances on the ground. Flat is exact enough over the few hundred metres that are measured here.
export type Spot = { lat: number; lon: number }

const EARTH_METRES = 6_371_000
const radians = (degrees: number) => (degrees * Math.PI) / 180
const east = (from: Spot, to: Spot) => radians(to.lon - from.lon) * Math.cos(radians(from.lat)) * EARTH_METRES
const north = (from: Spot, to: Spot) => radians(to.lat - from.lat) * EARTH_METRES

export const metresBetween = (from: Spot, to: Spot) => Math.hypot(east(from, to), north(from, to))

// In degrees from north, clockwise.
export const headingFrom = (from: Spot, to: Spot) => Math.round((Math.atan2(east(from, to), north(from, to)) * 180) / Math.PI + 360) % 360

// How far a spot is from a way drawn through the given spots, at the place where the way comes nearest.
export const metresFromWay = (spot: Spot, way: Spot[]) => {
  let nearest = way.length === 1 ? metresBetween(spot, way[0]!) : Infinity
  for (let index = 1; index < way.length; index++) {
    // Both ends of the piece as seen from the spot, which makes the spot the origin.
    const [fromX, fromY] = [east(spot, way[index - 1]!), north(spot, way[index - 1]!)]
    const [alongX, alongY] = [east(spot, way[index]!) - fromX, north(spot, way[index]!) - fromY]
    const length = alongX * alongX + alongY * alongY
    const part = length === 0 ? 0 : Math.max(0, Math.min(1, -(fromX * alongX + fromY * alongY) / length))
    nearest = Math.min(nearest, Math.hypot(fromX + part * alongX, fromY + part * alongY))
  }
  return nearest
}
