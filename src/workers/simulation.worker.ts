// simulation.worker.ts — Complete game simulation
// Runs in Web Worker: visitor AI (FSM + utility), staff AI, economy, weather, satisfaction, star rating
import type {
  Visitor, Staff, VomitPoint, TrashPoint, PlacedFacility,
  VisitorAgeGroup, WeatherType
} from '../types';
import { CONSTANTS, STAR_REQUIREMENTS } from '../config/constants';
import { FACILITIES, DEFAULT_TICKET_PRICES } from '../config/facilities';
import { findPath, buildWeightGrid } from '../engine/PathfindingSystem';
import { calcAcceptanceRate, calcMonthlySettlement, calcDemolishRefund, createDefaultLoan } from '../engine/EconomySystem';
import type { LoanState } from '../types';

// ═══════════════════════════════════
// Worker State
// ═══════════════════════════════════
let dayInterval: number | null = null;
let simInterval: number | null = null;
let spawnInterval: number | null = null;
let spawnCredit = 0; // Fractional visitors accumulated between spawn ticks
let currentSpeed = 1;
let paused = false;
let pauseStartedAt = 0;
let simFrameCount = 0;
let simPostCount = 0;
// Dirty visitors accumulated between SIM_UPDATE posts (see startLoops).
let pendingDirtyVisitors: Record<string, Visitor> = {};
const SIM_FPS = 10;

let visitors: Record<string, Visitor> = {};
let staff: Record<string, Staff> = {};
let vomitPoints: Record<string, VomitPoint> = {};
let trashPoints: Record<string, TrashPoint> = {};
let facilities: PlacedFacility[] = [];
let roadGrid: (string | null)[][] = [];
let weightGrid: (number | null)[][] = [];

let rating = 50;
let weather: WeatherType = 'sunny';
let nextWeather: WeatherType = 'cloudy';
let stars = 0;
let currentDay = 1;
let currentMonth = 1;
let ticketMode: 'free' | 'paid' = 'free';
let ticketPrice = 0;
let loan: LoanState = createDefaultLoan();
let monthRevenue = 0;
let visitorPeak = 0;
let unlockedTechs: string[] = [];
let gridSize = CONSTANTS.GRID_SIZE;
let monthlyResearchBudget = 0;
let currentMoney = 0;
// Absolute day count. currentDay is day-of-month (1-30): SYNC_SETTINGS
// overwrites it from the main thread every day, so it can never reach
// 100 or a scenario deadline of 60/90/120 days.
let totalDaysElapsed = 1;
let scenarioStartDay = 1;
let scenarioExpired = false;
let hadLoan = false;
let firstProfitAchieved = false;

// Satisfaction components
let satExperience = 50;
let satCleanliness = 80;
let satValue = 60;
let satService = 50;
let satEnvironment = 50;

// Scenery maintenance state
let sceneryMaintenance: Record<string, number> = {}; // instanceId -> maintenance level (0-100)

// Vandalism tracking: timestamp when incident started
let vandalismIncidents: Record<string, { startedAt: number; pos: { x: number; z: number }; securityAssigned: boolean }> = {};

// Active timeouts per visitor for cleanup on removal
let visitorTimeouts: Record<string, number[]> = {};

// Track removed visitor IDs for delta sync
let removedVisitors: string[] = [];
let newVisitorIds: Set<string> = new Set();

// setTimeout callbacks must not complete while the game is paused:
// STOP only clears the intervals, so ride/queue/repair timers would
// otherwise finish behind the pause. Re-check until unpaused.
function scheduleSimTimeout(fn: () => void, ms: number): number {
  return self.setTimeout(() => {
    if (paused) { scheduleSimTimeout(fn, 250); return; }
    fn();
  }, ms);
}

function addVisitorTimeout(vId: string, ms: number, fn: () => void) {
  const timeoutId = scheduleSimTimeout(() => {
    fn();
    if (visitorTimeouts[vId]) {
      visitorTimeouts[vId] = visitorTimeouts[vId].filter(id => id !== timeoutId);
    }
  }, ms);
  if (!visitorTimeouts[vId]) visitorTimeouts[vId] = [];
  visitorTimeouts[vId].push(timeoutId);
  return timeoutId;
}

function clearVisitorTimeouts(vId: string) {
  if (visitorTimeouts[vId]) {
    for (const id of visitorTimeouts[vId]) self.clearTimeout(id);
    delete visitorTimeouts[vId];
  }
}

// Spatial index for fast proximity queries
const SPATIAL_CELL = 6; // Cell size in world units
let spatialStaff: Record<string, Staff[]> = {};
let spatialScenery: Record<string, PlacedFacility[]> = {};

function getSpatialKey(x: number, z: number): string {
  return `${Math.floor(x / SPATIAL_CELL)},${Math.floor(z / SPATIAL_CELL)}`;
}

function rebuildSpatialIndex() {
  spatialStaff = {};
  for (const s of Object.values(staff)) {
    const key = getSpatialKey(s.pos.x, s.pos.z);
    if (!spatialStaff[key]) spatialStaff[key] = [];
    spatialStaff[key].push(s);
  }
  spatialScenery = {};
  for (const fac of facilities) {
    if (FACILITIES[fac.typeId]?.category === 'scenery') {
      const fx = fac.x * CONSTANTS.CELL_SIZE + (FACILITIES[fac.typeId]?.sizeX || 1) * CONSTANTS.CELL_SIZE / 2;
      const fz = fac.z * CONSTANTS.CELL_SIZE + (FACILITIES[fac.typeId]?.sizeZ || 1) * CONSTANTS.CELL_SIZE / 2;
      const key = getSpatialKey(fx, fz);
      if (!spatialScenery[key]) spatialScenery[key] = [];
      spatialScenery[key].push(fac);
    }
  }
}

function getNearbyStaff(vx: number, vz: number): Staff[] {
  const results: Staff[] = [];
  const cx = Math.floor(vx / SPATIAL_CELL);
  const cz = Math.floor(vz / SPATIAL_CELL);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const key = `${cx + dx},${cz + dz}`;
      if (spatialStaff[key]) results.push(...spatialStaff[key]);
    }
  }
  return results;
}

function getNearbyScenery(vx: number, vz: number): PlacedFacility[] {
  const results: PlacedFacility[] = [];
  const cx = Math.floor(vx / SPATIAL_CELL);
  const cz = Math.floor(vz / SPATIAL_CELL);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const key = `${cx + dx},${cz + dz}`;
      if (spatialScenery[key]) results.push(...spatialScenery[key]);
    }
  }
  return results;
}

// Scenario state
let activeScenario: { winStars: number; winVisitors: number; winDay?: number; winMoney?: number } | null = null;

// Achievement tracking
let achievements: Record<string, boolean> = {};

function checkScenarioWin() {
  if (!activeScenario) return;
  const sc = activeScenario;
  // Sandbox mode has winStars/winVisitors 0: without this guard it
  // "won" on the first day tick.
  if (sc.winStars <= 0 && sc.winVisitors <= 0 && !sc.winMoney) return;
  if (sc.winDay && totalDaysElapsed - scenarioStartDay + 1 > sc.winDay) {
    if (!scenarioExpired) {
      scenarioExpired = true;
      self.postMessage({ type: 'MESSAGE', payload: {
        id: `msg_scenario_expired_${Date.now()}`,
        text: '⏰ 场景时限已到，目标未达成（可继续自由经营）',
        priority: 'warning', timestamp: Date.now(),
      }});
    }
    return;
  }
  const vCount = Object.keys(visitors).length;
  // winMoney was displayed in ScenarioSelect but never checked.
  if (stars >= sc.winStars && vCount >= sc.winVisitors &&
      (!sc.winMoney || currentMoney >= sc.winMoney)) {
    self.postMessage({ type: 'SCENARIO_WIN', payload: { id: 'scenario_win' } });
    activeScenario = null; // Only fire once
  }
}

function checkAchievements() {
  const vCount = Object.keys(visitors).length;
  if (loan.principal > 0) hadLoan = true;
  const checks: Record<string, () => boolean> = {
    // Was monthRevenue > 0: fired on the first ticket sale, although
    // the achievement is "首次月盈利" (first profitable month). Now set
    // by doMonthlySettlement when a month actually ends in profit.
    first_profit: () => firstProfitAchieved,
    visitors_100: () => vCount >= 100,
    visitors_500: () => vCount >= 500,
    build_coaster: () => facilities.some(f => f.typeId === 'coaster_basic' || f.typeId === 'launch_coaster'),
    star_3: () => stars >= 3,
    star_5: () => stars >= 5,
    // Was principal <= 0: fired on the first day tick for free.
    loan_free: () => hadLoan && loan.principal <= 0,
    day_100: () => totalDaysElapsed >= 100,
  };
  for (const [id, check] of Object.entries(checks)) {
    if (!achievements[id] && check()) {
      achievements[id] = true;
      const names: Record<string, string> = {
        first_profit: '第一桶金', visitors_100: '百人公园', visitors_500: '人山人海',
        build_coaster: '过山车大亨', star_3: '三星公园', star_5: '五星传奇',
        loan_free: '无债一身轻', day_100: '百年老店',
      };
      self.postMessage({ type: 'ACHIEVEMENT', payload: { id, name: names[id] || id } });
    }
  }
}

