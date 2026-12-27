import 'dotenv/config'; // 加载.env文件配置
import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import mongoose from 'mongoose';
import path from 'path';
import { TradingSignalService, createExpiryScheduler, msUntilNextOpenExpiry, HOLD_DURATION_MS } from '../services/TradingSignal';
import { StatisticsService } from '../services/StatisticsService';
import { BinanceService, IndexPriceInfo } from '../services/BinanceService';
import { loadClosedSpotComboCandles, settlementPriceForTrade } from '../services/spotComboFeed';
import PriceDataModel, { IPriceData, ensurePriceDataMaintenance } from '../models/PriceData';
import TradeModel, { ensureTradeIndexes } from '../models/Trade';
import { listStrategyDefinitions } from '../strategies/registry';

/**
 * 获取北京时间今天0点对应的 Date 对象。
 * 无论服务器位于哪个时区，都返回北京时间0点对应的绝对时刻，
 * 避免生产环境(Render, UTC)与本地环境(UTC+8)的“今日”统计口径不一致。
 */
const getBeijingTodayStart = (): Date => {
  const now = new Date();
  // now + 8h 后取 UTC 分量 => 北京时间的年月日
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  // 北京时间今天0点 = 该日期的 UTC 零点 - 8小时
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 8 * 3600 * 1000);
};

/**
 * 将 YYYY-MM-DD 字符串按北京时间解析为 Date。
 * isEnd=true 时返回北京时间当天 23:59:59，用于 endDate 包含全天数据。
 */
const parseBeijingDate = (dateStr: string, isEnd = false): Date => {
  const [y, m, d] = dateStr.split('-').map(Number);
  // 北京时间当天 00:00 = UTC 前一天 16:00
  const start = new Date(Date.UTC(y, m - 1, d) - 8 * 3600 * 1000);
  if (!isEnd) return start;
  // 北京时间当天 23:59:59.999
  return new Date(start.getTime() + 24 * 3600 * 1000 - 1);
};

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// 中间件
app.use(cors());
app.use(express.json());

// 静态文件服务
app.use(express.static(path.join(__dirname, 'public')));

// 认证路由
import authRoutes from '../routes/authRoutes';
app.use('/api/auth', authRoutes);

// 订阅套餐路由
import subscriptionRoutes from '../routes/subscriptionRoutes';
app.use('/api/subscription', subscriptionRoutes);

// 订阅状态路由
import subscriptionStatusRoutes from '../routes/subscriptionStatusRoutes';
app.use('/api/subscription', subscriptionStatusRoutes);

// 支付路由
import paymentRoutes from '../routes/paymentRoutes';
app.use('/api/payment', paymentRoutes);

// 确保 index.html 可以被访问
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// 数据库连接
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/btc-trading';

mongoose.connect(MONGODB_URI)
  .then(async () => {
    console.log('MongoDB连接成功');
    // 优先清理超过 7 天的旧 PriceData 快照并建立 TTL 索引，防止 Atlas 512MB 限额锁写
    try {
      await ensurePriceDataMaintenance(7);
    } catch (error) {
      console.error('PriceData 清理与 TTL 维护失败:', error);
    }
    try {
      await ensureTradeIndexes();
    } catch (error) {
      console.error('交易索引迁移失败。旧的 symbol+klineCloseTime 唯一索引会挡住同一根K线上的多条策略:', error);
    }
    // 初始化资金状态
    await calculateCurrentBalance();
    console.log(`初始资金状态: ${currentBalance.toFixed(2)}U`);
  })
  .catch(err => console.error('MongoDB连接失败:', err));

// 每小时兜底清理一次超期 PriceData 快照
setInterval(() => {
  if (mongoose.connection.readyState === 1) {
    ensurePriceDataMaintenance(7).catch((err) => console.error('定时清理 PriceData 失败:', err));
  }
}, 60 * 60 * 1000);

// 服务实例
const tradingSignalService = new TradingSignalService();

// 已播报平仓结果的交易ID（内存去重，仅dashboard进程广播语音用）
const announcedClosedTradeIds = new Set<string>();

const emitTradeClosed = (trade: any) => {
  const id = String(trade._id);
  if (announcedClosedTradeIds.has(id)) return;
  announcedClosedTradeIds.add(id);
  io.emit('tradeClosed', {
    _id: trade._id,
    profitLoss: trade.profitLoss,
    isCorrect: trade.isCorrect,
    tradeType: trade.tradeType,
    signal: trade.signal
  });
};
const statisticsService = new StatisticsService();

// 定期清理过期的K线使用记录（每小时一次）
setInterval(() => {
  tradingSignalService.cleanupExpiredKlines();
  console.log('已清理过期的K线使用记录');
}, 60 * 60 * 1000); // 每小时清理一次

// 添加资金跟踪
let currentBalance = 1000; // 初始资金1000U

// 计算当前资金基于所有已完成交易
const calculateCurrentBalance = async () => {
  try {
    const completedTrades = await TradeModel.find({
      isCorrect: { $exists: true },
      profitLoss: { $exists: true }
    }).lean();

    let balance = 1000; // 初始资金1000U
    completedTrades.forEach(trade => {
      balance += (trade.profitLoss || 0);
    });

    currentBalance = balance;
    return balance;
  } catch (error) {
    console.error('计算资金失败:', error);
    return currentBalance;
  }
};

// 计算完整的资金历史变化
const calculateBalanceHistory = async () => {
  try {
    const completedTrades = await TradeModel.find({
      isCorrect: { $exists: true },
      profitLoss: { $exists: true }
    }).sort({ closeTime: 1 }).lean(); // 按平仓时间排序

    const history = [];
    let balance = 1000; // 初始资金1000U

    if (completedTrades.length > 0) {
      // 有交易记录的情况
      // 添加初始资金点（使用第一笔交易时间前10分钟作为起点）
      const firstTradeTime = new Date(completedTrades[0].closeTime || completedTrades[0].timestamp);
      const startTime = new Date(firstTradeTime.getTime() - 10 * 60 * 1000); // 第一笔交易前10分钟
      
      history.push({
        time: startTime.toISOString(),
        balance: 1000 // 初始资金固定为1000
      });

      // 按时间顺序重建资金变化历史
      for (const trade of completedTrades) {
        balance += (trade.profitLoss || 0);
        history.push({
          time: trade.closeTime || new Date().toISOString(),
          balance: balance
        });
      }
    } else {
      // 没有交易记录的情况，只显示初始资金点
      history.push({
        time: new Date().toISOString(),
        balance: 1000
      });
    }

    return history;
  } catch (error) {
    console.error('计算资金历史失败:', error);
    return [];
  }
};

