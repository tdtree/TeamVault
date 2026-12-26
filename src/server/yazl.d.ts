declare module 'yazl' {
  import type { Readable } from 'node:stream'

  export interface ZipFileOptions {
    compress?: boolean
    compressionLevel?: number
    mtime?: Date
    mode?: number
    forceZip64Format?: boolean
  }

  export class ZipFile {
    readonly outputStream: Readable
    addFile(realPath: string, metadataPath: string, options?: ZipFileOptions): void
    addReadStream(readStream: Readable, metadataPath: string, options?: ZipFileOptions): void
    addBuffer(buffer: Buffer, metadataPath: string, options?: ZipFileOptions): void
    end(options?: { forceZip64Format?: boolean }, finalSizeCallback?: (finalSize: number) => void): void
  }
}
