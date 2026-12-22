import { create } from 'zustand';
import { CONSTANTS } from '../config/constants';
import type { MonthData, WeatherType, LoanState, GameMessage, TicketMode } from '../types';
import { createDefaultLoan, checkInsolvency } from '../engine/EconomySystem';

interface GameState {
  // ── Core ──
  money: number;
  /** Sandbox: balance is a sentinel that never moves; HUD shows ∞. */
  unlimitedMoney: boolean;
  day: number;
  month: number;
  rating: number;
  stars: number;
  parkName: string;
  visitorsCount: number;
  speed: number;
  gamePaused: boolean;
  gridSize: number;

  // ── Weather ──
  weather: WeatherType;
  nextWeather: WeatherType;

  // ── Economy ──
  ticketMode: TicketMode;
  ticketPrice: number;
  loan: LoanState;
  /** Consecutive monthly settlements ending negative (bankruptcy grace). */
  negativeSettlements: number;
  bankrupt: boolean;
  currentMonthRevenue: number;
  currentMonthExpenses: number;
  historicalData: MonthData[];

  // ── Research ──
  researchPoints: number;
  monthlyResearchBudget: number;
  unlockedTechs: string[];

  // ── Messages ──
  messages: GameMessage[];

  // ── Save ──
  currentSaveId: string;
  isSaving: boolean;

  // ── Actions ──
  addMoney: (amount: number, reason?: string) => void;
  setUnlimitedMoney: (unlimited: boolean) => void;
  deductMoney: (amount: number) => boolean;
  advanceDay: () => void;
  setSpeed: (speed: number) => void;
  togglePause: () => void;
  setRating: (rating: number) => void;
  setStars: (stars: number) => void;
  setParkName: (name: string) => void;
  setWeather: (weather: WeatherType, next?: WeatherType) => void;
  setVisitorsCount: (count: number) => void;
  setResearchBudget: (amount: number) => void;
  unlockTech: (techId: string) => void;

  // Economy actions
  setTicketMode: (mode: TicketMode) => void;
  setTicketPrice: (price: number) => void;
  setLoan: (loan: LoanState) => void;
  /** Judge bankruptcy from the balance after a monthly settlement. */
  applyInsolvencyCheck: () => void;
  setInsolvencyState: (negativeSettlements: number, bankrupt: boolean) => void;
  setGridSize: (size: number) => void;

  // Messages
  addMessage: (msg: GameMessage) => void;
  removeMessage: (id: string) => void;

  // Save
  setSaving: (saving: boolean) => void;
  setCurrentSaveId: (id: string) => void;

  // Month settlement
  applyMonthSettlement: (data: { revenue: number; expenses: number; satisfaction: number; visitorPeak: number }) => void;
}

const IS_DEBUG = false;

