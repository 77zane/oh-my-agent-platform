/**
 * SessionSink：一个会话的事件出口。
 * - 给事件盖章（timestamp/sessionId）并分配单调递增序号（SSE id，供重连重放）；
 * - 缓冲最近事件（至少覆盖当前未完成 turn）；
 * - 持有可替换的 writer（chat 流或 reconnect 流），断线期间事件只进缓冲。
 */

import type { ContractEvent, StampedEvent } from "./contract.ts";

export type SinkWriter = (seq: number, event: StampedEvent) => Promise<void>;

const BUFFER_LIMIT = 2_000;

export class SessionSink {
  private seq = 0;
  private buffer: Array<{ seq: number; event: StampedEvent }> = [];
  private writer: SinkWriter | null = null;
  /** writer 的代际标记：reconnect 替换 writer 后，旧流据此自行退出 */
  private generation = 0;
  /** 写入串行链：保证帧序，并支持关流前 flush */
  private writeTail: Promise<void> = Promise.resolve();

  constructor(readonly sessionId: string) {}

  emit(event: ContractEvent): void {
    const stamped: StampedEvent = { ...event, timestamp: Date.now(), sessionId: this.sessionId };
    const seq = ++this.seq;
    this.buffer.push({ seq, event: stamped });
    if (this.buffer.length > BUFFER_LIMIT) this.buffer.shift();
    // turn 完结后缓冲只需保留到下一个 turn 开始；简化：turn.started 时清掉旧 turn
    if (event.type === "turn.started") {
      this.buffer = this.buffer.filter((e) => e.seq === seq);
    }
    const writer = this.writer;
    if (writer) {
      this.writeTail = this.writeTail
        .then(() => writer(seq, stamped))
        .catch(() => {
          // 写失败视为客户端断开；保留缓冲等待 reconnect
          if (this.writer === writer) this.writer = null;
        });
    }
  }

  /** 等待所有已入队的帧真正写出（关流前调用，防止尾帧被截断） */
  async flush(): Promise<void> {
    while (true) {
      const tail = this.writeTail;
      await tail.catch(() => {});
      if (tail === this.writeTail) return;
    }
  }

  /** 挂接新 writer（chat/reconnect 流）。返回代际号，流结束时用它解除挂接。 */
  attach(writer: SinkWriter): number {
    this.generation++;
    this.writer = writer;
    return this.generation;
  }

  detach(generation: number): void {
    if (this.generation === generation) this.writer = null;
  }

  isCurrent(generation: number): boolean {
    return this.generation === generation;
  }

  /** 重连重放：序号大于 afterSeq 的缓冲事件 */
  replay(afterSeq: number): Array<{ seq: number; event: StampedEvent }> {
    return this.buffer.filter((e) => e.seq > afterSeq);
  }

  get lastSeq(): number {
    return this.seq;
  }
}
