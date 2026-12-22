/**
 * GridManager — handles ground mesh creation, pointer display, and click handling
 * for both facility placement and road placement modes.
 */
import {
  Scene, MeshBuilder, PBRMaterial, StandardMaterial, DynamicTexture, Color3, Vector3, PointerEventTypes, Mesh
} from '@babylonjs/core';
import { CONSTANTS } from '../config/constants';
import { useParkState } from '../store/useParkState';
import { useGameState } from '../store/useGameState';
import { FACILITIES } from '../config/facilities';
import { requiresRoadAccess, hasRoadAccess, ROAD_ACCESS_HINT } from './placementRules';

export class GridManager {
  private scene: Scene;
  private ground: Mesh;
  private pointerBox: Mesh;
  private gridLines: Mesh[] = [];

  // Current park size in cells. Expansion/scenario/load only changed
  // useGameState.gridSize; ground, grid lines and every placement
  // bound stayed hardcoded at CONSTANTS.GRID_SIZE (64), so paying
  // $2,000 to expand changed nothing playable.
  private gridSize: number = useGameState.getState().gridSize;
  private groundBaseSize: number;

  private isDraggingCoaster: boolean = false;
  private lastRejectMessageAt: number = 0;
  private isDraggingRoad: boolean = false;
  private roadDragCells: Set<string> = new Set();
  private lastRoadCell: { x: number; z: number } | null = null;
  private dragStartGrid: { x: number, z: number } | null = null;

  constructor(scene: Scene) {
    this.scene = scene;

    const size = this.gridSize * CONSTANTS.CELL_SIZE;
    this.groundBaseSize = size;

    // ── Base Ground ──────────────────────────────────────────
    this.ground = MeshBuilder.CreateGround('ground', {
      width: size,
      height: size,
      subdivisions: 1,
    }, scene);
    this.ground.position = new Vector3(size / 2, 0, size / 2);

    // Procedural grass texture
    const texSize = 1024;
    const grassTex = new DynamicTexture('grassTex', texSize, scene, false);
    const ctx = grassTex.getContext();
    // Base green
    ctx.fillStyle = '#5aa832';
    ctx.fillRect(0, 0, texSize, texSize);
    // Variation patches
    for (let i = 0; i < 6000; i++) {
      const x = Math.random() * texSize;
      const y = Math.random() * texSize;
      const shade = Math.random();
      const r = 70 + Math.floor(shade * 50);
      const g = 150 + Math.floor(shade * 50);
      const b = 30 + Math.floor(Math.random() * 40);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(x, y, 4 + Math.random() * 6, 4 + Math.random() * 6);
    }
    // Small darker dots for depth
    for (let i = 0; i < 2000; i++) {
      ctx.fillStyle = `rgba(0,0,0,${0.03 + Math.random() * 0.06})`;
      ctx.fillRect(Math.random() * texSize, Math.random() * texSize, 3, 3);
    }
    grassTex.update();

    const groundMat = new PBRMaterial('groundMat', scene);
    groundMat.albedoTexture = grassTex;
    groundMat.roughness = 0.9;
    groundMat.metallic = 0.0;
    this.ground.material = groundMat;
    this.ground.receiveShadows = true;

    // ── Subtle grid lines ────────────────────────────────────
    this.createGridLines(size);

    // ── Placement ghost box ──────────────────────────────────
    this.pointerBox = MeshBuilder.CreateBox('pointerBox', {
      width: CONSTANTS.CELL_SIZE,
      depth: CONSTANTS.CELL_SIZE,
      height: 0.5,
    }, scene);
    const pointerMat = new PBRMaterial('pointerMat', scene);
    pointerMat.albedoColor = new Color3(0, 1, 0);
    pointerMat.alpha = 0.4;
    pointerMat.roughness = 0.3;
    pointerMat.emissiveColor = new Color3(0, 0.5, 0);
    this.pointerBox.material = pointerMat;
    this.pointerBox.isVisible = false;
    this.pointerBox.isPickable = false;

    this.setupInputs();

    // Resize ground + grid lines when the park expands / a scenario
    // or save with a different size is loaded.
    useGameState.subscribe((state) => {
      if (state.gridSize !== this.gridSize) this.resizeGrid(state.gridSize);
    });
  }