// 代理配置（可选）
const proxyConfig = process.env.PROXY_HOST ? {
  host: process.env.PROXY_HOST,
  port: parseInt(process.env.PROXY_PORT || '8080'),
  auth: process.env.PROXY_USER ? {
    username: process.env.PROXY_USER,
    password: process.env.PROXY_PASS || ''
  } : undefined
} : undefined;

const binanceService = new BinanceService(proxyConfig);

// API路由
// 认证相关导入
import { AuthRequest, optionalAuth, authenticateToken } from '../middleware/auth';
import { axiosInstance } from '../utils/axiosInstance';
import UserSubscriptionModel from '../models/UserSubscription';

app.get('/api/strategies', (_req, res) => {
  res.json(listStrategyDefinitions());
});

app.get('/api/stats', async (req: AuthRequest, res) => {
  try {
    // 计算今日的开始时间（北京时间0点，跨时区一致）
    const today = getBeijingTodayStart();

    const [
      stats, todayStats,
      autoStats, todayAutoStats,
      manualStats, todayManualStats,
      balance, balanceHistory
    ] = await Promise.all([
      statisticsService.calculateWinRate(),
      statisticsService.calculateWinRate({ start: today, end: new Date() }),
      statisticsService.calculateWinRate(undefined, 'AUTO'),
      statisticsService.calculateWinRate({ start: today, end: new Date() }, 'AUTO'),
      statisticsService.calculateWinRate(undefined, 'MANUAL'),
      statisticsService.calculateWinRate({ start: today, end: new Date() }, 'MANUAL'),
      calculateCurrentBalance(),
      calculateBalanceHistory()
    ]);

    // 为所有用户提供基础统计数据（包括未订阅用户）
    let subscriptionInfo = null;

    // 只有已登录且有活跃订阅的用户才显示详细信息
    if (req.user) {
      try {
        const activeSubscription = await UserSubscriptionModel.findOne({
          userId: req.user._id,
          status: 'active'
        }).lean();

        if (activeSubscription) {
          const now = new Date();
          const endDate = new Date(activeSubscription.endDate);
          const timeLeft = endDate.getTime() - now.getTime();

          subscriptionInfo = {
            hasActiveSubscription: true,
            planId: activeSubscription.planId,
            endDate: activeSubscription.endDate,
            timeLeft: Math.max(0, Math.floor(timeLeft / (1000 * 60 * 60 * 24))),
            isExpired: timeLeft <= 0
          };
        } else {
          // 已登录但没有活跃订阅
          subscriptionInfo = {
            hasActiveSubscription: false
          };
        }
      } catch (subscriptionError) {
        console.error('获取订阅信息失败:', subscriptionError);
        subscriptionInfo = {
          hasActiveSubscription: false
        };
      }
    } else {
      // 未登录用户（访客模式）
      subscriptionInfo = {
        hasActiveSubscription: false,
        guestMode: true
      };
    }

    res.json({
      ...stats,
      currentBalance: balance,
      balanceHistory: balanceHistory,
      subscription: subscriptionInfo,
      todayStats: {
        totalTrades: todayStats.totalTrades,
        winningTrades: todayStats.winningTrades,
        losingTrades: todayStats.losingTrades,
        winRate: todayStats.winRate,
        totalProfitLoss: todayStats.totalProfitLoss,
        averageConfidence: todayStats.averageConfidence
      },
      autoStats: {
        ...autoStats,
        todayStats: {
          totalTrades: todayAutoStats.totalTrades,
          winningTrades: todayAutoStats.winningTrades,
          losingTrades: todayAutoStats.losingTrades,
          winRate: todayAutoStats.winRate,
          totalProfitLoss: todayAutoStats.totalProfitLoss,
          averageConfidence: todayAutoStats.averageConfidence
        }
      },
      manualStats: {
        ...manualStats,
        todayStats: {
          totalTrades: todayManualStats.totalTrades,
          winningTrades: todayManualStats.winningTrades,
          losingTrades: todayManualStats.losingTrades,
          winRate: todayManualStats.winRate,
          totalProfitLoss: todayManualStats.totalProfitLoss,
          averageConfidence: todayManualStats.averageConfidence
        }
      }
    });
  } catch (error) {
    res.status(500).json({ error: '获取统计数据失败' });
  }
});

app.get('/api/recent-trades', async (req, res) => {
  try {
    // 监控面板流水明细：默认只查询今日数据（以北京时间0点为基准）
    const todayOnly = req.query.all !== 'true';
    const since = todayOnly ? getBeijingTodayStart() : undefined;
    const limit = req.query.limit ? parseInt(req.query.limit as string) : 100;
    const orderSource = (req.query.orderSource as 'ALL' | 'AUTO' | 'MANUAL') || undefined;
    const trades = await statisticsService.getRecentTrades(limit, since, orderSource);
    res.json(trades);
  } catch (error) {
    res.status(500).json({ error: '获取交易记录失败' });
  }
});

/**
 * 手动开单接口
 * 开单金额与系统自动开单保持一致 (100 USDT)
 * 支持用户自定义输入入场策略理由
 */