// Road congestion: count visitors per grid cell
let congestionMap: Record<string, number> = {};
let lastCongestionUpdate = 0;

// ═══════════════════════════════════
// Message Handler
// ═══════════════════════════════════
self.onmessage = (e) => {
  const { type, payload } = e.data;

  switch (type) {
    case 'START':
      resumeFromPause();
      startLoops(); break;
    case 'STOP':
      if (!paused) { paused = true; pauseStartedAt = Date.now(); }
      stopLoops(); break;
    case 'SET_SPEED':
      currentSpeed = payload.speed;
      stopLoops();
      if (currentSpeed > 0) { resumeFromPause(); startLoops(); }
      else if (!paused) { paused = true; pauseStartedAt = Date.now(); }
      break;
    case 'LOAD_STATE': {
      // Reset per-session state so a loaded park does not inherit the
      // previous park's achievements, scenario, or dirty points.
      achievements = {};
      activeScenario = null;
      vomitPoints = {};
      trashPoints = {};
      vandalismIncidents = {};
      monthRevenue = 0;
      visitorPeak = 0;
      spawnCredit = 0;
      for (const vId in visitorTimeouts) clearVisitorTimeouts(vId);
      removedVisitors.length = 0;
      newVisitorIds.clear();
      pendingDirtyVisitors = {};
      // Visitors saved mid-ride/queue/eating have no live timers after
      // a load and would stay stuck in that state forever.
      visitors = payload.visitors ? payload.visitors.reduce((acc: any, v: any) => ({
        ...acc,
        [v.id]: ['riding', 'eating', 'vomiting', 'queuing'].includes(v.state)
          ? { ...v, state: 'idle', targetFacilityId: null, targetPos: null, path: [], pathIndex: 0 }
          : v,
      }), {}) : {};
      // Saved staff are {id,type,zone,pos?} (older saves have no pos).
      // Storing that shape as-is left pos/patrolZone undefined and the
      // next simulateStaff/rebuildSpatialIndex crashed the worker.
      staff = payload.staff ? payload.staff.reduce((acc: any, s: any) => ({
        ...acc,
        [s.id]: {
          id: s.id,
          type: s.type,
          pos: s.pos ?? {
            x: (s.zone.x + s.zone.w / 2) * CONSTANTS.CELL_SIZE,
            z: (s.zone.z + s.zone.h / 2) * CONSTANTS.CELL_SIZE,
          },
          targetPos: null,
          targetInstanceId: null,
          patrolZone: s.zone,
          energy: 100,
          restingUntil: 0,
          lastInspectionTime: Date.now(),
        },
      }), {}) : {};
      weather = payload.weather || 'sunny';
      nextWeather = payload.nextWeather || 'cloudy';
      rating = payload.park?.rating || 50;
      stars = payload.park?.stars || 0;
      currentDay = payload.park?.date?.day || 1;
      currentMonth = payload.park?.date?.month || 1;
      gridSize = payload.park?.size || CONSTANTS.GRID_SIZE;
      totalDaysElapsed = (currentMonth - 1) * CONSTANTS.DAYS_PER_MONTH + currentDay;
      scenarioStartDay = totalDaysElapsed;
      unlockedTechs = payload.research?.unlocked || [];
      loan = payload.economy?.loan || createDefaultLoan();
      ticketMode = payload.park?.settings?.ticketMode || 'free';
      ticketPrice = payload.park?.settings?.ticketPrice || 0;
      // Facilities were only durability-patched, never assigned; the
      // worker kept simulating the previous park's facilities until
      // the next SYNC_FACILITIES happened to fire.
      facilities = payload.facilities ?? [];
      for (const f of facilities) {
        if (f.durability === undefined) f.durability = 100;
      }
      // Rebuild the road grid from the save (App also sends
      // SYNC_ROADS; doing it here keeps LOAD_STATE self-contained).
      {
        const gridSize = payload.park?.size || CONSTANTS.GRID_SIZE;
        roadGrid = Array.from({ length: gridSize }, () => Array(gridSize).fill(null));
        for (const r of payload.roads ?? []) {
          if (r.x >= 0 && r.z >= 0 && r.x < gridSize && r.z < gridSize) {
            roadGrid[r.x][r.z] = r.type;
          }
        }
        weightGrid = buildWeightGrid(roadGrid, false);
      }
      break;
    }
    case 'SYNC_FACILITIES': {
      // age/totalRides are incremented only in the worker; the main
      // thread's copies are stale, so a plain replace would reset them
      // on every placement/price change.
      const prevStats = new Map(facilities.map(f => [f.instanceId, f]));
      facilities = payload;
      for (const f of facilities) {
        const prev = prevStats.get(f.instanceId);
        if (prev) { f.age = prev.age; f.totalRides = prev.totalRides; }
      }
      // Ensure durability field exists on loaded facilities
      for (const f of facilities) {
        if (f.durability === undefined) f.durability = 100;
      }
      break;
    }
    case 'SYNC_ROADS':
      roadGrid = payload;
      weightGrid = buildWeightGrid(roadGrid, false);
      break;
    case 'SET_SCENARIO':
      activeScenario = payload;
      scenarioStartDay = totalDaysElapsed;
      scenarioExpired = false;
      achievements = {};
      hadLoan = false;
      firstProfitAchieved = false;
      break;
    case 'SYNC_SETTINGS':
      if (payload.ticketMode !== undefined) ticketMode = payload.ticketMode;
      if (payload.ticketPrice !== undefined) ticketPrice = payload.ticketPrice;
      if (payload.day !== undefined) currentDay = payload.day;
      if (payload.month !== undefined) currentMonth = payload.month;
      if (payload.unlockedTechs !== undefined) unlockedTechs = payload.unlockedTechs;
      if (payload.gridSize !== undefined) gridSize = payload.gridSize;
      // LoanPanel/scenario only ever set the main-thread loan; the
      // worker's copy stayed 0, so monthly interest was never charged.
      if (payload.loan !== undefined) loan = payload.loan;
      if (payload.monthlyResearchBudget !== undefined) monthlyResearchBudget = payload.monthlyResearchBudget;
      if (payload.money !== undefined) currentMoney = payload.money;
      if (payload.stars !== undefined) stars = payload.stars;
      break;
    case 'SPAWN_STAFF': {
      const sId = `staff_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      staff[sId] = {
        id: sId,
        type: payload.type,
        pos: { x: payload.x * CONSTANTS.CELL_SIZE, z: payload.z * CONSTANTS.CELL_SIZE },
        targetPos: null,
        targetInstanceId: null,
        patrolZone: payload.zone || {
          x: Math.max(0, payload.x - 4),
          z: Math.max(0, payload.z - 4),
          w: CONSTANTS.DEFAULT_PATROL_SIZE,
          h: CONSTANTS.DEFAULT_PATROL_SIZE,
        },
        energy: 100,
        restingUntil: 0,
        lastInspectionTime: Date.now(),
      };
      break;
    }
    case 'REMOVE_FACILITY': {
      const target = facilities.find(f => f.instanceId === payload.id);
      // Was facilities.find(...)! — a second demolish of the same id
      // (or an id the worker never had) crashed the worker, and a
      // refund must only be paid once, for a facility that exists.
      if (!target) break;
      const refund = calcDemolishRefund(
        target,
        (currentMonth - 1) * CONSTANTS.DAYS_PER_MONTH + currentDay
      );
      facilities = facilities.filter(f => f.instanceId !== payload.id);
      self.postMessage({ type: 'ECONOMY_UPDATE', payload: { type: 'INCOME', amount: refund, reason: 'demolish' } });
      break;
    }
    case 'TAKE_LOAN':
      if (loan.principal + payload.amount <= loan.maxLoan) {
        loan.principal += payload.amount;
        self.postMessage({ type: 'ECONOMY_UPDATE', payload: { type: 'INCOME', amount: payload.amount, reason: 'loan' } });
        self.postMessage({ type: 'LOAN_UPDATE', payload: loan });
      }
      break;
    case 'REPAY_LOAN': {
      const repay = Math.min(payload.amount, loan.principal);
      loan.principal -= repay;
      self.postMessage({ type: 'ECONOMY_UPDATE', payload: { type: 'SPEND', amount: -repay, reason: 'loan_repay' } });
      self.postMessage({ type: 'LOAN_UPDATE', payload: loan });
      break;
    }
  }
};

// ═══════════════════════════════════
// Loops
// ═══════════════════════════════════
// Wall-clock timestamps (queue patience, entertainer rest, mechanic
// inspection, visitor decision) must not age during a pause, or every
// queued visitor abandons the queue the moment the game resumes.
function resumeFromPause() {
  if (!paused) return;
  const shift = Date.now() - pauseStartedAt;
  paused = false;
  if (shift <= 0) return;
  for (const v of Object.values(visitors)) {
    if (v.queueStartTime) v.queueStartTime += shift;
    if (v.lastDecisionTime) v.lastDecisionTime += shift;
  }
  for (const s of Object.values(staff)) {
    if (s.restingUntil) s.restingUntil += shift;
    if (s.lastInspectionTime) s.lastInspectionTime += shift;
  }
}

function startLoops() {
  if (dayInterval === null) {
    dayInterval = self.setInterval(() => {
      self.postMessage({ type: 'DAY_TICK' });
      simulateDayTick();
    }, CONSTANTS.DAY_DURATION_MS / currentSpeed);
  }
  if (spawnInterval === null) {
    // Visitor spawning is decoupled from the day tick: it runs on a
    // 1-real-second timer and accumulates fractional spawn credit, so a
    // 60s game day no longer collapses inflow to a few visitors a minute.
    // Credit is scaled by currentSpeed so inflow per game day is the same
    // at x1/x2/x4 (speed fast-forwards the park, it doesn't starve it).
    spawnInterval = self.setInterval(() => {
      spawnCredit += (spawnRatePerMinute() / 60) * currentSpeed;
      const count = Math.floor(spawnCredit);
      if (count > 0) {
        spawnCredit -= count;
        spawnVisitors(count);
      }
    }, 1000);
  }
  if (simInterval === null) {
    simInterval = self.setInterval(() => {
      simFrameCount++;
      simulateFrame(pendingDirtyVisitors);
      // Post at most SIM_FPS updates per real second. At x4 the sim
      // runs 40 frames/s; posting every frame meant 40 structured
      // clones + zustand setState + full visitor-loop renders per
      // second on the main thread, which froze the UI once a few
      // hundred visitors were in the park (playtest 2026-12-20:
      // main thread unresponsive at ~370 visitors). Dirty visitors
      // accumulate between posts, so no update is lost.
      if (simFrameCount % currentSpeed !== 0) return;
      simPostCount++;
      const dirtyVisitors = pendingDirtyVisitors;
      pendingDirtyVisitors = {};
      // Delta sync only marks visitors whose position/state changed, so
      // needs/satisfaction/money of stationary (queuing/riding/eating)
      // visitors go stale in the UI. Full-sync once a second.
      if (simPostCount % SIM_FPS === 0) {
        for (const id in visitors) dirtyVisitors[id] = visitors[id];
      }
      // Mark newly created visitors as dirty
      for (const nvId of newVisitorIds) {
        if (visitors[nvId]) dirtyVisitors[nvId] = visitors[nvId];
      }
      newVisitorIds.clear();
      // Delta protocol: only send entities that changed this frame
      self.postMessage({
        type: 'SIM_UPDATE',
        payload: {
          visitors: Object.keys(dirtyVisitors).length > 0 ? dirtyVisitors : undefined,
          // Staff were never sent, so hired staff never appeared in the
          // main-thread state: invisible, and missing from saves.
          staff,
          vomitPoints,
          trashPoints,
          removedVisitors: removedVisitors.length > 0 ? [...removedVisitors] : undefined,
          fullSync: false
        }
      });
      removedVisitors.length = 0;
    }, (1000 / SIM_FPS) / currentSpeed);
  }
}

function stopLoops() {
  if (dayInterval !== null) self.clearInterval(dayInterval);
  if (simInterval !== null) self.clearInterval(simInterval);
  if (spawnInterval !== null) self.clearInterval(spawnInterval);
  dayInterval = null;
  simInterval = null;
  spawnInterval = null;
}

// ═══════════════════════════════════
// Day Tick
// ═══════════════════════════════════
function simulateDayTick() {
  currentDay++;
  totalDaysElapsed++;
  updateWeather();
  updateFacilityAging();
  checkAchievements();
  checkScenarioWin();
  checkBreakdowns();
  updateSatisfaction();
  updateStarRating();
  generateTrash();
  updateSceneryDecay();
  // Keep the main thread's age/totalRides (info card) current.
  self.postMessage({ type: 'FACILITY_STATS', payload: facilities.map(f => ({
    instanceId: f.instanceId, age: f.age, totalRides: f.totalRides, durability: f.durability,
  })) });

  // Monthly settlement
  if (currentDay % CONSTANTS.DAYS_PER_MONTH === 0) {
    doMonthlySettlement();
    currentMonth++;
    if (unlockedTechs.includes('ops_2')) {
        applyIntelligentPricing();
    }
  }

  // Track peak
  const vCount = Object.keys(visitors).length;
  if (vCount > visitorPeak) visitorPeak = vCount;
}

// ═══════════════════════════════════
// Visitor Spawning (PRD §5.2.6)
// ═══════════════════════════════════
// Spawning is decoupled from the day tick and runs per real minute
// (see startLoops). Base rate is (rating / 100) * 42 visitors/min,
// scaled by how much there is to do: total ride appeal gates inflow
// (factor 0.1 for an empty park, ~0.42 with one merry-go-round,
// 1.0 once appeal reaches ~126, e.g. merry-go-round + pirate ship
// + bumper cars). Playtest (2026-12-20, scratch scenario, one ride)
// showed the old rate — (rating/100)*70 with no appeal gate —
// printing money: ~39 visitors/day at rating 50, ~$700/day revenue
// against ~$615/month of expenses, $10,254 and 368 visitors by
// day 13, and an empty park still earned $10/visitor in tickets.
// With the gate, a starter park at rating 50, sunny, $6 ticket
// draws ~9 visitors/day (~$110/day all-in), and inflow grows as
// the player builds more rides — the core tycoon loop.
function spawnRatePerMinute(): number {
  // Base rate scales with satisfaction
  let spawnRate = (rating / 100) * 42;

  // Appeal gate: visitors come for rides, not for an empty field.
  let rideAppeal = 0;
  for (const fac of facilities) {
    const def = FACILITIES[fac.typeId];
    if (def && (def.category === 'thrill' || def.category === 'gentle') && !fac.breakdown) {
      rideAppeal += def.appeal || 0;
    }
  }
  spawnRate *= Math.min(1, 0.1 + rideAppeal / 140);

  // Weather modifier
  spawnRate *= (CONSTANTS.WEATHER_VISITOR_MULT[weather] || 1.0);

  // Ticket price modifier
  if (ticketMode === 'paid') {
    spawnRate *= Math.max(0.2, 1 - (ticketPrice / 10) * 0.08);
  }

  // Soft cap reduction
  if (Object.keys(visitors).length >= CONSTANTS.VISITOR_SOFT_CAP) {
    spawnRate *= 0.5;
  }

  return spawnRate;
}

function spawnVisitors(count: number) {
  for (let i = 0; i < count; i++) {
    if (Object.keys(visitors).length >= CONSTANTS.VISITOR_HARD_CAP) break;
    createVisitor();
  }
}

function createVisitor() {
  const vId = `vis_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const ageGroups: VisitorAgeGroup[] = ['child', 'teen', 'adult', 'family'];
  const ageGroup = ageGroups[Math.floor(Math.random() * ageGroups.length)];

  // 2% chance of VIP visitor
  const isVIP = Math.random() < 0.02;

  // Park entrance is at the bottom center of the grid
  const gridCenter = (gridSize / 2) * CONSTANTS.CELL_SIZE;
  // Add slight random spread so visitors don't stack exactly
  const entranceX = gridCenter + (Math.random() - 0.5) * CONSTANTS.CELL_SIZE * 4;
  const entranceZ = 2 + Math.random() * CONSTANTS.CELL_SIZE;

  // Deduct ticket
  if (ticketMode === 'paid' && ticketPrice > 0) {
    monthRevenue += ticketPrice;
    self.postMessage({ type: 'ECONOMY_UPDATE', payload: { type: 'INCOME', amount: ticketPrice, reason: 'ticket' } });
  }

  // Holiday spending boost (PRD §5.6)
  const spendingWillingness = (0.5 + Math.random()) * (weather === 'holiday' ? 1.3 : 1.0);

  visitors[vId] = {
    id: vId,
    pos: { x: entranceX, z: entranceZ },
    targetPos: null,
    targetFacilityId: null,
    state: 'entering',
    needs: { hunger: 80, thirst: 80, toilet: 10, fatigue: 10, nausea: 0, fun: 70 },
    money: (isVIP ? 80 : CONSTANTS.VISITOR_MIN_MONEY) + Math.random() * (CONSTANTS.VISITOR_MAX_MONEY - CONSTANTS.VISITOR_MIN_MONEY),
    satisfaction: 60,
    isVIP,
    ageGroup,
    excitementPref: 1 + Math.floor(Math.random() * 10),
    nauseaTolerance: 1 + Math.floor(Math.random() * 10),
    patience: CONSTANTS.VISITOR_DEFAULT_PATIENCE_MIN + Math.random() * (CONSTANTS.VISITOR_DEFAULT_PATIENCE_MAX - CONSTANTS.VISITOR_DEFAULT_PATIENCE_MIN),
    spendingWillingness,
    path: [],
    pathIndex: 0,
    queueStartTime: 0,
    lastHighNauseaRide: false,
    ridesCount: 0,
    enteredOnDay: currentDay,
    lastDecisionTime: Date.now(),
  };
  newVisitorIds.add(vId);

  if (isVIP) {
    self.postMessage({ type: 'MESSAGE', payload: {
      id: `msg_vip_${Date.now()}`,
      text: `🌟 网红博主到访！这位VIP游客消费意愿极强，满意度将影响明日游客量`,
      priority: 'milestone', timestamp: Date.now()
    }});
  }
}

// ═══════════════════════════════════
// Weather (PRD §5.6)
// ═══════════════════════════════════
function triggerRandomEvent() {
  const roll = Math.random();
  if (roll < 0.08) {
    // Sponsor offer
    monthRevenue += 300;
    self.postMessage({ type: 'ECONOMY_UPDATE', payload: { type: 'INCOME', amount: 300, reason: 'sponsor' } });
    self.postMessage({ type: 'MESSAGE', payload: {
      id: `msg_event_${Date.now()}`,
      text: '💰 本地企业赞助了 $300！', priority: 'info', timestamp: Date.now()
    }});
  } else if (roll < 0.14 && rating < 50) {
    // Warning about low satisfaction
    self.postMessage({ type: 'MESSAGE', payload: {
      id: `msg_event_${Date.now()}`,
      text: '📋 旅游局提醒：游客满意度偏低，请改善服务质量！', priority: 'warning', timestamp: Date.now()
    }});
  } else if (roll < 0.18 && visitorPeak > 100) {
    // Crowd surge
    self.postMessage({ type: 'MESSAGE', payload: {
      id: `msg_event_${Date.now()}`,
      text: '🎪 附近活动吸引了大批游客！今日入园人数增加', priority: 'info', timestamp: Date.now()
    }});
  }
}

function updateWeather() {
  // Change weather + random events every ~5 days
  if (currentDay % 5 === 0) {
    weather = nextWeather;
    nextWeather = rollWeather();
    triggerRandomEvent();
    self.postMessage({ type: 'WEATHER_UPDATE', payload: { current: weather, next: nextWeather } });

    // Heavy rain → pause outdoor facilities
    if (weather === 'heavy_rain') {
      self.postMessage({ type: 'MESSAGE', payload: {
        id: `msg_${Date.now()}`, text: '暴雨来袭！户外设施已暂停运营',
        priority: 'warning', timestamp: Date.now()
      }});
    }
    if (weather === 'holiday') {
      self.postMessage({ type: 'MESSAGE', payload: {
        id: `msg_${Date.now()}`, text: '🎉 节假日！游客量和消费意愿大增',
        priority: 'milestone', timestamp: Date.now()
      }});
    }
  }
}

function rollWeather(): WeatherType {
  const r = Math.random();
  let cumulative = 0;
  for (const [w, p] of Object.entries(CONSTANTS.WEATHER_PROBS)) {
    cumulative += p;
    if (r < cumulative) return w as WeatherType;
  }
  return 'sunny';
}

// ═══════════════════════════════════
// Facility Aging & Breakdowns (PRD §5.4.3)
// ═══════════════════════════════════
function updateFacilityAging() {
  for (const fac of facilities) {
    fac.age++;
  }
}

function checkBreakdowns() {
  for (const fac of facilities) {
    if (fac.breakdown) continue;
    const def = FACILITIES[fac.typeId];
    if (!def || def.category === 'scenery' || def.category === 'facility') continue;

    // Breakdown formula from PRD
    let breakdownChance = fac.age * 0.001 + fac.totalRides * 0.0005;

    // Track complexity bonus for coasters
    if (fac.trackPieces) {
      for (const piece of fac.trackPieces) {
        const stats: Record<string, number> = { 
            straight: 0, 
            climb: 0.001, 
            dive: 0.003, 
            loop: 0.008, 
            mega_loop: 0.012, 
            vertical_climb: 0.010, 
            vertical_dive: 0.012 
        };
        breakdownChance += stats[piece.type] || 0;
      }
    }

    // Security nearby reduces chance
    for (const s of Object.values(staff)) {
      if (s.type === 'security') {
        const dx = s.pos.x - fac.x * CONSTANTS.CELL_SIZE;
        const dz = s.pos.z - fac.z * CONSTANTS.CELL_SIZE;
        if (dx * dx + dz * dz < 400) breakdownChance *= 0.2;
      }
    }

    if (Math.random() < breakdownChance * 0.1) { // Scale down for per-day check
      fac.breakdown = true;
      self.postMessage({ type: 'FACILITY_BREAKDOWN', payload: fac.instanceId });
      self.postMessage({ type: 'MESSAGE', payload: {
        id: `msg_${Date.now()}`, text: `⚠️ ${def.name} 发生故障！`,
        priority: 'critical', timestamp: Date.now(),
        targetId: fac.instanceId,
        targetPos: { x: fac.x * CONSTANTS.CELL_SIZE, z: fac.z * CONSTANTS.CELL_SIZE }
      }});
    }
  }
}

// ═══════════════════════════════════
// Trash Generation
// ═══════════════════════════════════
function generateTrash() {
  const vCount = Object.keys(visitors).length;
  const trashCount = Math.floor(vCount * 0.02);
  for (let i = 0; i < trashCount; i++) {
    const vs = Object.values(visitors);
    if (vs.length === 0) break;
    const v = vs[Math.floor(Math.random() * vs.length)];
    const tId = `trash_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    trashPoints[tId] = { id: tId, pos: { ...v.pos }, amount: 1 };
  }
}

// ═══════════════════════════════════
// Satisfaction (PRD §5.3.3)
// ═══════════════════════════════════
function updateSatisfaction() {
  const vs = Object.values(visitors);
  if (vs.length === 0) { rating = 50; self.postMessage({ type: 'RATING_UPDATE', payload: rating }); return; }

  // 1. Experience score (avg fun / rides)
  let totalFun = 0;
  for (const v of vs) totalFun += v.needs.fun;
  satExperience = Math.min(100, (totalFun / vs.length));

  // 2. Cleanliness (inverse of vomit + trash density)
  const dirtyCount = Object.keys(vomitPoints).length + Object.keys(trashPoints).length;
  satCleanliness = Math.max(0, 100 - dirtyCount * 3);

  // 3. Environment (Scenery boost)
  let totalEnvBoost = 0;
  let sceneryCount = 0;
  for (const fac of facilities) {
    const def = FACILITIES[fac.typeId];
    if (def?.category === 'scenery') {
      sceneryCount++;
      const maintenance = sceneryMaintenance[fac.instanceId] ?? 100;
      totalEnvBoost += (def.envBoost || 0) * (maintenance / 100);
    }
  }
  // Environment score based on scenery density and maintenance
  satEnvironment = Math.min(100, (sceneryCount * 5) + (totalEnvBoost / Math.max(1, sceneryCount / 2)));

  // 4. Value for money
  satValue = ticketPrice > 0 ? Math.max(20, 80 - ticketPrice * 2) : 70;

  // 5. Staff service
  const staffCount = Object.keys(staff).length;
  const cleanerCount = Object.values(staff).filter(s => s.type === 'cleaner').length;
  const entertainerCount = Object.values(staff).filter(s => s.type === 'entertainer').length;
  satService = Math.min(100, (cleanerCount * 15) + (entertainerCount * 20) + (staffCount * 5));

  // Balanced PRD weights with environment included
  rating = Math.floor(
    0.35 * satExperience +
    0.25 * satCleanliness +
    0.15 * satEnvironment +
    0.15 * satValue +
    0.10 * satService
  );
  rating = Math.max(0, Math.min(100, rating));

  self.postMessage({ type: 'RATING_UPDATE', payload: rating });
}

function updateSceneryDecay() {
  for (const fac of facilities) {
    if (FACILITIES[fac.typeId]?.category === 'scenery') {
      const current = sceneryMaintenance[fac.instanceId] ?? 100;
      sceneryMaintenance[fac.instanceId] = Math.max(0, current - 2); // 2% decay per day
    }
  }
}

// ═══════════════════════════════════
// Star Rating (PRD §4.4)
// ═══════════════════════════════════
function updateStarRating() {
  const vCount = Object.keys(visitors).length;
  let newStars = 0;
  for (const req of STAR_REQUIREMENTS) {
    if (rating >= req.satisfactionMin && vCount >= req.visitorMin) {
      newStars = req.stars;
    }
  }
  if (newStars > stars) {
    stars = newStars;
    self.postMessage({ type: 'STAR_UPDATE', payload: stars });
    self.postMessage({ type: 'MESSAGE', payload: {
      id: `msg_${Date.now()}`, text: `🌟 恭喜！公园已达到 ${'★'.repeat(stars)} 评级！`,
      priority: 'milestone', timestamp: Date.now()
    }});
  }
}

// ═══════════════════════════════════
// Monthly Settlement
// ═══════════════════════════════════
function doMonthlySettlement() {
  const staffCounts: Record<string, number> = {};
  for (const s of Object.values(staff)) {
    staffCounts[s.type] = (staffCounts[s.type] || 0) + 1;
  }

  // Research budget is included so the settlement message shows the
  // full monthly spend; it is deducted separately by the main thread
  // (useGameState.advanceDay), so it is excluded from the deduction
  // below to avoid charging it twice.
  const settlement = calcMonthlySettlement(
    facilities, staffCounts, loan, monthlyResearchBudget, monthRevenue
  );
  if (settlement.netIncome > 0) firstProfitAchieved = true;

  self.postMessage({ type: 'MONTH_SETTLEMENT', payload: {
    ...settlement,
    monthIndex: currentMonth,
    visitorPeak,
    satisfaction: rating,
  }});

  // Deduct expenses (excluding research, deducted by main thread)
  self.postMessage({ type: 'ECONOMY_UPDATE', payload: {
    type: 'SPEND', amount: -(settlement.totalExpenses - settlement.researchCost), reason: 'monthly'
  }});

  // Loan interest accrues onto the principal; tell the main thread,
  // otherwise the next SYNC_SETTINGS overwrites it with the old value.
  if (loan.principal > 0) {
    loan.principal = Math.round(loan.principal * (1 + loan.monthlyRate) * 100) / 100;
    self.postMessage({ type: 'LOAN_UPDATE', payload: { ...loan } });
  }

  monthRevenue = 0;
  visitorPeak = 0;

  self.postMessage({ type: 'MESSAGE', payload: {
    id: `msg_${Date.now()}`,
    text: `📊 月度结算: 收入 $${settlement.totalRevenue.toLocaleString()} | 支出 $${settlement.totalExpenses.toLocaleString()}`,
    priority: 'info', timestamp: Date.now()
  }});
}

/**
 * PRD §5.5.2: Intelligent Pricing System (ops_2)
 * Auto-adjusts ticket prices monthly based on park rating and demand.
 */
function applyIntelligentPricing() {
    for (const fac of facilities) {
        if (!FACILITIES[fac.typeId]) continue;
        const def = FACILITIES[fac.typeId];
        if (def.category === 'thrill' || def.category === 'gentle') {
            // If rating is high, we can push price up slightly
            if (rating > 80 && fac.ticketPrice < 15) {
                fac.ticketPrice += 1;
            } else if (rating < 50 && fac.ticketPrice > 3) {
                fac.ticketPrice -= 1;
            }
        }
    }
    self.postMessage({ type: 'MESSAGE', payload: {
        id: `msg_pricing_${Date.now()}`,
        text: '📈 智能调价系统已根据公园评级自动优化了设施价格',
        priority: 'info', timestamp: Date.now()
    }});
}

// ═══════════════════════════════════
// Frame Simulation (10 FPS)
// ═══════════════════════════════════
let lastSpatialRebuild = 0;

function simulateFrame(dirtyVisitors?: Record<string, Visitor>) {
  // Each sim frame advances 0.1s of game time regardless of speed:
  // the frame interval is 100ms/currentSpeed of real time, so at x4
  // frames arrive 4x as often and needs must decay 4x as fast in
  // real time. dt = 0.1/currentSpeed did the opposite — visitor
  // lifetime in real seconds was identical at x1 and x4 while spawn
  // rate scaled with speed, so x4 inflated the concurrent visitor
  // count ~4x and star thresholds (50/150/300 visitors) collapsed:
  // a one-ride park hit 213 visitors / 2 stars by day 5 at x4.
  const dt = 0.1;
  if (Date.now() - lastSpatialRebuild > 2000) {
    rebuildSpatialIndex();
    lastSpatialRebuild = Date.now();
  }
  simulateVisitors(dt, dirtyVisitors);
  simulateStaff(dt);
  checkVandalismConsequences();
  updateCongestionMap();
}

// ═══════════════════════════════════
// Visitor Simulation (PRD §5.2)
// ═══════════════════════════════════
function simulateVisitors(dt: number, dirtyVisitors?: Record<string, Visitor>) {
  const speed = 2.0;
  const now = Date.now();

  for (const vId in visitors) {
    const v = visitors[vId];
    const prevState = v.state;
    const prevX = v.pos.x;
    const prevZ = v.pos.z;

    // ── Needs decay ──
    v.needs.hunger = Math.max(0, v.needs.hunger - CONSTANTS.NEEDS.HUNGER_DECAY * dt);
    v.needs.thirst = Math.max(0, v.needs.thirst - CONSTANTS.NEEDS.THIRST_DECAY * dt);
    v.needs.toilet = Math.min(100, v.needs.toilet + CONSTANTS.NEEDS.TOILET_DECAY * dt);
    v.needs.fatigue = Math.min(100, v.needs.fatigue + CONSTANTS.NEEDS.FATIGUE_DECAY * dt);
    v.needs.fun = Math.max(0, v.needs.fun - CONSTANTS.NEEDS.FUN_DECAY * dt);

    // ── Entertainer buff (spatial index) ──
    const nearbyStaff = getNearbyStaff(v.pos.x, v.pos.z);
    for (const s of nearbyStaff) {
      if (s.type === 'entertainer' && s.energy > 10) {
        const dx = s.pos.x - v.pos.x;
        const dz = s.pos.z - v.pos.z;
        if (dx * dx + dz * dz < (CONSTANTS.ENTERTAINER_RADIUS * CONSTANTS.CELL_SIZE) ** 2) {
          v.needs.fun = Math.min(100, v.needs.fun + 0.5 * dt);
          v.needs.fatigue = Math.max(0, v.needs.fatigue - 0.2 * dt);
        }
      }
    }

    // ── Weather effects ──
    if (weather === 'light_rain') {
      // Check if under weather tent
      const underTent = facilities.some(f =>
        f.typeId === 'weather_tent' &&
        Math.abs(v.pos.x - f.x * CONSTANTS.CELL_SIZE) < 6 &&
        Math.abs(v.pos.z - f.z * CONSTANTS.CELL_SIZE) < 6
      );
      if (!underTent) {
        v.satisfaction = Math.max(0, v.satisfaction - 0.3 * dt);
      }
    }

    // ── Scenery proximity boost (spatial index) ──
    for (const fac of getNearbyScenery(v.pos.x, v.pos.z)) {
      const def = FACILITIES[fac.typeId];
      if (def?.category === 'scenery') {
        const dx = fac.x * CONSTANTS.CELL_SIZE - v.pos.x;
        const dz = fac.z * CONSTANTS.CELL_SIZE - v.pos.z;
        const radius = (def.envRadius || 3) * CONSTANTS.CELL_SIZE;
        if (dx * dx + dz * dz < radius * radius) {
          const maintenance = sceneryMaintenance[fac.instanceId] ?? 100;
          if (maintenance > 50) {
            v.satisfaction = Math.min(100, v.satisfaction + 0.1 * dt);
            v.needs.fun = Math.min(100, v.needs.fun + 0.05 * dt);
          }
        }
      }
    }

    // ── Vomiting ──
    if (v.needs.nausea > CONSTANTS.NEEDS.NAUSEA_VOMIT_THRESHOLD && v.state !== 'vomiting') {
      if (Math.random() < 0.02) {
        v.state = 'vomiting';
        const pId = `vomit_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
        vomitPoints[pId] = { id: pId, pos: { ...v.pos } };
        v.needs.nausea = Math.max(0, v.needs.nausea - 30);
        v.satisfaction -= 10;
        addVisitorTimeout(vId, Math.max(500, 3000 / currentSpeed), () => {
          if (visitors[vId]) visitors[vId].state = 'idle';
        });
        continue;
      }
    }

    // ── Leave conditions ──
    if (v.satisfaction < 20 || v.money <= 0 ||
        (v.needs.hunger <= 0 && v.needs.thirst <= 0)) {
      v.state = 'leaving';
    }

    // ── State Machine ──
    switch (v.state) {
      case 'entering':
        v.state = 'idle';
        break;

      case 'idle':
        if (now - (v.lastDecisionTime || 0) > getDecisionFrequency()) {
            handleVisitorDecision(v);
            v.lastDecisionTime = now;
        }
        break;

      case 'walking':
        moveAlongPath(v, speed);
        break;

      case 'queuing': {
        // Check patience (patience is in game seconds; waitTime is
        // real seconds, so scale it by the current speed)
        const waitTime = ((now - v.queueStartTime) / 1000) * currentSpeed;
        if (waitTime > v.patience) {
          v.state = 'idle';
          v.satisfaction -= 5;
          v.targetFacilityId = null;
          v.targetPos = null;
        }
        // Facility processes them — handled elsewhere in ride tick
        break;
      }

      case 'riding':
        // Handled by timeout set when ride starts
        break;

      case 'eating':
        // Handled by timeout
        break;

      case 'resting':
        v.needs.fatigue = Math.max(0, v.needs.fatigue - 2 * dt);
        v.needs.nausea = Math.max(0, v.needs.nausea - 1 * dt);
        if (v.needs.fatigue < 20 && v.needs.nausea < 20) {
          v.state = 'idle';
        }
        break;

      case 'first_aid':
        v.needs.nausea = Math.max(0, v.needs.nausea - 5 * dt);
        if (v.needs.nausea < 10) {
          v.state = 'idle';
        }
        break;

      case 'vomiting':
        // Handled by timeout set above  
        break;

      case 'leaving': {
        const gridSizeCells = Math.max(gridSize, roadGrid.length);
        const entrance = { x: (gridSizeCells / 2) * CONSTANTS.CELL_SIZE, z: 2 };
        const dx = entrance.x - v.pos.x;
        const dz = entrance.z - v.pos.z;
        const dist = Math.sqrt(dx * dx + dz * dz);
        if (dist < speed) {
          clearVisitorTimeouts(vId);
          removedVisitors.push(vId);
          delete visitors[vId];
        } else {
          v.pos.x += (dx / dist) * speed;
          v.pos.z += (dz / dist) * speed;
        }
        break;
      }
    }

    // Mark dirty if state or position changed
    if (dirtyVisitors && visitors[vId] &&
        (v.state !== prevState || v.pos.x !== prevX || v.pos.z !== prevZ)) {
      dirtyVisitors[vId] = v;
    }
  }
}

