import { useEffect, useRef } from 'react';
import { Vector3 } from '@babylonjs/core';
import { SceneManager } from '../engine/SceneManager';
import { Tools } from '@babylonjs/core/Misc/tools.js';
import { useGameState } from '../store/useGameState';
import { useParkState } from '../store/useParkState';
import { FACILITIES } from '../config/facilities';
import { requiresRoadAccess, hasRoadAccess, ROAD_ACCESS_HINT } from '../engine/placementRules';
import { CelebrationEffect } from '../engine/CelebrationEffect';
import type { FacilityType, PlacedFacility } from '../types';

export function BabylonCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const managerRef = useRef<SceneManager | null>(null);

  useEffect(() => {
    if (canvasRef.current && !managerRef.current) {
      managerRef.current = new SceneManager(canvasRef.current);
    }

    const handlePlacement = (e: Event) => {
      const customEvent = e as CustomEvent<{ id: FacilityType | 'cleaner' | 'mechanic' | 'security' | 'entertainer'; x: number; z: number; rotation: number }>;
      const { id, x, z, rotation = 0 } = customEvent.detail;
      
      const { deductMoney } = useGameState.getState();
      const { addFacility, exitPlacementMode } = useParkState.getState();

      if (id === 'cleaner' || id === 'mechanic' || id === 'security' || id === 'entertainer') {
         const cost = id === 'cleaner' ? 100 : id === 'mechanic' ? 150 : id === 'security' ? 120 : 80;
         if (deductMoney(cost)) {
             window.dispatchEvent(new CustomEvent('onStaffSpawn', { detail: { type: id, x, z } }));
             exitPlacementMode();
         }
         return;
      }

      const def = FACILITIES[id as FacilityType];
      if (!def) return;

      // Road-access rule, enforced again here so no placement path can
      // charge money for a facility visitors cannot reach. GridManager
      // already blocks the click; this is the backstop.
      if (requiresRoadAccess(def)) {
        const rot = rotation === 90 || rotation === 270;
        const sizeX = rot ? def.sizeZ : def.sizeX;
        const sizeZ = rot ? def.sizeX : def.sizeZ;
        if (!hasRoadAccess(useParkState.getState().roads, x, z, sizeX, sizeZ)) {
          useGameState.getState().addMessage({
            id: `msg_placement_${Date.now()}`,
            text: `🚧 无法放置${def.name}：${ROAD_ACCESS_HINT}`,
            priority: 'warning',
            timestamp: Date.now(),
          });
          window.dispatchEvent(new CustomEvent('onPlayErrorSound'));
          return;
        }
      }

      if (deductMoney(def.buildCost)) {
        const facilityRecord: PlacedFacility = {
          instanceId: `fac_${Date.now()}`,
          typeId: id as FacilityType,
          x,
          z,
          rotation,
          age: 0,
          breakdown: false,
          totalRides: 0,
          ticketPrice: 0,
          lastRepairDay: 0,
          // Absolute day, for demolish-refund age. Was hardcoded 0, so
          // every facility always qualified for the first-month rate.
          builtOnDay: (useGameState.getState().month - 1) * 30 + useGameState.getState().day,
          durability: 100
        };
        addFacility(facilityRecord);
        exitPlacementMode();
        window.dispatchEvent(new CustomEvent('onPlayPlaceSound'));
      } else {
        window.dispatchEvent(new CustomEvent('onPlayErrorSound'));
      }
    };

    const handleScreenshot = () => {
       if (managerRef.current && canvasRef.current) {
          Tools.CreateScreenshot(managerRef.current.scene.getEngine(), managerRef.current.camera, { precision: 2 });
       }
    };

    // Wire audio to global events
    const handlePlayUIClick = () => managerRef.current?.soundManager.playUIClick();
    const handlePlayPlace = () => managerRef.current?.soundManager.playPlace();
    const handlePlayDemolish = () => managerRef.current?.soundManager.playDemolish();
    const handlePlayError = () => managerRef.current?.soundManager.playError();
    const handleBreakdownAlarm = () => managerRef.current?.soundManager.playBreakdownAlarm();
    const handleRainStart = (e: Event) => managerRef.current?.soundManager.startRainSound((e as CustomEvent).detail?.heavy);
    const handleRainStop = () => managerRef.current?.soundManager.stopRainSound();
    const handleBGMStart = () => managerRef.current?.soundManager.startBGM();
    const handleBGMStop = () => managerRef.current?.soundManager.stopBGM();
    const handleSetAudioEnabled = (e: Event) => managerRef.current?.soundManager.setEnabled((e as CustomEvent).detail);

    const handleStarUp = () => {
      if (managerRef.current) {
        const camTarget = managerRef.current.camera.target.clone();
        CelebrationEffect.trigger(managerRef.current.scene, camTarget);
      }
    };
    window.addEventListener('onFacilityPlaced', handlePlacement);
    // R rotates the placement ghost. rotatePlacement/placementRotation
    // existed in the store but nothing ever called or read them, and
    // the placement event did not carry a rotation at all.
    const handleRotateKey = (e: KeyboardEvent) => {
      if (e.key !== 'r' && e.key !== 'R') return;
      const st = useParkState.getState();
      if (st.placementMode && st.placementCategory === 'facility' && !st.coasterBuilderMode) {
        st.rotatePlacement();
      }
    };
    window.addEventListener('keydown', handleRotateKey);
    window.addEventListener('onTakeScreenshot', handleScreenshot);
    const handleIncomePopup = (e: Event) => {
      const { amount, x, z } = (e as CustomEvent).detail;
      managerRef.current?.fxManager.spawnIncomePopup(new Vector3(x, 0, z), amount);
    };
    window.addEventListener('onStarUp', handleStarUp);
    window.addEventListener('onIncomePopup', handleIncomePopup);
    window.addEventListener('onPlayUIClick', handlePlayUIClick);
    window.addEventListener('onPlayPlaceSound', handlePlayPlace);
    window.addEventListener('onPlayDemolishSound', handlePlayDemolish);
    window.addEventListener('onPlayErrorSound', handlePlayError);
    window.addEventListener('onBreakdownAlarm', handleBreakdownAlarm);
    window.addEventListener('onRainStart', handleRainStart);
    window.addEventListener('onRainStop', handleRainStop);
    window.addEventListener('onBGMStart', handleBGMStart);
    window.addEventListener('onBGMStop', handleBGMStop);
    const handleSetSFXVolume = (e: Event) => managerRef.current?.soundManager.setSFXVolume((e as CustomEvent).detail);
    const handleSetBGMVolume = (e: Event) => managerRef.current?.soundManager.setBGMVolume((e as CustomEvent).detail);
    window.addEventListener('onSetAudioEnabled', handleSetAudioEnabled);
    window.addEventListener('onSetSFXVolume', handleSetSFXVolume);
    window.addEventListener('onSetBGMVolume', handleSetBGMVolume);

    return () => {
      window.removeEventListener('onFacilityPlaced', handlePlacement);
      window.removeEventListener('keydown', handleRotateKey);
      window.removeEventListener('onTakeScreenshot', handleScreenshot);
      window.removeEventListener('onStarUp', handleStarUp);
      window.removeEventListener('onIncomePopup', handleIncomePopup);
      window.removeEventListener('onPlayUIClick', handlePlayUIClick);
      window.removeEventListener('onPlayPlaceSound', handlePlayPlace);
      window.removeEventListener('onPlayDemolishSound', handlePlayDemolish);
      window.removeEventListener('onPlayErrorSound', handlePlayError);
      window.removeEventListener('onBreakdownAlarm', handleBreakdownAlarm);
      window.removeEventListener('onRainStart', handleRainStart);
      window.removeEventListener('onRainStop', handleRainStop);
      window.removeEventListener('onBGMStart', handleBGMStart);
      window.removeEventListener('onBGMStop', handleBGMStop);
      window.removeEventListener('onSetAudioEnabled', handleSetAudioEnabled);
      window.removeEventListener('onSetSFXVolume', handleSetSFXVolume);
      window.removeEventListener('onSetBGMVolume', handleSetBGMVolume);
      managerRef.current?.dispose();
      managerRef.current = null;
    };
  }, []);

  return (
    <canvas 
      ref={canvasRef} 
      style={{
        width: '100%',
        height: '100%',
        touchAction: 'none',
        outline: 'none'
      }} 
    />
  );
}
