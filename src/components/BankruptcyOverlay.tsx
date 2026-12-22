import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useGameState } from '../store/useGameState';
import { SaveLoadModal } from './SaveLoadModal';

/**
 * Game-over screen shown when two consecutive monthly settlements
 * end with a negative balance. The simulation is paused by
 * useGameState.applyInsolvencyCheck while this is up.
 *
 * Exits: load a save (a solvent save clears the bankruptcy state in
 * App's onGameLoaded handler and unpauses), or restart from the
 * title screen. Restart goes through a page reload because there is
 * no in-place "reset park" path — the worker, park state and stores
 * would all need tearing down, and a reload is the one reset that is
 * guaranteed clean. Removing coast_returning makes the reload land
 * on the title screen instead of dropping straight into a default
 * park with no scenario chosen.
 */
export function BankruptcyOverlay() {
  const money = useGameState(state => state.money);
  const month = useGameState(state => state.month);
  const day = useGameState(state => state.day);
  const stars = useGameState(state => state.stars);
  const loan = useGameState(state => state.loan);
  const parkName = useGameState(state => state.parkName);
  const [showLoad, setShowLoad] = useState(false);

  const restart = () => {
    try { localStorage.removeItem('coast_returning'); } catch { /* ignore */ }
    window.location.reload();
  };

  return createPortal(
    <div style={{
      position: 'fixed', inset: 0, zIndex: 10000,
      background: 'rgba(20, 8, 8, 0.82)', backdropFilter: 'blur(4px)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }}>
      <div className="hud-panel" style={{
        width: 440, maxWidth: '92vw', padding: 32, textAlign: 'center',
        display: 'flex', flexDirection: 'column', gap: 16, alignItems: 'center',
      }}>
        <div style={{ fontSize: 52, lineHeight: 1 }}>💸</div>
        <h2 style={{ margin: 0, fontSize: 30, color: '#E84855' }}>公园破产</h2>
        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.7, color: '#ccc' }}>
          「{parkName}」连续两次月结后资金仍为负数，银行已收回公园。
          <br />
          经营到第 {month} 月第 {day} 天 · {'★'.repeat(stars)}{'☆'.repeat(Math.max(0, 5 - stars))}
          <br />
          最终资金 <strong style={{ color: '#E84855' }}>${Math.round(money).toLocaleString()}</strong>
          {loan.principal > 0 && (
            <> · 未偿贷款 <strong style={{ color: '#E84855' }}>${Math.round(loan.principal).toLocaleString()}</strong></>
          )}
        </p>
        <div style={{ display: 'flex', gap: 12, marginTop: 8 }}>
          <button
            onClick={() => setShowLoad(true)}
            style={{
              padding: '12px 28px', borderRadius: 10, border: 'none', cursor: 'pointer',
              background: '#2E86AB', color: '#fff', fontSize: 15, fontWeight: 600,
            }}
          >
            读取存档
          </button>
          <button
            onClick={restart}
            style={{
              padding: '12px 28px', borderRadius: 10, border: 'none', cursor: 'pointer',
              background: 'linear-gradient(135deg, #44BBA4, #2E86AB)', color: '#fff',
              fontSize: 15, fontWeight: 600,
            }}
          >
            重新开始
          </button>
        </div>
        <p style={{ margin: 0, fontSize: 12, color: '#888' }}>
          提示：资金第一次为负时有一个月宽限期，期间贷款可以自救。
        </p>
      </div>
      {showLoad && <SaveLoadModal onClose={() => setShowLoad(false)} />}
    </div>,
    document.body
  );
}