export const useGameState = create<GameState>((set, get) => ({
  money: IS_DEBUG ? 100000 : CONSTANTS.STARTING_MONEY,
  unlimitedMoney: false,
  gridSize: CONSTANTS.GRID_SIZE,
  day: 1,
  month: 1,
  stars: IS_DEBUG ? 5 : 0,
  rating: 50,
  visitorsCount: 0,
  parkName: '我的海岸公园',
  speed: 1,
  gamePaused: false,
  weather: 'sunny',
  nextWeather: 'cloudy',
  
  ticketMode: 'paid',
  ticketPrice: CONSTANTS.DEFAULT_TICKET_PRICE,
  loan: createDefaultLoan(),
  negativeSettlements: 0,
  bankrupt: false,
  currentMonthRevenue: 0,
  currentMonthExpenses: 0,
  historicalData: [],
  // $300/month = 30 research points: first tech in about a month.
  // ($500 was a quarter of the scratch scenario's starting money,
  // charged at the first month-end whether the player opted in or not.)
  monthlyResearchBudget: 300,
  researchPoints: IS_DEBUG ? 1000 : 0,
  unlockedTechs: IS_DEBUG 
    ? ['thrill_1', 'thrill_2', 'gentle_1', 'gentle_2', 'service_1', 'service_2', 'service_3', 'ops_1', 'ops_2'] 
    : [],
  messages: [],

  currentSaveId: `park_${Date.now()}`,
  isSaving: false,

  // Monthly counters: loan proceeds and demolish refunds are not
  // revenue, loan principal repayment is not an expense, and negative
  // updates (monthly settlement, shop COGS) ARE expenses. Previously
  // every positive amount counted as revenue and no negative amount
  // counted as an expense, so DataDashboard/history were plainly wrong.
  setUnlimitedMoney: (unlimitedMoney) => set({ unlimitedMoney }),

  // Sandbox (unlimitedMoney): the balance itself never moves — no
  // build/road/staff/coaster/expansion cost, monthly settlement,
  // shop COGS or loan repayment can drain it, and income/refunds do
  // not inflate it — so it can never run out or go negative. The
  // monthly revenue/expense counters still update, so the data
  // dashboard and history keep showing what the park earns/spends.
  addMoney: (amount, reason) => set((state) => ({
    money: state.unlimitedMoney ? state.money : state.money + amount,
    currentMonthRevenue: amount > 0 && reason !== 'loan' && reason !== 'demolish'
      ? state.currentMonthRevenue + amount
      : state.currentMonthRevenue,
    currentMonthExpenses: amount < 0 && reason !== 'loan_repay'
      ? state.currentMonthExpenses - amount
      : state.currentMonthExpenses,
  })),

  deductMoney: (amount) => {
    const state = get();
    if (state.unlimitedMoney) {
      set({ currentMonthExpenses: state.currentMonthExpenses + amount });
      return true;
    }
    if (state.money >= amount) {
      set({
        money: state.money - amount,
        currentMonthExpenses: state.currentMonthExpenses + amount,
      });
      return true;
    }
    return false;
  },

  advanceDay: () => set((state) => {
    let nextDay = state.day + 1;
    let nextMonth = state.month;
    const historicalData = [...state.historicalData];
    let rp = state.researchPoints;

    if (nextDay > CONSTANTS.DAYS_PER_MONTH) {
      nextDay = 1;
      nextMonth += 1;

      // Research was deducted in full even when the park could not
      // pay (money went negative, full points still granted). Pay
      // only what is available; points scale with the amount paid.
      const researchPaid = state.unlimitedMoney
        ? state.monthlyResearchBudget
        : Math.min(state.monthlyResearchBudget, Math.max(0, state.money));
      historicalData.push({
        monthIndex: state.month,
        revenue: state.currentMonthRevenue,
        expenses: state.currentMonthExpenses + researchPaid,
        satisfaction: state.rating,
        visitorPeak: state.visitorsCount,
        visitorTotal: 0,
      });

      if (historicalData.length > 12) historicalData.shift();

      rp += Math.floor(researchPaid / 10);

      return {
        day: nextDay,
        month: nextMonth,
        currentMonthRevenue: 0,
        currentMonthExpenses: 0,
        historicalData,
        researchPoints: rp,
        money: state.unlimitedMoney ? state.money : state.money - researchPaid,
      };
    }
    return { day: nextDay, month: nextMonth };
  }),

  setSpeed: (speed) => set({ speed, gamePaused: speed === 0 }),
  togglePause: () => set((state) => ({ gamePaused: !state.gamePaused })),
  setRating: (rating) => set({ rating }),
  setStars: (stars) => set({ stars }),
  setParkName: (parkName) => set({ parkName }),
  setWeather: (weather, next) => set(next ? { weather, nextWeather: next } : { weather }),
  setVisitorsCount: (count) => set({ visitorsCount: count }),
  setResearchBudget: (amount) => set({ monthlyResearchBudget: amount }),
  unlockTech: (techId) => set((state) => ({ unlockedTechs: [...state.unlockedTechs, techId] })),

  setTicketMode: (mode) => set({ ticketMode: mode }),
  setTicketPrice: (price) => set({ ticketPrice: price }),
  setLoan: (loan) => set({ loan }),
  setInsolvencyState: (negativeSettlements, bankrupt) =>
    set({ negativeSettlements, bankrupt }),

  // Called by App right after the worker's monthly-settlement
  // deduction lands. Judging only at settlement (not whenever the
  // balance dips negative mid-month, e.g. shop COGS) is what makes
  // the grace period predictable: the HUD warning states the exact
  // deadline, and a loan taken during the grace month only has to
  // keep the balance >= $0 through the next settlement.
  applyInsolvencyCheck: () => {
    const state = get();
    if (state.bankrupt) return;
    const next = checkInsolvency(state.money, state.negativeSettlements);
    if (next.negativeSettlements === state.negativeSettlements && !next.bankrupt) return;
    // Pause on bankruptcy so the park stops simulating (and stops
    // spending) behind the game-over screen; App syncs this to the
    // worker as STOP. Loading a solvent save unpauses again.
    set({ ...next, ...(next.bankrupt ? { gamePaused: true } : {}) });
    get().addMessage({
      id: `msg_insolvency_${Date.now()}`,
      text: next.bankrupt
        ? '💸 连续两次月结资金为负，公园破产！'
        : '⚠️ 月结后资金为负：下一次月结后仍为负将破产，可贷款或拆除设施自救',
      priority: 'critical',
      timestamp: Date.now(),
    });
  },
  setGridSize: (size) => set({ gridSize: size }),

  addMessage: (msg) => set((state) => {
    // Ensure ID uniqueness to prevent React key collision errors
    let finalId = msg.id;
    if (state.messages.some(m => m.id === finalId)) {
        finalId = `${msg.id}_${Math.random().toString(36).slice(2, 5)}`;
    }
    const newMsg = { ...msg, id: finalId };
    const messages = [newMsg, ...state.messages].slice(0, 20);
    return { messages };
  }),
  removeMessage: (id) => set((state) => ({
    messages: state.messages.filter(m => m.id !== id),
  })),

  setSaving: (saving) => set({ isSaving: saving }),
  setCurrentSaveId: (id) => set({ currentSaveId: id }),

  applyMonthSettlement: (data) => set((state) => {
    const historicalData = [...state.historicalData];
    historicalData.push({
      monthIndex: state.month,
      revenue: data.revenue,
      expenses: data.expenses,
      satisfaction: data.satisfaction,
      visitorPeak: data.visitorPeak,
      visitorTotal: 0,
    });
    if (historicalData.length > 12) historicalData.shift();
    return { historicalData };
  }),
}));
