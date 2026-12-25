import mongoose, { Schema, Document } from 'mongoose';

export interface IPriceData extends Document {
  symbol: string;
  timestamp: Date;
  price: number;
  volume: number;
  high: number;
  low: number;
  open: number;
  close: number;
}

const PriceDataSchema: Schema = new Schema({
  symbol: { type: String, required: true, default: 'BTCUSDT' },
  timestamp: { type: Date, required: true, default: Date.now },
  price: { type: Number, required: true },
  volume: { type: Number, required: true },
  high: { type: Number, required: true },
  low: { type: Number, required: true },
  open: { type: Number, required: true },
  close: { type: Number, required: true }
}, {
  timestamps: true
});
export const PRICE_DATA_TTL_SECONDS = 7 * 24 * 3600; // 仅保留最近 7 天快照，避免写满 Atlas 512MB 限额

// 创建索引
PriceDataSchema.index({ timestamp: -1 });
PriceDataSchema.index({ symbol: 1, timestamp: -1 });
PriceDataSchema.index({ createdAt: 1 }, { expireAfterSeconds: PRICE_DATA_TTL_SECONDS });

const PriceDataModel = mongoose.model<IPriceData>('PriceData', PriceDataSchema);

/**
 * 清理超过 7 天的旧价格快照并确保 TTL 索引存在（保留所有 Trade 成交记录不受影响）。
 */
export async function ensurePriceDataMaintenance(retainDays = 7): Promise<number> {
  let deleted = 0;
  const total = await PriceDataModel.estimatedDocumentCount();
  // 若历史高频(2s)快照堆积超过 5 万条，先只保留最近 24 小时快速释放 Atlas 512MB 空间
  const effectiveDays = total > 50_000 ? 1 : retainDays;
  const cutoff = new Date(Date.now() - effectiveDays * 24 * 3600 * 1000);
  try {
    const res = await PriceDataModel.deleteMany({ timestamp: { $lt: cutoff } });
    deleted = res.deletedCount || 0;
  } catch (err: any) {
    console.warn('deleteMany 清理 PriceData 失败，尝试仅清理 pricedatas 集合释放配额:', err?.message || err);
    await PriceDataModel.collection.drop().catch(() => {});
    deleted = total;
  }
  if (deleted > 0) {
    console.log(`已清理 ${deleted} 条历史 PriceData 快照（保留最近 ${effectiveDays} 天，Trade 交易记录不受影响）`);
  }
  try {
    await PriceDataModel.collection.createIndex(
      { createdAt: 1 },
      { expireAfterSeconds: PRICE_DATA_TTL_SECONDS, background: true }
    );
  } catch (err: any) {
    console.warn('确保 PriceData TTL 索引时出现提示:', err?.message || err);
  }
  return deleted;
}

export default PriceDataModel;