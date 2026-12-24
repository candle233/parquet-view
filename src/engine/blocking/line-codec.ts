export function encodeLine(message: object): string {
  return `${JSON.stringify(message)}\n`
}

/** Reassembles newline-delimited JSON from pipe-sized chunks, including ones cut inside a character. */
export class LineDecoder {
  private readonly decoder = new TextDecoder('utf-8')
  private buffer = ''

  push(chunk: string | Uint8Array): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    const lines: string[] = []
    let at = this.buffer.indexOf('\n')
    while (at >= 0) {
      const line = this.buffer.slice(0, at).replace(/\r$/, '')
      this.buffer = this.buffer.slice(at + 1)
      if (line.length > 0) lines.push(line)
      at = this.buffer.indexOf('\n')
    }
    return lines
  }
}
