export interface SseEvent {
  event?: string
  data: string
  id?: string
  raw: string
}

export class SseParser {
  private readonly decoder = new TextDecoder()
  private text = ""

  push(chunk: Uint8Array): SseEvent[] {
    this.text += this.decoder.decode(chunk, { stream: true })
    return this.drain(false)
  }

  flush(): SseEvent[] {
    this.text += this.decoder.decode()
    const events = this.drain(true)
    if (this.text.trim()) {
      const event = parseBlock(this.text)
      this.text = ""
      if (event) events.push(event)
    }
    return events
  }

  private drain(final: boolean): SseEvent[] {
    const events: SseEvent[] = []
    while (true) {
      const match = /\r?\n\r?\n/.exec(this.text)
      if (!match || match.index === undefined) break
      const block = this.text.slice(0, match.index)
      this.text = this.text.slice(match.index + match[0].length)
      const event = parseBlock(block)
      if (event) events.push(event)
    }
    if (final) return events
    return events
  }
}

export function parseBlock(block: string): SseEvent | undefined {
  const lines = block.replace(/\r\n/g, "\n").split("\n")
  let event: string | undefined
  let id: string | undefined
  const data: string[] = []
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue
    const colon = line.indexOf(":")
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "event") event = value
    else if (field === "data") data.push(value)
    else if (field === "id") id = value
  }
  if (data.length === 0 && event === undefined) return undefined
  return { event, data: data.join("\n"), id, raw: block }
}