  private resizeGrid(newGridSize: number) {
    this.gridSize = newGridSize;
    const size = newGridSize * CONSTANTS.CELL_SIZE;
    const scale = size / this.groundBaseSize;
    this.ground.scaling.x = scale;
    this.ground.scaling.z = scale;
    this.ground.position = new Vector3(size / 2, 0, size / 2);
    for (const line of this.gridLines) line.dispose();
    this.gridLines = [];
    this.createGridLines(size);
  }

  private createGridLines(size: number) {
    const mat = new StandardMaterial('gridLineMat', this.scene);
    mat.diffuseColor = new Color3(0.35, 0.6, 0.2);
    mat.alpha = 0.3;

    const cs = CONSTANTS.CELL_SIZE;
    const count = this.gridSize + 1;

    for (let i = 0; i < count; i++) {
      // Lines along Z
      const lz = MeshBuilder.CreateBox(`gl_z_${i}`, {
        width: 0.05, depth: size, height: 0.02
      }, this.scene);
      lz.position = new Vector3(i * cs, 0.02, size / 2);
      lz.material = mat;
      lz.isPickable = false;
      this.gridLines.push(lz);

      // Lines along X
      const lx = MeshBuilder.CreateBox(`gl_x_${i}`, {
        width: size, depth: 0.05, height: 0.02
      }, this.scene);
      lx.position = new Vector3(size / 2, 0.02, i * cs);
      lx.material = mat;
      lx.isPickable = false;
      this.gridLines.push(lx);
    }
  }

  private checkCoasterOverlap(pieces: {x: number, z: number}[], dx: number, dz: number, facilities: any[]): boolean {
      for (const piece of pieces) {
          const nx = piece.x + dx;
          const nz = piece.z + dz;
          if (nx < 0 || nz < 0 || nx >= this.gridSize || nz >= this.gridSize) {
              return true; // Out of bounds
          }
          for (const fac of facilities) {
              if (fac.typeId === 'coaster_basic' || fac.typeId === 'launch_coaster') continue;
              const fdef = FACILITIES[fac.typeId as keyof typeof FACILITIES];
              if (!fdef) continue;
              let sx = fdef.sizeX;
              let sz = fdef.sizeZ;
              if (fac.rotation === 90 || fac.rotation === 270) {
                  sx = fdef.sizeZ;
                  sz = fdef.sizeX;
              }
              if (nx >= fac.x && nx < fac.x + sx && nz >= fac.z && nz < fac.z + sz) {
                  return true; // Overlaps facility
              }
          }
      }
      return false;
  }

  private footprint(sizeX: number, sizeZ: number, rotation: number) {
    return (rotation === 90 || rotation === 270)
      ? { sizeX: sizeZ, sizeZ: sizeX }
      : { sizeX, sizeZ };
  }

  // Placement previously checked bounds only: facilities could be
  // stacked on top of each other / on roads, and roads paved over
  // facilities, all while the ghost showed green and money was taken.
  private isPlacementValid(gridX: number, gridZ: number, state: ReturnType<typeof useParkState.getState>): boolean {
    return this.placementIssue(gridX, gridZ, state) === null;
  }

