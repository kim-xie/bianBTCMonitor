import { AxiosInstance } from 'axios';
import { IPriceData } from '../models/PriceData';
import WebSocket, { ClientOptions } from 'ws';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { createAxiosInstance } from '../utils/axiosInstance';

export interface BinanceTicker {
  symbol: string;
  priceChange: string;
  priceChangePercent: string;
  weightedAvgPrice: string;
  prevClosePrice: string;
  lastPrice: string;
  lastQty: string;
  bidPrice: string;
  bidQty: string;
  askPrice: string;
  askQty: string;
  openPrice: string;
  highPrice: string;
  lowPrice: string;
  volume: string;
  quoteVolume: string;
  openTime: number;
  closeTime: number;
  firstId: number;
  lastId: number;
  count: number;
}

export interface BinanceKline {
  openTime: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  closeTime: number;
  quoteAssetVolume: string;
  numberOfTrades: number;
  takerBuyBaseAssetVolume: string;
  takerBuyQuoteAssetVolume: string;
  ignore: string;
}

export interface ProxyConfig {
  host: string;
  port: number;
  auth?: {
    username: string;
    password: string;
  };
}

export interface IndexPriceInfo {
  symbol: string;
  indexPrice: number;
  markPrice: number;
  estimatedSettlePrice: number;
  time: number;
}

export class BinanceService {
  private readonly BASE_URL = 'https://api.binance.com/api/v3';
  private readonly FAPI_BASE_URL = 'https://fapi.binance.com/fapi/v1';
  private readonly WS_URL = 'wss://stream.binance.com:9443';
  private readonly SYMBOL = 'BTCUSDT';
  private readonly proxyConfig?: ProxyConfig;
  private axiosInstance: AxiosInstance;
  private fapiAxiosInstance: AxiosInstance;
  private wsClient?: WebSocket;
  private wsConnected = false;
  private priceListeners: ((price: number) => void)[] = [];
  private indexListeners: ((info: IndexPriceInfo) => void)[] = [];
  private latestIndexInfo: IndexPriceInfo | null = null;
  private lastWsTickAt = 0;
  private wsOpenedAt = 0;
  private restBannedUntil = 0;
  private restIndexCache: { info: IndexPriceInfo; fetchedAt: number } | null = null;
  private restIndexInflight: Promise<IndexPriceInfo> | null = null;
  private indexKlineCache = new Map<string, { data: BinanceKline[]; fetchedAt: number }>();
  private indexKlineInflight = new Map<string, Promise<BinanceKline[]>>();
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsWatchdog: ReturnType<typeof setInterval> | null = null;
  private readonly MAX_RECONNECT_DELAY_MS = 30_000;
  private readonly WS_FRESH_MS = 15_000;
  private readonly MAX_TICK_AGE_MS = 60_000;

  constructor(proxyConfig?: ProxyConfig) {
    this.proxyConfig = proxyConfig;
    // 使用封装的axios实例创建函数
    this.axiosInstance = createAxiosInstance(this.BASE_URL, proxyConfig);
    this.fapiAxiosInstance = createAxiosInstance(this.FAPI_BASE_URL, proxyConfig);

    // 初始化WebSocket连接
    this.initWebSocket(proxyConfig);
  }