// ── stale visitor cleanup (removals are not dirty, they're deletions) ──

// ═══════════════════════════════════
// Visitor Decision (PRD §5.2.4)
// ═══════════════════════════════════

// ═══════════════════════════════════
// Visitor Decision (PRD §5.2.4)
// ═══════════════════════════════════
function handleVisitorDecision(v: Visitor) {
  // Check urgent needs first
  if (v.needs.nausea > CONSTANTS.NEEDS.NAUSEA_FIRSTAID_THRESHOLD) {
    seekFacilityOfType(v, 'first_aid');
    return;
  }
  if (v.needs.toilet > CONSTANTS.NEEDS.TOILET_THRESHOLD) {
    seekFacilityOfType(v, 'restroom');
    return;
  }
  if (v.needs.fatigue > CONSTANTS.NEEDS.FATIGUE_THRESHOLD) {
    seekFacilityOfType(v, 'bench');
    if (v.state === 'walking') { v.state = 'walking'; return; }
    // No bench found; rest in place
    v.state = 'resting';
    return;
  }
  if (v.needs.hunger < CONSTANTS.NEEDS.HUNGER_THRESHOLD) {
    seekFacilityOfType(v, 'burger_stall') || seekFacilityOfType(v, 'restaurant');
    return;
  }
  if (v.needs.thirst < CONSTANTS.NEEDS.THIRST_THRESHOLD) {
    seekFacilityOfType(v, 'drink_stall');
    return;
  }

  // Fun seeking — utility scoring
  if (v.needs.fun < CONSTANTS.NEEDS.FUN_THRESHOLD || Math.random() < 0.15) {
    seekBestRide(v);
    return;
  }

  // Wander
  randomWander(v);
}

