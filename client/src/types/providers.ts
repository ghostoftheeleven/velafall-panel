export type ProviderTargetType = 'panel' | 'node' | 'bridge';
export type ProviderCurrency = 'RUB' | 'USD' | 'EUR';
export interface ProviderItem {
  target_type: ProviderTargetType;
  target_id: number;
  name: string;
  host: string | null;
  country: string | null;
  url: string | null;
  login: string | null;
  password_saved: boolean;
  amount: number | null;
  currency: ProviderCurrency;
  pay_day: number | null;
  pay_month: number | null;
  /** Ближайший платёж, YYYY-MM-DD (UTC) */
  next_due: string | null;
  days_left: number | null;
  month_usage?: { bytes: number; clients: number };
}
export interface ProviderSettings {
  remind_enabled: boolean;
  remind_days: number[];
  remind_hour: number;
}
export interface ProvidersData {
  items: ProviderItem[];
  settings: ProviderSettings;
  telegram_ready: boolean;
}
export interface ProviderInput {
  url: string;
  login: string;
  /** undefined — не менять, пустая строка — стереть */
  password?: string;
  amount: string;
  currency: ProviderCurrency;
  pay_day: string;
  pay_month: string;
}

export type ProviderBudgets = Record<ProviderCurrency, number | null>;

export interface ProviderCurrencySummary {
  currency: ProviderCurrency;
  monthly_total: number;
  annual_forecast: number;
  budget: number | null;
  budget_percent: number | null;
  over_budget: boolean;
  item_count: number;
}

export interface ProviderCalendarEvent {
  date: string; // YYYY-MM-DD
  days_left: number;
  target_type: ProviderTargetType;
  target_id: number;
  name: string;
  amount: number | null;
  charge_amount: number | null;
  currency: string;
  is_annual: boolean;
}

export interface ProviderMonthlyTrendPoint {
  month: string; // YYYY-MM
  totals: Record<string, number>;
}

export interface ProviderPriceHistoryEntry {
  id: number;
  target_type: ProviderTargetType;
  target_id: number;
  target_name: string;
  amount: number | null;
  currency: string;
  recorded_at: string;
}

export interface ProviderAnalytics {
  budgets: ProviderBudgets;
  currency_summary: ProviderCurrencySummary[];
  calendar: ProviderCalendarEvent[];
  monthly_trend: ProviderMonthlyTrendPoint[];
  price_history: ProviderPriceHistoryEntry[];
}
