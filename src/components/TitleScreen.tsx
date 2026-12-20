import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Compass } from 'lucide-react';

export interface ContinueSummary {
  parkName: string;
  money: number;
  month: number;
  day: number;
  stars: number;
}

interface Props {
  /** Start a new game (goes to scenario selection). */
  onStart: () => void;
  /** Returning player: resume the most recent save in one click. */
  onContinue?: () => void;
  /** Summary of the most recent save, shown under the continue button. */
  continueSummary?: ContinueSummary | null;
  /** True while the most recent save is still being read from IndexedDB. */
  continueLoading?: boolean;
  /** True if this player has started a game before. */
  returning?: boolean;
}

export function TitleScreen({ onStart, onContinue, continueSummary, continueLoading, returning }: Props) {
  const [fading, setFading] = useState(false);

  const fadeTo = (action: () => void) => {
    if (fading) return;
    setFading(true);
    setTimeout(action, 600);
  };

  const canContinue = Boolean(returning && onContinue && continueSummary);
  // Primary action: continue for returning players with a save,
  // otherwise start a new game. Enter triggers the primary action.
  const handlePrimary = () => {
    if (continueLoading) return;
    fadeTo(canContinue ? onContinue! : onStart);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') handlePrimary();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return createPortal(
    <div style={{
      position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh',
      background: 'linear-gradient(180deg, #1a3a4a 0%, #0d1f2d 40%, #1a2f1a 100%)',
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      zIndex: 9999,
      opacity: fading ? 0 : 1,
      transition: 'opacity 0.6s ease-out',
      pointerEvents: fading ? 'none' : 'auto',
    }}>
      {/* Decorative particles */}
      <div style={{
        position: 'absolute', top: 0, left: 0, width: '100%', height: '100%',
        overflow: 'hidden', pointerEvents: 'none',
      }}>
        {Array.from({ length: 20 }, (_, i) => (
          <div key={i} style={{
            position: 'absolute',
            left: `${Math.random() * 100}%`,
            top: `${Math.random() * 100}%`,
            width: 4 + Math.random() * 6,
            height: 4 + Math.random() * 6,
            borderRadius: '50%',
            background: `rgba(255,255,255,${0.1 + Math.random() * 0.3})`,
            animation: `floatUp ${3 + Math.random() * 4}s ease-in-out infinite`,
            animationDelay: `${Math.random() * 4}s`,
          }} />
        ))}
      </div>

      {/* Logo */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 16,
        marginBottom: 12,
        animation: 'anim-fadeUp 0.8s ease-out',
      }}>
        <Compass size={48} color="#44BBA4" style={{ filter: 'drop-shadow(0 0 20px rgba(68,187,164,0.5))' }} />
        <h1 style={{
          fontSize: 64, fontWeight: 700,
          background: 'linear-gradient(135deg, #44BBA4, #4DB8FF)',
          WebkitBackgroundClip: 'text',
          WebkitTextFillColor: 'transparent',
          letterSpacing: 2,
        }}>
          Coast
        </h1>
      </div>

      <p style={{
        color: 'rgba(255,255,255,0.5)', fontSize: 16, marginBottom: 48,
        animation: 'anim-fadeUp 0.8s ease-out 0.15s both',
      }}>
        主题公园模拟经营游戏
      </p>

      <button onClick={handlePrimary} disabled={continueLoading} style={{
        padding: '16px 48px', borderRadius: 14,
        background: 'linear-gradient(135deg, #44BBA4, #2E86AB)',
        border: 'none', color: '#fff', fontSize: 20, fontWeight: 600,
        cursor: continueLoading ? 'wait' : 'pointer', letterSpacing: 1,
        boxShadow: '0 8px 32px rgba(46,134,171,0.4)',
        transition: 'all 0.3s',
        animation: 'anim-fadeUp 0.8s ease-out 0.3s both',
        opacity: continueLoading ? 0.6 : 1,
      }}
      onMouseEnter={e => { (e.target as HTMLButtonElement).style.transform = 'translateY(-2px) scale(1.05)'; }}
      onMouseLeave={e => { (e.target as HTMLButtonElement).style.transform = 'translateY(0) scale(1)'; }}
      >
        {continueLoading ? '正在读取存档…' : canContinue ? '继续上次公园' : returning ? '选择新场景' : '开始游戏'}
      </button>

      {canContinue && continueSummary && (
        <p style={{
          color: 'rgba(255,255,255,0.55)', fontSize: 14, marginTop: 16, marginBottom: 0,
          animation: 'anim-fadeUp 0.8s ease-out 0.4s both',
        }}>
          {continueSummary.parkName} · 第 {continueSummary.month} 月第 {continueSummary.day} 天
          {' · '}${continueSummary.money.toLocaleString()}
          {continueSummary.stars > 0 ? ` · ${'★'.repeat(continueSummary.stars)}` : ''}
        </p>
      )}

      {returning && !continueLoading && !canContinue && (
        <p style={{
          color: 'rgba(255,255,255,0.4)', fontSize: 13, marginTop: 16, marginBottom: 0,
          animation: 'anim-fadeUp 0.8s ease-out 0.4s both',
        }}>
          未找到上次公园的存档
        </p>
      )}

      {canContinue && (
        <button onClick={() => fadeTo(onStart)} style={{
          marginTop: 20, padding: '10px 28px', borderRadius: 10,
          background: 'rgba(255,255,255,0.06)',
          border: '1px solid rgba(255,255,255,0.25)', color: 'rgba(255,255,255,0.85)',
          fontSize: 15, fontWeight: 500, cursor: 'pointer', letterSpacing: 1,
          transition: 'all 0.3s',
          animation: 'anim-fadeUp 0.8s ease-out 0.5s both',
        }}
        onMouseEnter={e => { (e.target as HTMLButtonElement).style.background = 'rgba(255,255,255,0.14)'; }}
        onMouseLeave={e => { (e.target as HTMLButtonElement).style.background = 'rgba(255,255,255,0.06)'; }}
        >
          选择新场景
        </button>
      )}

      <div style={{
        position: 'absolute', bottom: 40,
        color: 'rgba(255,255,255,0.2)', fontSize: 12,
      }}>
        {canContinue ? '按回车继续上次公园' : 'Press Enter or Click to Start'}
      </div>

      <style>{`
        @keyframes floatUp {
          0%, 100% { transform: translateY(0) scale(1); opacity: 0; }
          50% { opacity: 1; }
        }
      `}</style>
    </div>,
    document.body
  );
}