/**
 * PRD §5.5.2: Pathfinding/Decision efficiency optimization (ops_1)
 * If unlocked, the decision interval for visitors is slightly reduced globally.
 */
function getDecisionFrequency(): number {
    // Real milliseconds between decisions; divide by speed so the
    // interval is 3s of game time at every speed.
    return (unlockedTechs.includes('ops_1') ? 2000 : 3000) / currentSpeed;
}

function seekFacilityOfType(v: Visitor, typeId: string): boolean {
  const candidates = facilities.filter(f => {
    if (f.typeId !== typeId) return false;
    if (f.breakdown) return false;
    if (weather === 'heavy_rain' && FACILITIES[f.typeId]?.isOutdoor) return false;
    return true;
  });

  if (candidates.length === 0) return false;

  // Find nearest
  let nearest = candidates[0];
  let nearestDist = Infinity;
  for (const c of candidates) {
    const dx = c.x * CONSTANTS.CELL_SIZE - v.pos.x;
    const dz = c.z * CONSTANTS.CELL_SIZE - v.pos.z;
    const dist = dx * dx + dz * dz;
    if (dist < nearestDist) {
      nearestDist = dist;
      nearest = c;
    }
  }

  setVisitorTarget(v, nearest);
  return true;
}

function seekBestRide(v: Visitor) {
  const prefs = CONSTANTS.AGE_PREFERENCES[v.ageGroup];
  let bestFac: PlacedFacility | null = null;
  let bestUtility = -Infinity;

  for (const fac of facilities) {
    const def = FACILITIES[fac.typeId];
    if (!def || fac.breakdown) continue;
    if (def.category !== 'thrill' && def.category !== 'gentle') continue;
    if (weather === 'heavy_rain' && def.isOutdoor) continue;

    const dx = fac.x * CONSTANTS.CELL_SIZE - v.pos.x;
    const dz = fac.z * CONSTANTS.CELL_SIZE - v.pos.z;
    const dist = Math.sqrt(dx * dx + dz * dz);

    // Preference matching
    let prefMultiplier = 1.0;
    if (def.category === 'thrill') {
      prefMultiplier = (prefs?.thrillWeight || 1.0) * (v.excitementPref / 5);
    } else if (def.category === 'gentle') {
      prefMultiplier = (prefs?.gentleWeight || 1.0);
    }

    // Queue estimate (rough)
    const queueLen = countQueueFor(fac.instanceId);
    const queueTimeWeight = 1 + queueLen * 0.2;

    // Needs urgency
    const funUrgency = Math.max(1, (100 - v.needs.fun) / 20);

    // Utility = appeal × preference / (distance × queue) × urgency
    const appeal = def.appeal || 50;
    const utility = (appeal * prefMultiplier) / (Math.max(1, dist / CONSTANTS.CELL_SIZE) * queueTimeWeight) * funUrgency;

    // Price check
    const price = fac.ticketPrice || DEFAULT_TICKET_PRICES[fac.typeId] || 5;
    if (price > v.money) continue;

    // Acceptance rate
    const acceptance = calcAcceptanceRate(fac.typeId, price);
    if (Math.random() > acceptance * v.spendingWillingness) continue;

    if (utility > bestUtility) {
      bestUtility = utility;
      bestFac = fac;
    }
  }

  if (bestFac) {
    setVisitorTarget(v, bestFac);
  } else {
    randomWander(v);
  }
}