app.post('/api/manual-trade', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const { direction, reasoning } = req.body;
    if (!direction || !['UP', 'DOWN', 'LONG', 'SHORT', 'BUY', 'SELL'].includes(String(direction).toUpperCase())) {
      res.status(400).json({ error: '无效的开单方向，必须为 LONG(做多) 或 SHORT(做空)' });
      return;
    }

    const dirUpper = String(direction).toUpperCase();
    const isLong = ['UP', 'LONG', 'BUY'].includes(dirUpper);
    const tradeType: 'LONG' | 'SHORT' = isLong ? 'LONG' : 'SHORT';
    const signal: 'BUY' | 'SELL' = isLong ? 'BUY' : 'SELL';
    const prediction: 'UP' | 'DOWN' = isLong ? 'UP' : 'DOWN';
    const STAKE_USDT = 100; // 与系统自动开单固定金额 (100 USDT) 严格一致

    // 获取最新实时价格，优先获取最新标的指数价格
    let entryPrice = currentPrice;
    try {
      const info = await binanceService.getIndexPrice('BTCUSDT');
      if (info && info.indexPrice > 0) {
        entryPrice = info.indexPrice;
        currentPrice = entryPrice;
      }
    } catch (priceErr) {
      console.warn('获取最新指数价格失败，使用当前内存价格:', priceErr);
    }

    const userReasoning = typeof reasoning === 'string' && reasoning.trim().length > 0
      ? reasoning.trim()
      : (isLong ? '手动做多策略' : '手动做空策略');

    const newTrade = await TradeModel.create({
      symbol: 'BTCUSDT',
      timestamp: new Date(),
      price: entryPrice,
      signal,
      tradeType,
      confidence: 90,
      investmentAmount: STAKE_USDT,
      prediction,
      reasoning: [userReasoning],
      orderSource: 'MANUAL'
    });

    console.log(`⚡ [手动开单] 成功创建: ${tradeType} @ ${entryPrice.toFixed(2)} USDT, 理由: "${userReasoning}"`);

    // 飞书通知（如有配置）
    const feishuWebhook = process.env.FEISHU_WEBHOOK_URL;
    if (feishuWebhook) {
      try {
        await axiosInstance.post(feishuWebhook, {
          msg_type: 'text',
          content: {
            text: `⚡ 手动开单通知\n\n` +
              `订单来源: 👤 手动开仓\n` +
              `方向: ${tradeType === 'LONG' ? '买涨 (做多 LONG)' : '买跌 (做空 SHORT)'}\n` +
              `开仓价格: ${entryPrice.toFixed(2)} USDT\n` +
              `开仓金额: ${STAKE_USDT} USDT\n` +
              `入场策略: ${userReasoning}\n` +
              `开仓时间: ${new Date(newTrade.timestamp).toLocaleString()}\n` +
              `持仓规则: 10分钟后自动结算`
          }
        });
      } catch (feishuErr) {
        console.error('发送飞书手动开单通知失败:', feishuErr);
      }
    }

    // 广播新交易追加事件，触发前端高亮动效
    io.emit('tradeInserted', newTrade);
    // 异步更新统计与推送数据
    updateStatistics().catch(console.error);
    // 新持仓按开仓时间 + 10 分钟准时结单，不等下一轮轮询
    settlementScheduler.arm().catch((error) => console.error('安排结单失败:', error));

    res.json({
      success: true,
      message: '手动开单成功',
      trade: newTrade
    });
  } catch (error: any) {
    console.error('手动开单处理异常:', error);
    res.status(500).json({ error: error.message || '手动开单失败' });
  }
});

/**
 * 搜索交易记录接口
 */
app.get('/api/trades/search', async (req, res) => {
  try {
    // 解析查询参数
    const {
      reasoningKeyword,
      signal,
      tradeType,
      confidenceMin,
      confidenceMax,
      startDate,
      endDate,
      orderSource,
      limit = 50,
      sortBy = 'timestamp',
      sortOrder = 'desc'
    } = req.query;

    // 构建过滤器对象
    const filters: any = {};

    if (orderSource && ['ALL', 'AUTO', 'MANUAL'].includes(orderSource as string)) {
      filters.orderSource = orderSource as 'ALL' | 'AUTO' | 'MANUAL';
    }

    if (reasoningKeyword) {
      filters.reasoningKeyword = reasoningKeyword as string;
    }

    if (signal && ['BUY', 'SELL'].includes(signal as string)) {
      filters.signal = signal as 'BUY' | 'SELL';
    }

    if (tradeType && ['LONG', 'SHORT'].includes(tradeType as string)) {
      filters.tradeType = tradeType as 'LONG' | 'SHORT';
    }

    if (confidenceMin !== undefined) {
      filters.confidenceMin = parseFloat(confidenceMin as string);
    }

    if (confidenceMax !== undefined) {
      filters.confidenceMax = parseFloat(confidenceMax as string);
    }

    if (startDate) {
      filters.startDate = parseBeijingDate(startDate as string);
    }

    if (endDate) {
      filters.endDate = parseBeijingDate(endDate as string, true);
    }

    filters.limit = parseInt(limit as string);
    filters.sortBy = sortBy as 'timestamp' | 'confidence' | 'profitLoss';
    filters.sortOrder = sortOrder as 'asc' | 'desc';

    // 执行搜索
    const trades = await statisticsService.searchTrades(filters);

    res.json({
      success: true,
      count: trades.length,
      data: trades
    });

  } catch (error) {
    console.error('搜索交易记录失败:', error);
    res.status(500).json({
      success: false,
      error: '搜索交易记录失败'
    });
  }
});

// 获取所有交易用于日历统计
app.get('/api/all-trades', async (_req, res) => {
  try {
    const trades = await TradeModel.find({}).sort({ timestamp: 1 }).lean();
    res.json(trades);
  } catch (error) {
    res.status(500).json({ error: '获取交易记录失败' });
  }
});

// 临时清空数据接口（用于重置）
// 订阅相关导入
import { checkSubscriptionStatus } from '../middleware/subscriptionGuard';

// 应用订阅状态检查中间件到所有API路由
app.use(checkSubscriptionStatus);

