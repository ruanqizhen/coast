import React from 'react';
import { useGameState } from '../store/useGameState';
import {
  DollarSign, Calendar, Star, Users, Pause, Play, FastForward,
  Sun, CloudRain, Cloud, CloudLightning, PartyPopper,
  BarChart2, Beaker, Camera, Save, FolderOpen, Map, Landmark, Settings
} from 'lucide-react';
import type { WeatherType } from '../types';
import { DataDashboard } from './DataDashboard';
import { ResearchTechTree } from './ResearchTechTree';
import { LoanPanel } from './LoanPanel';
import { ExpansionPanel } from './ExpansionPanel';
import { SaveLoadModal } from './SaveLoadModal';
import { SettingsPanel } from './SettingsPanel';

const WEATHER_CONFIG: Record<WeatherType, { icon: React.ReactNode; label: string; color: string }> = {
  sunny:      { icon: <Sun size={16} />,            label: '晴天', color: '#F4A223' },
  cloudy:     { icon: <Cloud size={16} />,           label: '多云', color: '#B0BEC5' },
  light_rain: { icon: <CloudRain size={16} />,       label: '小雨', color: '#4DB8FF' },
  heavy_rain: { icon: <CloudLightning size={16} />,  label: '暴雨', color: '#1976D2' },
  holiday:    { icon: <PartyPopper size={16} />,      label: '节假日', color: '#E040FB' },
};

function renderStars(stars: number): string {
  return '★'.repeat(stars) + '☆'.repeat(Math.max(0, 5 - stars));
}