function countQueueFor(facilityId: string): number {
  let count = 0;
  for (const v of Object.values(visitors)) {
    if (v.targetFacilityId === facilityId && (v.state === 'queuing' || v.state === 'walking')) {
      count++;
    }
  }
  return count;
}

function setVisitorTarget(v: Visitor, fac: PlacedFacility) {
  const def = FACILITIES[fac.typeId];
  if (!def) return;

  const targetX = fac.x + Math.floor(def.sizeX / 2);
  const targetZ = fac.z + Math.floor(def.sizeZ / 2);

  // A* pathfinding
  const startGrid = {
    x: Math.floor(v.pos.x / CONSTANTS.CELL_SIZE),
    z: Math.floor(v.pos.z / CONSTANTS.CELL_SIZE)
  };

  if (weightGrid.length > 0) {
    const path = findPath(weightGrid, startGrid, { x: targetX, z: targetZ });
    if (path.length > 0) {
      v.path = path.map(p => ({ x: p.x * CONSTANTS.CELL_SIZE + CONSTANTS.CELL_SIZE / 2, z: p.z * CONSTANTS.CELL_SIZE + CONSTANTS.CELL_SIZE / 2 }));
      v.pathIndex = 0;
      v.targetFacilityId = fac.instanceId;
      v.state = 'walking';
      return;
    }
  }

  // Fallback: direct walk
  v.targetPos = {
    x: fac.x * CONSTANTS.CELL_SIZE + (def.sizeX * CONSTANTS.CELL_SIZE) / 2,
    z: fac.z * CONSTANTS.CELL_SIZE + (def.sizeZ * CONSTANTS.CELL_SIZE) / 2,
  };
  v.targetFacilityId = fac.instanceId;
  v.state = 'walking';
}

