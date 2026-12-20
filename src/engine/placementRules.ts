import type { FacilityDef, RoadTile } from '../types';

/**
 * Road-access placement rule.
 *
 * Facilities visitors must physically reach — rides (thrill/gentle),
 * shops, restrooms and first aid — may only be placed with at least
 * one footprint edge orthogonally adjacent to a visitor road
 * (normal/wide). Staff roads do not count: visitors cannot walk them.
 *
 * Adjacency (not "connected back to the entrance") is deliberate:
 * players can lay out a road network in pieces and connect it to the
 * entrance later, and the rule is readable from the placement ghost
 * alone. A disconnected road segment still lets a facility be built;
 * visitors just will not reach it until the network joins up, which
 * the pathfinding already models.
 *
 * Exempt: staff (placed as people, not buildings), scenery
 * (flower beds, fountains, weather tents — decoration/shelter), and
 * the small street furniture in the facility category (benches and
 * trash cans), which players scatter along paths and lawns.
 */
const ROAD_EXEMPT_FACILITIES = new Set(['bench', 'trash_can']);

export function requiresRoadAccess(def: FacilityDef): boolean {
  if (def.category === 'scenery') return false;
  if (ROAD_EXEMPT_FACILITIES.has(def.id)) return false;
  return true; // thrill, gentle, shop, restroom, first_aid
}

export const ROAD_ACCESS_HINT = '需要与道路相邻：请先铺普通/宽路，再把设施放在路边（员工道路不算）';

function visitorRoadCells(roads: RoadTile[]): Set<string> {
  const cells = new Set<string>();
  for (const r of roads) {
    if (r.type === 'normal' || r.type === 'wide') cells.add(`${r.x},${r.z}`);
  }
  return cells;
}

/** True if any cell orthogonally next to the footprint is a visitor road. */
export function hasRoadAccess(
  roads: RoadTile[],
  gridX: number,
  gridZ: number,
  sizeX: number,
  sizeZ: number
): boolean {
  const roadCells = visitorRoadCells(roads);
  for (let x = gridX; x < gridX + sizeX; x++) {
    if (roadCells.has(`${x},${gridZ - 1}`) || roadCells.has(`${x},${gridZ + sizeZ}`)) return true;
  }
  for (let z = gridZ; z < gridZ + sizeZ; z++) {
    if (roadCells.has(`${gridX - 1},${z}`) || roadCells.has(`${gridX + sizeX},${z}`)) return true;
  }
  return false;
}

/** Coaster variant: any track piece orthogonally next to a visitor road. */
export function cellsHaveRoadAccess(
  roads: RoadTile[],
  cells: { x: number; z: number }[]
): boolean {
  const roadCells = visitorRoadCells(roads);
  const own = new Set(cells.map(c => `${c.x},${c.z}`));
  for (const c of cells) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const key = `${c.x + dx},${c.z + dz}`;
      if (roadCells.has(key) && !own.has(key)) return true;
    }
  }
  return false;
}