app.post('/api/reset-data', authenticateToken, async (req: AuthRequest, res) => {
  try {
    // 只允许认证用户执行数据重置（不限制订阅状态）
    if (!req.user) {
      res.status(401).json({ error: '未授权操作' });
      return;
    }

    // 清空交易记录
    const tradesResult = await TradeModel.deleteMany({});
    // 清空价格数据
    const priceResult = await PriceDataModel.deleteMany({});

    // 重置当前资金为初始值
    currentBalance = 1000;

    console.log(`用户 ${req.user.username} 已清空数据: ${tradesResult.deletedCount} 条交易, ${priceResult.deletedCount} 条价格数据`);

    res.json({
      success: true,
      message: '数据已清空，已重新开始',
      deletedTrades: tradesResult.deletedCount,
      deletedPrices: priceResult.deletedCount,
      currentBalance: currentBalance
    });
  } catch (error) {
    console.error('清空数据失败:', error);
    res.status(500).json({ error: '清空数据失败' });
  }
});

app.get('/api/current-price', async (_req, res) => {
  try {
    const info = await binanceService.getIndexPrice('BTCUSDT');
    res.json({
      price: info.indexPrice,
      markPrice: info.markPrice,
      estimatedSettlePrice: info.estimatedSettlePrice,
      timestamp: new Date(info.time).toISOString()
    });
  } catch (error) {
    const latestPrice = await PriceDataModel
      .findOne()
      .sort({ timestamp: -1 })
      .lean();

    res.json({ price: latestPrice?.price || 78000 });
  }
});

app.get('/api/klines', async (req, res) => {
  try {
    const interval = typeof req.query.interval === 'string' ? req.query.interval : '5m';
    const limit = Math.min(parseInt(String(req.query.limit), 10) || 250, 1000);
    const start = parseInt(String(req.query.start), 10) || undefined;
    const end = parseInt(String(req.query.end), 10) || undefined;

    // 全量切换为事件合约标的综合指数K线数据
    const klines = await binanceService.getIndexPriceKlines('BTCUSDT', interval, limit, start, end);
    const trades = await TradeModel.find().sort({ timestamp: -1 }).limit(100).lean();
    res.json({ klines, trades, source: 'index' });
  } catch (error) {
    console.error('获取事件合约K线数据失败:', error);
    res.status(500).json({ error: '获取事件合约K线数据失败' });
  }
});

// 专供币安事件合约BTC指数K线的独立REST端点
app.get('/api/index-klines', async (req, res) => {
  try {
    const interval = typeof req.query.interval === 'string' ? req.query.interval : '5m';
    const limit = Math.min(parseInt(String(req.query.limit), 10) || 250, 1000);
    const start = parseInt(String(req.query.start), 10) || undefined;
    const end = parseInt(String(req.query.end), 10) || undefined;
    const klines = await binanceService.getIndexPriceKlines('BTCUSDT', interval, limit, start, end);
    res.json({ klines, source: 'index' });
  } catch (error) {
    console.error('获取事件合约指数K线数据失败:', error);
    res.status(500).json({ error: '获取事件合约指数K线数据失败' });
  }
});

// 专供币安事件合约BTC指数实时行情与结算价
app.get('/api/index-price', async (req, res) => {
  try {
    const indexInfo = await binanceService.getIndexPrice('BTCUSDT');
    res.json(indexInfo);
  } catch (error) {
    res.status(500).json({ error: '获取事件合约指数价格失败' });
  }
});

/**
 * 手动回测专属：获取币安事件合约BTC综合标的指数历史K线数据
 * 支持大跨度自定义时间范围 (自动多页拼接)、自适应分段与多级回退机制
 */