function randomWander(v: Visitor) {
  const gridSizeCells = Math.max(gridSize, roadGrid.length);
  v.targetPos = {
    x: Math.max(2, Math.min(gridSizeCells * CONSTANTS.CELL_SIZE - 2, v.pos.x + (Math.random() - 0.5) * 20)),
    z: Math.max(2, Math.min(gridSizeCells * CONSTANTS.CELL_SIZE - 2, v.pos.z + (Math.random() - 0.5) * 20)),
  };
  v.targetFacilityId = null;
  v.path = [];
  v.state = 'walking';
}

function moveAlongPath(v: Visitor, speed: number) {
  // Use A* path if available
  if (v.path.length > 0 && v.pathIndex < v.path.length) {
    const target = v.path[v.pathIndex];
    const dx = target.x - v.pos.x;
    const dz = target.z - v.pos.z;
    const dist = Math.sqrt(dx * dx + dz * dz);

    if (dist < speed) {
      v.pos = { ...target };
      v.pathIndex++;

      if (v.pathIndex >= v.path.length) {
        // Arrived at destination
        arriveAtTarget(v);
      }
    } else {
      v.pos.x += (dx / dist) * speed;
      v.pos.z += (dz / dist) * speed;
    }
    return;
  }

  // Fallback to direct movement
  if (v.targetPos) {
    const dx = v.targetPos.x - v.pos.x;
    const dz = v.targetPos.z - v.pos.z;
    const dist = Math.sqrt(dx * dx + dz * dz);

    if (dist < speed) {
      v.pos = { ...v.targetPos };
      arriveAtTarget(v);
    } else {
      v.pos.x += (dx / dist) * speed;
      v.pos.z += (dz / dist) * speed;
    }
  } else {
    v.state = 'idle';
  }
}

