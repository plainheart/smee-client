import { fetch as undiciFetch, EnvHttpProxyAgent } from 'undici'
import { EventSource, FetchLike } from 'eventsource'

type Severity = 'info' | 'error'

interface Options {
  source: string
  target: string
  logger?: Pick<Console, Severity>
  queryForwarding?: boolean
  fetch?: any
}

const proxyAgent = new EnvHttpProxyAgent();

const trimTrailingSlash = (url: string): string => {
  return url.endsWith('/') ? url.slice(0, -1) : url
}

function validateURL(urlString: string): asserts urlString is string {
  if (!URL.canParse(urlString)) {
    throw new Error(`The provided URL is invalid.`)
  }

  const url = new URL(urlString)

  if (!url.protocol || !["http:", "https:"].includes(url.protocol)) {
    throw new Error(`The provided URL is invalid.`)
  }

  if (!url.host) {
    throw new Error(`The provided URL is invalid.`)
  }
}

const SMEE_SERVER = 'https://hook.pipelinesascode.com'

class SmeeClient  {
  source: string
  target: string
  fetch: typeof undiciFetch
  logger: Pick<Console, Severity>
  events: EventSource | null = null
  queryForwarding: boolean = true

  constructor({
    source,
    target,
    logger = console,
    fetch = undiciFetch,
    queryForwarding = true
  }: Options) {
    validateURL(target)
    validateURL(source)

    this.source = trimTrailingSlash(new URL(source).toString())

    if (!this.source.startsWith(SMEE_SERVER)) {
      throw new Error(`The source URL must start with \`${SMEE_SERVER}\``)
    }

    const eventsServer = `${SMEE_SERVER}/events`
    if (!this.source.startsWith(eventsServer)) {
      // compatible with legacy server URLs that don't include `/events`
      this.source = this.source.replace(SMEE_SERVER, eventsServer)
    }

    this.target = trimTrailingSlash(new URL(target).toString())
    this.logger = logger!
    this.fetch = fetch
    this.queryForwarding = queryForwarding
  }

  static async createChannel({ fetch = undiciFetch } = {}) {
    const response = await fetch(`${SMEE_SERVER}/new`, {
      method: 'HEAD',
      redirect: 'manual',
      dispatcher: proxyAgent
    })
    const address = response.headers.get('location')
    if (!address) {
      throw new Error('Failed to create channel')
    }
    return address
  }

  async onmessage(msg: any) {
    // check for explicit ready messages from SSE events
    if (msg.event === 'ready' || msg.data === 'ready') {
      this.logger.info('Ready')
      return;
    }

    // skip ping events
    if (msg.event === 'ping') {
      return
    }

    // check for empty data
    if (!msg.data || JSON.stringify(msg.data) === "{}") {
      return
    }

    const data = JSON.parse(msg.data)
  
    if (data.message === 'connected') {
      this.logger.info('Connected')
      return
    }
  
    if (data.message === 'ready') {
      this.logger.info('Ready')
      return
    }

    if ('bodyB' in data) {
      data.body = Buffer.from(data.bodyB, 'base64').toString('utf8')
      delete data.bodyB
    }

    const target = new URL(this.target)
    if (this.queryForwarding && data.query) {
      Object.entries(data.query).forEach(([key, value]) => {
        target.searchParams.set(key, value as string)
      })
    }

    delete data.query

    const body = data.body
    delete data.body

    const headers: { [key: string]: any } = {}

    Object.entries(data).forEach(([key, value]) => {
      headers[key] = value
    })

    // Don't forward the host header. As it causes issues with some servers
    // See https://github.com/probot/smee-client/issues/295
    // See https://github.com/probot/smee-client/issues/187
    delete headers['host']
    headers['content-type'] = 'application/json'

    try {
      const response = await this.fetch(target, {
        method: 'POST',
        mode: data['sec-fetch-mode'],
        body,
        headers,
        dispatcher: proxyAgent
      })
      this.logger.info(`POST ${response.url} - ${response.status}`)
    } catch (err) {
      this.logger.error(err)
    }
  }

  onopen() {
    this.logger.info('Opened')
  }

  onerror(err: any) {
    this.logger.error(err)
  }

  start() {
    const customFetch: FetchLike = (url, options) => {
      options.headers['User-Agent'] = 'gosmee'
      options.headers['X-Accel-Buffering'] = 'no'
      options.headers['Cache-Control'] = 'no-cache'
      return this.fetch(url, {
        ...options,
        dispatcher: proxyAgent
      })
    }

    const events = new EventSource(this.source, {
      fetch: customFetch
    })

    // Reconnect immediately
    ;(events as any).reconnectInterval = 0 // This isn't a valid property of EventSource

    events.addEventListener('message', this.onmessage.bind(this))
    events.addEventListener('open', this.onopen.bind(this))
    events.addEventListener('error', this.onerror.bind(this))

    this.logger.info(`Forwarding ${this.source} to ${this.target}`)

    this.events = events

    return events
  }
}

export default SmeeClient
export { SmeeClient }