app.get('/api/backtest/index-klines', async (req, res) => {
  try {
    const symbol = (typeof req.query.symbol === 'string' && req.query.symbol) ? req.query.symbol : 'BTCUSDT';
    const interval = typeof req.query.interval === 'string' ? req.query.interval : '5m';

    // 周期毫秒数映射
    const intervalToMs: Record<string, number> = {
      '1m': 60 * 1000,
      '3m': 3 * 60 * 1000,
      '5m': 5 * 60 * 1000,
      '15m': 15 * 60 * 1000,
      '30m': 30 * 60 * 1000,
      '1h': 3600 * 1000,
      '2h': 2 * 3600 * 1000,
      '4h': 4 * 3600 * 1000,
      '6h': 6 * 3600 * 1000,
      '12h': 12 * 3600 * 1000,
      '1d': 24 * 3600 * 1000
    };
    const intervalMs = intervalToMs[interval] || 5 * 60 * 1000;

    const isRandom = req.query.random === 'true' || req.query.random === '1000' || req.query.isRandom === 'true';
    const isRealtime = req.query.realtime === 'true' || req.query.isRealtime === 'true' || req.query.mode === 'realtime';
    const maxRequested = isRandom ? 1000 : (isRealtime ? Math.min(parseInt(String(req.query.limit), 10) || 300, 1000) : Math.min(parseInt(String(req.query.limit), 10) || 1000, 3000));

    const now = Date.now();
    let startMs: number | undefined;
    let endMs: number | undefined;

    if (isRandom) {
      // 随机抽取过去 90 天到最近 2 小时之间的任意一段严格连续的 1000 根 K 线
      const targetCount = 1000;
      const spanMs = targetCount * intervalMs;
      const maxHistoryMs = 90 * 24 * 3600 * 1000;
      const minStart = now - maxHistoryMs;
      const maxStart = now - spanMs - 2 * 3600 * 1000;
      const safeMinStart = Math.min(minStart, maxStart);
      const pickedStart = safeMinStart + Math.floor(Math.random() * Math.max(1, maxStart - safeMinStart));
      startMs = Math.floor(pickedStart / intervalMs) * intervalMs;
      endMs = startMs + spanMs;
    } else if (isRealtime) {
      // 实时回测模式：直接获取截至当前最新的 K 线数据
      endMs = now;
      startMs = now - maxRequested * intervalMs;
    } else {
      // 解析时间戳（支持毫秒数字、YYYY-MM-DD 或 ISO字符串）
      if (req.query.start) {
        const parsed = isNaN(Number(req.query.start)) ? new Date(String(req.query.start)).getTime() : Number(req.query.start);
        if (!isNaN(parsed)) startMs = parsed;
      }
      if (req.query.end) {
        const parsed = isNaN(Number(req.query.end)) ? new Date(String(req.query.end)).getTime() : Number(req.query.end);
        if (!isNaN(parsed)) endMs = parsed;
      }

      // 默认回测时间区间：若未传，则为最近7天
      if (!endMs) endMs = now;
      if (!startMs) startMs = endMs - 7 * 24 * 3600 * 1000;

      if (startMs >= endMs) {
        res.status(400).json({ success: false, error: '开始时间必须小于结束时间' });
        return;
      }
    }

    let klines: any[] = [];
    let dataSource = 'binance_index';

    try {
      if (isRealtime) {
        // 实时模式优先一次性获取截至当前最新的K线
        const realBatch = await binanceService.getIndexPriceKlines(symbol, interval, maxRequested);
        if (realBatch && realBatch.length > 0) {
          klines = realBatch;
          dataSource = 'binance_index';
        }
      } else {
        // 1. 尝试从币安事件合约综合标的指数 API 分页获取
        let currentStart = startMs;
        while (currentStart < endMs && klines.length < maxRequested) {
          const batchLimit = Math.min(1000, maxRequested - klines.length);
          const batch = await binanceService.getIndexPriceKlines(symbol, interval, batchLimit, currentStart, endMs);
          if (!batch || batch.length === 0) break;

          for (const k of batch) {
            if (klines.length === 0 || k.openTime > klines[klines.length - 1].openTime) {
              klines.push(k);
            }
          }

          const lastBar = batch[batch.length - 1];
          if (!lastBar || lastBar.closeTime <= currentStart || batch.length < batchLimit) {
            break;
          }
          currentStart = lastBar.closeTime + 1;
        }
      }
    } catch (binanceErr: any) {
      console.warn('币安标的指数API获取失败，启动本地聚合与高保真模拟机制:', binanceErr.message);
      dataSource = 'cached_or_simulated';
    }

    // 2. 如果币安未能返回足够数据（例如网络/代理异常），尝试从 MongoDB PriceDataModel 聚合
    if (klines.length < 5) {
      try {
        const dbPrices = await PriceDataModel.find({
          timestamp: { $gte: new Date(startMs), $lte: new Date(endMs) }
        }).sort({ timestamp: 1 }).lean();

        if (dbPrices.length >= 10) {
          dataSource = 'db_index';
          const buckets = new Map<number, typeof dbPrices>();
          for (const item of dbPrices) {
            const bTime = Math.floor(new Date(item.timestamp).getTime() / intervalMs) * intervalMs;
            if (!buckets.has(bTime)) buckets.set(bTime, []);
            buckets.get(bTime)!.push(item);
          }

          klines = [];
          for (const [bucketTime, items] of Array.from(buckets.entries()).sort((a, b) => a[0] - b[0])) {
            const first = items[0];
            const last = items[items.length - 1];
            let high = -Infinity;
            let low = Infinity;
            let vol = 0;
            for (const it of items) {
              const h = it.high || it.price;
              const l = it.low || it.price;
              if (h > high) high = h;
              if (l < low) low = l;
              vol += (it.volume || 0);
            }
            klines.push({
              openTime: bucketTime,
              open: String(first.open || first.price),
              high: String(high === -Infinity ? first.price : high),
              low: String(low === Infinity ? first.price : low),
              close: String(last.close || last.price),
              volume: String(vol.toFixed(2)),
              closeTime: bucketTime + intervalMs - 1
            });
          }
        }
      } catch (dbErr: any) {
        console.warn('从MongoDB聚合K线失败:', dbErr.message);
      }
    }

    // 3. 如果依然没有足够数据（例如离线开发环境或所选时间段无数据库记录），生成高仿真真实走势K线
    if (klines.length < 5) {
      dataSource = 'simulated_index';
      klines = [];
      const totalBars = isRandom ? 1000 : Math.min(Math.floor((endMs - startMs) / intervalMs), maxRequested);
      let basePrice = 88500;
      // 尝试使用最近一笔已知价格作为基准
      try {
        const latest = await PriceDataModel.findOne().sort({ timestamp: -1 }).lean();
        if (latest && latest.price) basePrice = latest.price;
      } catch (_) {}

      let currentPrice = basePrice;
      const startTimeAligned = Math.floor(startMs / intervalMs) * intervalMs;
      for (let i = 0; i < totalBars; i++) {
        const barOpenTime = startTimeAligned + i * intervalMs;
        // 逼真波动率：正态随机游走 + 均值回归 + 周期微波动
        const wave = Math.sin(i / 15) * 80 + Math.cos(i / 40) * 150;
        const delta = (Math.random() - 0.495) * 60 + wave * 0.05;
        const open = currentPrice;
        const close = Math.round((open + delta) * 100) / 100;
        const high = Math.round((Math.max(open, close) + Math.random() * 45) * 100) / 100;
        const low = Math.round((Math.min(open, close) - Math.random() * 45) * 100) / 100;
        currentPrice = close;

        klines.push({
          openTime: barOpenTime,
          open: String(open),
          high: String(high),
          low: String(low),
          close: String(close),
          volume: String((Math.random() * 50 + 10).toFixed(2)),
          closeTime: barOpenTime + intervalMs - 1
        });
      }
    }

    // 4. 严苛连续性校验：若请求随机1000根K线，消除任何微小时间跳跃，保证100%严格无缝连续
    if (klines.length > 0) {
      const continuousKlines: any[] = [klines[0]];
      for (let i = 1; i < klines.length && continuousKlines.length < maxRequested; i++) {
        const prev = continuousKlines[continuousKlines.length - 1];
        const cur = klines[i];
        const expectedTime = prev.openTime + intervalMs;
        if (cur.openTime === expectedTime) {
          continuousKlines.push(cur);
        } else if (cur.openTime > expectedTime) {
          // 若有极少数缺失空档，以前一根收盘价无缝平滑填充，确保连续性
          let gapTime = expectedTime;
          while (gapTime < cur.openTime && continuousKlines.length < maxRequested) {
            continuousKlines.push({
              openTime: gapTime,
              open: prev.close,
              high: prev.close,
              low: prev.close,
              close: prev.close,
              volume: '0.00',
              closeTime: gapTime + intervalMs - 1
            });
            gapTime += intervalMs;
          }
          if (continuousKlines.length < maxRequested) {
            continuousKlines.push(cur);
          }
        }
      }
      klines = isRandom ? continuousKlines.slice(0, 1000) : continuousKlines;
    }

    res.json({
      success: true,
      symbol,
      interval,
      source: dataSource,
      count: klines.length,
      isRandom,
      startTime: startMs,
      endTime: endMs,
      klines
    });
  } catch (error: any) {
    console.error('获取回测指数K线数据失败:', error);
    res.status(500).json({ success: false, error: '获取回测指数K线数据失败: ' + (error.message || error) });
  }
});