  /**
   * Why a placement at this cell would be rejected, or null if it is
   * allowed. The reason is shown in the placement banner (and as a
   * message on a rejected click) so a red ghost is never a mystery —
   * most importantly for the road-access rule: visitor facilities
   * (rides/shops/restroom/first aid) must sit next to a visitor road.
   * See placementRules.ts for the rule and its exemptions.
   */
  private placementIssue(gridX: number, gridZ: number, state: ReturnType<typeof useParkState.getState>): string | null {
    const selected = state.selectedFacilityToPlace;
    if (!selected) return '未选择设施';
    if (gridX < 0 || gridZ < 0 || gridX >= this.gridSize || gridZ >= this.gridSize) return '超出公园范围';

    const facilityCells = new Set<string>();
    for (const fac of state.facilities) {
      if (fac.trackPieces && fac.trackPieces.length > 0) {
        for (const piece of fac.trackPieces) facilityCells.add(`${piece.x},${piece.z}`);
        continue;
      }
      const fdef = FACILITIES[fac.typeId];
      if (!fdef) continue;
      const fp = this.footprint(fdef.sizeX, fdef.sizeZ, fac.rotation);
      for (let x = fac.x; x < fac.x + fp.sizeX; x++)
        for (let z = fac.z; z < fac.z + fp.sizeZ; z++)
          facilityCells.add(`${x},${z}`);
    }

    if (state.placementCategory === 'road') {
      if (facilityCells.has(`${gridX},${gridZ}`)) return '这里已有设施，不能铺路';
      if (state.roads.some(r => r.x === gridX && r.z === gridZ)) return '这里已经有道路了';
      return null;
    }
    if (state.placementCategory === 'staff') return null;

    const def = FACILITIES[selected as keyof typeof FACILITIES];
    if (!def) return '未选择设施';
    const fp = this.footprint(def.sizeX, def.sizeZ, state.placementRotation);
    if (gridX + fp.sizeX > this.gridSize || gridZ + fp.sizeZ > this.gridSize) return '超出公园范围';
    const roadCells = new Set(state.roads.map(r => `${r.x},${r.z}`));
    for (let x = gridX; x < gridX + fp.sizeX; x++) {
      for (let z = gridZ; z < gridZ + fp.sizeZ; z++) {
        if (facilityCells.has(`${x},${z}`) || roadCells.has(`${x},${z}`)) return '这里已有设施或道路';
      }
    }
    if (requiresRoadAccess(def) && !hasRoadAccess(state.roads, gridX, gridZ, fp.sizeX, fp.sizeZ)) {
      return ROAD_ACCESS_HINT;
    }
    return null;
  }

