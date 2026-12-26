declare module 'busboy' {
  import type { IncomingHttpHeaders } from 'node:http'
  import type { Readable, Writable } from 'node:stream'

  export interface BusboyLimits {
    fieldNameSize?: number
    fieldSize?: number
    fields?: number
    fileSize?: number
    files?: number
    parts?: number
    headerPairs?: number
  }

  export interface BusboyConfig {
    headers: IncomingHttpHeaders
    highWaterMark?: number
    fileHwm?: number
    defCharset?: string
    defParamCharset?: string
    preservePath?: boolean
    limits?: BusboyLimits
  }

  export interface BusboyFieldInfo {
    nameTruncated: boolean
    valueTruncated: boolean
    encoding: string
    mimeType: string
  }

  export interface BusboyFileInfo {
    filename: string
    encoding: string
    mimeType: string
  }

  export interface BusboyInstance extends Writable {
    on(
      event: 'file',
      listener: (name: string, stream: Readable & { truncated?: boolean }, info: BusboyFileInfo) => void,
    ): this
    on(
      event: 'field',
      listener: (name: string, value: string, info: BusboyFieldInfo) => void,
    ): this
    on(event: 'partsLimit', listener: () => void): this
    on(event: 'filesLimit', listener: () => void): this
    on(event: 'fieldsLimit', listener: () => void): this
    on(event: 'close' | 'finish', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    on(event: string, listener: (...args: any[]) => void): this
  }

  export default function busboy(config: BusboyConfig): BusboyInstance
}