// Socket.io连接
io.on('connection', (socket: any) => {
  console.log('客户端已连接:', socket.id);

  socket.on('disconnect', () => {
    console.log('客户端已断开:', socket.id);
  });
});

// 实时价格更新（全量为币安事件合约标的指数，优先走 WebSocket markPrice@1s 推送，不再每 2 秒轮询 REST）
let currentPrice = 78000;
// 78000 只是占位。拿到真实行情前不结单，避免用占位价结算盈亏。
let livePriceReady = false;
let lastLivePriceAt = 0;
const LIVE_PRICE_FRESH_MS = 60_000;
let lastPricePersistAt = 0;
const PRICE_PERSIST_INTERVAL_MS = 60_000; // 每分钟落库 1 条快照即可，比每 2 秒节省 30 倍存储

const handleLiveIndexInfo = (info: IndexPriceInfo) => {
  if (!info || !(info.indexPrice > 0)) return;
  if (info.time && Date.now() - info.time > 60_000) return;
  currentPrice = info.indexPrice;
  livePriceReady = true;
  lastLivePriceAt = Date.now();

  const isoTime = new Date(info.time || Date.now()).toISOString();
  io.emit('priceUpdate', {
    price: currentPrice,
    markPrice: info.markPrice,
    estimatedSettlePrice: info.estimatedSettlePrice,
    timestamp: isoTime
  });

  io.emit('indexPriceUpdate', {
    symbol: info.symbol,
    price: currentPrice,
    markPrice: info.markPrice,
    estimatedSettlePrice: info.estimatedSettlePrice,
    timestamp: isoTime
  });

  const now = Date.now();
  if (mongoose.connection.readyState === 1 && now - lastPricePersistAt >= PRICE_PERSIST_INTERVAL_MS) {
    lastPricePersistAt = now;
    const priceData: Partial<IPriceData> = {
      symbol: 'BTCUSDT',
      timestamp: new Date(info.time || now),
      price: currentPrice,
      volume: 0,
      high: info.markPrice || currentPrice,
      low: info.markPrice || currentPrice,
      open: currentPrice,
      close: currentPrice
    };
    PriceDataModel.create(priceData).catch((err) => {
      console.error('写入 PriceData 快照失败:', err?.message || err);
    });
  }
};

// 监听币安 WebSocket markPrice@1s 实时流（零 REST 权重，避免 418 封 IP）
binanceService.addIndexListener(handleLiveIndexInfo);

// 仅当 WebSocket 未就绪或断线超 15 秒时，按 30 秒低频回退 REST 兜底
const fallbackRestPriceUpdate = async () => {
  if (binanceService.getLatestWebSocketIndexInfo()) return;
  try {
    const info = await binanceService.getIndexPrice('BTCUSDT');
    if (info && info.indexPrice > 0) {
      handleLiveIndexInfo(info);
    }
  } catch (error: any) {
    console.error('兜底获取事件合约指数价格失败:', error?.message || error);
  }
};

setTimeout(fallbackRestPriceUpdate, 3000);
setInterval(fallbackRestPriceUpdate, 15_000);

/**
 * 确保获取的是已收盘的5分钟K线
 */
async function getClosedFiveMinuteKlines() {
  // 获取币安事件合约BTC指数K线数据（多取一些，确保能筛出已收盘的K线）
  const klines = await binanceService.getIndexPriceKlines('BTCUSDT', '5m', 400);

  console.log(`📊 获取到${klines.length}根币安事件合约5分钟指数K线`);

  // 当前UTC时间
  const now = new Date().getTime();
  console.log(`🕐 当前时间: ${new Date(now).toLocaleString()}`);

  // 筛选已收盘的K线 - 使用closeTime字段确保准确性
  const closedKlines = klines.filter(kline => {
    // 使用K线的实际结束时间（closeTime）而不是计算值
    const endTime = kline.closeTime;
    // 结束时间小于当前时间，说明已收盘
    return endTime < now;
  });

  if (closedKlines.length === 0) {
    console.log('⚠️  没有找到已收盘的5分钟K线，尝试放宽条件...');

    // 显示最后几根K线的状态用于调试
    console.log('🔍 最后3根K线的状态:');
    for (let i = Math.max(0, klines.length - 3); i < klines.length; i++) {
      const kline = klines[i];
      const endTime = kline.closeTime;
      const isClosed = endTime < now;
      const status = isClosed ? '✅ 已收盘' : '⏳ 进行中';
      const timeDiff = isClosed ? '' : ` (${Math.floor((now - endTime) / 1000)}秒前结束)`;
      console.log(`   K线${i + 1}: ${status}, closeTime: ${new Date(endTime).toLocaleString()}${timeDiff}`);
    }

    // 如果没有找到完全已收盘的K线，找那些即将结束的K线（允许最多1分钟未完成）
    const almostClosedKlines = klines.filter(kline => {
      const endTime = kline.closeTime;
      const timeDiff = now - endTime;
      return timeDiff <= 60 * 1000 && timeDiff > 0; // 1分钟内结束的K线
    });

    if (almostClosedKlines.length > 0) {
      console.log(`✅ 找到${almostClosedKlines.length}根即将结束的K线，使用它们`);
      return almostClosedKlines.slice(-1); // 返回最新的那根
    }

    // 如果还是没有，返回最新的K线（即使还在进行中）
    console.log('❌ 无法找到合适的K线，返回最新的K线（可能正在进行中）');
    return [klines[klines.length - 1]];
  }

  // 返回最近的已收盘K线
  return closedKlines;
}