  /**
   * 初始化WebSocket连接 (连接币安合约 markPrice@1s 实时流，含标的指数 i / 标记价 p / 预估结算价 P)
   */
  private initWebSocket(proxyConfig?: ProxyConfig): void {
    try {
      const cfg = proxyConfig ?? this.proxyConfig;
      // 检查是否有代理配置
      const proxyUrl = process.env.HTTPS_PROXY || (cfg ? `http://${cfg.host}:${cfg.port}` : undefined);
      const proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
      // 币安 2026-04-23 起合约行情流拆分为 /market/ws/，旧的 /ws/ 能建连但不再推送 markPrice@1s
      this.wsClient = new WebSocket(`wss://fstream.binance.com/market/ws/${this.SYMBOL.toLowerCase()}@markPrice@1s`, {
        agent: proxyAgent,
        pingTimeout: 10000,
        pingInterval: 20000
      } as ClientOptions);

      this.wsClient.onopen = () => {
        console.log('币安合约 markPrice@1s (含标的指数) WebSocket 连接已建立');
        this.wsConnected = true;
        // 只记录建连时间供 watchdog 计算首包宽限期，绝不伪造 lastWsTickAt，避免把陈旧缓存当实时价返回
        this.wsOpenedAt = Date.now();
        // 静默断线或无推送时不会触发 close，超时无推送就主动断开重连
        if (this.wsWatchdog) clearInterval(this.wsWatchdog);
        const ws = this.wsClient;
        this.wsWatchdog = setInterval(() => {
          const lastActivity = Math.max(this.wsOpenedAt, this.lastWsTickAt);
          if (Date.now() - lastActivity > this.WS_FRESH_MS) {
            console.warn('markPrice@1s 超时无推送，强制重连');
            ws?.terminate();
          }
        }, 5000);
      };

      this.wsClient.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data.toString());
          // markPrice@1s: 严格只取 i=标的指数价 (Event Contracts 结算口径)，不混用 p=标记价
          const indexPrice = parseFloat(data.i || '0');
          const markPrice = parseFloat(data.p || data.i || '0');
          const estimatedSettlePrice = parseFloat(data.P || data.i || '0');
          const eventTime = Number(data.E) || Date.now();
          const now = Date.now();
          if (indexPrice > 0 && Number.isFinite(indexPrice) && now - eventTime <= this.MAX_TICK_AGE_MS) {
            const info: IndexPriceInfo = {
              symbol: String(data.s || this.SYMBOL),
              indexPrice,
              markPrice: markPrice > 0 ? markPrice : indexPrice,
              estimatedSettlePrice: estimatedSettlePrice > 0 ? estimatedSettlePrice : indexPrice,
              time: eventTime
            };
            this.reconnectAttempts = 0;
            this.latestIndexInfo = info;
            this.lastWsTickAt = now;
            this.priceListeners.forEach(listener => listener(indexPrice));
            this.indexListeners.forEach(listener => listener(info));
          }
        } catch (error) {
          console.error('WebSocket消息解析错误:', error);
        }
      };

      this.wsClient.onclose = () => {
        console.log('WebSocket连接已关闭');
        this.wsConnected = false;
        if (this.wsWatchdog) { clearInterval(this.wsWatchdog); this.wsWatchdog = null; }
        this.handleReconnect();
      };

      this.wsClient.onerror = (error) => {
        console.error('WebSocket错误:', error);
        this.wsConnected = false;
      };

    } catch (error) {
      console.error('WebSocket初始化失败:', error);
      this.handleReconnect();
    }
  }

  /**
   * 处理WebSocket重连（持续退避重连，上限30秒，不永久放弃）
   */
  private handleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectAttempts++;
    const delay = Math.min(Math.pow(2, Math.min(this.reconnectAttempts, 5)) * 1000, this.MAX_RECONNECT_DELAY_MS);
    console.log(`WebSocket重连尝试 #${this.reconnectAttempts}, ${delay}ms后重连...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.initWebSocket(this.proxyConfig);
    }, delay);
  }

  private recordRestRateLimit(error: any): void {
    const status = error?.response?.status;
    if (status !== 418 && status !== 429) return;
    const msg = String(error?.response?.data?.msg || error?.message || '');
    const match = msg.match(/banned until (\d{10,13})/i);
    if (match) {
      const until = Number(match[1]);
      if (Number.isFinite(until) && until > Date.now()) {
        this.restBannedUntil = Math.max(this.restBannedUntil, until);
        return;
      }
    }
    this.restBannedUntil = Math.max(this.restBannedUntil, Date.now() + 60_000);
  }

  private isRestBanned(): boolean {
    return Date.now() < this.restBannedUntil;
  }

  getLatestWebSocketIndexInfo(): IndexPriceInfo | null {
    if (!this.latestIndexInfo) return null;
    const now = Date.now();
    if (now - this.lastWsTickAt > this.WS_FRESH_MS) return null;
    if (now - this.latestIndexInfo.time > this.MAX_TICK_AGE_MS) return null;
    return this.latestIndexInfo;
  }

  addIndexListener(callback: (info: IndexPriceInfo) => void): void {
    this.indexListeners.push(callback);
  }

  removeIndexListener(callback: (info: IndexPriceInfo) => void): void {
    const index = this.indexListeners.indexOf(callback);
    if (index > -1) {
      this.indexListeners.splice(index, 1);
    }
  }

  /**
   * 获取当前BTC价格（优先直接返回 WebSocket 缓存，避免 REST 限流）
   */
  async getCurrentPrice(): Promise<BinanceTicker> {
    const wsInfo = this.getLatestWebSocketIndexInfo();
    if (wsInfo) {
      const indexPriceStr = String(wsInfo.indexPrice);
      const markPriceStr = String(wsInfo.markPrice);
      return {
        symbol: wsInfo.symbol,
        priceChange: '0',
        priceChangePercent: '0',
        weightedAvgPrice: indexPriceStr,
        prevClosePrice: indexPriceStr,
        lastPrice: indexPriceStr,
        lastQty: '0',
        bidPrice: indexPriceStr,
        bidQty: '0',
        askPrice: indexPriceStr,
        askQty: '0',
        openPrice: indexPriceStr,
        highPrice: markPriceStr,
        lowPrice: markPriceStr,
        volume: '0',
        quoteVolume: '0',
        openTime: wsInfo.time,
        closeTime: wsInfo.time,
        firstId: 0,
        lastId: 0,
        count: 0
      };
    }

    if (this.isRestBanned()) {
      throw new Error(`币安 REST 接口限流退避中，等待 WebSocket 推送`);
    }

    const maxRetries = 2;
    for (let i = 0; i < maxRetries; i++) {
      try {
        const response = await this.fapiAxiosInstance.get('/premiumIndex', {
          params: { symbol: this.SYMBOL }
        });
        const d = response.data;
        const indexPriceStr = String(d.indexPrice || d.markPrice || '78000');
        return {
          symbol: d.symbol || this.SYMBOL,
          priceChange: '0',
          priceChangePercent: '0',
          weightedAvgPrice: indexPriceStr,
          prevClosePrice: indexPriceStr,
          lastPrice: indexPriceStr,
          lastQty: '0',
          bidPrice: indexPriceStr,
          bidQty: '0',
          askPrice: indexPriceStr,
          askQty: '0',
          openPrice: indexPriceStr,
          highPrice: d.markPrice || indexPriceStr,
          lowPrice: d.markPrice || indexPriceStr,
          volume: '0',
          quoteVolume: '0',
          openTime: d.time || Date.now(),
          closeTime: d.time || Date.now(),
          firstId: 0,
          lastId: 0,
          count: 0
        };
      } catch (error: any) {
        this.recordRestRateLimit(error);
        console.error(`获取币安事件合约指数价格失败 (尝试 ${i + 1}/${maxRetries}):`, error.message);
        if (this.isRestBanned()) break;
        if (i < maxRetries - 1) {
          await new Promise(resolve => setTimeout(resolve, 1500 * (i + 1)));
        }
      }
    }
    throw new Error('无法获取实时事件合约指数价格数据，所有重试都失败了');
  }

  /**
   * 获取K线数据（全量切换为币安事件合约BTC综合标的指数K线数据）
   */
  async getKlines(interval: string = '5m', limit: number = 250, startTime?: number, endTime?: number): Promise<BinanceKline[]> {
    return this.getIndexPriceKlines(this.SYMBOL, interval, limit, startTime, endTime);
  }

  /**
   * 保留原生现货K线数据获取接口（备用）
   */
  async getSpotKlines(interval: string = '1m', limit: number = 100, startTime?: number, endTime?: number): Promise<BinanceKline[]> {
    const maxRetries = 3;
    for (let i = 0; i < maxRetries; i++) {
      try {
        const response = await this.axiosInstance.get('/klines', {
          params: {
            symbol: this.SYMBOL,
            interval,
            limit,
            ...(startTime && { startTime }),
            ...(endTime && { endTime })
          }
        });

        return response.data.map((kline: any[]) => ({
          openTime: kline[0],
          open: kline[1],
          high: kline[2],
          low: kline[3],
          close: kline[4],
          volume: kline[5],
          closeTime: kline[6],
          quoteAssetVolume: kline[7],
          numberOfTrades: kline[8],
          takerBuyBaseAssetVolume: kline[9],
          takerBuyQuoteAssetVolume: kline[10],
          ignore: kline[11]
        }));
      } catch (error: any) {
        console.error(`获取现货K线数据失败 (尝试 ${i + 1}/${maxRetries}):`, error.message);
        if (i < maxRetries - 1) {
          await new Promise(resolve => setTimeout(resolve, 2000 * (i + 1)));
        }
      }
    }
    throw new Error('无法获取现货K线数据，所有重试都失败了');
  }

  /**
   * USDT-M 溢价指数 5 分钟 K 线。close 就是 prem。
   * 接口: GET https://fapi.binance.com/fapi/v1/premiumIndexKlines
   * 事后组合用它和现货按 openTime 对齐。不要拿指数价格 K 线代替。
   */
  async getPremiumIndexKlines(interval: string = '5m', limit: number = 600, startTime?: number, endTime?: number): Promise<BinanceKline[]> {
    const maxRetries = 3;
    for (let i = 0; i < maxRetries; i++) {
      try {
        const response = await this.fapiAxiosInstance.get('/premiumIndexKlines', {
          params: {
            symbol: this.SYMBOL,
            interval,
            limit,
            ...(startTime && { startTime }),
            ...(endTime && { endTime })
          }
        });

        return response.data.map((kline: any[]) => ({
          openTime: kline[0],
          open: kline[1],
          high: kline[2],
          low: kline[3],
          close: kline[4],
          volume: kline[5] || '0',
          closeTime: kline[6],
          quoteAssetVolume: kline[7] || '0',
          numberOfTrades: kline[8] || 0,
          takerBuyBaseAssetVolume: kline[9] || '0',
          takerBuyQuoteAssetVolume: kline[10] || '0',
          ignore: kline[11] || '0'
        }));
      } catch (error: any) {
        console.error(`获取溢价指数K线失败 (尝试 ${i + 1}/${maxRetries}):`, error.message);
        if (i < maxRetries - 1) {
          await new Promise(resolve => setTimeout(resolve, 1500 * (i + 1)));
        }
      }
    }
    throw new Error('无法获取溢价指数K线，所有重试都失败了');
  }

  /**
   * 获取币安事件合约标的指数K线数据 (Index Price Klines)
   * 接口: GET https://fapi.binance.com/fapi/v1/indexPriceKlines
   */
  async getIndexPriceKlines(pair: string = 'BTCUSDT', interval: string = '5m', limit: number = 250, startTime?: number, endTime?: number): Promise<BinanceKline[]> {
    const canCache = startTime === undefined && endTime === undefined && limit <= 300;
    const cacheKey = `${pair.toUpperCase()}:${interval}:${limit}`;
    const cacheTtlMs = limit <= 5 ? 1500 : 3000;

    if (canCache) {
      const cached = this.indexKlineCache.get(cacheKey);
      if (cached && Date.now() - cached.fetchedAt < cacheTtlMs) {
        return cached.data;
      }
      const inflight = this.indexKlineInflight.get(cacheKey);
      if (inflight) return inflight;
    }

    const fetchTask = (async () => {
      const maxRetries = 3;
      for (let i = 0; i < maxRetries; i++) {
        try {
          const response = await this.fapiAxiosInstance.get('/indexPriceKlines', {
            params: {
              pair,
              interval,
              limit,
              ...(startTime && { startTime }),
              ...(endTime && { endTime })
            }
          });

          const mapped: BinanceKline[] = response.data.map((kline: any[]) => ({
            openTime: kline[0],
            open: kline[1],
            high: kline[2],
            low: kline[3],
            close: kline[4],
            volume: kline[5] || '0',
            closeTime: kline[6],
            quoteAssetVolume: kline[7] || '0',
            numberOfTrades: kline[8] || 0,
            takerBuyBaseAssetVolume: kline[9] || '0',
            takerBuyQuoteAssetVolume: kline[10] || '0',
            ignore: kline[11] || '0'
          }));

          if (canCache) {
            this.indexKlineCache.set(cacheKey, { data: mapped, fetchedAt: Date.now() });
          }
          return mapped;
        } catch (error: any) {
          this.recordRestRateLimit(error);
          console.error(`获取事件合约指数K线失败 (尝试 ${i + 1}/${maxRetries}):`, error.message);
          if (this.isRestBanned()) break;
          if (i < maxRetries - 1) {
            await new Promise(resolve => setTimeout(resolve, 1500 * (i + 1)));
          }
        }
      }
      throw new Error('无法获取事件合约指数K线数据，所有重试都失败了');
    })();

    if (canCache) {
      this.indexKlineInflight.set(cacheKey, fetchTask);
      fetchTask.finally(() => this.indexKlineInflight.delete(cacheKey)).catch(() => {});
    }
    return fetchTask;
  }

  /**
   * 获取币安事件合约标的指数最新价格与结算预估
   * 优先直接返回 WebSocket markPrice@1s 推送缓存（零 REST 权重），仅当 WS 不可用时回退 REST（带 1.5s 短缓存与并发去重）。
   */
  async getIndexPrice(symbol: string = 'BTCUSDT'): Promise<IndexPriceInfo> {
    const normalized = symbol.toUpperCase();
    if (normalized === this.SYMBOL) {
      const wsInfo = this.getLatestWebSocketIndexInfo();
      if (wsInfo) return wsInfo;

      if (
        this.restIndexCache &&
        Date.now() - this.restIndexCache.fetchedAt < 1500 &&
        Date.now() - this.restIndexCache.info.time <= this.MAX_TICK_AGE_MS
      ) {
        return this.restIndexCache.info;
      }
      if (this.restIndexInflight) {
        return this.restIndexInflight;
      }
    }

    const fetchRest = (async (): Promise<IndexPriceInfo> => {
      // 不再把过期缓存当实时价返回，否则K线收盘会被冻结在旧价
      if (this.isRestBanned()) {
        return this.indexPriceFromKline(normalized);
      }
      try {
        const response = await this.fapiAxiosInstance.get('/premiumIndex', {
          params: { symbol: normalized }
        });
        const data = response.data;
        const eventTime = Number(data.time) || Date.now();
        const indexPrice = parseFloat(data.indexPrice);
        if (!(indexPrice > 0) || Date.now() - eventTime > this.MAX_TICK_AGE_MS) {
          return this.indexPriceFromKline(normalized);
        }
        const info: IndexPriceInfo = {
          symbol: data.symbol || normalized,
          indexPrice,
          markPrice: parseFloat(data.markPrice) || indexPrice,
          estimatedSettlePrice: parseFloat(data.estimatedSettlePrice) || indexPrice,
          time: eventTime
        };
        if (normalized === this.SYMBOL) {
          this.restIndexCache = { info, fetchedAt: Date.now() };
        }
        return info;
      } catch (error: any) {
        this.recordRestRateLimit(error);
        console.error('获取事件合约指数价格失败，改用1m指数K线:', error.message);
        const fallback = await this.indexPriceFromKline(normalized);
        if (normalized === this.SYMBOL) {
          this.restIndexCache = { info: fallback, fetchedAt: Date.now() };
        }
        return fallback;
      }
    })();

    if (normalized === this.SYMBOL) {
      this.restIndexInflight = fetchRest;
      fetchRest.finally(() => { this.restIndexInflight = null; }).catch(() => {});
    }
    return fetchRest;
  }

  /** premiumIndex 不可用时，用最新 1m 指数K线收盘价兜底（无标记价/预估结算价，取同值） */
  private async indexPriceFromKline(symbol: string): Promise<IndexPriceInfo> {
    const [k] = await this.getIndexPriceKlines(symbol.toUpperCase(), '1m', 1);
    const price = k ? parseFloat(k.close) : NaN;
    if (!(price > 0)) throw new Error('指数价格暂不可用');
    return { symbol: symbol.toUpperCase(), indexPrice: price, markPrice: price, estimatedSettlePrice: price, time: Date.now() };
  }

  /**
   * 转换币安数据为内部格式
   */
  convertToPriceData(ticker: BinanceTicker): Partial<IPriceData> {
    return {
      symbol: ticker.symbol,
      timestamp: new Date(ticker.closeTime),
      price: parseFloat(ticker.lastPrice),
      volume: parseFloat(ticker.volume),
      high: parseFloat(ticker.highPrice),
      low: parseFloat(ticker.lowPrice),
      open: parseFloat(ticker.openPrice),
      close: parseFloat(ticker.lastPrice)
    };
  }

  /**
   * 转换K线数据为内部格式
   */
  convertKlinesToPriceData(klines: BinanceKline[]): Partial<IPriceData>[] {
    return klines.map(kline => ({
      symbol: this.SYMBOL,
      timestamp: new Date(kline.openTime),
      price: parseFloat(kline.close),
      volume: parseFloat(kline.volume),
      high: parseFloat(kline.high),
      low: parseFloat(kline.low),
      open: parseFloat(kline.open),
      close: parseFloat(kline.close)
    }));
  }

  /**
   * 获取历史数据用于初始化
   */
  async getHistoricalData(minutes: number = 60): Promise<Partial<IPriceData>[]> {
    const klines = await this.getKlines('1m', minutes);
    return this.convertKlinesToPriceData(klines);
  }

  /**
   * 获取市场深度
   */
  async getOrderBook(limit: number = 10): Promise<{ bids: [number, number][]; asks: [number, number][] }> {
    try {
      const response = await this.axiosInstance.get('/depth', {
        params: {
          symbol: this.SYMBOL,
          limit
        }
      });

      return {
        bids: response.data.bids.map((bid: string[]) => [parseFloat(bid[0]), parseFloat(bid[1])]),
        asks: response.data.asks.map((ask: string[]) => [parseFloat(ask[0]), parseFloat(ask[1])])
      };
    } catch (error: any) {
      console.error('获取订单簿失败:', error.message);
      return { bids: [], asks: [] };
    }
  }

  /**
   * 添加价格监听器
   */
  addPriceListener(callback: (price: number) => void): void {
    this.priceListeners.push(callback);
  }

  /**
   * 移除价格监听器
   */
  removePriceListener(callback: (price: number) => void): void {
    const index = this.priceListeners.indexOf(callback);
    if (index > -1) {
      this.priceListeners.splice(index, 1);
    }
  }

  /**
   * 获取WebSocket连接状态
   */
  isWebSocketConnected(): boolean {
    return this.wsConnected;
  }

  /**
   * 使用WebSocket获取实时价格（备选方案）
   */
  async getCurrentPriceWebSocket(): Promise<number> {
    return new Promise((resolve, reject) => {
      if (!this.wsConnected) {
        reject(new Error('WebSocket未连接'));
        return;
      }

      const timeout = setTimeout(() => {
        reject(new Error('获取价格超时'));
      }, 5000);

      const listener = (price: number) => {
        clearTimeout(timeout);
        this.removePriceListener(listener);
        resolve(price);
      };

      this.addPriceListener(listener);
    });
  }

  /**
   * 检查API连接状态
   */
  async checkConnection(): Promise<boolean> {
    // 首先检查WebSocket连接
    if (this.wsConnected) {
      return true;
    }

    // 如果WebSocket不可用，检查REST API
    const maxRetries = 3;
    for (let i = 0; i < maxRetries; i++) {
      try {
        await this.axiosInstance.get('/ping');
        return true;
      } catch (error: any) {
        console.error(`币安API连接失败 (尝试 ${i + 1}/${maxRetries}):`, error.message);
        if (i < maxRetries - 1) {
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
    }
    return false;
  }
}