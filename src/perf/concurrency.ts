export interface Semaphore {
  run<T>(fn: () => Promise<T>): Promise<T>
  readonly active: number
}

// FIFO 信号量：释放时把槽位直接交给等待队列头部，异常路径必释放
export function createSemaphore(max: number): Semaphore {
  if (!Number.isInteger(max) || max < 1) {
    throw new RangeError('max must be a positive integer')
  }
  let active = 0
  const waiters: Array<() => void> = []

  const acquire = (): Promise<void> => {
    if (active < max) {
      active++
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => waiters.push(resolve))
  }

  const release = (): void => {
    const next = waiters.shift()
    if (next) {
      // 槽位直接转移给下一个等待者，active 不变
      next()
    } else {
      active--
    }
  }

  return {
    get active(): number {
      return active
    },
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire()
      try {
        return await fn()
      } finally {
        release()
      }
    },
  }
}

// 并发护栏：解析=1，OCR=1，AI 推理=2
export const parseSemaphore = createSemaphore(1)
export const ocrSemaphore = createSemaphore(1)
export const aiSemaphore = createSemaphore(2)