/**
 * 确保获取的是已收盘的10分钟K线
 */
async function getClosedTenMinuteKlines() {
  // 获取K线数据（多获取一些以确保有已收盘的）
  const klines = await binanceService.getKlines('15m', 80);

  console.log(`📊 获取到${klines.length}根10分钟K线`);

  // 当前UTC时间
  const now = new Date().getTime();
  console.log(`🕐 当前时间: ${new Date(now).toLocaleString()}`);

  // 筛选已收盘的K线 - 使用closeTime字段确保准确性
  const closedKlines = klines.filter(kline => {
    // 使用K线的实际结束时间（closeTime）而不是计算值
    const endTime = kline.closeTime;
    // 结束时间小于当前时间，说明已收盘
    return endTime < now;
  });

  if (closedKlines.length === 0) {
    console.log('⚠️  没有找到已收盘的10分钟K线，尝试放宽条件...');

    // 显示最后几根K线的状态用于调试
    console.log('🔍 最后3根K线的状态:');
    for (let i = Math.max(0, klines.length - 3); i < klines.length; i++) {
      const kline = klines[i];
      const endTime = kline.closeTime;
      const isClosed = endTime < now;
      const status = isClosed ? '✅ 已收盘' : '⏳ 进行中';
      const timeDiff = isClosed ? '' : ` (${Math.floor((now - endTime) / 1000)}秒前结束)`;
      console.log(`   K线${i + 1}: ${status}, closeTime: ${new Date(endTime).toLocaleString()}${timeDiff}`);
    }

    // 如果没有找到完全已收盘的K线，找那些即将结束的K线（允许最多1分钟未完成）
    const almostClosedKlines = klines.filter(kline => {
      const endTime = kline.closeTime;
      const timeDiff = now - endTime;
      return timeDiff <= 60 * 1000 && timeDiff > 0; // 1分钟内结束的K线
    });

    if (almostClosedKlines.length > 0) {
      console.log(`✅ 找到${almostClosedKlines.length}根即将结束的K线，使用它们`);
      return almostClosedKlines.slice(-1); // 返回最新的那根
    }

    // 如果还是没有，返回最新的K线（即使还在进行中）
    console.log('❌ 无法找到合适的K线，返回最新的K线（可能正在进行中）');
    return [klines[klines.length - 1]];
  }

  // 返回最近的已收盘K线
  return closedKlines.slice(-1); // 只返回最新的已收盘K线
}

// 交易信号生成和更新
const generateTradingSignal = async () => {
  try {
    let fiveMinuteKlines: any[] = [];
    try {
      fiveMinuteKlines = await getClosedFiveMinuteKlines();
    } catch (error) {
      console.error('指数K线获取失败，本轮趋势策略不判断:', error);
    }

    let spotCandles: any[] = [];
    try {
      spotCandles = await loadClosedSpotComboCandles(binanceService);
    } catch (error) {
      console.error('事后组合现货K线获取失败，本轮跳过三条仅监控规则:', error);
    }

    const signals = await tradingSignalService.generateSignal('BTCUSDT', fiveMinuteKlines, [], spotCandles);
    for (const signal of signals) {
      io.emit('tradingSignal', signal);
      const monitor = signal.postHoc ? ' 「事后组合 · 未通过 · 仅监控」不下单' : '';
      console.log(`生成交易信号: ${signal.strategyName || signal.strategyId || ''} ${signal.signal} - 置信度: ${signal.confidence}%${monitor}`);
    }
  } catch (error) {
    console.error('生成交易信号失败:', error);
  }
};