function arriveAtTarget(v: Visitor) {
  if (!v.targetFacilityId) {
    v.state = 'idle';
    return;
  }

  const fac = facilities.find(f => f.instanceId === v.targetFacilityId);
  if (!fac) { v.state = 'idle'; v.targetFacilityId = null; return; }

  const def = FACILITIES[fac.typeId];
  if (!def) { v.state = 'idle'; return; }

  // Check capacity
  const queueLen = countQueueFor(fac.instanceId);
  const capacity = def.capacity || 20;

  if (queueLen > capacity * 2) {
    v.satisfaction -= 3;
    v.state = 'idle';
    v.targetFacilityId = null;
    return;
  }

  // Handle by facility type
  if (def.category === 'thrill' || def.category === 'gentle') {
    // Queuing
    v.state = 'queuing';
    v.queueStartTime = Date.now();

    // Process ride after simulated queue wait
    const waitMs = Math.min(queueLen * 2000, 10000);
    scheduleSimTimeout(() => {
      if (!visitors[v.id] || visitors[v.id].state !== 'queuing') return;

      const currentFac = facilities.find(f => f.instanceId === v.targetFacilityId);
      if (!currentFac || currentFac.breakdown) {
        v.state = 'idle';
        v.satisfaction -= 5;
        return;
      }

      // Start riding
      v.state = 'riding';
      const price = currentFac.ticketPrice || DEFAULT_TICKET_PRICES[currentFac.typeId] || 5;
      v.money -= price;
      monthRevenue += price;
      self.postMessage({ type: 'ECONOMY_UPDATE', payload: { type: 'INCOME', amount: price, reason: 'ride' } });

      // Apply effects
      const excitement = def.excitement || 0;
      const nauseaVal = def.nausea || 0;
      v.needs.fun = Math.min(100, v.needs.fun + excitement * 8);
      const nauseaIncrease = nauseaVal * (1 - v.nauseaTolerance / 10);
      v.needs.nausea = Math.min(100, v.needs.nausea + nauseaIncrease * 3);

      // Consecutive high nausea
      if (nauseaVal > 5 && v.lastHighNauseaRide) {
        v.needs.nausea = Math.min(100, v.needs.nausea + 20);
      }
      v.lastHighNauseaRide = nauseaVal > 5;

      v.satisfaction += excitement * 2;
      v.ridesCount++;
      currentFac.totalRides++;

      // Ride duration: use track length for coasters, default for others
      let duration: number;
      if (currentFac.trackPieces && currentFac.trackPieces.length > 0) {
        // Track length × 2 seconds, clamped to 30s–300s (PRD §5.1.5)
        duration = Math.min(300000, Math.max(30000, currentFac.trackPieces.length * 2000));
      } else {
        duration = def.rideDuration || 15000;
      }
      addVisitorTimeout(v.id, Math.min(duration / currentSpeed, 5000), () => {
        if (visitors[v.id]) {
          visitors[v.id].state = 'idle';
          visitors[v.id].targetFacilityId = null;
        }
      });
    }, waitMs / currentSpeed);

  } else if (def.category === 'shop') {
    // Eating/drinking
    v.state = 'eating';
    const price = fac.ticketPrice || DEFAULT_TICKET_PRICES[fac.typeId] || 4;
    v.money -= price;
    monthRevenue += price;
    self.postMessage({ type: 'ECONOMY_UPDATE', payload: { type: 'INCOME', amount: price, reason: 'shop' } });
    // Shop costRate (30% of price) was defined but never deducted,
    // overstating shop profit by the full cost of goods.
    const cost = Math.round(price * (def.costRate ?? 0.3) * 100) / 100;
    if (cost > 0) {
      self.postMessage({ type: 'ECONOMY_UPDATE', payload: { type: 'SPEND', amount: -cost, reason: 'shop_cost' } });
    }

    if (fac.typeId === 'burger_stall' || fac.typeId === 'restaurant') {
      v.needs.hunger = Math.min(100, v.needs.hunger + 50);
    }
    if (fac.typeId === 'drink_stall') {
      v.needs.thirst = Math.min(100, v.needs.thirst + 60);
    }
    if (fac.typeId === 'restaurant') {
      v.needs.hunger = Math.min(100, v.needs.hunger + 70);
      v.needs.thirst = Math.min(100, v.needs.thirst + 30);
    }

    addVisitorTimeout(v.id, 3000 / currentSpeed, () => {
      if (visitors[v.id]) {
        visitors[v.id].state = 'idle';
        visitors[v.id].targetFacilityId = null;
      }
    });

  } else if (fac.typeId === 'restroom') {
    v.needs.toilet = 0;
    v.state = 'idle';
    v.targetFacilityId = null;

  } else if (fac.typeId === 'bench') {
    v.state = 'resting';
    v.targetFacilityId = null;

  } else if (fac.typeId === 'first_aid') {
    v.state = 'first_aid';
    v.targetFacilityId = null;

  } else {
    v.state = 'idle';
    v.targetFacilityId = null;
  }
}

// ═══════════════════════════════════
// Staff Simulation (PRD §5.4)
// ═══════════════════════════════════
function simulateStaff(dt: number) {
  const speed = 2.5;
  const now = Date.now();

  for (const sId in staff) {
    const s = staff[sId];

    // Entertainer rest cycle
    if (s.type === 'entertainer') {
      if (s.restingUntil > now) continue;
      s.energy = Math.max(0, s.energy - 0.05 * dt);
      if (s.energy <= 0) {
        s.restingUntil = now + CONSTANTS.ENTERTAINER_REST_DURATION / currentSpeed;
        s.energy = 100;
        s.targetPos = null;
        continue;
      }
    }

    if (!s.targetPos) {
      findStaffWork(s, now);
    }

    if (s.targetPos) {
      const dx = s.targetPos.x - s.pos.x;
      const dz = s.targetPos.z - s.pos.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      const staffSpeed = (CONSTANTS.STAFF_SPEED[s.type] || 1.0) * speed;

      if (dist < staffSpeed) {
        s.pos = { ...s.targetPos };
        handleStaffArrival(s);
        s.targetPos = null;
        s.targetInstanceId = null;
      } else {
        s.pos.x += (dx / dist) * staffSpeed;
        s.pos.z += (dz / dist) * staffSpeed;
      }
    }
  }
}

function isInPatrolZone(s: Staff, x: number, z: number): boolean {
  const gx = x / CONSTANTS.CELL_SIZE;
  const gz = z / CONSTANTS.CELL_SIZE;
  return gx >= s.patrolZone.x && gx < s.patrolZone.x + s.patrolZone.w &&
         gz >= s.patrolZone.z && gz < s.patrolZone.z + s.patrolZone.h;
}

