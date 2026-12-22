import { useEffect, useRef, useCallback, useState } from 'react';
import { HUD } from './components/HUD';
import { BuildBar } from './components/BuildBar';
import { CoasterEditor } from './components/CoasterEditor';
import { BabylonCanvas } from './components/BabylonCanvas';
import { useGameState } from './store/useGameState';
import { useParkState } from './store/useParkState';
import { MessageFeed } from './components/MessageFeed';
import { MiniMap } from './components/MiniMap';
import { FacilityInfoCard } from './components/FacilityInfoCard';
import { VisitorInfoCard } from './components/VisitorInfoCard';
import { TutorialOverlay } from './components/TutorialOverlay';
import { TitleScreen } from './components/TitleScreen';
import { ScenarioSelect } from './components/ScenarioSelect';
import { BankruptcyOverlay } from './components/BankruptcyOverlay';
import { saveManager } from './engine/SaveSystem';
import { CONSTANTS } from './config/constants';
import { FACILITIES } from './config/facilities';
import type { PlacedFacility, SaveData } from './types';

export function App() {
  const workerRef = useRef<Worker | null>(null);
  const speed = useGameState(state => state.speed);
  const gamePaused = useGameState(state => state.gamePaused);
  const facilities = useParkState(state => state.facilities);
  const selectedFacilityId = useParkState(state => state.selectedFacilityId);
  const selectedVisitorId = useParkState(state => state.selectedVisitorId);
  const isSaving = useGameState(state => state.isSaving);
  // Returning players used to skip the title AND scenario selection
  // and land in a fresh default park (their previous park was never
  // loaded, and the 5-minute autosave would eventually overwrite
  // it). Now everyone sees the title screen: returning players get
  // one-click "continue last park" (most recent save/autosave) plus
  // "choose a new scenario"; first-time players get "start game".
  const [isReturning] = useState(() => {
    try { return localStorage.getItem('coast_returning') === 'true'; } catch { return false; }
  });
  const [showTitle, setShowTitle] = useState(true);
  const [showScenarioSelect, setShowScenarioSelect] = useState(false);
  // Most recent save for the continue button; null = none found.
  const [lastSave, setLastSave] = useState<SaveData | null>(null);
  const [lastSaveLoading, setLastSaveLoading] = useState(isReturning);
  // True once the player has actually entered a park (continue or
  // scenario chosen). Autosave must not run before that: idling on
  // the title screen would otherwise overwrite the previous park's
  // autosave with the untouched default park.
  const [gameEntered, setGameEntered] = useState(false);

  useEffect(() => {
    if (!isReturning) return;
    let cancelled = false;
    saveManager.loadLatest()
      .then(data => { if (!cancelled) setLastSave(data); })
      .catch(() => { if (!cancelled) setLastSave(null); })
      .finally(() => { if (!cancelled) setLastSaveLoading(false); });
    return () => { cancelled = true; };
  }, [isReturning]);
  const [showTutorial, setShowTutorial] = useState(() => {
    try { return localStorage.getItem('coast_tutorial_done') !== 'true'; } catch { return true; }
  });
  // The simulation must not run behind the title/scenario screens:
  // playtest showed visitors spawning and paying ticket income into
  // an empty park before the player had even chosen a scenario
  // (21 visitors / +$70 by game start), and those visitors carried
  // into the scenario. Everyone now lands on the title screen
  // (returning players included), so this always starts false and
  // flips true at the two park-entry points: "continue last park"
  // and scenario selection.
  const [gameStarted, setGameStarted] = useState(false);

  // ═══════════════════════════════════
  // Auto-save every 5 minutes (PRD §8.6)
  // ═══════════════════════════════════
  const doAutoSave = useCallback(async () => {
    const gState = useGameState.getState();
    const pState = useParkState.getState();

    const data: SaveData = {
      version: "1.0.0",
      park: {
        name: gState.parkName,
        size: gState.gridSize,
        money: gState.money,
        unlimitedMoney: gState.unlimitedMoney,
        date: { day: gState.day, month: gState.month },
        rating: gState.rating,
        stars: gState.stars,
        settings: { ticketMode: gState.ticketMode, ticketPrice: gState.ticketPrice, speedMultiplier: gState.speed }
      },
      roads: pState.roads,
      facilities: pState.facilities,
      staff: Object.values(pState.staff).map(s => ({ id: s.id, type: s.type, zone: s.patrolZone, pos: s.pos })),
      research: { monthlyBudget: gState.monthlyResearchBudget, accumulatedPoints: gState.researchPoints, unlocked: gState.unlockedTechs },
      visitors: Object.values(pState.visitors),
      economy: {
        loan: gState.loan, historicalData: gState.historicalData,
        negativeSettlements: gState.negativeSettlements, bankrupt: gState.bankrupt,
      },
      weather: gState.weather,
      nextWeather: gState.nextWeather
    };

    gState.setSaving(true);
    await saveManager.save('autosave_coast_1', data);
    gState.setSaving(false);
    gState.addMessage({ id: `msg_${Date.now()}`, text: "💾 自动保存完成", priority: 'info', timestamp: Date.now() });
  }, []);

  useEffect(() => {
    if (!gameEntered) return;
    const autoSaveInterval = setInterval(doAutoSave, CONSTANTS.AUTO_SAVE_INTERVAL);
    return () => clearInterval(autoSaveInterval);
  }, [doAutoSave, gameEntered]);

  // ═══════════════════════════════════
  // Worker Init
  // ═══════════════════════════════════
  useEffect(() => {
    // Initialize Web Worker
    workerRef.current = new Worker(new URL('./workers/simulation.worker.ts', import.meta.url), { type: 'module' });
    
    workerRef.current.onmessage = (e) => {
      const { type, payload } = e.data;
      const gState = useGameState.getState();
      const pState = useParkState.getState();
      
      if (type === 'DAY_TICK') {
        gState.advanceDay();
        // Day/night cycle: dispatch day tick for light rotation
        window.dispatchEvent(new CustomEvent('onDayTick'));
      } else if (type === 'SIM_UPDATE') {
        // Delta protocol: merge changes + handle removals
        if (payload.visitors || payload.removedVisitors) {
          const currentVisitors = { ...useParkState.getState().visitors };
          if (payload.visitors) {
            for (const id in payload.visitors) currentVisitors[id] = payload.visitors[id];
          }
          if (payload.removedVisitors) {
            for (const id of payload.removedVisitors) delete currentVisitors[id];
          }
          pState.setVisitors(currentVisitors);
        }
        if (payload.staff) {
          const currentStaff = { ...useParkState.getState().staff };
          for (const id in payload.staff) currentStaff[id] = payload.staff[id];
          pState.setStaff(currentStaff);
        }
        pState.setVomitPoints(payload.vomitPoints);
        if (payload.trashPoints) pState.setTrashPoints(payload.trashPoints);
        gState.setVisitorsCount(Object.keys(useParkState.getState().visitors).length);
      } else if (type === 'FACILITY_STATS') {
        const stats = new Map((payload as any[]).map((f: any) => [f.instanceId, f]));
        useParkState.setState(state => ({
          facilities: state.facilities.map(f => {
            const st = stats.get(f.instanceId);
            return st ? { ...f, age: st.age, totalRides: st.totalRides, durability: st.durability } : f;
          })
        }));
      } else if (type === 'WEATHER_UPDATE') {
        gState.setWeather(payload.current, payload.next);
        // Rain sounds
        if (payload.current === 'light_rain') {
          window.dispatchEvent(new CustomEvent('onRainStart', { detail: { heavy: false } }));
        } else if (payload.current === 'heavy_rain') {
          window.dispatchEvent(new CustomEvent('onRainStart', { detail: { heavy: true } }));
        } else {
          window.dispatchEvent(new CustomEvent('onRainStop'));
        }
      } else if (type === 'RATING_UPDATE') {
        gState.setRating(payload);
      } else if (type === 'ECONOMY_UPDATE') {
        gState.addMoney(payload.amount, payload.reason);
        // Bankruptcy is judged on the balance right after the
        // monthly settlement deduction (see EconomySystem).
        if (payload.reason === 'monthly') {
          useGameState.getState().applyInsolvencyCheck();
        }
        if (payload.amount > 0 && payload.reason) {
          const center = useGameState.getState().gridSize / 2 * CONSTANTS.CELL_SIZE;
          window.dispatchEvent(new CustomEvent('onIncomePopup', { detail: { amount: payload.amount, x: center, z: center } }));
        }
      } else if (type === 'FACILITY_BREAKDOWN') {
         window.dispatchEvent(new CustomEvent('onFacilityUpdate', { detail: { id: payload, breakdown: true }}));
         window.dispatchEvent(new CustomEvent('onBreakdownAlarm'));
      } else if (type === 'FACILITY_FIXED') {
         window.dispatchEvent(new CustomEvent('onFacilityUpdate', { detail: { id: payload, breakdown: false }}));
      } else if (type === 'MESSAGE') {
         gState.addMessage(payload);
      } else if (type === 'STAR_UPDATE') {
         gState.setStars(payload);
         window.dispatchEvent(new CustomEvent('onStarUp', { detail: payload }));
      } else if (type === 'LOAN_UPDATE') {
         gState.setLoan(payload);
      } else if (type === 'ACHIEVEMENT') {
         gState.addMessage({
           id: `ach_${payload.id}`, text: `🏆 成就解锁: ${payload.name}`,
           priority: 'milestone', timestamp: Date.now()
         });
      } else if (type === 'SCENARIO_WIN') {
         gState.addMessage({
           id: `win_${Date.now()}`, text: '🎉 恭喜！你已完成场景目标！',
           priority: 'milestone', timestamp: Date.now()
         });
         window.dispatchEvent(new CustomEvent('onStarUp'));
      }
    };

    workerRef.current.onerror = (err) => {
      console.error("Simulation Worker Error:", err);
      useGameState.getState().addMessage({
        id: `err_${Date.now()}`,
        text: "🚨 模拟引擎发生错误，正在尝试重新连接...",
        priority: 'critical',
        timestamp: Date.now()
      });
    };

    // Simulation starts only once a park is entered (continue
    // last park or scenario chosen). See gameStarted above.
    return () => {
      workerRef.current?.terminate();
    };
  }, []);

  useEffect(() => {
    if (gameStarted && workerRef.current) {
      workerRef.current.postMessage({ type: 'START' });
    }
  }, [gameStarted]);

  // Pause while the tutorial overlay is up so the park doesn't run
  // unattended while a new player reads it.
  useEffect(() => {
    if (gameStarted && showTutorial && !showTitle && !showScenarioSelect) {
      useGameState.setState({ gamePaused: true });
    }
  }, [gameStarted, showTutorial, showTitle, showScenarioSelect]);

  // Setup event listener for facility updates to update zustand
  useEffect(() => {
     const handleUpdate = (e: any) => {
         const { id, breakdown } = e.detail;
         useParkState.setState(state => ({
             facilities: state.facilities.map(f => f.instanceId === id ? { ...f, breakdown } : f)
         }));
     };
     window.addEventListener('onFacilityUpdate', handleUpdate);

     const handleRoadPlaced = (e: any) => {
         const { type: roadType, x, z } = e.detail;
         // Never charge for a road that already exists or sits under
         // a facility (duplicate clicks / drags used to drain money).
         const existing = useParkState.getState();
         if (existing.roads.some(r => r.x === x && r.z === z)) return;
         if (existing.facilities.some(f => {
             if (f.trackPieces?.some(piece => piece.x === x && piece.z === z)) return true;
             const d = FACILITIES[f.typeId];
             if (!d) return false;
             const rot = f.rotation === 90 || f.rotation === 270;
             const sx = rot ? d.sizeZ : d.sizeX;
             const sz = rot ? d.sizeX : d.sizeZ;
             return x >= f.x && x < f.x + sx && z >= f.z && z < f.z + sz;
         })) return;
         const { deductMoney } = useGameState.getState();
         const { addRoad } = useParkState.getState();
         const cost = roadType === 'normal' ? 5 : roadType === 'wide' ? 9 : 3;
         if (deductMoney(cost)) {
             addRoad({ x, z, type: roadType });
             window.dispatchEvent(new CustomEvent('onPlayPlaceSound'));
             // Sync road grid to worker
             const roads = useParkState.getState().roads;
             const gridSize = useGameState.getState().gridSize;
             const flatGrid: (string | null)[][] = Array.from({ length: gridSize }, () => Array(gridSize).fill(null));
             for (const r of roads) {
                 if (r.x >= 0 && r.z >= 0 && r.x < gridSize && r.z < gridSize) {
                     flatGrid[r.x][r.z] = r.type;
                 }
             }
             // Also add the new one
             if (x >= 0 && z >= 0 && x < gridSize && z < gridSize) {
                 flatGrid[x][z] = roadType;
             }
             workerRef.current?.postMessage({ type: 'SYNC_ROADS', payload: flatGrid });
         }
     };
     window.addEventListener('onRoadPlaced', handleRoadPlaced);

     // Road session cancel — undo all roads placed this session
     const handleRoadSessionCancel = (e: any) => {
       const roads: { x: number; z: number }[] = e.detail;
       const { addMoney } = useGameState.getState();
       const roadSet = new Set(roads.map(r => `${r.x},${r.z}`));
       // Refund only roads that actually exist and are being removed,
       // at their real per-type cost. Previously this refunded
       // 70% x $5 per session entry regardless of type, duplicates, or
       // whether placement had even succeeded (e.g. insufficient
       // funds) — cancelling could mint money and delete old roads
       // the session never placed at full assumed value.
       const removed = useParkState.getState().roads.filter(r => roadSet.has(`${r.x},${r.z}`));
       const costOf = (t: string) => t === 'normal' ? 5 : t === 'wide' ? 9 : 3;
       const totalRefund = removed.reduce((sum, r) => sum + costOf(r.type), 0);
       useParkState.setState(state => ({
         roads: state.roads.filter(r => !roadSet.has(`${r.x},${r.z}`))
       }));
       if (totalRefund > 0) addMoney(Math.floor(totalRefund * 0.7));
       // Sync road grid to worker
       const remainingRoads = useParkState.getState().roads;
       const gridSize = useGameState.getState().gridSize;
       const flatGrid: (string | null)[][] = Array.from({ length: gridSize }, () => Array(gridSize).fill(null));
       for (const r of remainingRoads) {
         if (r.x >= 0 && r.z >= 0 && r.x < gridSize && r.z < gridSize) {
           flatGrid[r.x][r.z] = r.type;
         }
       }
       workerRef.current?.postMessage({ type: 'SYNC_ROADS', payload: flatGrid });
     };
     window.addEventListener('onRoadSessionCancel', handleRoadSessionCancel);

     const handleStaffSpawn = (e: any) => {
         if (workerRef.current) {
             workerRef.current.postMessage({ type: 'SPAWN_STAFF', payload: e.detail });
         }
     }
     window.addEventListener('onStaffSpawn', handleStaffSpawn);

     const handleCoasterBuilt = (e: any) => {
         const { typeId, pieces } = e.detail;
         const { addFacility } = useParkState.getState();
         const instanceId = `coaster_${Date.now()}`;
         const x = pieces.length > 0 ? pieces[0].x : 0;
         const z = pieces.length > 0 ? pieces[0].z : 0;
         const rotation = 0;
         const trackPieces = pieces;
         const facilityRecord: PlacedFacility = {
           instanceId, typeId, x, z, rotation,
           age: 0, breakdown: false, trackPieces,
           totalRides: 0, ticketPrice: 0, lastRepairDay: 0,
           builtOnDay: (useGameState.getState().month - 1) * 30 + useGameState.getState().day,
           durability: 100
         };
         addFacility(facilityRecord);
     }
     window.addEventListener('onCoasterBuilt', handleCoasterBuilt);

     const handleGameLoaded = (e: any) => {
         const data = e.detail;
         const wasBankrupt = useGameState.getState().bankrupt;

         // Hydrate useGameState
         useGameState.setState({
            parkName: data.park.name || '我的海岸公园',
            money: data.park.money,
            // Old sandbox saves have no flag and load as a normal
            // $50,000 park (there is no reliable way to tell them
            // apart from a tycoon park expanded to 128x128).
            unlimitedMoney: data.park.unlimitedMoney ?? false,
            day: data.park.date.day,
            month: data.park.date.month,
            rating: data.park.rating,
            stars: data.park.stars,
            ticketMode: data.park.settings.ticketMode,
            ticketPrice: data.park.settings.ticketPrice,
            speed: data.park.settings.speedMultiplier,
            loan: data.economy.loan,
            historicalData: data.economy.historicalData,
            // Saves from before bankruptcy existed have neither field:
            // they load solvent with a fresh grace count, even if the
            // saved balance is negative (next settlement starts grace).
            negativeSettlements: data.economy.negativeSettlements ?? 0,
            bankrupt: data.economy.bankrupt ?? false,
            // Bankruptcy paused the sim; loading a solvent save is
            // the way out, so resume. A bankrupt save stays paused.
            ...(wasBankrupt && !data.economy.bankrupt ? { gamePaused: false } : {}),
            monthlyResearchBudget: data.research.monthlyBudget,
            researchPoints: data.research.accumulatedPoints,
            unlockedTechs: data.research.unlocked,
            weather: data.weather,
            nextWeather: data.nextWeather
         });

         if (data.park.size) useGameState.setState({ gridSize: data.park.size });

         // Saved staff are {id,type,zone,pos?}; the rest of the app
         // expects full Staff objects. Storing the saved shape as-is
         // left pos/patrolZone undefined and crashed rendering/sim.
         const hydrateStaff = (s: any) => ({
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
         });
         // Visitors saved mid-ride/queue/eating have no live timers
         // after a load and would stay stuck in that state forever.
         const hydrateVisitor = (v: any) => (
            ['riding', 'eating', 'vomiting', 'queuing'].includes(v.state)
               ? { ...v, state: 'idle', targetFacilityId: null, targetPos: null, path: [], pathIndex: 0 }
               : v
         );

         // Hydrate useParkState
         useParkState.setState({
            roads: data.roads,
            facilities: data.facilities,
            visitors: data.visitors.reduce((acc: any, v: any) => ({ ...acc, [v.id]: hydrateVisitor(v) }), {}),
            staff: data.staff.reduce((acc: any, s: any) => ({ ...acc, [s.id]: hydrateStaff(s) }), {}),
            vomitPoints: {},
            trashPoints: {},
            selectedFacilityId: null,
            selectedVisitorId: null,
         });

         // Send strict LOAD_STATE event to Web Worker
         if (workerRef.current) {
             workerRef.current.postMessage({ type: 'LOAD_STATE', payload: data });
             // Roads were never re-synced after a load, so the worker
             // kept pathfinding on the previous park's road grid.
             const gridSize = data.park.size || CONSTANTS.GRID_SIZE;
             const flatGrid: (string | null)[][] = Array.from({ length: gridSize }, () => Array(gridSize).fill(null));
             for (const r of data.roads) {
                 if (r.x >= 0 && r.z >= 0 && r.x < gridSize && r.z < gridSize) {
                     flatGrid[r.x][r.z] = r.type;
                 }
             }
             workerRef.current.postMessage({ type: 'SYNC_ROADS', payload: flatGrid });
         }
     };
     window.addEventListener('onGameLoaded', handleGameLoaded);

     // Facility demolish handler — dispatch to worker for refund
     const handleDemolish = (e: any) => {
         if (workerRef.current) {
             workerRef.current.postMessage({ type: 'REMOVE_FACILITY', payload: e.detail });
         }
         window.dispatchEvent(new CustomEvent('onPlayDemolishSound'));
     };
     window.addEventListener('onFacilityDemolish', handleDemolish);

     // Message click → pan camera to target position
     const handleMessageClick = (e: any) => {
         const { targetPos } = e.detail;
         if (targetPos) {
             window.dispatchEvent(new CustomEvent('onCameraPan', { detail: targetPos }));
         }
     };
     window.addEventListener('onMessageClick', handleMessageClick);

     return () => {
         window.removeEventListener('onFacilityUpdate', handleUpdate);
         window.removeEventListener('onRoadPlaced', handleRoadPlaced);
         window.removeEventListener('onRoadSessionCancel', handleRoadSessionCancel);
         window.removeEventListener('onStaffSpawn', handleStaffSpawn);
         window.removeEventListener('onCoasterBuilt', handleCoasterBuilt);
         window.removeEventListener('onGameLoaded', handleGameLoaded);
         window.removeEventListener('onFacilityDemolish', handleDemolish);
         window.removeEventListener('onMessageClick', handleMessageClick);
     };
  }, []);

  // Sync state to worker when paused/speed changes
  useEffect(() => {
    if (!gameStarted) return;
    if (workerRef.current) {
      if (gamePaused) {
        workerRef.current.postMessage({ type: 'STOP' });
      } else {
        workerRef.current.postMessage({ type: 'SET_SPEED', payload: { speed } });
      }
    }
    // Sync speed to SceneManager for day/night cycle
    window.dispatchEvent(new CustomEvent('onSpeedChange', { detail: gamePaused ? 0 : speed }));
  }, [speed, gamePaused, gameStarted]);

  // Sync facilities to worker
  useEffect(() => {
     if (workerRef.current) {
         workerRef.current.postMessage({ type: 'SYNC_FACILITIES', payload: facilities });
     }
  }, [facilities]);

  const ticketMode = useGameState(state => state.ticketMode);
  const ticketPrice = useGameState(state => state.ticketPrice);
  const day = useGameState(state => state.day);
  const month = useGameState(state => state.month);
  const unlockedTechs = useGameState(state => state.unlockedTechs);
  const stars = useGameState(state => state.stars);
  const gridSize = useGameState(state => state.gridSize);
  const loan = useGameState(state => state.loan);
  const monthlyResearchBudget = useGameState(state => state.monthlyResearchBudget);
  const money = useGameState(state => state.money);

  useEffect(() => {
    if (workerRef.current) {
      workerRef.current.postMessage({
        type: 'SYNC_SETTINGS',
        payload: { ticketMode, ticketPrice, day, month, unlockedTechs, stars, gridSize, loan, monthlyResearchBudget, money }
      });
    }
  }, [ticketMode, ticketPrice, day, month, unlockedTechs, stars, gridSize, loan, monthlyResearchBudget, money]);

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative' }}>
      <BabylonCanvas />
      
      {/* Top HUD */}
      <div style={{ position: 'absolute', top: 20, left: '50%', transform: 'translateX(-50%)', zIndex: 10 }}>
        <HUD />
      </div>

      {/* Bottom Build Bar */}
      <div style={{ position: 'absolute', bottom: 20, left: '50%', transform: 'translateX(-50%)', zIndex: 10, width: '100%', maxWidth: '800px', display: 'flex', justifyContent: 'center' }}>
        {useParkState(s => s.coasterBuilderMode) ? <CoasterEditor /> : <BuildBar />}
      </div>

      {/* Message feed (bottom left) */}
      <div style={{ position: 'absolute', bottom: 100, left: 20, zIndex: 10 }}>
        <MessageFeed />
      </div>

      {/* Mini map (bottom right) */}
      <div style={{ position: 'absolute', bottom: 20, right: 20, zIndex: 10 }}>
        <MiniMap />
      </div>

      {/* Info cards */}
      {selectedFacilityId && <FacilityInfoCard />}
      {selectedVisitorId && <VisitorInfoCard />}

      {/* Title screen */}
      {showTitle && <TitleScreen
        returning={isReturning}
        continueLoading={lastSaveLoading}
        continueSummary={lastSave ? {
          parkName: lastSave.park.name,
          money: lastSave.park.money,
          month: lastSave.park.date.month,
          day: lastSave.park.date.day,
          stars: lastSave.park.stars,
        } : null}
        onContinue={() => {
          if (!lastSave) return;
          setShowTitle(false);
          setGameEntered(true);
          setGameStarted(true);
          // Reuse the same hydration path as loading from the
          // save/load modal (store + worker LOAD_STATE + roads).
          window.dispatchEvent(new CustomEvent('onGameLoaded', { detail: lastSave }));
        }}
        onStart={() => {
          setShowTitle(false);
          setShowScenarioSelect(true);
        }}
      />}

      {/* Scenario selection */}
      {showScenarioSelect && <ScenarioSelect
        onBack={isReturning ? () => {
          setShowScenarioSelect(false);
          setShowTitle(true);
        } : undefined}
        onSelect={(sc) => {
        setShowScenarioSelect(false);
        setGameEntered(true);
        // Mark returning only once a scenario is actually chosen:
        // closing the tab on the scenario screen used to mark the
        // player as returning and skip it forever after.
        try { localStorage.setItem('coast_returning', 'true'); } catch {}
        // Apply scenario conditions
        const gs = useGameState.getState();
        gs.setGridSize(sc.startGridSize);
        gs.setUnlimitedMoney(!!sc.unlimitedMoney);
        gs.setInsolvencyState(0, false);
        if (sc.startLoan > 0) {
          gs.setLoan({ principal: sc.startLoan, monthlyRate: CONSTANTS.LOAN_MONTHLY_RATE, maxLoan: CONSTANTS.MAX_LOAN });
        }
        // Set money after a tick to avoid conflict with initial state
        setTimeout(() => {
          useGameState.setState({ money: sc.startMoney });
        }, 0);
        // Send scenario to worker
        if (workerRef.current) {
          workerRef.current.postMessage({ type: 'SET_SCENARIO', payload: sc });
        }
        setGameStarted(true);
        }} />}

      {/* Bankruptcy game-over screen */}
      {useGameState(s => s.bankrupt) && <BankruptcyOverlay />}

      {/* Tutorial overlay */}
      {!showTitle && !showScenarioSelect && showTutorial && <TutorialOverlay onClose={() => { setShowTutorial(false); useGameState.setState({ gamePaused: false }); }} />}

      {/* Auto-save indicator */}
      {isSaving && (
        <div style={{
          position: 'absolute', top: 70, left: '50%', transform: 'translateX(-50%)',
          zIndex: 20, background: 'rgba(244, 162, 35, 0.9)', padding: '6px 16px',
          borderRadius: 6, fontSize: 13, fontWeight: 500, color: '#fff',
          animation: 'fadeInOut 1.5s ease-in-out'
        }}>
          💾 保存中...
        </div>
      )}

      <style>{`
        @keyframes fadeInOut {
          0% { opacity: 0; }
          20% { opacity: 1; }
          80% { opacity: 1; }
          100% { opacity: 0; }
        }
      `}</style>
    </div>
  );
}

export default App;