// 定期更新统计数据
const updateStatistics = async () => {
  try {
    // 计算今日的开始时间（北京时间0点，跨时区一致）
    const today = getBeijingTodayStart();

    const [
      stats, todayStats,
      autoStats, todayAutoStats,
      manualStats, todayManualStats,
      trades, balance
    ] = await Promise.all([
      statisticsService.calculateWinRate(),
      statisticsService.calculateWinRate({ start: today, end: new Date() }),
      statisticsService.calculateWinRate(undefined, 'AUTO'),
      statisticsService.calculateWinRate({ start: today, end: new Date() }, 'AUTO'),
      statisticsService.calculateWinRate(undefined, 'MANUAL'),
      statisticsService.calculateWinRate({ start: today, end: new Date() }, 'MANUAL'),
      statisticsService.getRecentTrades(100, today),
      calculateCurrentBalance()
    ]);

    // 将今日统计与分项统计添加到stats中一起发送
    const statsWithToday = {
      ...stats,
      todayStats: {
        totalTrades: todayStats.totalTrades,
        winningTrades: todayStats.winningTrades,
        losingTrades: todayStats.losingTrades,
        winRate: todayStats.winRate,
        totalProfitLoss: todayStats.totalProfitLoss,
        averageConfidence: todayStats.averageConfidence
      },
      autoStats: {
        ...autoStats,
        todayStats: {
          totalTrades: todayAutoStats.totalTrades,
          winningTrades: todayAutoStats.winningTrades,
          losingTrades: todayAutoStats.losingTrades,
          winRate: todayAutoStats.winRate,
          totalProfitLoss: todayAutoStats.totalProfitLoss,
          averageConfidence: todayAutoStats.averageConfidence
        }
      },
      manualStats: {
        ...manualStats,
        todayStats: {
          totalTrades: todayManualStats.totalTrades,
          winningTrades: todayManualStats.winningTrades,
          losingTrades: todayManualStats.losingTrades,
          winRate: todayManualStats.winRate,
          totalProfitLoss: todayManualStats.totalProfitLoss,
          averageConfidence: todayManualStats.averageConfidence
        }
      }
    };

    io.emit('statsUpdate', statsWithToday);
    io.emit('tradesUpdate', trades);

    // 也通过balanceUpdate发送当前资金，便于客户端显示
    io.emit('balanceUpdate', {
      balance: balance,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('更新统计数据失败:', error);
  }
};

// 定期任务
// 信号检查对齐5分钟K线收盘时刻：每个5分钟边界后延迟5秒执行，替代固定60秒轮询，开仓延迟从最差60秒降至收盘后约5-10秒
const scheduleSignalCheck = () => {
  const interval = 5 * 60 * 1000;
  const nextBoundary = Math.ceil(Date.now() / interval) * interval;
  const wait = Math.max(nextBoundary + 5000 - Date.now(), 1000);
  setTimeout(async () => {
    try {
      await generateTradingSignal();
    } finally {
      scheduleSignalCheck();
      settlementScheduler.arm().catch((error) => console.error('安排结单失败:', error));
    }
  }, wait);
};
scheduleSignalCheck();
setInterval(updateStatistics, 10000); // 每10秒更新一次统计

// 持仓倒计时走到 0 的同一时刻结单。返回值是失败后的最少等待毫秒。
let settlingTrades = false;
const updateTradeResults = async (): Promise<number> => {
  if (settlingTrades) return 500;
  settlingTrades = true;
  try {
    const tenMinutesAgo = new Date(Date.now() - HOLD_DURATION_MS);
    const pendingTrades = await TradeModel.find({
      timestamp: { $lte: tenMinutesAgo },
      isCorrect: { $exists: false }
    });

    console.log(`检查平仓: 找到${pendingTrades.length}笔待平仓交易`);

    let failed = 0;
    for (const trade of pendingTrades) {
      const overdueMs = Date.now() - (new Date(trade.timestamp).getTime() + HOLD_DURATION_MS);
      let price: number | null = null;
      try {
        price = await settlementPriceForTrade(
          trade,
          livePriceReady && Date.now() - lastLivePriceAt < LIVE_PRICE_FRESH_MS ? currentPrice : 0,
          Date.now(),
          (interval, limit, startTime, endTime) => binanceService.getSpotKlines(interval, limit, startTime, endTime)
        );
      } catch (error) {
        console.error(`交易 ${trade._id} 结算价获取失败:`, error);
        failed++;
        continue;
      }
      console.log(`处理交易 ${trade._id}: 开仓时间 ${trade.timestamp}, 超时 ${overdueMs}ms, 结算价格 ${price ?? '等待K线'}`);
      if (price == null || !(price > 0)) {
        failed++;
        continue;
      }
      const outcome = await tradingSignalService.updateTradeResult(String(trade._id), price);
      if (outcome.status === 'closed') {
        emitTradeClosed(outcome.trade);
      } else if (outcome.status === 'error') {
        failed++;
      }
    }

    // 广播最近3分钟内平仓但尚未播报过的交易（覆盖其它入口进程抢先平仓的情况）
    const recentlyClosed = await TradeModel.find({
      closeTime: { $gte: new Date(Date.now() - 3 * 60 * 1000) },
      isCorrect: { $exists: true }
    }).lean();
    for (const closedTrade of recentlyClosed) {
      emitTradeClosed(closedTrade);
    }

    // 检查是否还有未平仓持仓；仅当所有持仓都已平仓时才清除当前信号
    // 不依赖本进程是否刚执行过平仓：平仓可能由其它入口进程完成，需按数据库状态判断
    const remainingOpen = await TradeModel.countDocuments({
      symbol: 'BTCUSDT',
      isCorrect: { $exists: false }
    });
    if (remainingOpen === 0) {
      io.emit('signalClear');
    }

    // 更新统计和资金
    await Promise.all([
      updateStatistics(),
      calculateCurrentBalance().then(balance => {
        io.emit('balanceUpdate', {
          balance: balance,
          timestamp: new Date().toISOString()
        });
      })
    ]);
    return failed > 0 ? 2000 : 0;
  } catch (error) {
    console.error('更新交易结果失败:', error);
    return 2000;
  } finally {
    settlingTrades = false;
  }
};

// 页面倒计时按开仓时间本地递减，结单必须对准同一时刻，不能再等固定轮询。
const settlementScheduler = createExpiryScheduler({
  nextDelayMs: () => msUntilNextOpenExpiry(),
  onDue: () => updateTradeResults()
});

let settlementWatchStarted = false;
const startSettlementWatch = () => {
  if (settlementWatchStarted) return;
  settlementWatchStarted = true;
  settlementScheduler.arm().catch((error) => console.error('安排结单失败:', error));
  // 只用来发现其它入口新写入的持仓；真正结单仍对准到期时刻
  setInterval(() => {
    settlementScheduler.arm().catch((error) => console.error('安排结单失败:', error));
  }, 30000);
};

mongoose.connection.on('connected', startSettlementWatch);
if (mongoose.connection.readyState === 1) startSettlementWatch();

// 定期更新并广播资金状态
setInterval(async () => {
  try {
    const balance = await calculateCurrentBalance();
    io.emit('balanceUpdate', {
      balance: balance,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('更新资金状态失败:', error);
  }
}, 5000); // 每5秒更新一次资金状态

// 前端路由 - 按优先级排序
app.get('/login', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public/login.html'));
});

app.get('/subscription', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public/subscription.html'));
});

app.get('/management', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public/subscription-management.html'));
});

app.get('/strategies', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/backtest', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public/backtest.html'));
});

app.get('/manual-backtest', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public/backtest.html'));
});

app.get('/dashboard', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public/dashboard.html'));
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public/dashboard.html'));
});

// 所有其他路由重定向到仪表板
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public/dashboard.html'));
});

const PORT = process.env.PORT || 3001;

server.listen(PORT, () => {
  console.log(`服务器运行在端口 ${PORT}`);
  console.log(`访问 http://localhost:${PORT} 查看监控面板`);
});

// 优雅关闭
process.on('SIGTERM', () => {
  console.log('收到SIGTERM信号，正在关闭服务器...');
  server.close(() => {
    console.log('服务器已关闭');
    mongoose.disconnect();
  });
});

process.on('SIGINT', () => {
  console.log('收到SIGINT信号，正在关闭服务器...');
  server.close(() => {
    console.log('服务器已关闭');
    mongoose.disconnect();
  });
});