  private setupInputs() {
    this.scene.onPointerObservable.add((pointerInfo) => {
      const state = useParkState.getState();
      const { type: evType } = pointerInfo;

      // Get world position on the Y=0 ground plane via ray-plane intersection
      const getGroundPoint = (): { x: number; z: number } | null => {
        const ray = this.scene.createPickingRay(
          this.scene.pointerX,
          this.scene.pointerY,
          null,
          this.scene.activeCamera
        );
        // Intersect ray with Y=0 plane: ray.origin + t * ray.direction, solve for t when Y=0
        if (Math.abs(ray.direction.y) < 0.0001) return null;
        const t = -ray.origin.y / ray.direction.y;
        if (t < 0) return null;
        const x = ray.origin.x + t * ray.direction.x;
        const z = ray.origin.z + t * ray.direction.z;
        const gridTotal = this.gridSize * CONSTANTS.CELL_SIZE;
        if (x < 0 || z < 0 || x > gridTotal || z > gridTotal) return null;
        return { x, z };
      };

      switch (evType) {
        case PointerEventTypes.POINTERMOVE: {
          const canvas = this.scene.getEngine().getRenderingCanvas();

          // Road drag painting. Interpolate cells between the last
          // and current pointer cell: pointermove events are sampled,
          // so a fast drag used to leave a dashed, disconnected road.
          if (this.isDraggingRoad) {
            const gp = getGroundPoint();
            if (gp) {
              const gridX = Math.floor(gp.x / CONSTANTS.CELL_SIZE);
              const gridZ = Math.floor(gp.z / CONSTANTS.CELL_SIZE);
              const from = this.lastRoadCell ?? { x: gridX, z: gridZ };
              const steps = Math.max(Math.abs(gridX - from.x), Math.abs(gridZ - from.z));
              for (let i = 0; i <= steps; i++) {
                const cx = steps === 0 ? gridX : Math.round(from.x + ((gridX - from.x) * i) / steps);
                const cz = steps === 0 ? gridZ : Math.round(from.z + ((gridZ - from.z) * i) / steps);
                const key = `${cx},${cz}`;
                if (!this.roadDragCells.has(key) && this.isPlacementValid(cx, cz, useParkState.getState())) {
                  this.roadDragCells.add(key);
                  window.dispatchEvent(new CustomEvent('onRoadPlaced', {
                    detail: { type: state.selectedFacilityToPlace, x: cx, z: cz }
                  }));
                }
              }
              this.lastRoadCell = { x: gridX, z: gridZ };
            }
            if (canvas) canvas.style.cursor = 'crosshair';
            break;
          }

          if (this.isDraggingCoaster && this.dragStartGrid) {
              if (canvas) canvas.style.cursor = 'move';
              const gp = getGroundPoint();
              if (gp) {
                  const gridX = Math.floor(gp.x / CONSTANTS.CELL_SIZE);
                  const gridZ = Math.floor(gp.z / CONSTANTS.CELL_SIZE);
                  const dx = gridX - this.dragStartGrid.x;
                  const dz = gridZ - this.dragStartGrid.z;
                  
                  const isOverlap = this.checkCoasterOverlap(state.currentCoasterPieces, dx, dz, state.facilities);
                  useParkState.getState().setCoasterDragOffset({ dx, dz, isValid: !isOverlap });
              }
              break;
          }

          if (state.coasterBuilderMode) {
              this.pointerBox.isVisible = false;
              break;
          }

          if (canvas) canvas.style.cursor = 'default';

          if (!state.placementMode || !state.selectedFacilityToPlace) {
            this.pointerBox.isVisible = false;
            break;
          }

          const gp = getGroundPoint();
          if (!gp) { this.pointerBox.isVisible = false; break; }

          const gridX = Math.floor(gp.x / CONSTANTS.CELL_SIZE);
          const gridZ = Math.floor(gp.z / CONSTANTS.CELL_SIZE);
          const cs = CONSTANTS.CELL_SIZE;

          let sizeX = 1;
          let sizeZ = 1;
          const facDef = FACILITIES[state.selectedFacilityToPlace as keyof typeof FACILITIES];
          if (facDef) {
            const fp = this.footprint(facDef.sizeX, facDef.sizeZ, state.placementRotation);
            sizeX = fp.sizeX; sizeZ = fp.sizeZ;
          }

          this.pointerBox.scaling.x = sizeX;
          this.pointerBox.scaling.z = sizeZ;
          this.pointerBox.position = new Vector3(
            gridX * cs + (sizeX * cs) / 2,
            0.5,
            gridZ * cs + (sizeZ * cs) / 2
          );
          this.pointerBox.isVisible = true;

          const issue = this.placementIssue(gridX, gridZ, state);
          const isValid = issue === null;
          if (state.placementHint !== issue) state.setPlacementHint(issue);

          const pm = this.pointerBox.material as PBRMaterial;
          pm.albedoColor = isValid ? new Color3(0, 1, 0) : new Color3(1, 0, 0);
          pm.emissiveColor = isValid ? new Color3(0, 0.4, 0) : new Color3(0.4, 0, 0);
          break;
        }

        case PointerEventTypes.POINTERDOWN: {
          // Start road drag painting
          if (state.placementMode && state.placementCategory === 'road' && pointerInfo.event.button === 0) {
            const gp = getGroundPoint();
            if (gp && this.isPlacementValid(Math.floor(gp.x / CONSTANTS.CELL_SIZE), Math.floor(gp.z / CONSTANTS.CELL_SIZE), state)) {
              this.isDraggingRoad = true;
              this.roadDragCells.clear();
              const gridX = Math.floor(gp.x / CONSTANTS.CELL_SIZE);
              const gridZ = Math.floor(gp.z / CONSTANTS.CELL_SIZE);
              this.roadDragCells.add(`${gridX},${gridZ}`);
              this.lastRoadCell = { x: gridX, z: gridZ };
              window.dispatchEvent(new CustomEvent('onRoadPlaced', {
                detail: { type: state.selectedFacilityToPlace, x: gridX, z: gridZ }
              }));
              const canvas = this.scene.getEngine().getRenderingCanvas();
              if (canvas) this.scene.activeCamera?.detachControl();
              break;
            }
          }

          if (state.coasterBuilderMode && pointerInfo.event.button === 0) {
              const pickedMesh = pointerInfo.pickInfo?.pickedMesh;
              if (pickedMesh && (pickedMesh.name.startsWith('preview_coaster') || pickedMesh.parent?.name === 'preview_coaster')) {
                  const gp = getGroundPoint();
                  if (gp) {
                      this.isDraggingCoaster = true;
                      this.dragStartGrid = {
                          x: Math.floor(gp.x / CONSTANTS.CELL_SIZE),
                          z: Math.floor(gp.z / CONSTANTS.CELL_SIZE)
                      };
                      const canvas = this.scene.getEngine().getRenderingCanvas();
                      if (canvas) this.scene.activeCamera?.detachControl();
                  }
                  break;
              }
          }

          // Right click → cancel (not in coaster builder or road mode)
          if (pointerInfo.event.button === 2 && state.placementMode &&
              !state.coasterBuilderMode && state.placementCategory !== 'road') {
            useParkState.getState().exitPlacementMode();
            this.pointerBox.isVisible = false;
            break;
          }

          if (pointerInfo.event.button !== 0) break;
          if (!state.placementMode || !state.selectedFacilityToPlace || state.coasterBuilderMode) break;

          const gp = getGroundPoint();
          if (!gp) break;

          const gridX = Math.floor(gp.x / CONSTANTS.CELL_SIZE);
          const gridZ = Math.floor(gp.z / CONSTANTS.CELL_SIZE);

          const issue = this.placementIssue(gridX, gridZ, state);
          if (issue !== null) {
            // Rejected clicks used to fail silently (red ghost, no
            // explanation). Say why, throttled so click-spam does not
            // flood the message feed.
            if (state.placementHint !== issue) state.setPlacementHint(issue);
            const now = Date.now();
            if (now - this.lastRejectMessageAt > 2000) {
              this.lastRejectMessageAt = now;
              useGameState.getState().addMessage({
                id: `msg_placement_${now}`,
                text: `🚧 无法放置：${issue}`,
                priority: 'warning',
                timestamp: now,
              });
              window.dispatchEvent(new CustomEvent('onPlayErrorSound'));
            }
            break;
          }

          if (state.placementCategory === 'road') {
            window.dispatchEvent(new CustomEvent('onRoadPlaced', {
              detail: { type: state.selectedFacilityToPlace, x: gridX, z: gridZ }
            }));
          } else {
            window.dispatchEvent(new CustomEvent('onFacilityPlaced', {
              detail: { id: state.selectedFacilityToPlace, x: gridX, z: gridZ, rotation: state.placementRotation }
            }));
          }
          this.pointerBox.isVisible = false;
          break;
        }

        case PointerEventTypes.POINTERUP: {
            if (this.isDraggingRoad) {
              this.isDraggingRoad = false;
              this.lastRoadCell = null;
              const canvas = this.scene.getEngine().getRenderingCanvas();
              if (canvas) {
                this.scene.activeCamera?.attachControl(canvas, true);
                canvas.style.cursor = 'default';
              }
              break;
            }
            if (this.isDraggingCoaster) {
                this.isDraggingCoaster = false;
                const offset = useParkState.getState().coasterDragOffset;
                if (offset && offset.isValid && (offset.dx !== 0 || offset.dz !== 0)) {
                    useParkState.getState().shiftCoaster(offset.dx, offset.dz);
                }
                useParkState.getState().setCoasterDragOffset(null);
                
                const canvas = this.scene.getEngine().getRenderingCanvas();
                if (canvas) {
                    this.scene.activeCamera?.attachControl(canvas, true);
                    canvas.style.cursor = 'default';
                }
            }
            break;
        }
      }
    });
  }
}