function findStaffWork(s: Staff, now: number) {
  const zone = s.patrolZone;

  switch (s.type) {
    case 'cleaner': {
      // Priority: vomit > full trash > regular trash
      // 1. Vomit in zone
      for (const v of Object.values(vomitPoints)) {
        if (isInPatrolZone(s, v.pos.x, v.pos.z)) {
          s.targetPos = { ...v.pos };
          s.targetInstanceId = v.id;
          return;
        }
      }
      // 2. Trash in zone
      for (const t of Object.values(trashPoints)) {
        if (isInPatrolZone(s, t.pos.x, t.pos.z)) {
          s.targetPos = { ...t.pos };
          s.targetInstanceId = t.id;
          return;
        }
      }
      // 3. Scenery maintenance (PRD §5.4.3: Flower watering)
      for (const fac of facilities) {
        if (FACILITIES[fac.typeId]?.category === 'scenery') {
          const maintenance = sceneryMaintenance[fac.instanceId] ?? 100;
          if (maintenance < 70 && isInPatrolZone(s, fac.x * CONSTANTS.CELL_SIZE, fac.z * CONSTANTS.CELL_SIZE)) {
            s.targetPos = {
              x: fac.x * CONSTANTS.CELL_SIZE + (FACILITIES[fac.typeId].sizeX * CONSTANTS.CELL_SIZE) / 2,
              z: fac.z * CONSTANTS.CELL_SIZE + (FACILITIES[fac.typeId].sizeZ * CONSTANTS.CELL_SIZE) / 2
            };
            s.targetInstanceId = fac.instanceId;
            return;
          }
        }
      }
      break;
    }

    case 'mechanic': {
      // Check if inspection is due
      if (now - s.lastInspectionTime > CONSTANTS.MECHANIC_INSPECT_INTERVAL / currentSpeed) {
        // Find broken facilities in zone
        const broken = facilities.filter(f =>
          f.breakdown && isInPatrolZone(s, f.x * CONSTANTS.CELL_SIZE, f.z * CONSTANTS.CELL_SIZE)
        );
        if (broken.length > 0) {
          const target = broken[0];
          const def = FACILITIES[target.typeId];
          if (def) {
            s.targetPos = {
              x: target.x * CONSTANTS.CELL_SIZE + (def.sizeX * CONSTANTS.CELL_SIZE) / 2,
              z: target.z * CONSTANTS.CELL_SIZE + (def.sizeZ * CONSTANTS.CELL_SIZE) / 2,
            };
            s.targetInstanceId = target.instanceId;
            return;
          }
        }
        s.lastInspectionTime = now;
      }
      break;
    }

    case 'security': {
      // Check for vandalism (based on crowding × teen ratio)
      const vInZone = Object.values(visitors).filter(v =>
        isInPatrolZone(s, v.pos.x, v.pos.z)
      );
      const teens = vInZone.filter(v => v.ageGroup === 'teen').length;
      const crowding = vInZone.length / (zone.w * zone.h + 1);
      const vandalChance = crowding * 0.01 * (teens / (vInZone.length || 1));

      if (Math.random() < vandalChance) {
        if (teens > 0) {
          const teen = vInZone.find(v => v.ageGroup === 'teen')!;
          s.targetPos = { ...teen.pos };
          s.targetInstanceId = teen.id;
          // Track this incident
          const incId = `vandal_${now}`;
          vandalismIncidents[incId] = {
            startedAt: now,
            pos: { ...teen.pos },
            securityAssigned: true
          };
          return;
        }
      }
      break;
    }

    case 'entertainer':
      // Already handled: just wander in zone
      break;
  }

  // Wander within patrol zone
  s.targetPos = {
    x: (zone.x + Math.random() * zone.w) * CONSTANTS.CELL_SIZE,
    z: (zone.z + Math.random() * zone.h) * CONSTANTS.CELL_SIZE,
  };
}

function handleStaffArrival(s: Staff) {
  if (!s.targetInstanceId) return;

  switch (s.type) {
    case 'cleaner':
      // Clean vomit
      if (vomitPoints[s.targetInstanceId]) {
        delete vomitPoints[s.targetInstanceId];
      }
      // Clean trash
      if (trashPoints[s.targetInstanceId]) {
        delete trashPoints[s.targetInstanceId];
      }
      // Maintain scenery
      if (sceneryMaintenance[s.targetInstanceId] !== undefined) {
        sceneryMaintenance[s.targetInstanceId] = 100;
      }
      break;

    case 'mechanic':
      // Repair facility
      const fac = facilities.find(f => f.instanceId === s.targetInstanceId);
      if (fac && fac.breakdown) {
        // Repair takes time
        const baseRepairTime = CONSTANTS.MECHANIC_REPAIR_TIME;
        const actualRepairTime = unlockedTechs.includes('service_2') ? 8000 : baseRepairTime; // Medical/Service upgrade helps toolkit
        
        const targetId = s.targetInstanceId;
        scheduleSimTimeout(() => {
          const f = facilities.find(ff => ff.instanceId === targetId);
          if (!f) return; // Facility was removed while repairing
          if (f) {
            f.breakdown = false;
            f.lastRepairDay = currentDay;
            self.postMessage({ type: 'FACILITY_FIXED', payload: f.instanceId });
            self.postMessage({ type: 'MESSAGE', payload: {
              id: `msg_${Date.now()}`,
              text: `🔧 ${FACILITIES[f.typeId]?.name || '设施'} 已修复`,
              priority: 'info', timestamp: Date.now()
            }});
          }
        }, actualRepairTime / currentSpeed);
      }
      break;

    case 'security':
      // Resolve active vandalism incidents near this position
      for (const incId in vandalismIncidents) {
        const inc = vandalismIncidents[incId];
        const dx = inc.pos.x - s.pos.x;
        const dz = inc.pos.z - s.pos.z;
        if (dx * dx + dz * dz < 100) {
          delete vandalismIncidents[incId];
        }
      }
      // Deter nearby teens
      const nearby = Object.values(visitors).filter(v => {
        const dx = v.pos.x - s.pos.x;
        const dz = v.pos.z - s.pos.z;
        return dx * dx + dz * dz < 100 && v.ageGroup === 'teen';
      });
      for (const v of nearby) {
        v.satisfaction -= 2; // Deterrent effect
      }
      break;
  }
}

// ═══════════════════════════════════
// Vandalism Consequences (PRD §5.4.3)
// ═══════════════════════════════════
function checkVandalismConsequences() {
  const now = Date.now();
  for (const incId in vandalismIncidents) {
    const inc = vandalismIncidents[incId];
    // If unresolved for > 30 seconds, apply facility durability damage
    if (now - inc.startedAt > 30000) {
      // Find nearest facility in range
      let nearestFac: PlacedFacility | null = null;
      let nearestDist = Infinity;
      for (const fac of facilities) {
        const fx = fac.x * CONSTANTS.CELL_SIZE + FACILITIES[fac.typeId]!.sizeX * CONSTANTS.CELL_SIZE / 2;
        const fz = fac.z * CONSTANTS.CELL_SIZE + FACILITIES[fac.typeId]!.sizeZ * CONSTANTS.CELL_SIZE / 2;
        const dx = inc.pos.x - fx;
        const dz = inc.pos.z - fz;
        const dist = dx * dx + dz * dz;
        if (dist < nearestDist) {
          nearestDist = dist;
          nearestFac = fac;
        }
      }
      if (nearestFac && nearestDist < 40000) { // Within ~200 units
        (nearestFac as any).durability = Math.max(0, (nearestFac.durability ?? 100) - 10);
        if (nearestFac.durability <= 0 && !nearestFac.breakdown) {
          nearestFac.breakdown = true;
          self.postMessage({ type: 'FACILITY_BREAKDOWN', payload: nearestFac.instanceId });
          self.postMessage({ type: 'MESSAGE', payload: {
            id: `msg_${Date.now()}`,
            text: `🚨 ${FACILITIES[nearestFac.typeId]?.name || '设施'} 被破坏严重，已停止运营！`,
            priority: 'critical', timestamp: Date.now(),
            targetId: nearestFac.instanceId,
            targetPos: { x: nearestFac.x * CONSTANTS.CELL_SIZE, z: nearestFac.z * CONSTANTS.CELL_SIZE }
          }});
        }
      }
      delete vandalismIncidents[incId];
    }
  }
}

// ═══════════════════════════════════
// Road Congestion (PRD §5.1.4)
// ═══════════════════════════════════
function updateCongestionMap() {
  congestionMap = {};
  for (const v of Object.values(visitors)) {
    const gx = Math.floor(v.pos.x / CONSTANTS.CELL_SIZE);
    const gz = Math.floor(v.pos.z / CONSTANTS.CELL_SIZE);
    const key = `${gx},${gz}`;
    congestionMap[key] = (congestionMap[key] || 0) + 1;
  }
  // Rebuild weight grid with congestion data every ~5 seconds
  const now = Date.now();
  if (now - lastCongestionUpdate > 5000) {
    lastCongestionUpdate = now;
    weightGrid = buildWeightGrid(roadGrid, false, congestionMap);
  }
}