export function HUD() {
  const money = useGameState(state => state.money);
  const negativeSettlements = useGameState(state => state.negativeSettlements);
  const bankrupt = useGameState(state => state.bankrupt);
  const day = useGameState(state => state.day);
  const month = useGameState(state => state.month);
  const stars = useGameState(state => state.stars);
  const visitorsCount = useGameState(state => state.visitorsCount);
  const speed = useGameState(state => state.speed);
  const gamePaused = useGameState(state => state.gamePaused);
  const weather = useGameState(state => state.weather);
  const nextWeather = useGameState(state => state.nextWeather);
  const setSpeed = useGameState(state => state.setSpeed);
  const togglePause = useGameState(state => state.togglePause);

  const [showData, setShowData] = React.useState(false);
  const [showResearch, setShowResearch] = React.useState(false);
  const [showLoan, setShowLoan] = React.useState(false);
  const [showExpansion, setShowExpansion] = React.useState(false);
  const [showSaveModal, setShowSaveModal] = React.useState(false);
  const [showSettings, setShowSettings] = React.useState(false);

  const weatherCfg = WEATHER_CONFIG[weather] || WEATHER_CONFIG.sunny;
  const nextWeatherCfg = WEATHER_CONFIG[nextWeather] || WEATHER_CONFIG.cloudy;

  const takeScreenshot = () => {
     window.dispatchEvent(new CustomEvent('onTakeScreenshot'));
  };

  // Bankruptcy grace: money < 0 is always shown red; once a monthly
  // settlement has ended negative the banner states the deadline.
  const inGrace = negativeSettlements > 0 && !bankrupt;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
    <div className="hud-panel" style={{ display: 'flex', gap: '12px', padding: '10px 20px', alignItems: 'center', flexWrap: 'wrap' }}>

      {/* Money */}
      <div className="glass-pill" style={{
        color: money < 0 ? '#ff8a94' : 'var(--money-color)',
        background: money < 0 ? 'rgba(232,72,85,0.28)' : undefined,
        fontWeight: money < 0 ? 700 : undefined,
      }}>
        <DollarSign size={16} />
        {Math.round(money).toLocaleString()}
      </div>

      {/* Date */}
      <div className="glass-pill">
        <Calendar size={16} /> 
        M{month} D{day}
      </div>

      {/* Weather with forecast tooltip */}
      <div className="glass-pill" style={{ color: weatherCfg.color, position: 'relative', cursor: 'default' }}
           title={`当前: ${weatherCfg.label} | 下次天气: ${nextWeatherCfg.label}（每 5 天变化）`}>
        {weatherCfg.icon}
        <span style={{ fontSize: 11, marginLeft: 4 }}>{weatherCfg.label}</span>
        <span style={{ fontSize: 10, marginLeft: 4, opacity: 0.6, color: nextWeatherCfg.color }}>
          →{nextWeatherCfg.label}
        </span>
      </div>

      {/* Star Rating */}
      <div className="glass-pill" style={{ color: '#F4A223', letterSpacing: 1 }}>
        <Star size={16} />
        <span style={{ fontSize: 13, fontWeight: 600 }}>{renderStars(stars)}</span>
      </div>

      {/* Visitors */}
      <div className="glass-pill">
        <Users size={16} /> 
        {visitorsCount}/1000
      </div>

      {/* Separator */}
      <div style={{ width: '1px', height: '24px', background: 'var(--panel-border)', margin: '0 4px' }} />

      {/* Tool Buttons */}
      <button onClick={() => setShowData(true)} className="glass-pill hud-btn">
        <BarChart2 size={16} /> 数据
      </button>

      <button onClick={() => setShowResearch(true)} className="glass-pill hud-btn" style={{ background: '#2E86AB' }}>
        <Beaker size={16} /> 研发
      </button>

      <button onClick={() => setShowLoan(true)} className="glass-pill hud-btn"
        title={inGrace ? '资金为负，贷款可以自救' : undefined}
        style={{ background: inGrace ? '#E84855' : '#7B61FF', fontWeight: inGrace ? 700 : undefined }}>
        <Landmark size={16} /> 贷款
      </button>

      <button onClick={() => setShowExpansion(true)} className="glass-pill hud-btn" style={{ background: '#44BBA4' }}>
        <Map size={16} /> 扩地
      </button>

      <button onClick={() => setShowSettings(true)} className="glass-pill hud-btn" style={{ background: '#546E7A' }}>
        <Settings size={16} /> 设置
      </button>

      <button onClick={takeScreenshot} className="glass-pill hud-btn" style={{ background: '#00897B' }}>
        <Camera size={16} /> 截图
      </button>

      <button onClick={() => setShowSaveModal(true)} className="glass-pill hud-btn" style={{ background: '#F4A223' }}>
        <Save size={16} /> 保存
      </button>

      <button onClick={() => setShowSaveModal(true)} className="glass-pill hud-btn" style={{ background: '#F4A223' }}>
        <FolderOpen size={16} /> 读取
      </button>

      {/* Separator */}
      <div style={{ width: '1px', height: '24px', background: 'var(--panel-border)', margin: '0 4px' }} />

      {/* Speed Controls: Pause, ×1, ×2, ×4 */}
      <div style={{ display: 'flex', gap: '4px' }}>
        <button onClick={togglePause} className="speed-btn" style={{ background: gamePaused ? 'var(--primary-color)' : 'transparent' }}>
          <Pause size={16} />
        </button>
        <button onClick={() => setSpeed(1)} className="speed-btn" style={{ background: !gamePaused && speed === 1 ? 'var(--primary-color)' : 'transparent' }}>
          <Play size={16} />
        </button>
        <button onClick={() => setSpeed(2)} className="speed-btn" style={{ background: !gamePaused && speed === 2 ? 'var(--primary-color)' : 'transparent' }}>
          <FastForward size={16} />
        </button>
        <button onClick={() => setSpeed(4)} className="speed-btn" style={{ background: !gamePaused && speed === 4 ? 'var(--primary-color)' : 'transparent' }}>
          <FastForward size={16} /><span style={{ fontSize: 10, marginLeft: -4 }}>4</span>
        </button>
      </div>

      {/* Modals */}
      {showData && <DataDashboard onClose={() => setShowData(false)} />}
      {showResearch && <ResearchTechTree onClose={() => setShowResearch(false)} />}
      {showLoan && <LoanPanel onClose={() => setShowLoan(false)} />}
      {showExpansion && <ExpansionPanel onClose={() => setShowExpansion(false)} />}
      {showSaveModal && <SaveLoadModal onClose={() => setShowSaveModal(false)} />}
      {showSettings && <SettingsPanel onClose={() => setShowSettings(false)} />}

    </div>
    {money < 0 && !bankrupt && (
      <div role="alert" style={{
        background: 'rgba(232, 72, 85, 0.92)', color: '#fff', padding: '6px 16px',
        borderRadius: 8, fontSize: 13, fontWeight: 600, textAlign: 'center',
        boxShadow: '0 4px 16px rgba(232,72,85,0.45)',
      }}>
        {inGrace
          ? '⚠️ 资金为负（宽限期）：下一次月结后仍为负将破产！可贷款、拆除设施或提高收入自救'
          : '⚠️ 资金为负：月结后仍为负将进入破产宽限期'}
      </div>
    )}
      <style>{`
        .hud-btn { cursor: pointer; transition: opacity 0.2s; }
        .hud-btn:hover { opacity: 0.85; }
        .speed-btn { padding: 6px; border-radius: 4px; cursor: pointer; display: flex; align-items: center; }
        .speed-btn:hover { opacity: 0.8; }
      `}</style>
    </div>
  );
}
